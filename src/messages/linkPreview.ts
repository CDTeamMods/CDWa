import type { LinkPreviewInput } from './types.js'
import { safeFetch } from '../utils/networkSecurity.js'

const DEFAULT_TIMEOUT_MS = 4000
const MAX_HTML_BYTES = 512 * 1024 // 512 KB
const MAX_THUMBNAIL_BYTES = 256 * 1024 // 256 KB
const USER_AGENT = 'CDWA-LinkPreview/1.0 (+https://github.com/CDTeamMods/CDWa)'

export interface GenerateLinkPreviewOptions {
  /** Tempo máximo de espera (em ms) para a requisição HTTP (padrão: 4000ms) */
  timeoutMs?: number
  /** Implementação customizada de `fetch` (útil para testes) */
  fetchImpl?: typeof fetch
}

/**
 * Extrai a primeira URL `http://` ou `https://` válida de um texto, sem risco de ReDoS.
 */
function extractFirstUrl(text: string): string | undefined {
  if (!text) return undefined

  const match = /https?:\/\/[^\s<>"'`]+/i.exec(text)
  if (!match) return undefined

  let candidate = match[0]
  // Remove pontuação final comum que não pertence à URL
  while (candidate.length > 0 && /[.,;:!?)]$/.test(candidate)) {
    if (candidate.endsWith(')')) {
      const opens = (candidate.match(/\(/g) ?? []).length
      const closes = (candidate.match(/\)/g) ?? []).length
      if (closes <= opens) break
    }
    candidate = candidate.slice(0, -1)
  }

  try {
    const parsed = new URL(candidate)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return undefined
    }
    return candidate
  } catch {
    return undefined
  }
}

const HTML_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
}

/**
 * Decodifica entidades HTML básicas comuns em títulos e descrições OpenGraph
 * em uma única passagem para evitar dupla decodificação (CWE-20).
 */
function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&(amp|lt|gt|quot|apos|nbsp|#\d+|#x[0-9a-f]+);/gi, (match, entity: string) => {
      if (entity.startsWith('#x') || entity.startsWith('#X')) {
        const code = Number.parseInt(entity.slice(2), 16)
        return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
          ? String.fromCodePoint(code)
          : ''
      }
      if (entity.startsWith('#')) {
        const code = Number.parseInt(entity.slice(1), 10)
        return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
          ? String.fromCodePoint(code)
          : ''
      }
      return HTML_ENTITIES[entity.toLowerCase()] ?? match
    })
    .trim()
}

/**
 * Lê um corpo de resposta `Response` até o limite máximo de bytes configurado.
 */
async function readLimitedText(res: Response, maxBytes: number): Promise<string> {
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader()
    const chunks: Uint8Array[] = []
    let totalBytes = 0

    try {
      while (totalBytes < maxBytes) {
        const { done, value } = await reader.read()
        if (done || !value) break
        const remaining = maxBytes - totalBytes
        const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value
        chunks.push(slice)
        totalBytes += slice.byteLength
        if (totalBytes >= maxBytes) {
          await reader.cancel().catch(() => undefined)
          break
        }
      }
    } finally {
      reader.releaseLock()
    }

    const combined = new Uint8Array(totalBytes)
    let offset = 0
    for (const chunk of chunks) {
      combined.set(chunk, offset)
      offset += chunk.byteLength
    }
    return new TextDecoder('utf-8', { fatal: false }).decode(combined)
  }

  const text = await res.text()
  return text.length > maxBytes ? text.slice(0, maxBytes) : text
}

/**
 * Lê bytes de uma resposta de imagem até o limite máximo configurado.
 */
async function readLimitedBytes(res: Response, maxBytes: number): Promise<Uint8Array | undefined> {
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader()
    const chunks: Uint8Array[] = []
    let totalBytes = 0

    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done || !value) break
        totalBytes += value.byteLength
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => undefined)
          return undefined
        }
        chunks.push(value)
      }
    } finally {
      reader.releaseLock()
    }

    const combined = new Uint8Array(totalBytes)
    let offset = 0
    for (const chunk of chunks) {
      combined.set(chunk, offset)
      offset += chunk.byteLength
    }
    return combined.byteLength > 0 ? combined : undefined
  }

  if (typeof res.arrayBuffer === 'function') {
    const buf = new Uint8Array(await res.arrayBuffer())
    if (buf.byteLength === 0 || buf.byteLength > maxBytes) return undefined
    return buf
  }

  return undefined
}

/**
 * Analisa atributos de uma tag HTML isolada (ex: `<meta ...>` ou `<link ...>`).
 */
function parseTagAttributes(tag: string): Record<string, string> {
  const attrs: Record<string, string> = {}
  const attrRegex = /([a-zA-Z0-9:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g
  let match: RegExpExecArray | null
  while ((match = attrRegex.exec(tag)) !== null) {
    const key = match[1]?.toLowerCase()
    const rawVal = match[2] ?? match[3] ?? match[4] ?? ''
    if (key) {
      attrs[key] = decodeHtmlEntities(rawVal)
    }
  }
  return attrs
}

/**
 * Extrai metadados OpenGraph / HTML padrão de uma string HTML.
 */
function parseHtmlMetadata(
  html: string,
  baseUrl: string
): {
  title?: string
  description?: string
  canonicalUrl?: string
  imageUrl?: string
} {
  let ogTitle: string | undefined
  let ogDescription: string | undefined
  let metaDescription: string | undefined
  let ogUrl: string | undefined
  let canonicalLink: string | undefined
  let ogImage: string | undefined

  const metaRegex = /<meta\b[^>]{1,2048}>/gi
  let metaMatch: RegExpExecArray | null
  while ((metaMatch = metaRegex.exec(html)) !== null) {
    const attrs = parseTagAttributes(metaMatch[0])
    const prop = (attrs['property'] ?? attrs['name'] ?? '').toLowerCase()
    const content = attrs['content']
    if (!prop || !content) continue

    if (prop === 'og:title' && !ogTitle) {
      ogTitle = content
    } else if (prop === 'og:description' && !ogDescription) {
      ogDescription = content
    } else if (prop === 'description' && !metaDescription) {
      metaDescription = content
    } else if (prop === 'og:url' && !ogUrl) {
      ogUrl = content
    } else if ((prop === 'og:image' || prop === 'og:image:url') && !ogImage) {
      ogImage = content
    }
  }

  const linkRegex = /<link\b[^>]{1,2048}>/gi
  let linkMatch: RegExpExecArray | null
  while ((linkMatch = linkRegex.exec(html)) !== null) {
    const attrs = parseTagAttributes(linkMatch[0])
    const rel = (attrs['rel'] ?? '').toLowerCase().split(/\s+/)
    if (rel.includes('canonical') && attrs['href']) {
      canonicalLink = attrs['href']
      break
    }
  }

  let htmlTitle: string | undefined
  const lowerHtml = html.toLowerCase()
  const titleStart = lowerHtml.indexOf('<title')
  if (titleStart !== -1) {
    const openEnd = html.indexOf('>', titleStart)
    const titleEnd = openEnd !== -1 ? lowerHtml.indexOf('</title>', openEnd) : -1
    if (openEnd !== -1 && titleEnd !== -1) {
      const rawTitle = html.slice(openEnd + 1, titleEnd).replace(/\s+/g, ' ').trim()
      if (rawTitle) {
        htmlTitle = decodeHtmlEntities(rawTitle)
      }
    }
  }

  const resolveUrl = (raw: string | undefined): string | undefined => {
    if (!raw) return undefined
    try {
      const resolved = new URL(raw, baseUrl)
      return resolved.protocol === 'http:' || resolved.protocol === 'https:' ? resolved.href : undefined
    } catch {
      return undefined
    }
  }

  return {
    title: ogTitle ?? htmlTitle,
    description: ogDescription ?? metaDescription,
    canonicalUrl: resolveUrl(ogUrl) ?? resolveUrl(canonicalLink) ?? baseUrl,
    imageUrl: resolveUrl(ogImage),
  }
}

/**
 * Gera automaticamente metadados de prévia de link (OpenGraph / HTML) a partir da primeira URL
 * encontrada em `text`.
 *
 * Nunca lança exceções em falhas de rede, timeout ou parse — retorna `undefined` graciosamente.
 */
export async function generateLinkPreview(
  text: string,
  options?: GenerateLinkPreviewOptions
): Promise<LinkPreviewInput | undefined> {
  try {
    const matchedUrl = extractFirstUrl(text)
    if (!matchedUrl) return undefined

    const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS
    const { response: res, finalUrl } = await safeFetch(matchedUrl, {
      timeoutMs,
      maxRedirects: 5,
      allowedProtocols: ['http:', 'https:'],
      fetchImpl: options?.fetchImpl,
      init: {
        method: 'GET',
        headers: {
          'user-agent': USER_AGENT,
          accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
        },
      },
    })

    if (!res.ok) return undefined

    const contentType = (res.headers.get('content-type') ?? '').toLowerCase()
    if (!contentType.includes('text/html') && !contentType.includes('application/xhtml+xml')) {
      return undefined
    }

    const html = await readLimitedText(res, MAX_HTML_BYTES)
    if (!html) return undefined

    const effectiveUrl = res.url || finalUrl || matchedUrl
    const meta = parseHtmlMetadata(html, effectiveUrl)

    if (!meta.title && !meta.description && !meta.imageUrl) {
      return undefined
    }

    let jpegThumbnail: Uint8Array | undefined
    if (meta.imageUrl) {
      try {
        const { response: imgRes } = await safeFetch(meta.imageUrl, {
          timeoutMs: Math.min(timeoutMs, 2500),
          maxRedirects: 5,
          allowedProtocols: ['http:', 'https:'],
          fetchImpl: options?.fetchImpl,
          init: {
            method: 'GET',
            headers: { 'user-agent': USER_AGENT },
          },
        })
        const imgContentType = (imgRes.headers.get('content-type') ?? '').toLowerCase()
        if (imgRes.ok && imgContentType.startsWith('image/')) {
          jpegThumbnail = await readLimitedBytes(imgRes, MAX_THUMBNAIL_BYTES)
        }
      } catch {
        // Ignora falha ao baixar thumbnail — metadados textuais continuam válidos
      }
    }

    return {
      matchedText: matchedUrl,
      canonicalUrl: meta.canonicalUrl ?? effectiveUrl,
      ...(meta.title ? { title: meta.title } : {}),
      ...(meta.description ? { description: meta.description } : {}),
      ...(meta.imageUrl ? { originalThumbnailUrl: meta.imageUrl } : {}),
      ...(jpegThumbnail ? { jpegThumbnail } : {}),
    }
  } catch {
    return undefined
  }
}
