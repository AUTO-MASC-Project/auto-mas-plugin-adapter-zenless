import { execFile } from 'node:child_process'
import { join } from 'node:path'
import type { InstallationSnapshot } from '@auto-mas/plugin-sdk/server/environment'
import type { AdapterSpec, ManagedFiles, RunCredentials, TargetClose } from '@auto-mas/plugin-sdk/server/adapters'
import type { Script } from '@auto-mas/plugin-sdk/server/execution'
import type { OptionSourceSpec } from '@auto-mas/plugin-sdk/server/option-sources'
import { NonRetryableError, type RunTarget } from '@auto-mas/plugin-sdk/server/run-lifecycle'
import type { Field, FormSection, Input } from '@auto-mas/plugin-sdk/server/ui'
import { closeRunningPrograms, optionalText, runObservedProcess, windowsOnly } from '@auto-mas/plugin-sdk/server/native-program'
import { profileOption } from '@auto-mas/plugin-sdk/server/profile-options'
import { errorText, runLogger, type RunLogger } from '@auto-mas/plugin-sdk/server/logging'
import { accountCredentials, hasCredentials, prepareZenlessAccount } from './zenless-account.ts'
import { appCatalog, groupApps } from './zenless-catalog.ts'
import {
  oneDragonPrograms, registryFile, zenlessConfiguration, zenlessConfigurationComponents, zenlessIdle, zenlessNativeInstances,
} from './zenless-configuration.ts'
import { zenlessKind, zenlessProgram } from './zenless-program.ts'
import { accountPatch, appSelection, gameFields, gameValues, isGameExecutable, withGameArguments, writeInstance, zenlessClock, type InstanceWriter } from './zenless-instance.ts'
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

/** The account's own end action, or undefined when it keeps the default (the script setting, or OneDragon's in native mode). */
function accountAfterDone(account: Input) {
  return optionalText(account, 'afterDone') ? afterDone({}, account) : undefined
}

function instanceIndex(value: unknown) {
  const instance = typeof value === 'string' && /^\d+$/u.test(value) ? Number(value) : value
  if (typeof instance !== 'number' || !Number.isSafeInteger(instance) || instance < 1) throw new Error('一条龙实例编号必须是正整数')
  return instance
}

/** Instances a run may select, with numeric values; none in native mode, where OneDragon picks them itself. */
const zenlessInstances: OptionSourceSpec = {
  cache: {
    key: async ({ config, installation }) => configurationMode(config) === 'native' ? 'native' : (await zenlessProgram(installation)).installRoot,
    watch: async ({ config, installation }) => configurationMode(config) === 'native' ? [] : [registryFile((await zenlessProgram(installation)).installRoot)],
  },
  async resolve({ config, installation }) {
    if (configurationMode(config) === 'native') return []
    const { instances, onlyActive } = await zenlessConfiguration((await zenlessProgram(installation)).installRoot)
    return instances.filter(item => (!onlyActive || item.active === true) && instances.filter(candidate => candidate.idx === item.idx).length === 1)
      .map(item => ({ value: item.idx, label: `${item.idx} · ${typeof item.name === 'string' && item.name.trim() ? item.name : '实例'}` }))
  },
}

/**
 * The instances OneDragon runs in native mode: the current one with 「仅运行当前」, otherwise every instance taking part.
 * Account values are laid over each of them for the run.
 */
async function nativeParticipants(root: string) {
  const { instances, onlyActive } = await zenlessConfiguration(root)
  return (onlyActive ? instances.filter(item => item.active === true) : instances.filter(item => item.active_in_od === true)).map(item => item.idx)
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

async function prepareZenless(input: Input, _previous: unknown, context?: { installation?: InstallationSnapshot }) {
  const { installRoot } = await zenlessProgram(context?.installation)
  const mode = configurationMode(input)
  if (mode === 'native') return { configurationMode: mode }
  const instance = instanceIndex(input.instance ?? 1)
  await checkInstance(installRoot, instance).catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  return { configurationMode: mode, instance, afterDone: afterDone(input) }
}

export async function zenlessLaunch(config: Input, account: Input, installation: Pick<InstallationSnapshot, 'path'> | undefined) {
  const { command, installRoot: cwd } = await zenlessProgram(installation)
  let args: string[]
  if (configurationMode(config) === 'native') {
    const { instances, onlyActive, nativeAfterDone } = await zenlessConfiguration(cwd)
    const active = instances.filter(instance => instance.active === true)
    if (active.length !== 1) throw new Error('请在绝区零一条龙中设置一个当前实例')
    if (!onlyActive && !instances.some(instance => instance.active_in_od === true)) throw new Error('请至少选择一个参与一条龙的实例')
    // A filled account end action overrides OneDragon's own setting, like every other account field.
    const action = accountAfterDone(account)
    if (!action && nativeAfterDone === '关机') throw new Error('MASuzuran 调度不执行关机。请先在一条龙配置中修改结束后操作，或在账号中填写结束后操作')
    args = ['-o', ...((action ? action === 'close-game' : nativeAfterDone === '关闭游戏') ? ['-c'] : [])]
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
  if (!await check(signal)) throw new Error('绝区零一条龙启动器需要管理员权限。请用管理员终端启动 MASuzuran 后端，以便调度等待游戏任务完成。')
}

export async function validateZenlessRun(script: Script, signal?: AbortSignal, check?: CheckElevation) {
  signal?.throwIfAborted()
  const config = script.adapterConfig as Input ?? {}, account = script.accountConfig as Input ?? {}
  const launch = await zenlessLaunch(config, account, script.installation)
  const plan = script.target
  gameValues(account)
  if (configurationMode(config) === 'native' && hasCredentials(account) && (await nativeParticipants(launch.cwd)).length > 1) {
    throw new Error(multipleLogins)
  }
  // Checked here as well as at run time, so a profile OneDragon cannot use is rejected before the run starts.
  if (plan?.kind === 'pc' && plan.game) {
    const { game } = plan
    gamePath(game.name, game.launcher === 'starward'
      ? [game.windowExecutable, game.installPath && join(game.installPath, 'ZenlessZoneZero.exe')]
      : [game.command, game.windowExecutable])
  }
  const apps = appSelection(account.apps)
  if (apps.length) {
    const known = new Set(groupApps(await appCatalog(launch.cwd)).map(app => app.appId))
    const missing = apps.filter(app => !known.has(app))
    if (missing.length) throw new Error(`一条龙任务 ${missing.join('、')} 不在当前安装的任务目录中`)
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
 * The game path OneDragon launches, from the selected pc game profile. A launcher profile counts when its game process is
 * given as an absolute path.
 */
function targetGamePath(target: RunTarget | undefined) {
  if (target?.kind !== 'pc') return undefined
  return gamePath(target.game.name, [target.game.executable, target.game.windowExecutable])
}

const targetArguments = (target: RunTarget | undefined) => target?.kind === 'pc' ? target.game.args : []

function gamePath(name: string, candidates: (string | undefined)[]) {
  const path = candidates.find(value => value && /^(?:[a-z]:[\\/]|\\\\)/iu.test(value) && isGameExecutable(value))
  if (!path) throw new NonRetryableError(`游戏配置「${name}」没有指向游戏本体 ZenlessZoneZero.exe 的完整路径，绝区零一条龙无法用它启动游戏`)
  return path
}

const multipleLogins = '原生直控有多个实例参与一条龙，无法写入同一份登录凭证；请改用按实例选择或清空登录凭证'

/**
 * Account fields and the selected game to one instance for this run only: filled values override the instance, empty ones keep
 * it. Only values that really differ are written, and the session restores them afterwards. Returns the changed files; the host
 * masks the revealed credentials in logs.
 */
export async function applyAccount(root: string, instance: number, account: Input, files: ManagedFiles, credentials: RunCredentials | undefined, target?: RunTarget) {
  const { values } = withGameArguments(gameValues(account), targetArguments(target))
  const login = await accountCredentials(account, credentials)
  const gamePath = targetGamePath(target)
  return writeInstance(root, instance, {
    account: { ...accountPatch(values, { account: login.gameLogin, password: login.gamePassword }),
      ...(gamePath ? { game_path: gamePath, platform: 'PC' } : {}) },
    launch: values,
    apps: appSelection(account.apps),
  }, managedWriter(files))
}

/**
 * One-dragon tasks, parsed from the constant declarations under `src/zzz_od/application` and store plugins. Edits inside
 * nested files do not change the watched folders, so the list is also reread every 10 minutes.
 */
const zenlessApps: OptionSourceSpec = {
  localFormat: true,
  cache: {
    key: async ({ installation }) => (await zenlessProgram(installation)).installRoot,
    watch: async ({ installation }) => {
      const { installRoot } = await zenlessProgram(installation)
      return [join(installRoot, 'src', 'zzz_od', 'application'), join(installRoot, 'plugins')]
    },
    ttl: 10 * 60_000,
  },
  async resolve({ installation }) {
    return groupApps(await appCatalog((await zenlessProgram(installation)).installRoot)).map(app => ({ value: app.appId, label: app.name }))
  },
}

async function runZenless(script: Script, options: Parameters<AdapterSpec['run']>[1]) {
  const config = script.adapterConfig as Input ?? {}, account = script.accountConfig as Input ?? {}
  const launch = await zenlessLaunch(config, account, script.installation)
  const native = configurationMode(config) === 'native'
  const instance = native ? undefined : instanceIndex(account.instance ?? config.instance ?? 1)
  // Native mode lays the account over every instance OneDragon runs; one login cannot go into several of them.
  const targets = instance === undefined ? await nativeParticipants(launch.cwd) : [instance]
  if (targets.length > 1 && hasCredentials(account)) throw new NonRetryableError(multipleLogins)
  if (!options.files) throw new Error('宿主未提供托管文件会话，无法在运行期间写入一条龙实例配置')
  const logger = runLogger(options)
  await closeRunningPrograms(oneDragonPrograms(launch.cwd), { signal: options.signal, logger, executionTarget: script.executionTarget })
  const { note } = withGameArguments(gameValues(account), targetArguments(options.target))
  if (note) logger.warn(note)
  for (const idx of targets) {
    const changed = await applyAccount(launch.cwd, idx, account, options.files, options.credentials, options.target)
    if (changed.length) logger.info(`已按账号配置临时更新一条龙实例 ${idx}（运行结束后还原）：${changed.join('、')}`)
  }
  const catalog = await appCatalog(launch.cwd).catch(error => {
    logger.warn(`读取一条龙任务列表失败，任务名称可能显示不全：${errorText(error)}`)
    return []
  })
  const names = new Map((await zenlessConfiguration(launch.cwd)).instances.map(item => [item.idx, typeof item.name === 'string' && item.name.trim() ? item.name.trim() : '实例']))
  const log = new ZenlessLog(new Set(catalog.map(app => app.name)), idx => `实例 ${idx} · ${names.get(idx) ?? '实例'}`, instance)
  const { logs, ...command } = launch
  try {
    await runObservedProcess({ ...script, ...command }, options, logs, {
      consume(line, source) {
        if (source !== 'file') return
        for (const event of log.line(line)) options.task?.(event)
      },
      get complete() { return log.success },
      get failed() { return Boolean(log.fatal) },
      finish(processError) {
        const verdict = log.verdict()
        options.result?.(log.result())
        if (verdict.ok) return
        // Only tasks a retry cannot change failed: the result says incomplete and the run is not retried.
        if (!verdict.retryUseful && !log.fatal) return
        if (processError && !log.fatal && !log.launched) throw processError
        throw new Error(verdict.message)
      },
    }, { closeOnCompletion: 30_000 })
  } finally {
    // Without a selected game profile the host closes nothing (docs/contracts/targets.md §2.10). OneDragon's own `-c` is the main
    // path; this covers crashes and manual stops, as before.
    if (launch.args.includes('-c') && options.target?.kind !== 'pc') await closeGame(script.executionTarget === 'desktop-session', logger)
  }
}

/** Windows only. Closes the game in the run's own session only: the main desktop and the desktop session may each run one. */
async function closeGame(desktop: boolean, logger: RunLogger) {
  const unsupported = windowsOnly()
  if (unsupported) throw new Error(unsupported)
  const command = [
    'if ($env:MAS_DESKTOP) {',
    "  Add-Type -Namespace Mas -Name Session -MemberDefinition '[DllImport(\"wtsapi32.dll\")] public static extern bool WTSGetChildSessionId(out uint id);'",
    '  $session = [uint32]::MaxValue',
    '  if (![Mas.Session]::WTSGetChildSessionId([ref]$session)) { $session = [uint32]::MaxValue }',
    '} else { $session = (Get-Process -Id $PID).SessionId }',
    'Get-Process -Name ZenlessZoneZero -ErrorAction SilentlyContinue | Where-Object { $_.SessionId -eq $session } | Stop-Process -Force',
  ].join('\n')
  return new Promise<void>(resolve => execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command],
    { env: { ...process.env, MAS_DESKTOP: desktop ? '1' : '' }, windowsHide: true, timeout: 15_000 }, error => {
      if (error) logger.warn('关闭绝区零失败，游戏可能还在运行')
      resolve()
    }))
}

/**
 * The host closes the selected game when OneDragon is told to close it (`-c`), which also covers crashes and manual stops.
 * Native mode leaves closing to OneDragon's own setting unless the account sets an end action.
 */
function zenlessClose(script: Readonly<Script>): TargetClose {
  const config = script.adapterConfig as Input ?? {}, account = script.accountConfig as Input ?? {}
  const action = configurationMode(config) === 'native' ? accountAfterDone(account) : afterDone(config, account)
  return action === 'close-game' ? 'always' : 'never'
}

const credentialsSection = '登录凭证'
const clientSection = '游戏客户端'
const launchSection = '启动参数'
const gameSections: Record<string, string> = {
  gameRegion: credentialsSection, bilibiliAccountName: credentialsSection,
  gameLanguage: clientSection, useCustomWinTitle: clientSection, customWinTitle: clientSection,
}
const accountGameFields = (): Field[] => gameFields().map(field => ({ ...field, section: gameSections[field.key] ?? launchSection,
  ...field.key === 'gameRegion' && { hint: '换日时间按这里选择的区服计算，均为当地 04:00；留空按国服。' },
  ...field.key === 'launchArgumentAdvance' && { level: 4 as const } }))

const overrideNote = '填写的项在运行期间写入实例，留空沿用实例，结束后还原。'

const accountSections: FormSection[] = [
  { title: '专项配置', description: '本账号使用的一条龙实例和任务，留空时沿用托管设置。' },
  { title: credentialsSection, level: 2, description: `${overrideNote}原生直控时写入参与本次一条龙的实例。账号和密码加密保存，不会回显。` },
  { title: clientSection, level: 3, description: `${overrideNote}游戏路径取自所选的启动目标。` },
  { title: launchSection, level: 3, description: overrideNote, collapsed: true },
]

function zenlessAccountTags(config: Input, account: Input) {
  const native = configurationMode(config) === 'native'
  const action = native ? accountAfterDone(account) : afterDone(config, account)
  const apps = appSelection(account.apps).length
  return [{ text: native ? '一条龙原生直控' : `实例：${instanceIndex(account.instance ?? config.instance ?? 1)}`, tone: 'primary' as const },
    ...(action ? [{ text: `结束后：${afterDoneOptions.find(option => option.value === action)!.label}`, tone: 'info' as const }] : []),
    ...(apps ? [{ text: `任务：${apps} 项`, tone: 'info' as const }] : []),
    ...(hasCredentials(account) ? [{ text: '已保存登录', tone: 'success' as const }] : [])]
}

export const zenless: AdapterSpec & { accountTags: typeof zenlessAccountTags } = {
  id: 'zenless', title: '绝区零 · 原生一条龙', group: '游戏专项', supports: windowsOnly,
  installation: { kinds: [zenlessKind], required: true },
  isolation: { mode: 'managed', idle: zenlessIdle },
  exceptions: [
    { kind: 'isolation.plaintext', summary: '运行期间一条龙实例配置中含明文账号和密码',
      reason: '绝区零一条龙的登录功能只能读取明文账号密码',
      scope: ['config/<NN>/game_account.yml#account', 'config/<NN>/game_account.yml#password'] },
    { kind: 'target.self-launch', summary: '游戏由绝区零一条龙启动，MASuzuran 把游戏配置中的路径和启动参数交给它',
      reason: '一条龙要自己启动游戏并完成登录与切换账号，宿主无法代替', scope: ['pc'] },
    { kind: 'credential.handoff', summary: '运行时解密账号保存的登录账号和密码，交给绝区零一条龙用于切换账号',
      reason: '绝区零一条龙没有接收凭据的参数或接口，只能从实例配置读取明文账号密码；运行结束后由 MASuzuran 还原，运行日志中会隐去',
      scope: ['gameLogin', 'gamePassword'] },
    { kind: 'option.local-format', summary: '一条龙任务列表解析一条龙 Python 源码中的常量声明',
      reason: '任务目录解析一条龙源码中的常量声明', scope: ['zenless.apps'] },
    { kind: 'isolation.partial-override', summary: '原生直控有多个实例参与一条龙时，不能使用账号的登录账号和密码',
      reason: '一条龙每个实例各自读取自己的登录凭证，一份账号凭证不能同时写进多个实例，因此运行前报错',
      scope: ['native:gameLogin', 'native:gamePassword'] },
  ],
  optionSources: {
    'zenless.instances': zenlessInstances,
    'zenless.native.instances': zenlessNativeInstances,
    'zenless.apps': zenlessApps,
  },
  targets: { supports: [{ kind: 'pc', launch: 'script' }, { kind: 'other' }], games: ['zenless'], desktopSession: true, close: zenlessClose },
  gameClock: zenlessClock,
  description: '使用 OneDragon 启动器运行指定实例，并按配置处理运行后的游戏窗口。',
  scriptFields: [
    { key: 'configurationMode', label: '一条龙配置来源', kind: 'select', default: 'selected', options: [
      { value: 'selected', label: '按托管及账号选择实例' }, { value: 'native', label: '一条龙原生直控' },
    ] },
    { ...profileOption('instance', '默认一条龙实例', 'zenless.instances', 'installationId'), default: 1, sourceInputs: ['configurationMode'],
      visibleWhen: { key: 'configurationMode', equals: 'selected' } },
    { key: 'afterDone', label: '结束后操作', kind: 'select', default: 'close-game', options: afterDoneOptions,
      visibleWhen: { key: 'configurationMode', equals: 'selected' } },
  ],
  accountFields: [
    { ...profileOption('instance', '一条龙实例覆盖（可选）', 'zenless.instances', 'scriptId'), level: 3, plannable: true },
    { key: 'afterDone', label: '结束后操作覆盖（可选）', level: 3, kind: 'select', options: afterDoneOptions,
      hint: '留空时沿用托管设置；原生直控时沿用一条龙自己的结束后操作。', plannable: true },
    { key: 'apps', kind: 'multiselect', label: '一条龙任务（按顺序，可选）', level: 2, source: 'zenless.apps', sourceBy: 'scriptId', plannable: true,
      hint: '按列表顺序启用所选任务并停用其余任务；留空不改动实例。' },
    ...accountGameFields(),
    ...([
      { key: 'gameLogin', label: '登录账号', kind: 'password',
        hint: '留空沿用实例。运行期间写入实例的 game_account.yml，结束后还原。原生直控有多个实例参与一条龙时不能填写。' },
      { key: 'gamePassword', label: '登录密码', kind: 'password', hint: '留空沿用实例。' },
    ] satisfies Field[]).map(field => ({ ...field, section: credentialsSection })),
  ],
  accountSections,
  runDefaults: { attempts: 3, idleMinutes: 40 },
  fromLegacy: zenlessFromLegacy,
  prepare: prepareZenless,
  prepareAccount: async (_script, input) => prepareZenlessAccount(input),
  accountTags: zenlessAccountTags,
  detailComponents: zenlessConfigurationComponents,
  validateRun: validateZenlessRun,
  async run(script, options) {
    await requireElevation(options.signal)
    await runZenless(script, options)
  },
}
