import { join } from 'node:path'
import type { FieldCondition } from '@auto-mas/plugin-sdk/server/fields'
import { serverClock, type GameClock } from '@auto-mas/plugin-sdk/server/game-clock'
import type { Field, Input } from '@auto-mas/plugin-sdk/server/ui'
import { optionalText } from '@auto-mas/plugin-sdk/server/native-program'
import { appCatalog, orderedGroup, readAppGroup } from './zenless-catalog.ts'
import { instanceDir, readYaml } from './zenless-yaml.ts'

/** Same labels and values as the upstream `ZZZOD_GAME_REGION_LABELS`. */
export const regions = [
  { value: 'cn', label: '国服' }, { value: 'cn_b', label: 'B服' }, { value: 'us', label: '美服' },
  { value: 'eu', label: '欧服' }, { value: 'asia', label: '亚服' }, { value: 'twhkmo', label: '港澳台服' },
]
/** Server time of each region; every server changes the game day at 04:00. */
const regionClocks: Record<string, GameClock> = {
  cn: serverClock('国服', 8, 4), cn_b: serverClock('B服', 8, 4), us: serverClock('美服', -5, 4),
  eu: serverClock('欧服', 1, 4), asia: serverClock('亚服', 8, 4), twhkmo: serverClock('港澳台服', 8, 4),
}
/** The account's region decides its game day. Left empty it follows the CN server; the instance's own region is not read. */
export const zenlessClock = ({ account }: Readonly<{ account: Input }>) => regionClocks[String(account.gameRegion)] ?? regionClocks.cn
export const languages = [{ value: 'cn', label: '中文' }, { value: 'en', label: '英文' }]
export const screenSizes = ['1920x1080', '2560x1440', '3840x2160'].map(value => ({ value, label: value }))
export const fullScreenModes = [{ value: '0', label: '窗口' }, { value: '1', label: '全屏' }]
export const monitors = ['1', '2', '3', '4'].map(value => ({ value, label: `显示器 ${value}` }))

/** `game_account.yml` defaults: OneDragon only persists values that differ from these. */
export const defaultGameAccount: Record<string, string | boolean> = {
  platform: 'PC', game_region: 'cn', game_path: '', game_language: 'cn', account: '', password: '',
  bilibili_account_name: '', use_custom_win_title: false, custom_win_title: '',
}

/** `game.yml` launch argument defaults (upstream `BasicGameConfig`). Full screen and monitor are stored as strings. */
export const defaultLaunchArgs: Record<string, string | boolean> = {
  launch_argument: false, screen_size: '1920x1080', full_screen: '0', popup_window: false, monitor: '1', launch_argument_advance: '',
}

const dx12 = '-use-d3d12'

export function splitDx12(advance: unknown): [boolean, string] {
  const tokens = String(advance ?? '').split(/\s+/u).filter(Boolean)
  return [tokens.includes(dx12), tokens.filter(token => token !== dx12).join(' ')]
}

export function mergeDx12(advance: unknown, enabled: boolean) {
  const rest = splitDx12(advance)[1]
  return enabled ? `${rest} ${dx12}`.trim() : rest
}

function oneOf(value: unknown, options: { value: string }[], label: string) {
  if (value === undefined || value === null || value === '') return ''
  if (typeof value !== 'string' || !options.some(option => option.value === value)) throw new Error(`${label}无效`)
  return value
}

function line(input: Input, key: string, label: string, max = 260) {
  const value = optionalText(input, key)
  if (value.length > max) throw new Error(`${label}不能超过 ${max} 个字符`)
  return value
}

/** Whether a path names the game itself, which is what the instance's `game_path` must point at. */
export const isGameExecutable = (value: string) => /(?:^|[\\/])ZenlessZoneZero\.exe$/iu.test(value)

/** An override switch: `true` or `false` sets the instance value, anything else keeps it. */
const toggle = (value: unknown) => typeof value === 'boolean' ? value : undefined

/**
 * Game and launch values that are saved on an account or applied to an instance, after validation. Empty values and unset
 * switches keep the instance's own value (docs/contracts/isolation.md §7).
 */
export function gameValues(input: Input) {
  return {
    gameRegion: oneOf(input.gameRegion, regions, '游戏区服'),
    gameLanguage: oneOf(input.gameLanguage, languages, '游戏语言'),
    bilibiliAccountName: line(input, 'bilibiliAccountName', 'B服账号名', 100),
    useCustomWinTitle: toggle(input.useCustomWinTitle),
    customWinTitle: line(input, 'customWinTitle', '自定义窗口标题', 100),
    launchArgument: toggle(input.launchArgument),
    screenSize: oneOf(input.screenSize, screenSizes, '窗口尺寸'),
    fullScreen: oneOf(input.fullScreen, fullScreenModes, '全屏'),
    popupWindow: toggle(input.popupWindow),
    monitor: oneOf(input.monitor, monitors, '显示器'),
    dx12: toggle(input.dx12),
    launchArgumentAdvance: line(input, 'launchArgumentAdvance', '高级启动参数', 500),
  }
}

/**
 * MASuzuran account values to a `game_account.yml` patch, like the upstream `user_field_patch`: only the keys that are filled in are
 * written, everything else keeps the instance value.
 */
export function accountPatch(values: ReturnType<typeof gameValues>, credentials: { account?: string; password?: string } = {}) {
  const patch: Record<string, unknown> = {}
  for (const [key, value] of [['game_region', values.gameRegion], ['game_language', values.gameLanguage],
    ['account', credentials.account ?? ''], ['password', credentials.password ?? ''],
    ['bilibili_account_name', values.bilibiliAccountName]] as const) if (value) patch[key] = value
  if (values.gameRegion) patch.platform = 'PC'
  if (values.useCustomWinTitle !== undefined) patch.use_custom_win_title = values.useCustomWinTitle
  // An inherited switch keeps the instance's choice, so the title still overrides its own key; only 关闭 makes it meaningless.
  if (values.useCustomWinTitle !== false && values.customWinTitle) patch.custom_win_title = values.customWinTitle
  return patch
}

/**
 * The game profile's arguments as launch values. What the account fills in wins. OneDragon only passes them with its own launch
 * arguments switched on, and puts them on a `cmd /c` line, so characters cmd acts on are refused.
 */
export function withGameArguments(values: ReturnType<typeof gameValues>, args: readonly string[]): { values: ReturnType<typeof gameValues>; note?: string } {
  if (!args.length) return { values }
  if (values.launchArgument === false || values.launchArgumentAdvance) return { values, note: '账号已设置启动参数，游戏配置中的参数未使用' }
  if (args.some(arg => /[&|<>^%"\u0000-\u001f]/u.test(arg))) return { values, note: '游戏配置中的参数含有一条龙无法传递的字符，未使用' }
  const [enabled, rest] = splitDx12(args.map(arg => /\s/u.test(arg) ? `"${arg}"` : arg).join(' '))
  return { values: { ...values, launchArgument: true, launchArgumentAdvance: rest, dx12: values.dx12 ?? (enabled || undefined) },
    note: '已把游戏配置中的启动参数交给一条龙，并在本次运行中启用一条龙的启动参数' }
}

/**
 * The filled launch values to a `game.yml` patch over the instance's current `game` values. DX12 and the advanced arguments
 * share `launch_argument_advance`, so the one left empty keeps its part of the instance value.
 */
export function launchPatch(values: ReturnType<typeof gameValues>, game: Input) {
  const patch: Record<string, unknown> = {}
  for (const [key, value] of [['launch_argument', values.launchArgument], ['screen_size', values.screenSize],
    ['full_screen', values.fullScreen], ['popup_window', values.popupWindow], ['monitor', values.monitor]] as const) {
    if (value !== undefined && value !== '') patch[key] = value
  }
  if (values.dx12 !== undefined || values.launchArgumentAdvance) {
    const [instanceDx12, instanceRest] = splitDx12(game.launch_argument_advance)
    patch.launch_argument_advance = mergeDx12(values.launchArgumentAdvance || instanceRest, values.dx12 ?? instanceDx12)
  }
  return patch
}

/**
 * Keeps only the keys whose value really changes, like the upstream native editor: a missing key that would be set to its default
 * stays missing so the file remains as OneDragon wrote it.
 */
export function changedOnly(existing: Input, patch: Record<string, unknown>, defaults: Record<string, unknown>) {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(patch)) {
    const old = existing[key]
    if (old === undefined || old === null) {
      if (value !== defaults[key]) out[key] = value
    } else if (typeof value === 'boolean' ? Boolean(old) !== value : String(old) !== String(value)) out[key] = value
  }
  return out
}

export async function readInstance(root: string, idx: number) {
  const directory = instanceDir(root, idx)
  const account = (await readYaml(join(directory, 'game_account.yml'), '实例账号配置')).data
  const game = (await readYaml(join(directory, 'game.yml'), '实例游戏配置')).data
  return { directory, account, game }
}

/** Sets top level keys of one instance YAML file, creating it when missing. Returns whether it wrote anything. */
export type InstanceWriter = (path: string, label: string, patch: Record<string, unknown>) => Promise<boolean>

/**
 * Writes account, launch and task values into an instance through `write`. `launch` takes the validated game values, which
 * are laid over the instance's current launch settings. Returns the files that changed.
 */
export async function writeInstance(root: string, idx: number, update: {
  account?: Record<string, unknown>; launch?: ReturnType<typeof gameValues>; apps?: string[]
}, write: InstanceWriter) {
  const { directory, account, game } = await readInstance(root, idx)
  const changed: string[] = []
  const accountPatchValues = update.account ? changedOnly(account, update.account, defaultGameAccount) : {}
  if (Object.keys(accountPatchValues).length && await write(join(directory, 'game_account.yml'), '实例账号配置', accountPatchValues)) changed.push('game_account.yml')
  const launchValues = update.launch ? changedOnly(game, launchPatch(update.launch, game), defaultLaunchArgs) : {}
  if (Object.keys(launchValues).length && await write(join(directory, 'game.yml'), '实例游戏配置', launchValues)) changed.push('game.yml')
  if (update.apps?.length) {
    const path = join(directory, 'one_dragon', '_group.yml')
    const group = orderedGroup(await readAppGroup(directory), await appCatalog(root), update.apps)
    const current = (await readYaml(path, '一条龙任务编排')).data.app_list
    if (JSON.stringify(current) !== JSON.stringify(group) && await write(path, '一条龙任务编排', { app_list: group })) changed.push('_group.yml')
  }
  return changed
}

export function appSelection(value: unknown): string[] {
  if (value === undefined || value === null || value === '') return []
  const list = typeof value === 'string' ? JSON.parse(value) : value
  if (!Array.isArray(list) || list.some(item => typeof item !== 'string' || !item.trim() || item.length > 100)) throw new Error('一条龙任务编排无效')
  return [...new Set(list as string[])]
}

/**
 * Account and instance form fields shared by the account page and the instance editor. Every field is an override: left empty it
 * keeps the instance's value. A caller's `visibleWhen` is combined with each field's own condition so both apply.
 */
export function gameFields(options: { visibleWhen?: FieldCondition; keep?: boolean } = {}): Field[] {
  const inherit = options.keep ? '不修改' : '沿用实例'
  const fields: Field[] = [
    { key: 'gameRegion', label: '游戏区服', kind: 'select', options: regions },
    { key: 'bilibiliAccountName', label: 'B服账号名', maxLength: 100, hint: '区服为 B服 时用于选择登录账号。' },
    { key: 'gameLanguage', label: '游戏语言', kind: 'select', options: languages },
    { key: 'useCustomWinTitle', label: '使用自定义窗口标题', kind: 'boolean' },
    { key: 'customWinTitle', label: '自定义窗口标题', maxLength: 100, visibleWhen: { not: { key: 'useCustomWinTitle', equals: false } },
      hint: '留空“使用自定义窗口标题”时只改实例已启用的自定义标题。' },
    { key: 'launchArgument', label: '启用启动参数', kind: 'boolean',
      hint: '开启后一条龙用下列窗口尺寸、全屏、无边框和显示器参数启动游戏。' },
    { key: 'screenSize', label: '窗口尺寸', kind: 'select', options: screenSizes },
    { key: 'fullScreen', label: '全屏', kind: 'select', options: fullScreenModes },
    { key: 'popupWindow', label: '无边框窗口', kind: 'boolean' },
    { key: 'monitor', label: '显示器序号', kind: 'select', options: monitors },
    { key: 'dx12', label: 'DX12（-use-d3d12）', kind: 'boolean' },
    { key: 'launchArgumentAdvance', label: '高级启动参数', maxLength: 500, hint: '原样传给游戏，多个参数用空格分隔。' },
  ].map(field => ({ ...field, inherit }) as Field)
  const outer = options.visibleWhen
  if (!outer) return fields
  return fields.map(field => ({ ...field, visibleWhen: field.visibleWhen ? { and: [outer, field.visibleWhen] } : outer }))
}
