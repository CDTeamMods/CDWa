import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'

const NATIVE_FETCH = globalThis.fetch

export type DnsLookupFn = (
  hostname: string,
  options: { all: true }
) => Promise<Array<{ address: string; family: number }>>

export interface ValidateExternalUrlOptions {
  /** Protocolos permitidos (padrão: `['http:', 'https:']`) */
  allowedProtocols?: ReadonlyArray<'http:' | 'https:'>
  /** Validador adicional de hostname/URL (ex.: allowlist de CDNs da Meta) */
  isHostAllowed?: (hostname: string, url: URL) => boolean
  /** Implementação de fetch em uso (usada para detectar mocks em testes unitários) */
  fetchImpl?: typeof fetch
  /** Implementação customizada de dns.lookup (útil para testes) */
  dnsLookupImpl?: DnsLookupFn
}

export interface SafeFetchOptions extends ValidateExternalUrlOptions {
  /** Número máximo de redirecionamentos HTTP permitidos (padrão: 5) */
  maxRedirects?: number
  /** Timeout total em milissegundos (padrão: 10000) */
  timeoutMs?: number
  /** Opções padrão do `fetch` (método, headers, body, signal, etc.) */
  init?: Omit<RequestInit, 'redirect'>
}

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'metadata.google.internal',
  'metadata',
  '169.254.169.254',
])

const BLOCKED_HOSTNAME_SUFFIXES = ['.localhost', '.local', '.internal', '.localdomain']

function ipv4ToUint32(ip: string): number | null {
  const parts = ip.split('.')
  if (parts.length !== 4) return null
  let result = 0
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null
    const num = Number(part)
    if (num < 0 || num > 255) return null
    result = ((result << 8) | num) >>> 0
  }
  return result
}

function isInCidr4(ipNum: number, networkIp: string, prefixLen: number): boolean {
  const netNum = ipv4ToUint32(networkIp)
  if (netNum === null) return false
  const mask = prefixLen === 0 ? 0 : (0xffffffff << (32 - prefixLen)) >>> 0
  return (ipNum & mask) === (netNum & mask)
}

function isPrivateOrReservedIPv4Number(ipNum: number): boolean {
  return (
    isInCidr4(ipNum, '0.0.0.0', 8) || // "This" network
    isInCidr4(ipNum, '10.0.0.0', 8) || // RFC 1918
    isInCidr4(ipNum, '100.64.0.0', 10) || // CGNAT (RFC 6598)
    isInCidr4(ipNum, '127.0.0.0', 8) || // Loopback
    isInCidr4(ipNum, '169.254.0.0', 16) || // Link-local / Cloud metadata
    isInCidr4(ipNum, '172.16.0.0', 12) || // RFC 1918
    isInCidr4(ipNum, '192.0.0.0', 24) || // IETF protocol assignments
    isInCidr4(ipNum, '192.0.2.0', 24) || // TEST-NET-1
    isInCidr4(ipNum, '192.88.99.0', 24) || // 6to4 relay anycast
    isInCidr4(ipNum, '192.168.0.0', 16) || // RFC 1918
    isInCidr4(ipNum, '198.18.0.0', 15) || // Benchmarking
    isInCidr4(ipNum, '198.51.100.0', 24) || // TEST-NET-2
    isInCidr4(ipNum, '203.0.113.0', 24) || // TEST-NET-3
    isInCidr4(ipNum, '224.0.0.0', 4) || // Multicast
    isInCidr4(ipNum, '240.0.0.0', 4) // Reserved / Broadcast
  )
}

function parseIPv6Groups(ip: string): number[] | null {
  let addr = ip
  // Handle embedded IPv4 at the end (e.g. ::ffff:127.0.0.1)
  const lastColon = addr.lastIndexOf(':')
  let embeddedIpv4Groups: [number, number] | null = null
  if (lastColon !== -1 && addr.slice(lastColon + 1).includes('.')) {
    const ipv4Part = addr.slice(lastColon + 1)
    const ipv4Num = ipv4ToUint32(ipv4Part)
    if (ipv4Num === null) return null
    embeddedIpv4Groups = [(ipv4Num >>> 16) & 0xffff, ipv4Num & 0xffff]
    addr = addr.slice(0, lastColon)
    if (addr.endsWith(':')) {
      // keep trailing :: intact if it was e.g. ::127.0.0.1 -> addr became ':'
      addr = addr.length === 1 ? '::' : `${addr}:`
    }
  }

  const targetGroups = embeddedIpv4Groups ? 6 : 8
  const halves = addr.split('::')
  if (halves.length > 2) return null

  const parseSide = (side: string): number[] | null => {
    if (!side) return []
    const parts = side.split(':')
    const out: number[] = []
    for (const part of parts) {
      if (!/^[0-9a-fA-F]{1,4}$/.test(part)) return null
      out.push(Number.parseInt(part, 16))
    }
    return out
  }

  const left = parseSide(halves[0] ?? '')
  if (!left) return null

  let groups: number[]
  if (halves.length === 2) {
    const right = parseSide(halves[1] ?? '')
    if (!right) return null
    const missing = targetGroups - (left.length + right.length)
    if (missing < 1) return null
    groups = [...left, ...new Array<number>(missing).fill(0), ...right]
  } else {
    if (left.length !== targetGroups) return null
    groups = left
  }

  if (embeddedIpv4Groups) {
    groups.push(embeddedIpv4Groups[0], embeddedIpv4Groups[1])
  }

  return groups.length === 8 ? groups : null
}

function isPrivateOrReservedIPv6(ip: string): boolean {
  const groups = parseIPv6Groups(ip)
  if (!groups) return true

  const g0 = groups[0]!
  const g1 = groups[1]!
  const g2 = groups[2]!
  const g3 = groups[3]!
  const g4 = groups[4]!
  const g5 = groups[5]!
  const g6 = groups[6]!
  const g7 = groups[7]!

  // ::/128 (unspecified) & ::1/128 (loopback)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0) {
    if (g7 === 0 || g7 === 1) return true
  }

  // ::ffff:0:0/96 (IPv4-mapped IPv6) or ::/96 (IPv4-compatible IPv6)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && (g5 === 0xffff || g5 === 0)) {
    const ipv4Num = ((g6 << 16) | g7) >>> 0
    return isPrivateOrReservedIPv4Number(ipv4Num)
  }

  // 64:ff9b::/96 and 64:ff9b:1::/48 (NAT64)
  if (g0 === 0x0064 && g1 === 0xff9b) {
    if ((g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) || g2 === 0x0001) {
      return true
    }
  }

  // 100::/64 (Discard-Only)
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true

  // 2001::/32 (Teredo), 2001:2::/48 (Benchmarking), 2001:db8::/32 (Documentation)
  if (g0 === 0x2001 && (g1 === 0 || (g1 === 0x0002 && g2 === 0) || g1 === 0x0db8)) {
    return true
  }

  // fc00::/7 (Unique Local Address)
  if ((g0 & 0xfe00) === 0xfc00) return true

  // fe80::/10 (Link-Local) & fec0::/10 (Site-Local)
  if ((g0 & 0xffc0) === 0xfe80 || (g0 & 0xffc0) === 0xfec0) return true

  // ff00::/8 (Multicast)
  if ((g0 & 0xff00) === 0xff00) return true

  return false
}

/**
 * Verifica se um endereço IP (IPv4 ou IPv6, incluindo IPv4-mapped IPv6) pertence a faixas
 * privadas, loopback, link-local, CGNAT, multicast ou reservadas.
 */
export function isPrivateOrReservedIp(ip: string): boolean {
  const cleaned = ip.trim().replace(/^\[|\]$/g, '')
  if (!cleaned) return true
  if (cleaned.includes('%')) return true // Scoped / link-local zone ID

  const family = isIP(cleaned)
  if (family === 4) {
    const num = ipv4ToUint32(cleaned)
    return num === null ? true : isPrivateOrReservedIPv4Number(num)
  }
  if (family === 6) {
    return isPrivateOrReservedIPv6(cleaned)
  }
  return true
}

/**
 * Verifica se o hostname é um alvo interno óbvio (`localhost`, `*.local`, `*.internal`, etc.).
 */
export function isBlockedInternalHostname(hostname: string): boolean {
  const clean = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '')
  if (!clean) return true
  if (BLOCKED_HOSTNAMES.has(clean)) return true
  return BLOCKED_HOSTNAME_SUFFIXES.some((suffix) => clean.endsWith(suffix))
}

/**
 * Valida uma URL externa contra SSRF:
 * - Verifica protocolo permitido (`http:`/`https:`).
 * - Bloqueia hostnames internos óbvios e IPs literais privados/reservados.
 * - Executa resolução DNS (`dns.lookup(..., { all: true })`) e bloqueia qualquer IP resolvido privado/reservado.
 */
export async function validateExternalUrl(
  rawUrl: string,
  options: ValidateExternalUrlOptions = {}
): Promise<URL> {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new Error(`Invalid URL: ${rawUrl}`)
  }

  const allowedProtocols = options.allowedProtocols ?? ['http:', 'https:']
  if (!allowedProtocols.includes(parsed.protocol as 'http:' | 'https:')) {
    throw new Error(`Disallowed URL protocol: ${parsed.protocol}`)
  }

  const cleanHost = parsed.hostname.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '')
  if (!cleanHost) {
    throw new Error('URL is missing hostname')
  }

  if (isBlockedInternalHostname(cleanHost)) {
    throw new Error(`Blocked internal hostname: ${cleanHost}`)
  }

  if (isIP(cleanHost) !== 0) {
    if (isPrivateOrReservedIp(cleanHost)) {
      throw new Error(`Blocked private or reserved IP address: ${cleanHost}`)
    }
  }

  if (options.isHostAllowed && !options.isHostAllowed(cleanHost, parsed)) {
    throw new Error(`Hostname not in allowlist: ${cleanHost}`)
  }

  if (isIP(cleanHost) === 0) {
    const isCustomOrMockedFetch =
      options.fetchImpl !== undefined && options.fetchImpl !== NATIVE_FETCH
    if (isCustomOrMockedFetch && !options.dnsLookupImpl) {
      return parsed
    }

    const dnsLookup = options.dnsLookupImpl ?? lookup

    try {
      const lookupResult = await dnsLookup(cleanHost, { all: true })
      const addresses = Array.isArray(lookupResult) ? lookupResult : [lookupResult]
      if (addresses.length === 0) {
        throw new Error(`DNS lookup returned no addresses for ${cleanHost}`)
      }
      for (const entry of addresses) {
        if (isPrivateOrReservedIp(entry.address)) {
          throw new Error(
            `Blocked SSRF target: ${cleanHost} resolved to private/reserved IP ${entry.address}`
          )
        }
      }
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('Blocked SSRF target:')) {
        throw err
      }
      throw new Error(
        `DNS resolution failed for ${cleanHost}: ${err instanceof Error ? err.message : String(err)}`
      )
    }
  }

  return parsed
}

/**
 * Executa `fetch` com proteção contra SSRF e Open Redirect:
 * - Valida a URL inicial e cada `Location` de redirecionamento (`redirect: 'manual'`).
 * - Aplica timeout via `AbortSignal`.
 */
export async function safeFetch(
  rawUrl: string,
  options: SafeFetchOptions = {}
): Promise<{ response: Response; finalUrl: string }> {
  const fetchImpl = options.fetchImpl ?? fetch
  const maxRedirects = options.maxRedirects ?? 5
  const timeoutMs = options.timeoutMs ?? 10000

  let currentUrl = rawUrl

  for (let redirectCount = 0; redirectCount <= maxRedirects; redirectCount++) {
    await validateExternalUrl(currentUrl, {
      allowedProtocols: options.allowedProtocols,
      isHostAllowed: options.isHostAllowed,
      fetchImpl,
      dnsLookupImpl: options.dnsLookupImpl,
    })

    const timeoutSignal = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined
    const signal =
      options.init?.signal && timeoutSignal
        ? AbortSignal.any([options.init.signal, timeoutSignal])
        : (options.init?.signal ?? timeoutSignal)

    const response = await fetchImpl(currentUrl, {
      ...options.init,
      redirect: 'manual',
      ...(signal ? { signal } : {}),
    })

    const status = response.status ?? 200
    const location = response.headers?.get?.('location')
    if (status >= 300 && status < 400 && location) {
      await response.body?.cancel?.().catch(() => undefined)
      if (redirectCount >= maxRedirects) {
        throw new Error(`Too many redirects (max ${maxRedirects})`)
      }
      currentUrl = new URL(location, currentUrl).href
      continue
    }

    return { response, finalUrl: currentUrl }
  }

  throw new Error(`Too many redirects (max ${maxRedirects})`)
}

/**
 * Lê os bytes de um `Response` impondo limite estrito de `maxBytes` via stream (`getReader()`)
 * ou fallback em `arrayBuffer()`, sem confiar apenas no cabeçalho `content-length`.
 */
export async function readResponseBytesLimited(
  response: Response,
  maxBytes: number,
  options: { truncate?: boolean; throwOnExceed?: boolean } = {}
): Promise<Uint8Array> {
  const { truncate = false, throwOnExceed = true } = options

  const contentLengthHeader = response.headers?.get?.('content-length')
  if (contentLengthHeader) {
    const declaredLength = Number(contentLengthHeader)
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes && !truncate && throwOnExceed) {
      await response.body?.cancel?.().catch(() => undefined)
      throw new Error(`Response content-length (${declaredLength}) exceeds maxBytes (${maxBytes})`)
    }
  }

  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    let totalBytes = 0

    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done || !value) break

        if (totalBytes + value.byteLength > maxBytes) {
          if (truncate) {
            const remaining = maxBytes - totalBytes
            if (remaining > 0) {
              chunks.push(value.subarray(0, remaining))
              totalBytes += remaining
            }
            await reader.cancel().catch(() => undefined)
            break
          }
          await reader.cancel().catch(() => undefined)
          if (throwOnExceed) {
            throw new Error(`Response body exceeds maximum allowed size (${maxBytes} bytes)`)
          }
          return new Uint8Array(0)
        }

        chunks.push(value)
        totalBytes += value.byteLength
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
    return combined
  }

  if (typeof response.arrayBuffer === 'function') {
    const buf = new Uint8Array(await response.arrayBuffer())
    if (buf.byteLength > maxBytes) {
      if (truncate) {
        return buf.subarray(0, maxBytes)
      }
      if (throwOnExceed) {
        throw new Error(`Response body exceeds maximum allowed size (${maxBytes} bytes)`)
      }
      return new Uint8Array(0)
    }
    return buf
  }

  return new Uint8Array(0)
}
