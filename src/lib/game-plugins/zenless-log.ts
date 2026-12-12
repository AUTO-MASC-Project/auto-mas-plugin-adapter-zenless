import { createHash } from 'node:crypto'
import type { AdapterTaskEvent, RunResult } from '@auto-mas/plugin-sdk/server/run-lifecycle'

/** Patterns from the upstream `log_nodes.py`. */
export const instancePattern = /开始加载实例配置 (\d+)\b/u
export const terminalPattern = /指令\[ (.+?) \] 执行(成功|失败)(?: 返回状态 (.+))?$/u
export const skippedPattern = /应用已完成 (.+)$/u
const energyPattern = /^剩余电量 (\d+)$/u
const warningReasons = new Set(['驱动盘数量已达到可拥有上限'])
/** One-dragon finished its whole group. Every run prints it exactly once. */
export const oneDragonSuccess = '指令[ 一条龙 ] 执行成功'
/** Built-in fatal keywords: the run cannot recover, stop waiting at once. */
export const fatalKeywords: readonly (readonly [string, string])[] = [
  ['未找到有效的实例', '一条龙未找到有效的实例，请检查实例与账号配置'],
  ['请先结束其他运行中的功能 再启动', '一条龙有运行中的功能未结束，请稍后重试'],
  ['运行应用 one_dragon 失败', '一条龙运行出现异常'],
  ['指令[ 一条龙 ] 执行失败', '一条龙运行失败'],
]
/** Framework start-up lines: the launcher really brought one-dragon up. */
const launchMarkers = ['[application_launcher.py', '[one_dragon_context.py', '[application_factory_manager.py']
/** Applications whose failure a retry does not change (upstream maintainers' list). */
export const futileApps = new Set(['丽都城募', '情报板'])
/** The notify app marks itself failed whenever another app failed; it is a summary, not a task. */
const summaryApps = new Set(['通知'])

type AppResult = { name: string; status: 'success' | 'failed' | 'skipped'; detail?: string; warnings: string[]; at?: string }

function clock(line: string, started: Date) {
  const match = /^\[?(\d{2}):(\d{2}):(\d{2})\.(\d{3})/u.exec(line)
  if (!match) return undefined
  const at = new Date(started)
  at.setHours(Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4]))
  if (at.getTime() < started.getTime() - 12 * 3600_000) at.setDate(at.getDate() + 1)
  return at.toISOString()
}

const stableId = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 24)

/**
 * Follows one attempt of the one-dragon log. App names come from the installed catalog, so internal operations that also print
 * `指令[ … ] 执行失败` are never mistaken for failed tasks.
 */
export class ZenlessLog {
  private readonly started = new Date()
  private current?: number
  private readonly instances = new Map<number, Map<string, AppResult>>()
  private readonly energy = new Map<number, string>()
  private pending = new Map<string, string>()
  fatal?: string
  success = false
  launched = false

  private readonly names: ReadonlySet<string>
  private readonly instanceLabel: (idx: number) => string
  private readonly single?: number

  constructor(names: ReadonlySet<string>, instanceLabel: (idx: number) => string, single?: number) {
    this.names = names
    this.instanceLabel = instanceLabel
    this.single = single
    this.current = single
  }

  /** Feeds one log line. Returns the timeline events it produced. */
  line(text: string): AdapterTaskEvent[] {
    const line = text.trimEnd()
    if (launchMarkers.some(marker => line.includes(marker))) this.launched = true
    if (line.includes(oneDragonSuccess)) this.success = true
    if (!this.fatal) this.fatal = fatalKeywords.find(([needle]) => line.includes(needle))?.[1]
    const events: AdapterTaskEvent[] = []
    const at = clock(line, this.started)
    const instance = instancePattern.exec(line)
    if (instance) {
      const idx = Number(instance[1])
      if (this.single !== undefined && idx !== this.single) { this.current = undefined; return events }
      this.current = idx
      this.pending.clear()
      events.push({ id: `instance/${idx}`, label: `加载${this.instanceLabel(idx)}`, status: 'completed', ...(at ? { at } : {}) })
      return events
    }
    if (this.current === undefined) return events
    const apps = this.instances.get(this.current) ?? new Map<string, AppResult>()
    this.instances.set(this.current, apps)
    const prefix = this.single === undefined ? `【${this.instanceLabel(this.current)}】` : ''
    const skipped = skippedPattern.exec(line)
    if (skipped) {
      const name = skipped[1].trim()
      if (this.names.has(name) && !apps.has(name)) {
        apps.set(name, { name, status: 'skipped', warnings: [], at })
        events.push({ id: `app/${this.current}/${stableId(name)}`, label: prefix + name, status: 'skipped', message: '今日已完成', ...(at ? { at } : {}) })
      }
      this.pending.clear()
      return events
    }
    const terminal = terminalPattern.exec(line)
    if (!terminal) return events
    const [, name, result, detail] = terminal
    if (!this.names.has(name)) {
      if (result === '失败' && detail && warningReasons.has(detail)) this.pending.set(name, detail)
      else this.pending.delete(name)
      return events
    }
    if (summaryApps.has(name) && result === '失败') { this.pending.clear(); return events }
    const success = result === '成功'
    apps.delete(name)
    apps.set(name, { name, status: success ? 'success' : 'failed', detail, at,
      warnings: success ? [...new Set(this.pending.values())] : [] })
    const energy = success && name === '体力刷本' && detail ? energyPattern.exec(detail) : null
    if (energy) this.energy.set(this.current, energy[1])
    this.pending.clear()
    events.push({ id: `app/${this.current}/${stableId(name)}`, label: prefix + name, status: success ? 'completed' : 'failed',
      ...(detail && detail !== '成功' && detail !== '失败' ? { message: detail.slice(0, 500) } : {}), ...(at ? { at } : {}) })
    return events
  }

  /** Apps whose last result in this attempt is a failure, summary apps excluded. */
  failedApps() {
    return [...new Set([...this.instances.values()].flatMap(apps => [...apps.values()].filter(app => app.status === 'failed').map(app => app.name)))]
  }

  /** Mirrors the upstream verdict order: fatal log, failed apps, finished group, start-up evidence. */
  verdict(): { ok: boolean; message: string; retryUseful: boolean } {
    if (this.fatal) return { ok: false, message: this.fatal, retryUseful: true }
    const failed = this.failedApps()
    if (failed.length) {
      const futile = this.success && failed.every(name => futileApps.has(name))
      return { ok: false, message: `部分任务执行失败：${failed.join('、')}`, retryUseful: !futile }
    }
    if (this.success) {
      const ran = [...this.instances.values()].some(apps => [...apps.values()].some(app => app.status === 'success'))
      return { ok: true, message: ran ? '一条龙已完成任务' : '今日任务均已完成', retryUseful: false }
    }
    if (this.launched) return { ok: false, message: '一条龙未完成即退出', retryUseful: true }
    return { ok: false, message: '启动器未能启动一条龙', retryUseful: true }
  }

  result(override?: string): RunResult {
    const verdict = this.verdict()
    const statusText = { success: '成功', failed: '失败', skipped: '今日已完成' } as const
    const sections: NonNullable<RunResult['sections']> = []
    for (const [idx, apps] of this.instances) {
      const rows: { label: string; value: string }[] = []
      for (const app of apps.values()) {
        rows.push({ label: app.name, value: app.status === 'failed' && app.detail ? `失败（${app.detail}）`.slice(0, 500) : statusText[app.status] })
        for (const warning of app.warnings) rows.push({ label: `${app.name} 提示`, value: warning.slice(0, 500) })
      }
      const energy = this.energy.get(idx)
      if (energy) rows.push({ label: '剩余体力', value: energy })
      if (rows.length) sections.push({ title: this.single === undefined ? `一条龙任务 · ${this.instanceLabel(idx)}` : '一条龙任务', rows: rows.slice(0, 200) })
    }
    const all = [...this.instances.values()].flatMap(apps => [...apps.values()])
    const count = (status: AppResult['status']) => all.filter(app => app.status === status).length
    const futileOnly = !verdict.ok && !verdict.retryUseful && !this.fatal
    return {
      outcome: verdict.ok ? 'completed' : futileOnly ? 'incomplete' : 'failed',
      summary: (override ?? verdict.message).slice(0, 1000),
      fields: { 成功: count('success'), 失败: count('failed'), 今日已完成: count('skipped'),
        ...(this.energy.size === 1 ? { 剩余体力: [...this.energy.values()][0] } : {}) },
      ...(sections.length ? { sections: sections.slice(0, 20) } : {}),
    }
  }
}
