import type { PrismaClient, Prisma } from '@prisma/client'
import type { SecretVaultService } from '../secret-vault'

export type UrlReaderCredentialProvider = 'youtube' | 'supadata' | 'jina'

export interface UrlReaderCredentialSpec {
  provider: UrlReaderCredentialProvider
  secretSettingKey: string
  envFallbacks: readonly string[]
  resolvedKeyName: 'url_reader_youtube_api_key' | 'url_reader_supadata_api_key' | 'url_reader_jina_api_key'
  label: string
}

export const URL_READER_CREDENTIAL_SPECS: Record<UrlReaderCredentialProvider, UrlReaderCredentialSpec> = {
  youtube: {
    provider: 'youtube',
    secretSettingKey: 'url_reader_youtube_secret_id',
    envFallbacks: ['URL_READER_YOUTUBE_API_KEY', 'YOUTUBE_API_KEY'],
    resolvedKeyName: 'url_reader_youtube_api_key',
    label: 'YouTube Data API v3',
  },
  supadata: {
    provider: 'supadata',
    secretSettingKey: 'url_reader_supadata_secret_id',
    envFallbacks: ['URL_READER_SUPADATA_API_KEY', 'SUPADATA_API_KEY'],
    resolvedKeyName: 'url_reader_supadata_api_key',
    label: 'Supadata 字幕 API',
  },
  jina: {
    provider: 'jina',
    secretSettingKey: 'url_reader_jina_secret_id',
    envFallbacks: ['URL_READER_JINA_API_KEY', 'JINA_API_KEY'],
    resolvedKeyName: 'url_reader_jina_api_key',
    label: 'Jina Reader API',
  },
}

const CREDENTIAL_PROVIDERS: readonly UrlReaderCredentialProvider[] = ['youtube', 'supadata', 'jina']

type Vault = Pick<SecretVaultService, 'encrypt' | 'getSecretView' | 'decryptById'>

const assertUrlReaderSecret = (
  secret: { scope: string; scopeId: string; kind: string; refType: string | null; refId: string | null } | null,
  provider: UrlReaderCredentialProvider,
  label: string,
) => {
  if (
    !secret ||
    secret.scope !== 'system' ||
    secret.scopeId !== 'system' ||
    secret.kind !== 'api_key' ||
    secret.refType !== 'url_reader' ||
    secret.refId !== provider
  ) {
    throw new Error(`${label} 凭据不存在或不属于系统读页能力`)
  }
}

const parseSecretId = (value: string, label: string): number => {
  const id = Number(value)
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error(`${label} 凭据引用无效`)
  return id
}

const resolveEnvFallback = (spec: UrlReaderCredentialSpec, env: NodeJS.ProcessEnv): string => {
  for (const envName of spec.envFallbacks) {
    const value = (env[envName] || '').trim()
    if (value) return value
  }
  return ''
}

const URL_READER_TX_OPTIONS = { maxWait: 10_000, timeout: 15_000 } as const
const MAX_SQLITE_TX_ATTEMPTS = 6
const SQLITE_TX_RETRY_BASE_DELAY_MS = 20

const isTransientSqliteLockError = (error: unknown): boolean => {
  if (!error || typeof error !== 'object') return false
  const { code, message, meta } = error as {
    code?: string
    message?: string
    meta?: { context?: unknown }
  }
  if (code === 'P2034') return true
  // Prisma 的 SQLite 引擎把 SQLITE_BUSY 映射成带 SQLite connector 上下文的 P1008。
  if (code === 'P1008' && typeof meta?.context === 'string' && meta.context.includes('/sqlite-connector')) return true
  return typeof message === 'string' && /database (?:table )?is locked|SQLITE_BUSY|SQLITE_LOCKED/i.test(message)
}

const waitMs = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** 密钥与引用在同一事务中写入；不向通用 SystemSetting 保存明文。 */
export async function saveUrlReaderCredential(
  prisma: PrismaClient,
  vault: Vault,
  provider: UrlReaderCredentialProvider,
  value: string,
): Promise<void> {
  const spec = URL_READER_CREDENTIAL_SPECS[provider]
  const key = (value || '').trim()
  const encryptedValue = key ? vault.encrypt(key) : undefined
  for (let attempt = 1; attempt <= MAX_SQLITE_TX_ATTEMPTS; attempt += 1) {
    try {
      await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
        const setting = await tx.systemSetting.findUnique({ where: { key: spec.secretSettingKey } })
        let id: number | undefined
        const candidate = Number(setting?.value)
        if (Number.isSafeInteger(candidate) && candidate > 0) {
          const existing = await tx.secretVault.findUnique({ where: { id: candidate } })
          try {
            assertUrlReaderSecret(existing, provider, spec.label)
            id = candidate
          } catch {
            // 管理员可以修复损坏引用；不触碰不属于读页能力的凭据。
          }
        }
        if (encryptedValue) {
          if (id) {
            await tx.secretVault.update({ where: { id }, data: { encryptedValue } })
          } else {
            const record = await tx.secretVault.create({
              data: {
                scope: 'system',
                scopeId: 'system',
                kind: 'api_key',
                label: spec.label,
                refType: 'url_reader',
                refId: provider,
                encryptedValue,
              },
            })
            id = record.id
          }
        } else if (id) {
          await tx.secretVault.delete({ where: { id } })
          id = undefined
        }
        const reference = id ? String(id) : ''
        await tx.systemSetting.upsert({
          where: { key: spec.secretSettingKey },
          create: { key: spec.secretSettingKey, value: reference },
          update: { value: reference },
        })
      }, URL_READER_TX_OPTIONS)
      return
    } catch (error) {
      if (!isTransientSqliteLockError(error) || attempt >= MAX_SQLITE_TX_ATTEMPTS) {
        throw error
      }
      await waitMs(SQLITE_TX_RETRY_BASE_DELAY_MS * attempt)
    }
  }
}

export async function hasUrlReaderCredential(
  provider: UrlReaderCredentialProvider,
  settings: Record<string, string>,
  vault?: Vault,
  env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  const spec = URL_READER_CREDENTIAL_SPECS[provider]
  const reference = settings[spec.secretSettingKey]
  if (!reference) return Boolean(resolveEnvFallback(spec, env))
  if (!vault) return false
  try {
    const view = await vault.getSecretView(parseSecretId(reference, spec.label))
    assertUrlReaderSecret(view, provider, spec.label)
    return view.hasValue
  } catch {
    return false
  }
}

/** 只返回工具配置私有快照，不修改会被记录的会话/系统设置。 */
export async function resolveUrlReaderCredentials(
  settings: Record<string, string>,
  vault?: Vault,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Record<string, string>> {
  const resolved: Record<string, string> = { ...settings }
  for (const provider of CREDENTIAL_PROVIDERS) {
    const spec = URL_READER_CREDENTIAL_SPECS[provider]
    const reference = settings[spec.secretSettingKey]
    let key = resolveEnvFallback(spec, env)
    if (reference) {
      try {
        if (!vault) throw new Error('URL reader vault unavailable')
        const id = parseSecretId(reference, spec.label)
        assertUrlReaderSecret(await vault.getSecretView(id), provider, spec.label)
        key = (await vault.decryptById(id)).trim()
        if (!key) throw new Error('Empty credential')
      } catch {
        // 只停用损坏的读页凭据，避免阻断普通聊天或其他读取通道。
        console.warn(`[UrlReaderCredentials] ${spec.label} 凭据无法读取，请管理员重新配置`)
        key = ''
      }
    }
    resolved[spec.resolvedKeyName] = key
  }
  return resolved
}
