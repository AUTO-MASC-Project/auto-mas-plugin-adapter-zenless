import { execFile } from 'node:child_process'
import { join } from 'node:path'
import type { AdapterSpec } from '@auto-mas/plugin-sdk/server/adapters'
import type { Script } from '@auto-mas/plugin-sdk/server/execution'
import type { Input } from '@auto-mas/plugin-sdk/server/ui'
import { executableField, nativeAdapter, optionalText, windowsOnly } from '../../shared/game-plugins/native.ts'
import { profileOption } from '../../shared/game-plugins/profile-options.ts'
import { zenlessConfiguration, zenlessConfigurationComponents, zenlessProgram } from './zenless-configuration.ts'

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
  return { command, cwd, args, logs: {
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
  if (configurationMode(config) === 'native') return [{ text: '一条龙原生直控', tone: 'primary' as const }]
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
  ],
  prepare: prepareZenless,
  accountTags: zenlessAccountTags,
  detailComponents: zenlessConfigurationComponents,
  validateRun: validateZenlessRun,
  async run(script, options) {
    await requireElevation(options.signal)
    await runZenless(script, options)
  },
}
