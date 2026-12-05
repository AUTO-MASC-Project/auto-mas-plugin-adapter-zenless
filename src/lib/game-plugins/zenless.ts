import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parse } from 'yaml'
import type { AdapterSpec } from '@auto-mas/plugin-sdk/server/adapters'
import type { Script } from '@auto-mas/plugin-sdk/server/execution'
import type { Input } from '@auto-mas/plugin-sdk/server/ui'
import { executableField, existingPath, nativeAdapter, optionalText, prepareExecutable, windowsOnly } from '../../shared/game-plugins/native.ts'
import { profileOption } from '../../shared/game-plugins/profile-options.ts'

const zenlessProgram = (input: Input) => prepareExecutable(input, 'OneDragon 启动器', ['onedragon-runtimelauncher.exe', 'onedragon-launcher.exe'])
const afterDoneOptions = [{ value: 'none', label: '保留游戏' }, { value: 'close-game', label: '关闭游戏' }]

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

async function zenlessConfiguration(directory: string) {
  const path = await existingPath(join(directory, 'config', 'one_dragon.yml'), '绝区零一条龙账号配置')
  let data: { instance_list?: unknown; instance_run?: unknown }
  try {
    const value: unknown = parse(await readFile(path, 'utf8'), { maxAliasCount: 25 })
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error()
    data = value
  } catch { throw new Error('绝区零一条龙账号配置无法读取或格式无效') }
  if (!Array.isArray(data.instance_list)) throw new Error('绝区零一条龙账号配置缺少实例列表')
  const instances = data.instance_list.filter((item): item is { idx: number; active?: unknown; name?: unknown } =>
    !!item && typeof item === 'object' && Number.isSafeInteger(item.idx) && item.idx >= 1)
  return { instances, onlyActive: 'instance_run' in data && data.instance_run !== '全部实例' }
}

export async function zenlessInstances(input: Input) {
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

async function prepareZenless(input: Input, override?: unknown) {
  const paths = await zenlessProgram(input)
  const instance = instanceIndex(override ?? input.instance ?? 1)
  await checkInstance(paths.installRoot, instance)
  return { ...paths, instance, afterDone: afterDone(input) }
}

export async function zenlessLaunch(config: Input, account: Input) {
  const { command, installRoot: cwd, instance } = await prepareZenless(config, account.instance)
  const close = afterDone(config, account) === 'close-game'
  return { command, cwd, args: ['-o', ...(close ? ['-c'] : []), '-i', String(instance)], logs: {
    directory: join(cwd, '.log'), filenames: /^log\.txt(?:\.\d{4}-\d{2}-\d{2})?$/u,
    success: /\[\s*一条龙\s*\]\s*执行成功\s+返回状态\s+全部结束\s*$/u,
    failure: /\[\s*一条龙\s*\]\s*执行失败\s+返回状态/u,
  } }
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
  await zenlessLaunch(script.adapterConfig as Input ?? {}, script.accountConfig as Input ?? {})
  await requireElevation(signal, check)
}

const runZenless = nativeAdapter(zenlessLaunch)

function zenlessAccountTags(config: Input, account: Input) {
  const instance = instanceIndex(account.instance ?? config.instance ?? 1)
  const action = afterDone(config, account)
  return [{ text: `实例：${instance}`, tone: 'primary' as const },
    { text: `结束后：${afterDoneOptions.find(option => option.value === action)!.label}`, tone: 'info' as const }]
}

export const zenless: AdapterSpec & { accountTags: typeof zenlessAccountTags } = {
  id: 'zenless', title: '绝区零 · 原生一条龙', group: '游戏专项', supports: windowsOnly,
  description: '使用 OneDragon 启动器运行指定实例，并按配置处理运行后的游戏窗口。',
  scriptFields: [
    executableField('OneDragon 启动器（集成或原始）'),
    { ...profileOption('instance', '默认一条龙实例', 'zenless.instances', 'command', true), default: 1 },
    { key: 'afterDone', label: '结束后操作', kind: 'select', default: 'close-game', required: true, options: afterDoneOptions },
  ],
  accountFields: [
    profileOption('instance', '一条龙实例覆盖（可选）', 'zenless.instances', 'scriptId'),
    { key: 'afterDone', label: '结束后操作覆盖（可选）', kind: 'select', options: afterDoneOptions, hint: '留空时沿用托管设置。' },
  ],
  prepare: prepareZenless,
  accountTags: zenlessAccountTags,
  validateRun: validateZenlessRun,
  async run(script, options) {
    await requireElevation(options.signal)
    await runZenless(script, options)
  },
}
