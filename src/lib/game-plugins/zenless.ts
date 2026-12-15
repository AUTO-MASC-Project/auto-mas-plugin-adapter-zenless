import { execFile } from 'node:child_process'
import { join } from 'node:path'
import type { AdapterSpec, ManagedFiles } from '@auto-mas/plugin-sdk/server/adapters'
import type { Script } from '@auto-mas/plugin-sdk/server/execution'
import type { Field, FormSection, Input } from '@auto-mas/plugin-sdk/server/ui'
import { access } from 'node:fs/promises'
import { executableField, optionalText, runObservedProcess, windowsOnly } from '../../shared/game-plugins/native.ts'
import { profileOption } from '../../shared/game-plugins/profile-options.ts'
import { accountCredentials, hasCredentials, prepareZenlessAccount } from './zenless-account.ts'
import { appCatalog, groupApps } from './zenless-catalog.ts'
import { zenlessConfiguration, zenlessConfigurationComponents, zenlessIdle, zenlessProgram } from './zenless-configuration.ts'
import { accountPatch, appSelection, gameFields, gameValues, launchPatch, writeInstance, type InstanceWriter } from './zenless-instance.ts'
import { zenlessFromLegacy } from './zenless-legacy.ts'
import { ZenlessLog } from './zenless-log.ts'

const afterDoneOptions = [{ value: 'none', label: '保留游戏' }, { value: 'close-game', label: '关闭游戏' }]

function configurationMode(config: Input) {
  const mode = optionalText(config, 'configurationMode') || 'selected'
  if (mode !== 'selected' && mode !== 'native') throw new Error('一条龙配置来源无效')
  return mode
}

function afterDone(config: Input, account: Input = {}) {
  const value = optionalText(account, 'afterDone') || optionalText(config, 'afterDone') || 'close-game'
  if (!afterDoneOptions.some(option => option.value === value)) throw new Error('一条龙结束后操作无效')
  return value
}

function instanceIndex(value: unknown) {
  const instance = typeof value === 'string' && /^\d+$/u.test(value) ? Number(value) : value
  if (typeof instance !== 'number' || !Number.isSafeInteger(instance) || instance < 1) throw new Error('一条龙实例编号必须是正整数')
  return instance
}

export async function zenlessInstances(input: Input) {
  if (configurationMode(input) === 'native') return []
  const { instances, onlyActive } = await zenlessConfiguration((await zenlessProgram(input)).installRoot)
  return instances.filter(item => (!onlyActive || item.active === true) && instances.filter(candidate => candidate.idx === item.idx).length === 1)
    .map(item => ({ value: item.idx, label: `${item.idx} · ${typeof item.name === 'string' && item.name.trim() ? item.name : '实例'}` }))
}

async function checkInstance(directory: string, instance: number) {
  const { instances, onlyActive } = await zenlessConfiguration(directory)
  const matches = instances.filter(item => item.idx === instance)
  if (!matches.length) throw new Error(`绝区零一条龙实例 ${instance} 不存在`)
  if (matches.length > 1) throw new Error(`绝区零一条龙实例编号 ${instance} 重复`)
  const active = instances.filter(item => item.active === true)
  if (active.length !== 1) throw new Error('请在绝区零一条龙中设置一个当前实例')
  if (onlyActive && active[0].idx !== instance) {
    throw new Error('绝区零一条龙设置为「仅运行当前」时，所选实例必须是当前实例')
  }
}

async function prepareZenless(input: Input) {
  const paths = await zenlessProgram(input)
  const mode = configurationMode(input)
  if (mode === 'native') return { ...paths, configurationMode: mode }
  const instance = instanceIndex(input.instance ?? 1)
  await checkInstance(paths.installRoot, instance).catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  return { ...paths, configurationMode: mode, instance, afterDone: afterDone(input) }
}

export async function zenlessLaunch(config: Input, account: Input) {
  const { command, installRoot: cwd } = await zenlessProgram(config)
  let args: string[]
  if (configurationMode(config) === 'native') {
    const { instances, onlyActive, nativeAfterDone } = await zenlessConfiguration(cwd)
    const active = instances.filter(instance => instance.active === true)
    if (active.length !== 1) throw new Error('请在绝区零一条龙中设置一个当前实例')
    if (!onlyActive && !instances.some(instance => instance.active_in_od === true)) throw new Error('请至少选择一个参与一条龙的实例')
    if (nativeAfterDone === '关机') throw new Error('MASC 调度不执行关机。请先在一条龙配置中修改结束后操作')
    args = ['-o', ...(nativeAfterDone === '关闭游戏' ? ['-c'] : [])]
  } else {
    const instance = instanceIndex(account.instance ?? config.instance ?? 1)
    await checkInstance(cwd, instance)
    args = ['-o', ...(afterDone(config, account) === 'close-game' ? ['-c'] : []), '-i', String(instance)]
  }
  return { command, cwd, args, logs: { directory: join(cwd, '.log'), filenames: /^log\.txt(?:\.\d{4}-\d{2}-\d{2})?$/u } }
}

type CheckElevation = (signal?: AbortSignal) => Promise<boolean>

async function windowsElevation(signal?: AbortSignal): Promise<boolean> {
  const unsupported = windowsOnly()
  if (unsupported) throw new Error(unsupported)
  signal?.throwIfAborted()
  const command = [
    '$ErrorActionPreference = "Stop"',
    '$identity = [Security.Principal.WindowsIdentity]::GetCurrent()',
    '$principal = [Security.Principal.WindowsPrincipal]::new($identity)',
    'if ($principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { exit 0 }',
    'exit 1',
  ].join('\n')
  return new Promise((resolve, reject) => execFile(
    'powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command],
    { signal, timeout: 8000, windowsHide: true, shell: false },
    (error, _stdout, stderr) => {
      if (signal?.aborted) reject(signal.reason)
      else if (!error) resolve(true)
      else if (error.code === 1 && !stderr.trim()) resolve(false)
      else reject(new Error('无法读取当前后端的 Windows 管理员权限'))
    },
  ))
}

async function requireElevation(signal?: AbortSignal, check: CheckElevation = windowsElevation) {
  if (!await check(signal)) throw new Error('绝区零一条龙启动器需要管理员权限。请用管理员终端启动 MASC 后端，以便调度等待游戏任务完成。')
}

export async function validateZenlessRun(script: Script, signal?: AbortSignal, check?: CheckElevation) {
  signal?.throwIfAborted()
  const config = script.adapterConfig as Input ?? {}, account = script.accountConfig as Input ?? {}
  const launch = await zenlessLaunch(config, account)
  if (configurationMode(config) === 'selected') {
    const values = gameValues(account)
    if (values.gamePath) await access(values.gamePath).catch(() => { throw new Error('账号设置的游戏路径不存在') })
    const apps = appSelection(account.apps)
    if (apps.length) {
      const known = new Set(groupApps(await appCatalog(launch.cwd)).map(app => app.appId))
      const missing = apps.filter(app => !known.has(app))
      if (missing.length) throw new Error(`一条龙任务 ${missing.join('、')} 不在当前安装的任务目录中`)
    }
  }
  await requireElevation(signal, check)
}

/** Instance writes of a run go through the host session, which puts the original values back when the run ends. */
function managedWriter(files: ManagedFiles): InstanceWriter {
  return async (path, _label, patch) => {
    const leaves = Object.entries(patch).map(([key, value]): [string[], unknown] => [[key], value])
    if (!leaves.length) return false
    await files.patch(path, leaves, { format: 'yaml', create: true })
    return true
  }
}

/**
 * Account fields to the chosen instance for this run only. Only values that really differ are written, and the
 * session restores them afterwards. Returns the changed files and the plaintext credentials to keep out of logs.
 */
export async function applyAccount(root: string, instance: number, account: Input, files: ManagedFiles) {
  const values = gameValues(account)
  const credentials = await accountCredentials(account)
  const changed = await writeInstance(root, instance, {
    account: accountPatch(values, { account: credentials.gameLogin, password: credentials.gamePassword }),
    ...(values.manageLaunch ? { launch: launchPatch(values) } : {}),
    apps: appSelection(account.apps),
  }, managedWriter(files))
  return { changed, secrets: [credentials.gameLogin, credentials.gamePassword].filter(Boolean) }
}

/** Masks credentials in a line OneDragon or MASC is about to log. Values too short to be a real login would garble every line. */
export function redactor(secrets: string[]) {
  const sorted = [...new Set(secrets)].filter(secret => secret.length >= 4).sort((a, b) => b.length - a.length)
  return (line: string) => sorted.reduce((text, secret) => text.split(secret).join('******'), line)
}

export async function zenlessApps(input: Input) {
  const { installRoot } = await zenlessProgram(input)
  return groupApps(await appCatalog(installRoot)).map(app => ({ value: app.appId, label: app.name }))
}

/** Best-effort: the launcher's own `-c` is the main path, this covers crashes and manual stops. */
function closeGame() {
  if (process.platform !== 'win32') return Promise.resolve()
  return new Promise<void>(resolve => execFile('taskkill', ['/F', '/IM', 'ZenlessZoneZero.exe'],
    { windowsHide: true, timeout: 8000 }, () => resolve()))
}

async function runZenless(script: Script, options: Parameters<AdapterSpec['run']>[1]) {
  const config = script.adapterConfig as Input ?? {}, account = script.accountConfig as Input ?? {}
  const launch = await zenlessLaunch(config, account)
  const instance = configurationMode(config) === 'native' ? undefined : instanceIndex(account.instance ?? config.instance ?? 1)
  let redact = (line: string) => line
  if (instance !== undefined) {
    if (!options.files) throw new Error('宿主未提供托管文件会话，无法在运行期间写入一条龙实例配置')
    const applied = await applyAccount(launch.cwd, instance, account, options.files)
    redact = redactor(applied.secrets)
    if (applied.changed.length) options.log(`已按账号配置临时更新一条龙实例 ${instance}（运行结束后还原）：${applied.changed.join('、')}`)
  }
  const catalog = await appCatalog(launch.cwd).catch(() => [])
  const names = new Map((await zenlessConfiguration(launch.cwd)).instances.map(item => [item.idx, typeof item.name === 'string' && item.name.trim() ? item.name.trim() : '实例']))
  const log = new ZenlessLog(new Set(catalog.map(app => app.name)), idx => `实例 ${idx} · ${names.get(idx) ?? '实例'}`, instance)
  const { logs, ...command } = launch
  try {
    await runObservedProcess({ ...script, ...command }, { ...options, log: line => options.log(redact(line)) }, logs, {
      consume(line, source) {
        if (source !== 'file') return
        for (const event of log.line(redact(line))) options.task?.(event)
      },
      get complete() { return Boolean(log.fatal) || log.success },
      get completionDelay() { return log.fatal ? 0 : 30_000 },
      finish(processError) {
        const verdict = log.verdict()
        options.result?.(log.result())
        if (verdict.ok) return
        // Only tasks a retry cannot change failed: the result says incomplete and the run is not retried.
        if (!verdict.retryUseful && !log.fatal) return
        if (processError && !log.fatal && !log.launched) throw processError
        throw new Error(verdict.message)
      },
    }, true)
  } finally {
    if (launch.args.includes('-c')) await closeGame()
  }
}

const credentialsSection = '登录凭证'
const clientSection = '游戏客户端'
const launchSection = '启动参数'
const gameSections: Record<string, string> = {
  gameRegion: credentialsSection, bilibiliAccountName: credentialsSection,
  gamePath: clientSection, gameLanguage: clientSection, useCustomWinTitle: clientSection, customWinTitle: clientSection,
}
const accountGameFields = (): Field[] => gameFields().map(field => ({ ...field, section: gameSections[field.key] ?? launchSection }))

const accountSections: FormSection[] = [
  { title: '专项配置', description: '本账号使用的一条龙实例和任务，留空时沿用托管设置。' },
  { title: credentialsSection, description: '运行期间写入所选实例的区服和登录信息，运行结束后还原。账号和密码加密保存，不会回显。' },
  { title: clientSection, description: '运行期间写入所选实例的游戏路径、语言和窗口标题，留空沿用实例中的值。' },
  { title: launchSection, description: '由 MAS 覆盖实例中的游戏启动参数。', collapsed: true },
]

function zenlessAccountTags(config: Input, account: Input) {
  if (configurationMode(config) === 'native') return [{ text: '一条龙原生直控', tone: 'primary' as const }]
  const instance = instanceIndex(account.instance ?? config.instance ?? 1)
  const action = afterDone(config, account)
  const apps = appSelection(account.apps).length
  return [{ text: `实例：${instance}`, tone: 'primary' as const },
    { text: `结束后：${afterDoneOptions.find(option => option.value === action)!.label}`, tone: 'info' as const },
    ...(apps ? [{ text: `任务：${apps} 项`, tone: 'info' as const }] : []),
    ...(hasCredentials(account) ? [{ text: '已保存登录', tone: 'success' as const }] : [])]
}

export const zenless: AdapterSpec & { accountTags: typeof zenlessAccountTags } = {
  id: 'zenless', title: '绝区零 · 原生一条龙', group: '游戏专项', supports: windowsOnly,
  isolation: { mode: 'managed', idle: zenlessIdle },
  exceptions: [
    { kind: 'isolation.plaintext', summary: '运行期间一条龙实例配置中含明文账号和密码',
      reason: '绝区零一条龙的登录功能只能读取明文账号密码',
      scope: ['config/<NN>/game_account.yml#account', 'config/<NN>/game_account.yml#password'] },
    { kind: 'credential.handoff', summary: '运行时解密账号保存的登录账号和密码，交给绝区零一条龙用于切换账号',
      reason: '绝区零一条龙没有接收凭据的参数或接口，只能从实例配置读取明文账号密码；运行结束后由 MASC 还原，运行日志中会隐去',
      scope: ['gameLogin', 'gamePassword'] },
  ],
  description: '使用 OneDragon 启动器运行指定实例，并按配置处理运行后的游戏窗口。',
  scriptFields: [
    executableField('OneDragon 启动器（集成或原始）'),
    { key: 'configurationMode', label: '一条龙配置来源', kind: 'select', default: 'selected', options: [
      { value: 'selected', label: '按托管及账号选择实例' }, { value: 'native', label: '一条龙原生直控' },
    ] },
    { ...profileOption('instance', '默认一条龙实例', 'zenless.instances', 'command'), default: 1,
      visibleWhen: { key: 'configurationMode', equals: 'selected' } },
    { key: 'afterDone', label: '结束后操作', kind: 'select', default: 'close-game', options: afterDoneOptions,
      visibleWhen: { key: 'configurationMode', equals: 'selected' } },
  ],
  accountFields: [
    profileOption('instance', '一条龙实例覆盖（可选）', 'zenless.instances', 'scriptId'),
    { key: 'afterDone', label: '结束后操作覆盖（可选）', kind: 'select', options: afterDoneOptions, hint: '留空时沿用托管设置。' },
    { key: 'apps', kind: 'multiselect', label: '一条龙任务（按顺序，可选）', source: 'zenless.apps', sourceBy: 'scriptId',
      hint: '按列表顺序启用所选任务并停用其余任务；留空不改动实例。仅「按托管及账号选择实例」模式。' },
    ...accountGameFields(),
    ...([
      { key: 'gameLogin', label: '登录账号', kind: 'password', hint: '留空保持不变。运行期间写入所选实例的 game_account.yml，结束后还原。' },
      { key: 'gamePassword', label: '登录密码', kind: 'password', hint: '留空保持不变。' },
      { key: 'clearCredentials', label: '清除已保存的登录账号和密码', kind: 'boolean', default: false },
    ] satisfies Field[]).map(field => ({ ...field, section: credentialsSection })),
  ],
  accountSections,
  runDefaults: { attempts: 3, idleMinutes: 40 },
  fromLegacy: zenlessFromLegacy,
  prepare: prepareZenless,
  prepareAccount: async (_script, input, previous) => prepareZenlessAccount(input, previous),
  accountTags: zenlessAccountTags,
  detailComponents: zenlessConfigurationComponents,
  validateRun: validateZenlessRun,
  async run(script, options) {
    await requireElevation(options.signal)
    await runZenless(script, options)
  },
}
