import { createHash } from 'crypto'
import protobuf from 'protobufjs'
import { BrowserProfile } from '../safety/browser.js'
import type { SocketConfig, WABrowserDescription, WAVersion } from '../types/index.js'

/**
 * Versão padrão atualizada do WhatsApp Web Multi-Device (`[major, minor, patch]`).
 *
 * Obtida a partir do service worker oficial do WhatsApp Web (`https://web.whatsapp.com/sw.js`).
 */
export const DEFAULT_WA_VERSION: WAVersion = [2, 3000, 1056755207]

/**
 * URL oficial do service worker do WhatsApp Web utilizada para consultar a revisão mais recente.
 */
export const WA_WEB_SW_URL = 'https://web.whatsapp.com/sw.js'

/**
 * Descrição padrão de navegador anunciada no `ClientPayload` quando não configurada manualmente.
 */
export const DEFAULT_WA_BROWSER: WABrowserDescription = ['Windows', 'Chrome', '158.0.8127.89']

/**
 * Resultado retornado por `fetchLatestWaWebVersion()`.
 */
export interface WAVersionFetchResult {
  /** Versão do WhatsApp Web no formato `[major, minor, patch]` */
  version: WAVersion
  /** `true` quando a versão foi obtida ao vivo do WhatsApp Web; `false` se usou o fallback local */
  isLatest: boolean
  /** Erro encontrado durante a consulta remota, caso tenha ocorrido fallback */
  error?: Error
}

/**
 * Formata uma tupla `WAVersion` em string semântica (ex: `'2.3000.1056755207'`).
 *
 * @param version - Tupla `[major, minor, patch]` da versão do WhatsApp Web.
 * @returns Versão formatada com pontos.
 */
export function formatWAVersion(version: WAVersion): string {
  return `${version[0]}.${version[1]}.${version[2]}`
}

/**
 * Consulta dinamicamente a versão mais recente do WhatsApp Web diretamente do endpoint oficial (`sw.js`).
 *
 * Caso o servidor esteja inacessível ou o formato mude, realiza fallback seguro para `DEFAULT_WA_VERSION`
 * com `isLatest: false`.
 *
 * @param options - Opções adicionais passadas ao `fetch()` (ex: `headers`, `signal`).
 * @returns Objeto contendo `version`, `isLatest` e opcionalmente `error`.
 * @example
 * ```ts
 * const { version, isLatest } = await fetchLatestWaWebVersion()
 * console.log(`Usando WhatsApp Web v${version.join('.')} (mais recente: ${isLatest})`)
 *
 * const sock = makeWASocket({ auth, version })
 * ```
 */
export async function fetchLatestWaWebVersion(
  options: RequestInit = {}
): Promise<WAVersionFetchResult> {
  try {
    const defaultHeaders: Record<string, string> = {
      'sec-fetch-site': 'none',
      'user-agent': BrowserProfile.getUserAgent(),
    }

    const customHeaders =
      options.headers instanceof Headers
        ? Object.fromEntries(options.headers.entries())
        : Array.isArray(options.headers)
          ? Object.fromEntries(options.headers)
          : (options.headers as Record<string, string> | undefined)

    const response = await fetch(WA_WEB_SW_URL, {
      ...options,
      method: 'GET',
      headers: {
        ...defaultHeaders,
        ...customHeaders,
      },
    })

    if (!response.ok) {
      throw new Error(`Failed to fetch WhatsApp Web sw.js: HTTP ${response.status} ${response.statusText}`)
    }

    const data = await response.text()
    const match = data.match(/\\?"client_revision\\?":\s*(\d+)/)

    if (!match?.[1]) {
      return {
        version: [...DEFAULT_WA_VERSION] as WAVersion,
        isLatest: false,
        error: new Error('Could not find client_revision in WhatsApp Web sw.js response'),
      }
    }

    const revision = Number(match[1])
    if (!Number.isSafeInteger(revision) || revision <= 0) {
      return {
        version: [...DEFAULT_WA_VERSION] as WAVersion,
        isLatest: false,
        error: new Error(`Invalid client_revision parsed from sw.js: ${match[1]}`),
      }
    }

    return {
      version: [2, 3000, revision],
      isLatest: true,
    }
  } catch (err) {
    return {
      version: [...DEFAULT_WA_VERSION] as WAVersion,
      isLatest: false,
      error: err instanceof Error ? err : new Error(String(err)),
    }
  }
}

/**
 * Tempo de vida padrão do cache em memória para resolução da versão do WhatsApp Web (6 horas).
 */
export const DEFAULT_WA_VERSION_CACHE_TTL_MS = 6 * 60 * 60 * 1000

/**
 * Opções para `resolveWaWebVersion()`.
 */
export interface ResolveWAVersionOptions {
  /** Tempo de vida do cache em memória em milissegundos (Padrão: 6 horas) */
  ttlMs?: number
  /** Timeout da consulta HTTP em milissegundos (Padrão: 10000ms) */
  timeoutMs?: number
  /** Quando `true`, ignora o cache em memória e força uma nova consulta remota */
  forceRefresh?: boolean
}

/**
 * Resultado retornado por `resolveWaWebVersion()`.
 */
export interface WAVersionResolveResult {
  /** Versão resolvida no formato `[major, minor, patch]` */
  version: WAVersion
  /** `true` quando a versão foi obtida do endpoint oficial (ao vivo ou via cache válido); `false` em fallback */
  isLatest: boolean
  /** `true` quando o valor foi retornado a partir do cache em memória */
  fromCache: boolean
  /** Erro ocorrido durante a consulta remota em caso de fallback */
  error?: unknown
}

let cachedWaVersion: { version: WAVersion; isLatest: boolean; expiresAt: number } | null = null

/**
 * Limpa o cache em memória da resolução de versão do WhatsApp Web (útil em testes).
 */
export function clearWaWebVersionCache(): void {
  cachedWaVersion = null
}

/**
 * Resolve a versão do WhatsApp Web utilizando cache em memória com TTL e fallback seguro para `DEFAULT_WA_VERSION`.
 *
 * @param options - Opções de TTL, timeout e `forceRefresh`.
 * @returns Resultado contendo `version`, `isLatest`, `fromCache` e opcionalmente `error`.
 */
export async function resolveWaWebVersion(
  options: ResolveWAVersionOptions = {}
): Promise<WAVersionResolveResult> {
  const ttlMs = options.ttlMs ?? DEFAULT_WA_VERSION_CACHE_TTL_MS
  const timeoutMs = options.timeoutMs ?? 10_000
  const now = Date.now()

  if (!options.forceRefresh && cachedWaVersion && now < cachedWaVersion.expiresAt) {
    return {
      version: [...cachedWaVersion.version] as WAVersion,
      isLatest: cachedWaVersion.isLatest,
      fromCache: true,
    }
  }

  const controller = timeoutMs > 0 && typeof AbortController !== 'undefined' ? new AbortController() : undefined
  const timer =
    controller && timeoutMs > 0
      ? setTimeout(() => {
          controller.abort(new Error(`Timed out resolving WhatsApp Web version after ${timeoutMs}ms`))
        }, timeoutMs)
      : undefined
  timer?.unref?.()

  try {
    const result = await fetchLatestWaWebVersion(controller ? { signal: controller.signal } : {})

    if (result.isLatest && ttlMs > 0) {
      cachedWaVersion = {
        version: [...result.version] as WAVersion,
        isLatest: true,
        expiresAt: Date.now() + ttlMs,
      }
    }

    return {
      version: [...result.version] as WAVersion,
      isLatest: result.isLatest,
      fromCache: false,
      ...(result.error !== undefined ? { error: result.error } : {}),
    }
  } finally {
    if (timer) {
      clearTimeout(timer)
    }
  }
}

const PLATFORM_TYPE_MAP: Record<string, number> = {
  CHROME: 1,
  FIREFOX: 2,
  IE: 3,
  OPERA: 4,
  SAFARI: 5,
  EDGE: 6,
  'MICROSOFT EDGE': 6,
  DESKTOP: 7,
  IPAD: 8,
}

/**
 * Converte o nome do navegador/plataforma para o ID numérico esperado no campo `companion_platform_id`
 * do protocolo de pareamento por código de telefone do WhatsApp Web.
 *
 * @param browserName - Nome do navegador (ex: `'Chrome'`, `'Firefox'`, `'Edge'`, `'Safari'`).
 * @returns String numérica do `DeviceProps.PlatformType` (padrão `'1'` para Chrome).
 */
export function getCompanionPlatformId(browserName: string): string {
  const id = PLATFORM_TYPE_MAP[browserName.toUpperCase()] ?? PLATFORM_TYPE_MAP.CHROME!
  return String(id)
}

const KEY_BUNDLE_TYPE = new Uint8Array([5])

function encodeBigEndian(value: number, bytes = 4): Uint8Array {
  const result = new Uint8Array(bytes)
  let remaining = value
  for (let i = bytes - 1; i >= 0; i--) {
    result[i] = remaining & 0xff
    remaining >>>= 8
  }
  return result
}

function parseUserJid(jid: string): { user: string; device: number } {
  const [userPart = ''] = jid.split('@')
  const [user = '', devicePart] = userPart.split(':')
  const device = devicePart ? Number.parseInt(devicePart, 10) : 0
  return {
    user,
    device: Number.isNaN(device) ? 0 : device,
  }
}

function encodeDeviceProps(browser: WABrowserDescription, requireFullSync = false): Uint8Array {
  const [os, browserName] = browser
  const platformType = PLATFORM_TYPE_MAP[browserName.toUpperCase()] ?? PLATFORM_TYPE_MAP.CHROME!

  const appVersionWriter = protobuf.Writer.create()
  appVersionWriter.uint32(8).uint32(10)
  appVersionWriter.uint32(16).uint32(15)
  appVersionWriter.uint32(24).uint32(7)

  const writer = protobuf.Writer.create()
  writer.uint32(10).string(os) // field 1: os
  writer.uint32(18).bytes(appVersionWriter.finish()) // field 2: version
  writer.uint32(24).uint32(platformType) // field 3: platformType
  writer.uint32(32).bool(requireFullSync) // field 4: requireFullSync
  return writer.finish()
}

/**
 * Monta e codifica em Protobuf o `ClientPayload` oficial do WhatsApp Web utilizado na conclusão do Noise Handshake.
 *
 * Inclui a versão do WhatsApp Web (`userAgent.appVersion`), metadados do ambiente Web (`webInfo`),
 * e, quando credenciais estiverem presentes em `config.auth`, os campos de login (`username`, `device`, `passive`, `pull`)
 * ou de registro inicial (`devicePairingData` com `buildHash` MD5 da versão).
 *
 * @param config - Configuração do socket contendo `version`, `browser`, `countryCode` e opcionalmente `auth`.
 * @returns Buffer Protobuf serializado pronto para envio em `NoiseHandshake.finishHandshake()`.
 */
export function buildClientPayload(config: SocketConfig = {}): Uint8Array {
  const version: WAVersion = config.version ?? DEFAULT_WA_VERSION
  const browser: WABrowserDescription = config.browser ?? DEFAULT_WA_BROWSER
  const countryCode = config.countryCode ?? 'BR'

  // UserAgent.AppVersion (primary=1, secondary=2, tertiary=3)
  const appVersionWriter = protobuf.Writer.create()
  appVersionWriter.uint32(8).uint32(version[0])
  appVersionWriter.uint32(16).uint32(version[1])
  appVersionWriter.uint32(24).uint32(version[2])

  // ClientPayload.UserAgent
  const userAgentWriter = protobuf.Writer.create()
  userAgentWriter.uint32(8).uint32(14) // field 1: platform = WEB (14)
  userAgentWriter.uint32(18).bytes(appVersionWriter.finish()) // field 2: appVersion
  userAgentWriter.uint32(26).string('000') // field 3: mcc
  userAgentWriter.uint32(34).string('000') // field 4: mnc
  userAgentWriter.uint32(42).string('0.1') // field 5: osVersion
  userAgentWriter.uint32(58).string('Desktop') // field 7: device
  userAgentWriter.uint32(66).string('0.1') // field 8: osBuildNumber
  userAgentWriter.uint32(80).uint32(0) // field 10: releaseChannel = RELEASE (0)
  userAgentWriter.uint32(90).string('en') // field 11: localeLanguageIso6391
  userAgentWriter.uint32(98).string(countryCode) // field 12: localeCountryIso31661Alpha2

  // ClientPayload.WebInfo
  const webInfoWriter = protobuf.Writer.create()
  webInfoWriter.uint32(32).uint32(0) // field 4: webSubPlatform = WEB_BROWSER (0)

  // ClientPayload
  const payloadWriter = protobuf.Writer.create()
  const creds = config.auth?.creds

  if (creds?.me?.id && (creds.registered || !creds.pairingCode)) {
    const { user, device } = parseUserJid(creds.me.id)
    const numericUser = Number(user)
    if (Number.isSafeInteger(numericUser) && numericUser > 0) {
      payloadWriter.uint32(8).uint64(numericUser) // field 1: username
    }
    payloadWriter.uint32(24).bool(true) // field 3: passive
    payloadWriter.uint32(144).uint32(device) // field 18: device
    payloadWriter.uint32(264).bool(true) // field 33: pull
    payloadWriter.uint32(328).bool(false) // field 41: lidDbMigrated
  } else if (creds) {
    const buildHash = createHash('md5').update(formatWAVersion(version)).digest()
    const pairingWriter = protobuf.Writer.create()
    pairingWriter.uint32(10).bytes(encodeBigEndian(creds.registrationId, 4)) // field 1: eRegid
    pairingWriter.uint32(18).bytes(KEY_BUNDLE_TYPE) // field 2: eKeytype
    pairingWriter.uint32(26).bytes(creds.signedIdentityKey.public) // field 3: eIdent
    pairingWriter.uint32(34).bytes(encodeBigEndian(creds.signedPreKey.keyId, 3)) // field 4: eSkeyId
    pairingWriter.uint32(42).bytes(creds.signedPreKey.public) // field 5: eSkeyVal
    pairingWriter.uint32(50).bytes(creds.signedPreKey.signature) // field 6: eSkeySig
    pairingWriter.uint32(58).bytes(buildHash) // field 7: buildHash
    pairingWriter.uint32(66).bytes(encodeDeviceProps(browser, Boolean(config.syncFullHistory))) // field 8: deviceProps

    payloadWriter.uint32(24).bool(false) // field 3: passive
    payloadWriter.uint32(154).bytes(pairingWriter.finish()) // field 19: devicePairingData
    payloadWriter.uint32(264).bool(false) // field 33: pull
  }

  payloadWriter.uint32(42).bytes(userAgentWriter.finish()) // field 5: userAgent
  payloadWriter.uint32(50).bytes(webInfoWriter.finish()) // field 6: webInfo
  payloadWriter.uint32(96).uint32(1) // field 12: connectType = WIFI_UNKNOWN (1)
  payloadWriter.uint32(104).uint32(1) // field 13: connectReason = USER_ACTIVATED (1)

  return payloadWriter.finish()
}
