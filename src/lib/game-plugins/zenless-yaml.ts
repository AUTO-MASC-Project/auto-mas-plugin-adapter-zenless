import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { Input } from '@auto-mas/plugin-sdk/server/ui'
import { Document, parseDocument } from 'yaml'

const maxBytes = 2 * 1024 * 1024

/** `config/NN`, the folder of one OneDragon instance. */
export const instanceDir = (root: string, idx: number) => join(root, 'config', String(idx).padStart(2, '0'))

/** Reads a regular file below the installation. Missing files give `undefined`, links and oversize files are refused. */
export async function readText(path: string, label: string): Promise<string | undefined> {
  const info = await lstat(path).catch(error => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return undefined
    throw error
  })
  if (!info) return undefined
  if (!info.isFile() || info.isSymbolicLink() || info.size > maxBytes) throw new Error(`${label}必须是安装目录内的普通文件`)
  return readFile(path, 'utf8')
}

/** Parses a YAML mapping. OneDragon can leave NUL padding behind after a crash, which is dropped like the upstream does. */
export function parseMapping(content: string | undefined, label: string) {
  const document = parseDocument((content ?? '').replace(/\u0000/gu, '').replace(/^﻿/u, ''))
  if (document.errors.length) throw new Error(`${label} YAML 无法读取`)
  const data: unknown = document.toJS({ maxAliasCount: 25 }) ?? {}
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error(`${label}格式无效`)
  return { document, data: data as Input }
}

export async function readYaml(path: string, label: string) {
  const content = await readText(path, label)
  return { content, ...parseMapping(content, label) }
}

/** Replaces a file through a temporary sibling so a crash never leaves half a file. */
export async function replaceText(path: string, content: string) {
  await mkdir(dirname(path), { recursive: true })
  const current = await lstat(path).catch(error => {
    if (error.code === 'ENOENT') return undefined
    throw error
  })
  if (current && (!current.isFile() || current.isSymbolicLink())) throw new Error('目标配置不是普通文件')
  const temp = join(dirname(path), `.masc-${randomUUID()}.tmp`)
  try {
    await writeFile(temp, content, { flag: 'wx', mode: current?.mode ?? 0o600 })
    await rename(temp, path)
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {})
    throw error
  }
}

/** Sets the given top level keys and keeps everything else, comments included. Returns whether the file changed. */
export async function patchYaml(path: string, label: string, patch: Record<string, unknown>) {
  const { content, document } = await readYaml(path, label)
  const target = content === undefined || !content.trim() ? new Document({}) : document
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) target.delete(key)
    else target.set(key, value)
  }
  const updated = target.toString({ lineWidth: 0 })
  if (updated === content) return false
  await replaceText(path, updated)
  return true
}

export function text(value: unknown) {
  return typeof value === 'string' ? value.trim() : ''
}
