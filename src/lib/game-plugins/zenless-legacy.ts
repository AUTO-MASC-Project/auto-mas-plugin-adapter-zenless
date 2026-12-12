import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { Input } from '@auto-mas/plugin-sdk/server/ui'
import { fullScreenModes, languages, monitors, regions, screenSizes, splitDx12 } from './zenless-instance.ts'

const launchers = ['OneDragon-RuntimeLauncher.exe', 'OneDragon-Launcher.exe']
const object = (value: unknown): Input => value && typeof value === 'object' && !Array.isArray(value) ? value as Input : {}
const text = (value: unknown) => typeof value === 'string' && value.trim() && !value.includes('[redacted]') ? value.trim() : undefined
const absolute = (value: string | undefined) => value && /^(?:[a-z]:[\\/]|\\\\|\/)/iu.test(value) ? value : undefined
const oneOf = (value: unknown, options: { value: string }[]) => options.some(option => option.value === String(value)) ? String(value) : undefined
/** Ciphertext or placeholders of the original store: not usable as a login. */
const readable = (value: string | undefined) => value && !/^(?:gAAAA|enc:|ENC\()/u.test(value) && !/^[A-Za-z0-9+/=_-]{80,}$/u.test(value) ? value : undefined

function legacyApps(value: unknown): string[] | undefined {
  let list: unknown = value
  if (typeof value === 'string') {
    try { list = JSON.parse(value) } catch { return undefined }
  }
  if (!Array.isArray(list)) return undefined
  const apps = list.flatMap(item => typeof item === 'string' ? [item]
    : item && typeof item === 'object' && typeof item.app_id === 'string' && item.enabled !== false ? [item.app_id] : [])
  return apps.length ? [...new Set(apps.map(app => app.trim()).filter(Boolean))] : undefined
}

/** Maps the original ZZZ-OD configuration (`ZzzOdConfig`, `ZzzOdUserConfig`) to this adapter's form values. */
export function zenlessFromLegacy(legacy: { type: string; config: Input }, scope: 'script' | 'account'): Input {
  const data = object(legacy.config)
  const out: Input = {}
  if (scope === 'script') {
    const root = absolute(text(object(data.Info).RootPath))
    const command = root && launchers.map(name => join(root, name)).find(path => existsSync(path))
    if (command) out.command = command
    return out
  }
  const game = object(data.Game), dragon = object(data.OneDragon)
  const region = oneOf(game.GameRegion, regions)
  if (region) out.gameRegion = region
  const path = absolute(text(game.GamePath))
  if (path && /ZenlessZoneZero\.exe$/iu.test(path)) out.gamePath = path
  const language = oneOf(game.GameLanguage, languages)
  if (language) out.gameLanguage = language
  const bilibili = text(game.BilibiliAccountName)
  if (bilibili) out.bilibiliAccountName = bilibili
  if (typeof game.UseCustomWinTitle === 'boolean') out.useCustomWinTitle = game.UseCustomWinTitle
  const title = text(game.CustomWinTitle)
  if (title) out.customWinTitle = title
  if (game.LaunchArgument === true) {
    out.manageLaunch = true
    out.launchArgument = true
    const size = oneOf(game.ScreenSize, screenSizes)
    if (size) out.screenSize = size
    const full = oneOf(game.FullScreen, fullScreenModes)
    if (full) out.fullScreen = full
    if (typeof game.PopupWindow === 'boolean') out.popupWindow = game.PopupWindow
    const monitor = oneOf(game.Monitor, monitors)
    if (monitor) out.monitor = monitor
    const [advanceDx12, rest] = splitDx12(game.LaunchArgumentAdvance)
    out.dx12 = game.Dx12 === true || advanceDx12
    if (rest) out.launchArgumentAdvance = rest
  }
  const apps = legacyApps(dragon.AppList)
  if (apps) out.apps = apps
  const after = text(dragon.AfterDone)
  if (after === '关闭游戏') out.afterDone = 'close-game'
  else if (after === '无') out.afterDone = 'none'
  const info = object(data.Info)
  const login = readable(text(info.Id)), password = readable(text(info.Password))
  if (login) { out.gameLogin = login; if (password) out.gamePassword = password }
  return out
}
