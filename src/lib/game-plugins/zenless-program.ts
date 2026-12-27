import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import { releaseInstaller, type InstallationProvider, type InstallationSnapshot } from '@auto-mas/plugin-sdk/server/environment'
import { existingPath } from '@auto-mas/plugin-sdk/server/native-program'

/** 绝区零一条龙的脚本程序类型。 */
export const zenlessKind = 'zenless'
/** The integrated launcher comes first when a folder has both. */
export const launcherNames = ['OneDragon-RuntimeLauncher.exe', 'OneDragon-Launcher.exe']

async function findLauncher(root: string) {
  for (const name of launcherNames) {
    if (await stat(join(root, name)).then(info => info.isFile(), () => false)) return existingPath(join(root, name), 'OneDragon 启动器')
  }
  throw new Error(`目录中没有 ${launcherNames.join(' 或 ')}`)
}

/** The launcher and folder of the selected script program. */
export async function zenlessProgram(installation: Pick<InstallationSnapshot, 'path'> | undefined) {
  if (!installation?.path) throw new Error('请选择绝区零一条龙（在「脚本程序」页登记）')
  return { command: await findLauncher(installation.path), installRoot: installation.path }
}

/** Without an updater: the OneDragon launcher updates its code itself when it starts. */
export const zenlessProvider: InstallationProvider = {
  label: '绝区零一条龙', pathKind: 'directory', pathHint: '选择含 OneDragon 启动器（集成或原始）的目录。一条龙启动时自行更新。',
  async inspect(path) {
    await findLauncher(path)
    return { name: '绝区零一条龙' }
  },
  install: releaseInstaller({ requires: [launcherNames[0]!] }),
  // The package upstream recommends for a first installation: runtime, code and models included.
  catalog: process.platform === 'win32' ? [{ id: 'zenless', label: '绝区零一条龙', description: '集成启动器完整包，含运行环境和识别模型',
    github: { repository: 'OneDragon-Anything/ZenlessZoneZero-OneDragon', asset: name => /^ZenlessZoneZero-OneDragon-v[\d.]+-WithRuntime-Full\.zip$/iu.test(name) } }] : [],
}
