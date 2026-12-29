import { isSealed, type RunCredentials } from '@auto-mas/plugin-sdk/server/adapters'
import type { Input } from '@auto-mas/plugin-sdk/server/ui'
import { appSelection, gameValues } from './zenless-instance.ts'

/** Validates the game fields. The host has already sealed `gameLogin`/`gamePassword`, they pass through unchanged. */
export async function prepareZenlessAccount(input: Input): Promise<Input> {
  const output: Input = { ...input }
  if (isSealed(output.gamePassword) && !isSealed(output.gameLogin)) throw new Error('填写密码前请先填写登录账号')
  gameValues(output)
  output.apps = appSelection(output.apps)
  return output
}

/** Reveals the saved login for a run. The host masks revealed values in the run's output. */
export async function accountCredentials(account: Input, credentials: RunCredentials | undefined) {
  if (!hasCredentials(account)) return { gameLogin: '', gamePassword: '' }
  if (!credentials) throw new Error('当前宿主版本过旧，无法读取账号保存的登录凭据，请更新 MASuzuran')
  return { gameLogin: await credentials.reveal('gameLogin') ?? '', gamePassword: await credentials.reveal('gamePassword') ?? '' }
}

export const hasCredentials = (account: Input) => isSealed(account.gameLogin)
