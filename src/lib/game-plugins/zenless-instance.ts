import { join } from 'node:path'
import type { FieldCondition } from '@auto-mas/plugin-sdk/server/fields'
import type { Field, Input } from '@auto-mas/plugin-sdk/server/ui'
import { optionalText } from '../../shared/game-plugins/native.ts'
import { appCatalog, orderedGroup, readAppGroup } from './zenless-catalog.ts'
import { instanceDir, readYaml } from './zenless-yaml.ts'

/** Same labels and values as the upstream `ZZZOD_GAME_REGION_LABELS`. */
export const regions = [
  { value: 'cn', label: '国服' }, { value: 'cn_b', label: 'B服' }, { value: 'us', label: '美服' },
  { value: 'eu', label: '欧服' }, { value: 'asia', label: '亚服' }, { value: 'twhkmo', label: '港澳台服' },
]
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

function gamePath(value: string) {
  if (value && !/(?:^|[\\/])ZenlessZoneZero\.exe$/iu.test(value)) throw new Error('游戏路径必须是游戏本体 ZenlessZoneZero.exe')
  return value
}

/** Game and launch values that are saved on an account or applied to an instance, after validation. */
export function gameValues(input: Input) {
  return {
    gameRegion: oneOf(input.gameRegion, regions, '游戏区服'),
    gameLanguage: oneOf(input.gameLanguage, languages, '游戏语言'),
    gamePath: gamePath(line(input, 'gamePath', '游戏路径', 1024)),
    bilibiliAccountName: line(input, 'bilibiliAccountName', 'B服账号名', 100),
    useCustomWinTitle: input.useCustomWinTitle === true,
    customWinTitle: line(input, 'customWinTitle', '自定义窗口标题', 100),
    manageLaunch: input.manageLaunch === true,
    launchArgument: input.launchArgument === true,
    screenSize: oneOf(input.screenSize, screenSizes, '窗口尺寸') || '1920x1080',
    fullScreen: oneOf(input.fullScreen, fullScreenModes, '全屏') || '0',
    popupWindow: input.popupWindow === true,
    monitor: oneOf(input.monitor, monitors, '显示器') || '1',
    dx12: input.dx12 === true,
    launchArgumentAdvance: line(input, 'launchArgumentAdvance', '高级启动参数', 500),
  }
}

/**
 * MAS account values to a `game_account.yml` patch, like the upstream `user_field_patch`: empty text keeps the instance value,
 * the custom title switch is always written.
 */
export function accountPatch(values: ReturnType<typeof gameValues>, credentials: { account?: string; password?: string } = {}) {
  const patch: Record<string, unknown> = {}
  for (const [key, value] of [['game_path', values.gamePath], ['game_region', values.gameRegion], ['game_language', values.gameLanguage],
    ['account', credentials.account ?? ''], ['password', credentials.password ?? ''],
    ['bilibili_account_name', values.bilibiliAccountName]] as const) if (value) patch[key] = value
  if (values.gameRegion || values.gamePath) patch.platform = 'PC'
  // Only touched when the account really sets a title, so an instance that already has one is not switched off by an untouched account.
  if (values.useCustomWinTitle || values.customWinTitle) patch.use_custom_win_title = values.useCustomWinTitle
  if (values.customWinTitle) patch.custom_win_title = values.customWinTitle
  return patch
}

/** The whole launch group, like the upstream `launch_args_patch`: cleared or switched off values overwrite the instance too. */
export function launchPatch(values: ReturnType<typeof gameValues>) {
  return {
    launch_argument: values.launchArgument, screen_size: values.screenSize, full_screen: values.fullScreen,
    popup_window: values.popupWindow, monitor: values.monitor, launch_argument_advance: mergeDx12(values.launchArgumentAdvance, values.dx12),
  }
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

/** Writes account, launch and task values into an instance through `write`. Returns the files that changed. */
export async function writeInstance(root: string, idx: number, update: {
  account?: Record<string, unknown>; launch?: Record<string, unknown>; apps?: string[]
}, write: InstanceWriter) {
  const { directory, account, game } = await readInstance(root, idx)
  const changed: string[] = []
  const accountPatchValues = update.account ? changedOnly(account, update.account, defaultGameAccount) : {}
  if (Object.keys(accountPatchValues).length && await write(join(directory, 'game_account.yml'), '实例账号配置', accountPatchValues)) changed.push('game_account.yml')
  const launchValues = update.launch ? changedOnly(game, update.launch, defaultLaunchArgs) : {}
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
 * Account and instance form fields shared by the account page and the instance editor. A caller's `visibleWhen` is combined with
 * each field's own condition so both apply.
 */
export function gameFields(options: { visibleWhen?: FieldCondition; keep?: boolean } = {}): Field[] {
  const keep = options.keep ? [{ value: '', label: '不修改' }] : []
  const hint = options.keep ? '留空表示不修改实例中的值。' : '留空沿用实例中已有的值。'
  const launchOn: FieldCondition = { key: 'launchArgument', equals: true }
  const fields: Field[] = [
    { key: 'gameRegion', label: '游戏区服', kind: 'select', options: [...keep, ...regions], hint },
    { key: 'gamePath', label: '游戏路径（ZenlessZoneZero.exe）', kind: 'hostpath', maxLength: 1024, hint },
    { key: 'bilibiliAccountName', label: 'B服账号名', maxLength: 100, hint: '区服为 B服 时用于选择登录账号。',
      visibleWhen: { key: 'gameRegion', equals: 'cn_b' } },
    { key: 'gameLanguage', label: '游戏语言', kind: 'select', options: [...keep, ...languages], hint },
    { key: 'useCustomWinTitle', label: '使用自定义窗口标题', kind: 'boolean', default: false },
    { key: 'customWinTitle', label: '自定义窗口标题', maxLength: 100, visibleWhen: { key: 'useCustomWinTitle', equals: true } },
    { key: 'manageLaunch', label: '由 MAS 覆盖启动参数', kind: 'boolean', default: false,
      hint: '开启后，下列启动参数会整组写入实例；关闭时不改动实例中的启动参数。' },
    { key: 'launchArgument', label: '启用启动参数', kind: 'boolean', default: false, visibleWhen: { key: 'manageLaunch', equals: true },
      hint: '开启后一条龙用下列窗口尺寸、全屏、无边框和显示器参数启动游戏。' },
    { key: 'screenSize', label: '窗口尺寸', kind: 'select', default: '1920x1080', options: screenSizes, visibleWhen: launchOn },
    { key: 'fullScreen', label: '全屏', kind: 'select', default: '0', options: fullScreenModes, visibleWhen: launchOn },
    { key: 'popupWindow', label: '无边框窗口', kind: 'boolean', default: false, visibleWhen: launchOn },
    { key: 'monitor', label: '显示器序号', kind: 'select', default: '1', options: monitors, visibleWhen: launchOn },
    { key: 'dx12', label: 'DX12（-use-d3d12）', kind: 'boolean', default: false, visibleWhen: launchOn },
    { key: 'launchArgumentAdvance', label: '高级启动参数', maxLength: 500, visibleWhen: launchOn, hint: '原样传给游戏，多个参数用空格分隔。' },
  ]
  const outer = options.visibleWhen
  if (!outer) return fields
  return fields.map(field => ({ ...field, visibleWhen: field.visibleWhen ? { and: [outer, field.visibleWhen] } : outer }))
}
