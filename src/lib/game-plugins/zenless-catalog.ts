import { lstat, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { parseMapping, readText } from './zenless-yaml.ts'

export type CatalogApp = { appId: string; name: string; defaultGroup: boolean; priority: number | null; plugin?: boolean }

/** The one-dragon entry itself cannot be nested into the task list. */
const excluded = new Set(['one_dragon'])
const constNames = new Set(['APP_ID', 'APP_NAME', 'DEFAULT_GROUP', 'INTERNAL_APP', 'PRIORITY'])
const maxDepth = 8

/** Reads top level literal declarations of a `*_const.py`. Never executes it: only plain string, bool, int and None literals are understood. */
export function parseConstDeclarations(source: string) {
  const out: Record<string, string | number | boolean | null> = {}
  for (const raw of source.replace(/^\uFEFF/u, '').split(/\r?\n/u)) {
    const match = /^([A-Z_]+)\s*(?::\s*[\w.[\], |]+)?\s*=\s*(.+?)\s*(?:#.*)?$/u.exec(raw)
    if (!match || !constNames.has(match[1])) continue
    const value = match[2]
    const text = /^(['"])(.*)\1$/u.exec(value)
    if (text) out[match[1]] = text[2].replace(/\\(['"\\])/gu, '$1')
    else if (value === 'True' || value === 'False') out[match[1]] = value === 'True'
    else if (value === 'None') out[match[1]] = null
    else if (/^-?\d+$/u.test(value)) out[match[1]] = Number(value)
  }
  return out
}

function appFrom(declarations: ReturnType<typeof parseConstDeclarations>, plugin: boolean): CatalogApp | undefined {
  const appId = declarations.APP_ID
  if (typeof appId !== 'string' || !appId.trim() || appId !== appId.trim() || /[<>:"/\\|?*\u0000-\u001f]/u.test(appId)) return undefined
  const defaultGroup = declarations.DEFAULT_GROUP === true
  if (defaultGroup && declarations.INTERNAL_APP === true) return undefined
  const priority = declarations.PRIORITY
  if (priority !== undefined && priority !== null && !Number.isSafeInteger(priority)) return undefined
  const name = typeof declarations.APP_NAME === 'string' && declarations.APP_NAME ? declarations.APP_NAME : appId
  return { appId, name, defaultGroup, priority: typeof priority === 'number' ? priority : null, ...(plugin ? { plugin: true } : {}) }
}

async function entries(directory: string) {
  return readdir(directory, { withFileTypes: true }).catch(error => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return []
    throw error
  })
}

async function constFiles(directory: string, depth = 0): Promise<string[]> {
  if (depth > maxDepth) return []
  const files: string[] = []
  for (const entry of (await entries(directory)).sort((a, b) => a.name.localeCompare(b.name))) {
    const path = join(directory, entry.name)
    if (entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== '__pycache__') files.push(...await constFiles(path, depth + 1))
    else if (entry.isFile() && entry.name.endsWith('_const.py')) files.push(path)
  }
  return files
}

async function pluginDeclaration(directory: string) {
  const files = (await entries(directory)).filter(entry => entry.isFile() && entry.name.endsWith('.py'))
  const factories = files.filter(entry => entry.name === 'factory.py' || entry.name.endsWith('_factory.py'))
  const constants = files.filter(entry => entry.name === 'const.py' || entry.name.endsWith('_const.py'))
  return factories.length && constants.length ? { single: factories.length === 1 && constants.length === 1, constant: join(directory, constants[0].name) } : undefined
}

/** Store plugins: `plugins/<id>/` and `plugins/<repo>/<id>/`. Development copies under `.dev` are left to the native window. */
async function pluginApps(root: string) {
  const apps: CatalogApp[] = []
  for (const entry of await entries(join(root, 'plugins'))) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue
    const directory = join(root, 'plugins', entry.name)
    let found = await pluginDeclaration(directory)
    let location = directory
    if (!found) {
      const nested = []
      for (const child of await entries(directory)) {
        if (!child.isDirectory() || child.name.startsWith('.')) continue
        const declaration = await pluginDeclaration(join(directory, child.name))
        if (declaration) nested.push({ declaration, location: join(directory, child.name) })
      }
      if (nested.length !== 1) continue
      ;({ declaration: found, location } = nested[0])
    }
    if (!found?.single) continue
    try {
      const info = await lstat(found.constant)
      if (!info.isFile() || info.size > 256 * 1024) continue
      const app = appFrom(parseConstDeclarations(await readText(found.constant, '插件声明') ?? ''), true)
      if (app && !excluded.has(app.appId) && location) apps.push(app)
    } catch { /* A broken plugin must not hide the built-in tasks. */ }
  }
  return apps
}

const sortKey = (a: CatalogApp, b: CatalogApp) => (a.priority === null ? 1 : 0) - (b.priority === null ? 1 : 0)
  || (a.priority ?? 0) - (b.priority ?? 0) || a.appId.localeCompare(b.appId)

/** Lists the one-dragon applications the same way the upstream catalog does: built-in `*_const.py` plus store plugins, by priority. */
export async function appCatalog(root: string): Promise<CatalogApp[]> {
  const directory = join(root, 'src', 'zzz_od', 'application')
  const folder = await lstat(directory).catch(() => undefined)
  if (!folder?.isDirectory()) throw new Error('安装目录下未找到 src/zzz_od/application，请确认是绝区零一条龙安装目录')
  const apps: CatalogApp[] = []
  for (const file of await constFiles(directory)) {
    const app = appFrom(parseConstDeclarations(await readText(file, '应用声明').catch(() => '') ?? ''), false)
    if (app && !excluded.has(app.appId)) apps.push(app)
  }
  const known = new Set(apps.map(app => app.appId.toLowerCase()))
  for (const app of await pluginApps(root)) {
    if (known.has(app.appId.toLowerCase())) continue
    known.add(app.appId.toLowerCase())
    apps.push(app)
  }
  return apps.sort(sortKey)
}

/** Apps shown in the one-dragon group: only those declared for the default group. */
export const groupApps = (catalog: CatalogApp[]) => catalog.filter(app => app.defaultGroup)

export type GroupEntry = { app_id: string; enabled: boolean }

export async function readAppGroup(instanceDirectory: string): Promise<GroupEntry[]> {
  const path = join(instanceDirectory, 'one_dragon', '_group.yml')
  const { data } = parseMapping(await readText(path, '一条龙任务编排'), '一条龙任务编排')
  const list = Array.isArray(data.app_list) ? data.app_list : []
  return list.flatMap(item => item && typeof item === 'object' && typeof item.app_id === 'string' && item.app_id.trim()
    ? [{ app_id: item.app_id, enabled: item.enabled === true }] : [])
}

/**
 * Builds the whole `app_list` for a chosen ordered selection, like the upstream board: selected apps run first in the
 * given order, the other known entries keep their relative order disabled, and unknown historical entries stay in place.
 */
export function orderedGroup(existing: GroupEntry[], catalog: CatalogApp[], selected: string[]): GroupEntry[] {
  const valid = new Set(groupApps(catalog).map(app => app.appId))
  for (const id of selected) if (!valid.has(id)) throw new Error(`一条龙任务 ${id} 不在当前安装的任务目录中`)
  const chosen = [...new Set(selected)]
  const rest: GroupEntry[] = []
  const seen = new Set(chosen)
  for (const entry of existing) {
    if (seen.has(entry.app_id)) continue
    seen.add(entry.app_id)
    rest.push({ app_id: entry.app_id, enabled: false })
  }
  for (const app of groupApps(catalog)) if (!seen.has(app.appId)) rest.push({ app_id: app.appId, enabled: false })
  return [...chosen.map(app_id => ({ app_id, enabled: true })), ...rest]
}
