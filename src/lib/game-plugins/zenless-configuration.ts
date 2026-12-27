import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, readdir, rename, rm, rmdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import type { Context } from 'cordis'
import type { Runner, Script } from '@auto-mas/plugin-sdk/server/execution'
import type { OptionSourceSpec } from '@auto-mas/plugin-sdk/server/option-sources'
import type { ScriptManager } from '@auto-mas/plugin-sdk/server/script-manager'
import type { Component, Field, Input, UiRegistry } from '@auto-mas/plugin-sdk/server/ui'
import { parseDocument } from 'yaml'
import { openNativeEditor, requiredText, windowsOnly } from '@auto-mas/plugin-sdk/server/native-program'
import { appCatalog, readAppGroup } from './zenless-catalog.ts'
import { accountPatch, appSelection, gameFields, gameValues, readInstance, regions, writeInstance } from './zenless-instance.ts'
import { launcherNames, zenlessProgram } from './zenless-program.ts'
import { instanceDir, patchYaml } from './zenless-yaml.ts'

const execute = promisify(execFile)

const runModes = [{ value: '全部实例', label: '全部参与实例' }, { value: '仅运行当前', label: '仅运行当前实例' }]
const finishModes = [{ value: '无', label: '保留游戏' }, { value: '关闭游戏', label: '关闭游戏' }]
const instanceOption: Field = { key: 'instance', label: '一条龙实例', kind: 'select', source: 'zenless.native.instances',
  sourceBy: 'scriptId', required: true }
const instanceName: Field = { key: 'name', label: '实例名称', required: true }

async function readRegistry(root: string) {
  const directory = join(root, 'config')
  const file = registryFile(root)
  const folder = await lstat(directory)
  if (!folder.isDirectory() || folder.isSymbolicLink()) throw new Error('一条龙配置目录路径无效')
  const info = await lstat(file)
  if (!info.isFile() || info.isSymbolicLink() || info.size > 512 * 1024) {
    throw new Error('一条龙实例注册表必须是安装目录内的普通文件')
  }
  const content = await readFile(file, 'utf8')
  const document = parseDocument(content)
  if (document.errors.length) throw new Error('一条龙实例注册表 YAML 无法读取')
  const data: unknown = document.toJS({ maxAliasCount: 25 })
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('一条龙实例注册表格式无效')
  const values = data as Input
  const instances: unknown = values.instance_list ?? []
  if (!Array.isArray(instances) || instances.some(item => !item || typeof item !== 'object' || !Number.isSafeInteger(item.idx) || item.idx < 1)
    || new Set(instances.map(item => item.idx)).size !== instances.length) throw new Error('一条龙实例列表无效或含重复编号')
  const instanceRun = Object.hasOwn(values, 'instance_run') ? values.instance_run : '全部实例'
  return { root, directory, file, document, content, mode: info.mode, instances: instances as (Input & { idx: number })[],
    instanceRun, nativeAfterDone: values.after_done ?? '无' }
}

/** The instance registry `config/one_dragon.yml` every instance list is read from. */
export const registryFile = (root: string) => join(root, 'config', 'one_dragon.yml')

export async function zenlessConfiguration(root: string) {
  const { instances, instanceRun, nativeAfterDone } = await readRegistry(root)
  return { instances, onlyActive: instanceRun !== '全部实例', nativeAfterDone }
}

function label(instance: Input) {
  const name = typeof instance.name === 'string' ? instance.name.trim() : ''
  return `${instance.idx} · ${name || '实例'}`
}

/** All instances of the registry with string values, for the native configuration forms. */
export const zenlessNativeInstances: OptionSourceSpec = {
  cache: {
    key: async ({ installation }) => (await zenlessProgram(installation)).installRoot,
    watch: async ({ installation }) => [registryFile((await zenlessProgram(installation)).installRoot)],
  },
  async resolve({ installation }) {
    const { instances } = await readRegistry((await zenlessProgram(installation)).installRoot)
    return instances.map(instance => ({ value: String(instance.idx), label: label(instance) }))
  },
}

function getInstance(instances: Awaited<ReturnType<typeof readRegistry>>['instances'], input: Input) {
  const selected = instances.find(instance => String(instance.idx) === String(input.instance))
  if (!selected) throw new Error('请选择仍存在的一条龙实例')
  return selected
}

/** The programs that use the instance configuration: the launchers and the Python environment OneDragon sets up. */
export const oneDragonPrograms = (root: string) => [...launcherNames.map(name => join(root, name)),
  ...['python.exe', 'pythonw.exe'].map(name => join(root, '.venv', 'Scripts', name))]

/** Whether a OneDragon launcher or its Python runtime from this installation is running. */
async function oneDragonRunning(root: string) {
  const error = windowsOnly()
  if (error) throw new Error(error)
  const { stdout } = await execute('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', [
    '$ErrorActionPreference = "Stop"',
    '$root = $env:MAS_ZZZOD_ROOT',
    '$compare = [StringComparison]::OrdinalIgnoreCase',
    '$names = @("OneDragon-RuntimeLauncher", "OneDragon-Launcher", "python", "pythonw")',
    'Get-Process | Where-Object { $_.ProcessName -in $names -and ($_.Path -and $_.Path.StartsWith($root, $compare) -or !$_.Path -and $_.ProcessName -like "OneDragon-*") } | Select-Object -ExpandProperty Id',
  ].join('\n')], { env: { ...process.env, MAS_ZZZOD_ROOT: root + '\\' }, timeout: 8000, windowsHide: true, shell: false })
  return Boolean(stdout.trim())
}

async function assertIdle(root: string) {
  if (await oneDragonRunning(root)) throw new Error('请先关闭该安装目录的一条龙进程')
}

/** The installation that owns a managed instance file `<root>/config/NN/...`. */
export function installRootOf(file: string) {
  const match = /^(.*)[\\/]config[\\/]\d+[\\/][^]*$/u.exec(file)
  return match ? match[1]! : dirname(file)
}

/**
 * Idle check for undoing instance values a crashed run left behind: OneDragon must not be running from any of the
 * installations, or it could save the run's values again after they are restored.
 */
export async function zenlessIdle(files: string[]): Promise<true | string> {
  for (const root of new Set(files.map(installRootOf))) {
    try {
      if (await oneDragonRunning(root)) return `绝区零一条龙正在运行（${root}），关闭后再还原实例配置`
    } catch (error) {
      return `无法确认绝区零一条龙是否在运行：${error instanceof Error ? error.message : String(error)}`
    }
  }
  return true
}

export function zenlessConfigurationComponents(script: Script): Component[] {
  const fixed = { scriptId: script.id }
  return [
    { type: 'table', title: '一条龙实例管理', query: 'zenless.native.registry', queryInput: fixed,
      columns: [{ key: 'name', label: '实例' }, { key: 'active', label: '当前实例' },
        { key: 'participates', label: '参与一条龙' }, { key: 'forceLogin', label: '运行前切号' },
        { key: 'region', label: '区服' }, { key: 'tasks', label: '启用的任务' }] },
    { type: 'metrics', title: '一条龙原生运行设置', query: 'zenless.native.settings', queryInput: fixed },
    { type: 'form', title: '新建一条龙实例', action: 'zenless.native.create', fixed, fields: [instanceName], submitLabel: '新建实例' },
    { type: 'form', title: '修改一条龙实例', action: 'zenless.native.instance', fixed, fields: [
      instanceOption, { ...instanceName, required: false, hint: '留空时沿用原名。' },
      { key: 'active', label: '设为当前实例', kind: 'boolean' },
      { key: 'participates', label: '是否参与一条龙', kind: 'select', options: [
        { value: 'true', label: '参与' }, { value: 'false', label: '暂停参与' },
      ] },
      { key: 'forceLogin', label: '是否运行前切号', kind: 'select', options: [
        { value: 'true', label: '启用' }, { value: 'false', label: '停用' },
      ] },
    ], submitLabel: '保存实例' },
    { type: 'form', title: '修改实例的游戏与任务', action: 'zenless.native.game', fixed, fields: [
      instanceOption,
      ...gameFields({ keep: true }),
      { key: 'gameLogin', label: '登录账号', kind: 'password', hint: '留空表示不修改。' },
      { key: 'gamePassword', label: '登录密码', kind: 'password', hint: '留空表示不修改。' },
      { key: 'apps', kind: 'multiselect', label: '一条龙任务（按顺序）', source: 'zenless.apps', sourceBy: 'scriptId',
        hint: '所选任务按列表顺序启用，其余任务停用；留空表示不修改任务编排。' },
    ], submitLabel: '保存游戏与任务' },
    { type: 'form', title: '删除一条龙实例', action: 'zenless.native.delete', fixed, fields: [
      instanceOption,
      { key: 'confirm', label: '确认删除该实例及其全部配置目录', kind: 'boolean', default: false, required: true },
    ], submitLabel: '删除实例' },
    { type: 'form', title: '修改一条龙原生设置', action: 'zenless.native.settings', fixed, fields: [
      { key: 'runMode', label: '运行范围', kind: 'select', options: runModes },
      { key: 'afterDone', label: '结束后操作', kind: 'select', options: finishModes },
    ], submitLabel: '保存运行设置' },
    { type: 'form', title: '打开一条龙原生配置', action: 'zenless.native.open', fixed, fields: [], submitLabel: '打开配置窗口' },
  ]
}

export function registerZenlessConfiguration(ctx: Context, adapter: string) {
  ctx.inject(['mas.ui', 'mas.scripts', 'mas.runner'], scope => {
    const ui = scope.get('mas.ui') as UiRegistry
    const scripts = scope.get('mas.scripts') as ScriptManager
    const runner = scope.get('mas.runner') as Runner
    async function findProgram(input: Input) {
      const script = scripts.get(requiredText(input, 'scriptId', '托管 ID'))
      if (!script || script.adapter !== adapter) throw new Error('未找到对应的绝区零托管')
      return zenlessProgram(script.installationId ? scripts.installation(script.installationId) : undefined)
    }
    async function context(input: Input) {
      return readRegistry((await findProgram(input)).installRoot)
    }
    type Registry = Awaited<ReturnType<typeof readRegistry>>
    async function update(input: Input, mutate: (registry: Registry, staged: (path: string) => void, afterCommit: (task: () => Promise<void>) => void) => void | Promise<void>) {
      const { installRoot } = await findProgram(input)
      const release = runner.claimInstallation(installRoot)
      let slot: string | undefined
      const staged = (path: string) => { slot = path }
      const commits: (() => Promise<void>)[] = []
      try {
        await assertIdle(installRoot)
        const registry = await readRegistry(installRoot)
        const before = registry.document.toString({ lineWidth: 0 })
        await mutate(registry, staged, task => { commits.push(task) })
        const content = registry.document.toString({ lineWidth: 0 })
        if (content !== before) {
          const temp = join(registry.directory, `.masc-${randomUUID()}.tmp`)
          try {
            await writeFile(temp, content, { flag: 'wx', mode: registry.mode })
            if (await readFile(registry.file, 'utf8') !== registry.content) throw new Error('一条龙配置已变化，请刷新后重试')
            await rename(temp, registry.file)
          } catch (error) {
            await rm(temp, { force: true }).catch(() => {})
            throw error
          }
        }
        for (const task of commits) await task()
      } catch (error) {
        if (slot) {
          await rm(join(slot, 'game_account.yml'), { force: true }).catch(() => {})
          await rmdir(slot).catch(() => {})
        }
        throw error
      } finally { release() }
    }
    ui.scope(scope, undefined, {
      'zenless.native.registry': async input => {
        const { instances, root } = await context(input)
        const catalog = await appCatalog(root).catch(() => [])
        const known = new Map(catalog.map(app => [app.appId, app.name]))
        return Promise.all(instances.map(async instance => {
          const details = await readInstance(root, instance.idx).catch(() => undefined)
          const tasks = details ? await readAppGroup(details.directory).catch(() => []) : []
          return { id: String(instance.idx), name: label(instance),
            region: regions.find(region => region.value === (details?.account.game_region ?? 'cn'))?.label ?? '',
            tasks: tasks.filter(task => task.enabled).map(task => known.get(task.app_id) ?? task.app_id).join('、') || '无',
            active: instance.active === true ? '当前' : '',
            participates: instance.active_in_od === true ? '参与' : '停用',
            forceLogin: instance.force_login_before_run === true ? '启用' : '停用' }
        }))
      },
      'zenless.native.settings': async input => {
        const { instanceRun, nativeAfterDone, root } = await context(input)
        const launchers = (await readdir(root).catch(() => [])).filter(name => launcherNames.some(launcher => launcher.toLowerCase() === name.toLowerCase()))
        return [{ label: '启动器', value: launchers.join('、') || '未找到' },
          { label: '运行范围', value: instanceRun === '全部实例' ? '全部参与实例' : '仅运行当前实例' },
          { label: '结束后操作', value: String(nativeAfterDone) }]
      },
    }, {
      'zenless.native.instance': input => update(input, ({ document, instances }) => {
        const instance = getInstance(instances, input)
        const index = instances.indexOf(instance)
        if (input.name !== undefined && input.name !== '') document.setIn(['instance_list', index, 'name'], requiredText(input, 'name', '实例名称'))
        if (input.active === true) instances.forEach((_other, i) => document.setIn(['instance_list', i, 'active'], i === index))
        for (const [key, nativeKey] of [['participates', 'active_in_od'], ['forceLogin', 'force_login_before_run']]) {
          if (input[key] === undefined || input[key] === '') continue
          if (input[key] !== 'true' && input[key] !== 'false') throw new Error('一条龙实例选项无效')
          document.setIn(['instance_list', index, nativeKey], input[key] === 'true')
        }
      }),
      'zenless.native.game': input => update(input, async ({ root, instances }) => {
        const instance = getInstance(instances, input)
        const values = gameValues(input)
        const apps = appSelection(input.apps)
        const login = typeof input.gameLogin === 'string' ? input.gameLogin.trim() : ''
        const password = typeof input.gamePassword === 'string' ? input.gamePassword : ''
        if (/[\u0000-\u001f]/u.test(login + password)) throw new Error('登录账号和密码必须是单行文本')
        await writeInstance(root, instance.idx, {
          account: accountPatch(values, { account: login, password }),
          launch: values,
          apps,
        }, patchYaml)
      }),
      'zenless.native.delete': input => update(input, ({ root, document, instances }, _staged, afterCommit) => {
        if (input.confirm !== true) throw new Error('请勾选确认后再删除实例')
        const instance = getInstance(instances, input)
        if (instance.active === true) throw new Error('不能删除当前实例，请先把另一个实例设为当前实例')
        const index = instances.indexOf(instance)
        document.deleteIn(['instance_list', index])
        const directory = instanceDir(root, instance.idx)
        afterCommit(async () => {
          const info = await lstat(directory).catch(() => undefined)
          if (!info) return
          if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('实例目录不是普通目录，已从注册表移除但未删除文件')
          await rm(directory, { recursive: true, force: true })
        })
      }),
      'zenless.native.settings': input => update(input, ({ document }) => {
        for (const [key, nativeKey, options] of [['runMode', 'instance_run', runModes], ['afterDone', 'after_done', finishModes]] as const) {
          if (input[key] === undefined || input[key] === '') continue
          if (!options.some(option => option.value === input[key])) throw new Error('一条龙运行设置无效')
          document.set(nativeKey, input[key])
        }
      }),
      'zenless.native.create': input => update(input, async ({ document, instances, directory }, staged) => {
        const name = requiredText(input, 'name', '实例名称')
        const used = new Set(instances.map(instance => instance.idx))
        for (const filename of await readdir(directory)) if (/^\d+$/u.test(filename)) used.add(Number(filename))
        let idx = 1
        while (used.has(idx)) idx++
        const path = join(directory, String(idx).padStart(2, '0'))
        await mkdir(path)
        staged(path)
        await writeFile(join(path, 'game_account.yml'), '{}\n', { flag: 'wx' })
        if (document.get('instance_list') == null) document.set('instance_list', [])
        document.addIn(['instance_list'], { idx, name, active: !instances.length, active_in_od: true })
      }),
      'zenless.native.open': async input => {
        const { command, installRoot } = await findProgram(input)
        const release = runner.claimInstallation(installRoot)
        try {
          await assertIdle(installRoot)
          await openNativeEditor(command, installRoot, release)
          return { message: '已在 Windows 主机打开一条龙配置窗口' }
        } catch (error) { release(); throw error }
      },
    })
  })
}
