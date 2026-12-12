import { CredentialVault, type EncryptedCredential } from '@auto-mas/plugin-sdk/server/community/vault'
import type { Input } from '@auto-mas/plugin-sdk/server/ui'
import { appSelection, gameValues } from './zenless-instance.ts'

let vault: CredentialVault | undefined
export function configureAccountStorage(dataDir: string) { vault = new CredentialVault(dataDir, 'plugin') }
function requireVault() {
  if (!vault) throw new Error('宿主未提供加密存储，无法保存或使用账号凭据')
  return vault
}

const secretKeys = ['gameLogin', 'gamePassword'] as const
type SecretKey = typeof secretKeys[number]
const secretKey = (key: SecretKey) => `${key}Secret`
const secretContext = (key: SecretKey) => `zenless-account:${key}`

function isSecret(value: unknown): value is EncryptedCredential {
  return !!value && typeof value === 'object' && (value as EncryptedCredential).version === 1
    && ['nonce', 'cipher', 'tag'].every(key => typeof (value as Record<string, unknown>)[key] === 'string')
}

function secretText(value: unknown, label: string) {
  if (value === undefined || value === null || value === '') return ''
  if (typeof value !== 'string' || /[\u0000-\u001f]/u.test(value) || value.length > 256) throw new Error(`${label}必须是不超过 256 字符的单行文本`)
  return value
}

/** Validates the game fields, seals the login, and keeps saved credentials when the form leaves them blank. */
export async function prepareZenlessAccount(input: Input, previous?: Input): Promise<Input> {
  const output: Input = { ...input }
  const clear = output.clearCredentials === true
  delete output.clearCredentials
  for (const key of secretKeys) {
    const raw = secretText(output[key], key === 'gameLogin' ? '登录账号' : '登录密码')
    delete output[key]
    const old = previous?.[secretKey(key)]
    if (clear) delete output[secretKey(key)]
    else if (raw) output[secretKey(key)] = await requireVault().seal(secretContext(key), raw)
    else if (isSecret(old)) output[secretKey(key)] = old
    else delete output[secretKey(key)]
  }
  if (output.gamePasswordSecret && !output.gameLoginSecret) throw new Error('填写密码前请先填写登录账号')
  gameValues(output)
  output.apps = appSelection(output.apps)
  return output
}

export async function accountCredentials(account: Input) {
  const out = { gameLogin: '', gamePassword: '' }
  for (const key of secretKeys) {
    const secret = account[secretKey(key)]
    if (isSecret(secret)) out[key] = await requireVault().reveal(secretContext(key), secret)
  }
  return out
}

export const hasCredentials = (account: Input) => isSecret(account.gameLoginSecret)
