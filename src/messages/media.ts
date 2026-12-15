import { randomBytes, createCipheriv, createDecipheriv, createHmac, timingSafeEqual } from 'crypto'
import { isIP } from 'node:net'
import { Readable } from 'stream'
import { sha256 } from '@noble/hashes/sha2.js'
import { BinaryProtocol } from '../binary/index.js'
import { CryptoEngine } from '../crypto/index.js'
import { BrowserProfile } from '../safety/browser.js'
import {
  isBlockedInternalHostname,
  isPrivateOrReservedIp,
  readResponseBytesLimited,
  safeFetch,
} from '../utils/networkSecurity.js'
import type { BinaryNode } from '../types/index.js'
import { normalizeMessageContent, type WAMessage, type WAMessageContent } from './proto.js'

export type MediaType = 'image' | 'video' | 'audio' | 'document' | 'sticker'

export type DownloadableMediaType =
  | MediaType
  | 'ptt'
  | 'ptv'
  | 'thumbnail-link'
  | 'thumbnail-image'
  | 'thumbnail-video'
  | 'thumbnail-document'
  | 'md-msg-hist'
  | 'md-app-state'

export interface DownloadableMedia {
  mediaKey?: Uint8Array | Buffer | string
  directPath?: string
  url?: string
  fileEncSha256?: Uint8Array | Buffer | string
  fileSha256?: Uint8Array | Buffer | string
}

export interface DownloadMediaOptions {
  /** Implementação customizada de `fetch` (útil para testes ou proxy) */
  fetchImpl?: typeof fetch
  /** Timeout de download em milissegundos (Padrão: 30000ms) */
  timeoutMs?: number
  /** Cabeçalhos HTTP adicionais enviados na requisição de download */
  headers?: Record<string, string>
  /** Valida também `fileSha256` e `fileEncSha256` quando presentes no objeto (Padrão: true) */
  verifySha256?: boolean
  /** Número de tentativas extras após a tentativa inicial em falhas transitórias (Padrão: 0) */
  maxRetries?: number
  /** Delay base em milissegundos para backoff exponencial entre tentativas (Padrão: 500ms) */
  retryDelayMs?: number
  /** Informações de `media_conn` com hosts alternativos da CDN da Meta para fallback */
  mediaConn?: MediaConnectionInfo
  /** Callback opcional para buscar/renovar `media_conn` quando as tentativas iniciais falham */
  refreshMediaConn?: (forceGet?: boolean) => Promise<MediaConnectionInfo>
  /** Limite máximo em bytes para download de mídia (Padrão: 128 MB) */
  maxBytes?: number
}

export interface EncryptedMediaResult {
  mediaKey: Uint8Array
  ciphertext: Uint8Array
  fileSha256: Uint8Array
  fileEncSha256: Uint8Array
  mac: Uint8Array
}

/**
 * Dados de conexão retornados pela stanza `media_conn` do WhatsApp para upload na CDN da Meta.
 */
export interface MediaConnectionInfo {
  auth: string
  ttl: number
  fetchDate: Date
  hosts: Array<{
    hostname: string
    maxContentLengthBytes?: number
  }>
}

/**
 * Resultado do upload de uma mídia criptografada para os servidores CDN da Meta (`mmg.whatsapp.net`).
 */
export interface MediaUploadResult {
  url: string
  directPath: string
  mediaKeyTimestamp: number
}

const MEDIA_HKDF_INFO: Record<DownloadableMediaType, string> = {
  image: 'WhatsApp Image Keys',
  sticker: 'WhatsApp Image Keys',
  video: 'WhatsApp Video Keys',
  ptv: 'WhatsApp Video Keys',
  audio: 'WhatsApp Audio Keys',
  ptt: 'WhatsApp Audio Keys',
  document: 'WhatsApp Document Keys',
  'thumbnail-link': 'WhatsApp Link Thumbnail Keys',
  'thumbnail-image': 'WhatsApp Image Thumbnail Keys',
  'thumbnail-video': 'WhatsApp Video Thumbnail Keys',
  'thumbnail-document': 'WhatsApp Document Thumbnail Keys',
  'md-msg-hist': 'WhatsApp History Keys',
  'md-app-state': 'WhatsApp App State Keys',
}

const DEFAULT_MEDIA_HOST = 'https://mmg.whatsapp.net'
const DEFAULT_MAX_MEDIA_BYTES = 128 * 1024 * 1024 // 128 MB

function toUint8Array(input: Uint8Array | Buffer | string | undefined): Uint8Array | undefined {
  if (!input) return undefined
  if (typeof input === 'string') {
    return new Uint8Array(Buffer.from(input, 'base64'))
  }
  return new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
}

export const MEDIA_PATH_MAP: Record<MediaType, string> = {
  image: '/mms/image',
  sticker: '/mms/image',
  video: '/mms/video',
  audio: '/mms/audio',
  document: '/mms/document',
}

function trimTrailingChar(value: string, char: string): string {
  let end = value.length
  while (end > 0 && value[end - 1] === char) {
    end--
  }
  return end === value.length ? value : value.slice(0, end)
}

function encodeBase64Url(bytes: Uint8Array): string {
  const base64 = Buffer.from(bytes)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
  return trimTrailingChar(base64, '=')
}

/**
 * Extrai informações de conexão da CDN da Meta (`auth`, `ttl`, `hosts`) a partir da resposta IQ `media_conn`.
 */
export function parseMediaConnResponse(iqNode: BinaryNode): MediaConnectionInfo {
  const mediaConnNode = BinaryProtocol.getChildNode(iqNode, 'media_conn')
  if (!mediaConnNode) {
    throw new Error('Invalid media_conn response: missing <media_conn> child node')
  }

  const auth = String(mediaConnNode.attrs.auth ?? '')
  if (!auth) {
    throw new Error('Invalid media_conn response: missing auth token')
  }

  const ttl = Number(mediaConnNode.attrs.ttl) || 3600
  const hostNodes = BinaryProtocol.getChildrenNodes(mediaConnNode, 'host')
  const hosts = hostNodes
    .map((h) => ({
      hostname: String(h.attrs.hostname ?? ''),
      ...(h.attrs.maxContentLengthBytes !== undefined
        ? { maxContentLengthBytes: Number(h.attrs.maxContentLengthBytes) }
        : {}),
    }))
    .filter((h) => h.hostname.length > 0)

  if (hosts.length === 0) {
    hosts.push({ hostname: 'mmg.whatsapp.net' })
  }

  return {
    auth,
    ttl,
    fetchDate: new Date(),
    hosts,
  }
}

/**
 * Constrói a stanza IQ `media_conn` para obter token de autenticação e hosts da CDN de mídia do WhatsApp.
 */
export function createMediaConnQueryNode(id?: string): BinaryNode {
  return BinaryProtocol.createNode(
    'iq',
    {
      to: 's.whatsapp.net',
      type: 'set',
      xmlns: 'w:m',
      id: id ?? `media-conn-${Date.now()}`,
    },
    [BinaryProtocol.createNode('media_conn')]
  )
}

/**
 * Faz o upload do ciphertext criptografado (AES-256-CBC + HMAC-10b) para a CDN da Meta (`mmg.whatsapp.net`),
 * tentando cada host disponível em `mediaConn.hosts` até obter `url` e `direct_path`.
 */
export async function uploadEncryptedMediaToMeta(params: {
  encrypted: EncryptedMediaResult
  mediaType: MediaType
  mediaConn: MediaConnectionInfo
  fetchImpl?: typeof fetch
  timeoutMs?: number
}): Promise<MediaUploadResult> {
  const { encrypted, mediaType, mediaConn, fetchImpl = fetch, timeoutMs = 30000 } = params
  const mediaPath = MEDIA_PATH_MAP[mediaType]
  const encFileHash = encodeBase64Url(encrypted.fileEncSha256)
  const hosts =
    mediaConn.hosts.length > 0 ? mediaConn.hosts : [{ hostname: 'mmg.whatsapp.net' }]

  let lastError: Error | undefined

  for (const host of hosts) {
    const uploadUrl = `https://${host.hostname}${mediaPath}/${encFileHash}?auth=${encodeURIComponent(
      mediaConn.auth
    )}&token=${encodeURIComponent(encFileHash)}`

    const controller = new AbortController()
    const timer = timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs) : undefined

    try {
      const response = await fetchImpl(uploadUrl, {
        method: 'POST',
        headers: {
          Origin: 'https://web.whatsapp.com',
          'Content-Type': 'application/octet-stream',
          'User-Agent': BrowserProfile.getUserAgent(),
        },
        body: Buffer.from(encrypted.ciphertext),
        signal: controller.signal,
      })

      if (!response.ok) {
        throw new Error(`Meta CDN upload failed on ${host.hostname}: HTTP ${response.status}`)
      }

      const json = (await response.json()) as {
        url?: string
        direct_path?: string
        directPath?: string
      }

      const directPath = json.direct_path ?? json.directPath ?? ''
      const url = json.url || (directPath ? `https://${host.hostname}${directPath}` : '')

      if (!url && !directPath) {
        throw new Error(`Meta CDN upload on ${host.hostname} returned empty url/direct_path`)
      }

      return {
        url,
        directPath,
        mediaKeyTimestamp: Math.floor(Date.now() / 1000),
      }
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err))
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  throw lastError ?? new Error('Failed to upload media to Meta CDN')
}

/**
 * Pipeline de criptografia E2EE para mídias do WhatsApp.
 *
 * Implementa a especificação oficial de derivação de chaves via HKDF e encriptação com AES-256-CBC
 * com verificação de integridade HMAC-SHA256 truncada em 10 bytes.
 */
export class MediaCrypto {
  /**
   * Criptografa o buffer de arquivo de mídia de acordo com o padrão RFC do WhatsApp.
   *
   * @param mediaBuffer - Bytes originais do arquivo de mídia em memória.
   * @param type - Tipo da mídia a ser cifrada: `'image'`, `'video'`, `'audio'`, `'document'` ou `'sticker'`.
   * @returns Estrutura `EncryptedMediaResult` contendo `mediaKey`, `ciphertext`, `fileSha256`, `fileEncSha256` e `mac`.
   * @example
   * ```ts
   * const encrypted = MediaCrypto.encryptMedia(fileBuffer, 'image')
   * console.log('Chave de mídia:', encrypted.mediaKey)
   * ```
   */
  static encryptMedia(mediaBuffer: Uint8Array, type: DownloadableMediaType): EncryptedMediaResult {
    // 1. Gera uma chave aleatória de 32 bytes para a mídia
    const mediaKey = randomBytes(32)
    const info = MEDIA_HKDF_INFO[type]

    // 2. Expande para 112 bytes: [iv (16b), cipherKey (32b), macKey (32b), refKey (32b)]
    const expandedKeys = CryptoEngine.deriveKey(new Uint8Array(mediaKey), info, undefined, 112)
    const iv = expandedKeys.slice(0, 16)
    const cipherKey = expandedKeys.slice(16, 48)
    const macKey = expandedKeys.slice(48, 80)

    // 3. SHA-256 do arquivo original limpo
    const fileSha256 = sha256(mediaBuffer)

    // 4. Encripta o buffer com AES-256-CBC
    const cipher = createCipheriv('aes-256-cbc', Buffer.from(cipherKey), Buffer.from(iv))
    const encryptedBody = Buffer.concat([cipher.update(Buffer.from(mediaBuffer)), cipher.final()])

    // 5. Gera HMAC-SHA256 dos dados criptografados (truncado em 10 bytes)
    const hmac = createHmac('sha256', Buffer.from(macKey))
    hmac.update(Buffer.from(iv))
    hmac.update(encryptedBody)
    const fullMac = hmac.digest()
    const mac = fullMac.subarray(0, 10)

    // 6. Payload final encriptado: [encryptedBody] + [mac (10b)]
    const finalCiphertext = new Uint8Array(encryptedBody.length + mac.length)
    finalCiphertext.set(encryptedBody, 0)
    finalCiphertext.set(mac, encryptedBody.length)

    // 7. SHA-256 do arquivo encriptado
    const fileEncSha256 = sha256(finalCiphertext)

    return {
      mediaKey: new Uint8Array(mediaKey),
      ciphertext: finalCiphertext,
      fileSha256: new Uint8Array(fileSha256),
      fileEncSha256: new Uint8Array(fileEncSha256),
      mac: new Uint8Array(mac),
    }
  }

  /**
   * Descriptografa um payload de mídia do WhatsApp (inverso exato de `MediaCrypto.encryptMedia`),
   * derivando `iv`, `cipherKey` e `macKey` via HKDF-SHA256, validando a tag HMAC-SHA256 de 10 bytes
   * com comparação em tempo constante (`timingSafeEqual`) e decifrando com AES-256-CBC.
   *
   * @param encryptedBuffer - Bytes criptografados baixados da CDN da Meta (`[ciphertext] + [mac 10b]`).
   * @param mediaKey - Chave de mídia de 32 bytes (`Uint8Array`, `Buffer` ou string base64).
   * @param type - Tipo da mídia (`'image'`, `'video'`, `'audio'`, `'ptt'`, `'document'`, `'sticker'`, etc.).
   * @param hashes - Hashes opcionais (`fileSha256` e `fileEncSha256`) para validação adicional de integridade.
   * @returns `Buffer` contendo os bytes originais descriptografados da mídia.
   * @throws {Error} Se o MAC for inválido, a chave estiver incorreta ou os hashes não corresponderem.
   */
  static decryptMedia(
    encryptedBuffer: Uint8Array | Buffer,
    mediaKey: Uint8Array | Buffer | string,
    type: DownloadableMediaType,
    hashes?: {
      fileEncSha256?: Uint8Array | Buffer | string
      fileSha256?: Uint8Array | Buffer | string
    }
  ): Buffer {
    const rawCiphertext = toUint8Array(encryptedBuffer)
    const rawKey = toUint8Array(mediaKey)
    if (!rawKey || rawKey.length !== 32) {
      throw new Error(`Invalid mediaKey length: expected 32 bytes, got ${rawKey?.length ?? 0}`)
    }
    if (!rawCiphertext || rawCiphertext.length <= 10) {
      throw new Error('Encrypted media buffer is too short (missing 10-byte HMAC trailer)')
    }

    const expectedEncHash = toUint8Array(hashes?.fileEncSha256)
    if (expectedEncHash && expectedEncHash.length > 0) {
      const actualEncHash = sha256(rawCiphertext)
      if (
        actualEncHash.length !== expectedEncHash.length ||
        !timingSafeEqual(actualEncHash, expectedEncHash)
      ) {
        throw new Error('Media fileEncSha256 verification failed')
      }
    }

    const info = MEDIA_HKDF_INFO[type]
    if (!info) {
      throw new Error(`Unsupported media type for decryption: ${String(type)}`)
    }

    // 1. Expande mediaKey (32b) -> 112 bytes: [iv (16b), cipherKey (32b), macKey (32b), refKey (32b)]
    const expandedKeys = CryptoEngine.deriveKey(rawKey, info, undefined, 112)
    const iv = expandedKeys.subarray(0, 16)
    const cipherKey = expandedKeys.subarray(16, 48)
    const macKey = expandedKeys.subarray(48, 80)

    // 2. Separa corpo cifrado e HMAC de 10 bytes
    const encryptedBody = rawCiphertext.subarray(0, rawCiphertext.length - 10)
    const receivedMac = rawCiphertext.subarray(rawCiphertext.length - 10)

    // 3. Valida HMAC-SHA256(macKey, iv || encryptedBody)[0..10] em tempo constante
    const hmac = createHmac('sha256', macKey)
    hmac.update(iv)
    hmac.update(encryptedBody)
    const expectedMac = hmac.digest().subarray(0, 10)

    if (!timingSafeEqual(expectedMac, receivedMac)) {
      throw new Error('Media HMAC verification failed')
    }

    // 4. Descriptografa com AES-256-CBC
    const decipher = createDecipheriv('aes-256-cbc', cipherKey, iv)
    const decrypted = Buffer.concat([decipher.update(encryptedBody), decipher.final()])

    // 5. Valida SHA-256 do arquivo original caso fornecido
    const expectedFileHash = toUint8Array(hashes?.fileSha256)
    if (expectedFileHash && expectedFileHash.length > 0) {
      const actualFileHash = sha256(decrypted)
      if (
        actualFileHash.length !== expectedFileHash.length ||
        !timingSafeEqual(actualFileHash, expectedFileHash)
      ) {
        throw new Error('Media fileSha256 verification failed')
      }
    }

    return decrypted
  }
}

class MediaHttpError extends Error {
  readonly status: number

  constructor(status: number) {
    super(`Failed to download media from CDN: HTTP ${status}`)
    this.name = 'MediaHttpError'
    this.status = status
  }
}

const NON_RETRYABLE_MEDIA_ERROR_PREFIXES = [
  'Media HMAC verification failed',
  'Media fileSha256 verification failed',
  'Media fileEncSha256 verification failed',
  'Invalid mediaKey length',
  'Unsupported media type for decryption',
  'Encrypted media buffer is too short',
  'Response body exceeds maximum allowed size',
  'Response content-length',
]

function isDeterministicMediaIntegrityError(err: Error): boolean {
  return NON_RETRYABLE_MEDIA_ERROR_PREFIXES.some((prefix) => err.message.startsWith(prefix))
}

function isTransientHttpStatus(status: number): boolean {
  return status === 408 || status === 429 || (status >= 500 && status <= 599)
}

function isMediaConnFallbackHttpStatus(status: number): boolean {
  return status === 403 || status === 404 || status === 410
}

function delayMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function normalizeMediaConnHostname(rawHost: string): string | null {
  const trimmed = trimTrailingChar(rawHost.trim(), '/')
  if (!trimmed) return null
  if (trimmed.startsWith('http://')) return null
  const candidateUrl = trimmed.startsWith('https://') ? trimmed : `https://${trimmed}`
  try {
    const parsed = new URL(candidateUrl)
    if (parsed.protocol !== 'https:') return null
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '')
    if (!host || isBlockedInternalHostname(host)) return null
    if (isIP(host) !== 0 && isPrivateOrReservedIp(host)) return null
    return host
  } catch {
    return null
  }
}

function isAllowedMediaCdnHostname(hostname: string, mediaConn?: MediaConnectionInfo): boolean {
  const clean = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '')
  if (!clean || isBlockedInternalHostname(clean)) return false
  if (isIP(clean) !== 0 && isPrivateOrReservedIp(clean)) return false

  if (
    clean === 'whatsapp.net' ||
    clean.endsWith('.whatsapp.net') ||
    clean === 'whatsapp.com' ||
    clean.endsWith('.whatsapp.com') ||
    clean === 'fbcdn.net' ||
    clean.endsWith('.fbcdn.net')
  ) {
    return true
  }

  if (mediaConn?.hosts) {
    for (const host of mediaConn.hosts) {
      const normalized = normalizeMediaConnHostname(host.hostname ?? '')
      if (normalized && normalized === clean) {
        return true
      }
    }
  }

  return false
}

function buildDownloadCandidateUrls(
  downloadable: DownloadableMedia,
  mediaConn?: MediaConnectionInfo
): string[] {
  const urls: string[] = []
  const addUnique = (candidate: string) => {
    if (candidate && !urls.includes(candidate)) {
      urls.push(candidate)
    }
  }

  if (downloadable.url) {
    try {
      const parsed = new URL(downloadable.url)
      if (parsed.protocol === 'https:' && isAllowedMediaCdnHostname(parsed.hostname, mediaConn)) {
        addUnique(downloadable.url)
      }
    } catch {
      // Ignora URL inválida
    }
  }

  if (downloadable.directPath) {
    const normalizedPath = downloadable.directPath.startsWith('/')
      ? downloadable.directPath
      : `/${downloadable.directPath}`
    addUnique(`${DEFAULT_MEDIA_HOST}${normalizedPath}`)

    if (mediaConn?.hosts) {
      for (const host of mediaConn.hosts) {
        const normalizedHost = normalizeMediaConnHostname(host.hostname ?? '')
        if (!normalizedHost) continue
        addUnique(`https://${normalizedHost}${normalizedPath}`)
      }
    }
  }

  return urls
}

async function downloadAndDecryptFromUrl(
  url: string,
  downloadable: DownloadableMedia,
  type: DownloadableMediaType,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  verifySha256: boolean,
  maxBytes: number,
  mediaConn?: MediaConnectionInfo,
  headers?: Record<string, string>
): Promise<Buffer> {
  const { response } = await safeFetch(url, {
    allowedProtocols: ['https:'],
    isHostAllowed: (hostname) => isAllowedMediaCdnHostname(hostname, mediaConn),
    fetchImpl,
    timeoutMs,
    maxRedirects: 5,
    init: {
      method: 'GET',
      headers: {
        Origin: 'https://web.whatsapp.com',
        'User-Agent': BrowserProfile.getUserAgent(),
        ...(headers ?? {}),
      },
    },
  })

  if (!response.ok) {
    throw new MediaHttpError(response.status)
  }

  const encryptedBytes = await readResponseBytesLimited(response, maxBytes, {
    throwOnExceed: true,
  })

  return MediaCrypto.decryptMedia(
    encryptedBytes,
    downloadable.mediaKey!,
    type,
    verifySha256
      ? {
          fileEncSha256: downloadable.fileEncSha256,
          fileSha256: downloadable.fileSha256,
        }
      : undefined
  )
}

async function fetchAndDecryptMediaBuffer(
  downloadable: DownloadableMedia,
  type: DownloadableMediaType,
  options: DownloadMediaOptions = {}
): Promise<Buffer> {
  if (!downloadable || !downloadable.mediaKey) {
    throw new Error('Cannot download media: missing mediaKey')
  }

  let activeMediaConn = options.mediaConn
  const initialCandidateUrls = buildDownloadCandidateUrls(downloadable, activeMediaConn)
  if (initialCandidateUrls.length === 0) {
    throw new Error('Cannot download media: missing url and directPath')
  }

  const fetchImpl = options.fetchImpl ?? fetch
  const timeoutMs = options.timeoutMs ?? 30000
  const verifySha256 = options.verifySha256 ?? true
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_MEDIA_BYTES
  const maxRetries = Math.max(0, Math.floor(options.maxRetries ?? 0))
  const retryDelayMs = Math.max(0, options.retryDelayMs ?? 500)

  let lastError: Error | undefined
  let hasRefreshedMediaConn = false

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const candidateUrls = buildDownloadCandidateUrls(downloadable, activeMediaConn)
    const triedInThisAttempt = new Set<string>()
    let hasTransientFailure = false
    let hasFallbackEligibleFailure = false

    const tryUrls = async (urls: string[]): Promise<Buffer | null> => {
      for (const url of urls) {
        triedInThisAttempt.add(url)
        try {
          return await downloadAndDecryptFromUrl(
            url,
            downloadable,
            type,
            fetchImpl,
            timeoutMs,
            verifySha256,
            maxBytes,
            activeMediaConn,
            options.headers
          )
        } catch (err) {
          const error = err instanceof Error ? err : new Error(String(err))
          if (isDeterministicMediaIntegrityError(error)) {
            throw error
          }
          lastError = error
          if (error instanceof MediaHttpError) {
            if (isTransientHttpStatus(error.status)) {
              hasTransientFailure = true
              hasFallbackEligibleFailure = true
            } else if (isMediaConnFallbackHttpStatus(error.status)) {
              hasFallbackEligibleFailure = true
            }
          } else {
            hasTransientFailure = true
            hasFallbackEligibleFailure = true
          }
        }
      }
      return null
    }

    const result = await tryUrls(candidateUrls)
    if (result) {
      return result
    }

    if (hasFallbackEligibleFailure && options.refreshMediaConn && downloadable.directPath) {
      const forceGet = hasRefreshedMediaConn
      hasRefreshedMediaConn = true
      try {
        const refreshed = await options.refreshMediaConn(forceGet)
        if (refreshed) {
          activeMediaConn = refreshed
          const refreshedUrls = buildDownloadCandidateUrls(downloadable, activeMediaConn).filter(
            (url) => !triedInThisAttempt.has(url)
          )
          if (refreshedUrls.length > 0) {
            const fallbackResult = await tryUrls(refreshedUrls)
            if (fallbackResult) {
              return fallbackResult
            }
          }
        }
      } catch {
        // Ignora falhas ao consultar media_conn (ex.: socket desconectado/reconectando ou testes unitários)
      }
    }

    const canRetry =
      attempt < maxRetries &&
      (hasTransientFailure ||
        (hasFallbackEligibleFailure && Boolean(options.refreshMediaConn && downloadable.directPath)))

    if (!canRetry) {
      break
    }

    const backoffMs = retryDelayMs * Math.pow(2, attempt)
    if (backoffMs > 0) {
      await delayMs(backoffMs)
    }
  }

  throw lastError ?? new Error('Failed to download and decrypt media')
}

/**
 * Baixa e descriptografa o conteúdo de uma mídia do WhatsApp (com validação HMAC-SHA256 + AES-256-CBC),
 * retornando um `Readable` stream compatível com a assinatura do Baileys.
 *
 * @param downloadable - Objeto de mídia (`imageMessage`, `audioMessage`, `videoMessage`, `documentMessage`, `stickerMessage`).
 * @param type - Tipo da mídia (`'image'`, `'video'`, `'audio'`, `'document'`, `'sticker'`, etc.).
 * @param options - Opções adicionais de download (`timeoutMs`, `headers`, `fetchImpl`, `verifySha256`).
 * @example
 * ```ts
 * const stream = await downloadContentFromMessage(msg.message.imageMessage, 'image')
 * const chunks: Buffer[] = []
 * for await (const chunk of stream) chunks.push(chunk)
 * const buffer = Buffer.concat(chunks)
 * ```
 */
export async function downloadContentFromMessage(
  downloadable: DownloadableMedia,
  type: DownloadableMediaType,
  options: DownloadMediaOptions = {}
): Promise<Readable> {
  const decrypted = await fetchAndDecryptMediaBuffer(downloadable, type, options)
  return Readable.from([decrypted])
}

function extractMediaPayloadFromContent(
  content: WAMessageContent | undefined
): { media: DownloadableMedia; type: DownloadableMediaType } | null {
  const unwrapped = normalizeMessageContent(content)
  if (!unwrapped) return null

  if (unwrapped.imageMessage) return { media: unwrapped.imageMessage, type: 'image' }
  if (unwrapped.videoMessage) return { media: unwrapped.videoMessage, type: 'video' }
  if (unwrapped.ptvMessage) return { media: unwrapped.ptvMessage, type: 'video' }
  if (unwrapped.audioMessage) return { media: unwrapped.audioMessage, type: 'audio' }
  if (unwrapped.documentMessage) return { media: unwrapped.documentMessage, type: 'document' }
  if (unwrapped.stickerMessage) return { media: unwrapped.stickerMessage, type: 'sticker' }

  return null
}

/**
 * Baixa e descriptografa a mídia contida em um `WAMessage` (ou `WAMessageContent`),
 * desembrulhando automaticamente envelopes (`ephemeralMessage`, `viewOnceMessageV2`, `documentWithCaptionMessage`, etc.).
 *
 * @param message - Mensagem recebida (`WAMessage`) ou conteúdo Protobuf (`WAMessageContent`).
 * @param type - Formato de retorno desejado: `'buffer'` ou `'stream'`.
 * @param options - Opções de download (`timeoutMs`, `headers`, `fetchImpl`, `verifySha256`).
 * @param _ctx - Parâmetro opcional de contexto mantido para compatibilidade com chamadas estilo Baileys.
 * @example
 * ```ts
 * const buffer = await downloadMediaMessage(msg, 'buffer')
 * ```
 */
export async function downloadMediaMessage(
  message: WAMessage | WAMessageContent,
  type: 'buffer',
  options?: DownloadMediaOptions,
  _ctx?: unknown
): Promise<Buffer>
export async function downloadMediaMessage(
  message: WAMessage | WAMessageContent,
  type: 'stream',
  options?: DownloadMediaOptions,
  _ctx?: unknown
): Promise<Readable>
export async function downloadMediaMessage(
  message: WAMessage | WAMessageContent,
  type: 'buffer' | 'stream',
  options: DownloadMediaOptions = {},
  _ctx?: unknown
): Promise<Buffer | Readable> {
  const content: WAMessageContent | undefined =
    'key' in message ? message.message : (message as WAMessageContent)

  const extracted = extractMediaPayloadFromContent(content)
  if (!extracted) {
    throw new Error('Message does not contain a downloadable media payload')
  }

  if (type === 'stream') {
    return downloadContentFromMessage(extracted.media, extracted.type, options)
  }

  return fetchAndDecryptMediaBuffer(extracted.media, extracted.type, options)
}

/**
 * Baixa e descriptografa ambos os arquivos de mídia (figurinha WebP + faixa de áudio Ogg/Opus)
 * de uma mensagem de figurinha com áudio (`audioStickerMessage` / `stickerMessage.audioMessage`).
 *
 * @param message - Mensagem recebida (`WAMessage`) ou conteúdo Protobuf (`WAMessageContent`).
 * @param options - Opções de download (`timeoutMs`, `headers`, `fetchImpl`, `verifySha256`).
 * @returns Objeto `{ sticker, audio }` contendo ambos os `Buffer` descriptografados.
 * @throws {Error} Se a mensagem não for uma figurinha com áudio válida.
 * @example
 * ```ts
 * const { sticker, audio } = await downloadAudioStickerMedia(msg)
 * ```
 */
export async function downloadAudioStickerMedia(
  message: WAMessage | WAMessageContent,
  options: DownloadMediaOptions = {}
): Promise<{ sticker: Buffer; audio: Buffer }> {
  const content: WAMessageContent | undefined =
    'key' in message ? message.message : (message as WAMessageContent)

  const unwrapped = normalizeMessageContent(content)
  const stickerMsg = unwrapped?.stickerMessage
  if (!stickerMsg || !stickerMsg.audioMessage) {
    throw new Error('Message does not contain an audio sticker payload (stickerMessage.audioMessage)')
  }

  const [sticker, audio] = await Promise.all([
    fetchAndDecryptMediaBuffer(stickerMsg, 'sticker', options),
    fetchAndDecryptMediaBuffer(stickerMsg.audioMessage, 'audio', options),
  ])

  return { sticker, audio }
}
