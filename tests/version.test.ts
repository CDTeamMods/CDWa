import { describe, it, expect, vi, afterEach } from 'vitest'
import { createHash } from 'crypto'
import protobuf from 'protobufjs'
import {
  DEFAULT_WA_VERSION,
  WA_DICT_VERSION,
  WA_NOISE_HEADER,
  fetchLatestWaWebVersion,
  formatWAVersion,
  buildClientPayload,
  WhatsAppSocket,
  initAuthCreds,
  MODERN_BROWSERS,
  BrowserProfile,
} from '../src/index.js'

/**
 * Decodificador auxiliar de campos Protobuf para validar o wire-format do ClientPayload em testes.
 */
function readProtobufFields(bytes: Uint8Array): Map<number, Array<number | Uint8Array | string>> {
  const reader = protobuf.Reader.create(bytes)
  const fields = new Map<number, Array<number | Uint8Array | string>>()

  while (reader.pos < reader.len) {
    const tag = reader.uint32()
    const fieldNumber = tag >>> 3
    const wireType = tag & 7
    let value: number | Uint8Array | string

    if (wireType === 0) {
      value = Number(reader.uint64())
    } else if (wireType === 2) {
      value = reader.bytes()
    } else {
      reader.skipType(wireType)
      continue
    }

    const list = fields.get(fieldNumber) ?? []
    list.push(value)
    fields.set(fieldNumber, list)
  }

  return fields
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('WhatsApp Web Version & Protocol Update', () => {
  it('deve usar WA_DICT_VERSION = 3 e cabeçalho WA\\x06\\x03 no Noise Handshake', () => {
    expect(WA_DICT_VERSION).toBe(3)
    expect(Array.from(WA_NOISE_HEADER)).toEqual([87, 65, 6, 3])
  })

  it('deve definir DEFAULT_WA_VERSION atualizado e formatar corretamente', () => {
    expect(DEFAULT_WA_VERSION).toEqual([2, 3000, 1056755207])
    expect(formatWAVersion(DEFAULT_WA_VERSION)).toBe('2.3000.1056755207')
  })

  it('deve consultar a versão mais recente do WhatsApp Web a partir de sw.js', async () => {
    const mockFetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('self.__BUILD_INFO__={"client_revision":1056999999};', {
        status: 200,
        statusText: 'OK',
      })
    )

    const result = await fetchLatestWaWebVersion()
    expect(mockFetch).toHaveBeenCalledOnce()
    expect(result.isLatest).toBe(true)
    expect(result.version).toEqual([2, 3000, 1056999999])
    expect(result.error).toBeUndefined()
  })

  it('deve fazer fallback seguro para DEFAULT_WA_VERSION quando sw.js não contém client_revision', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('console.log("unexpected content")', { status: 200 })
    )

    const result = await fetchLatestWaWebVersion()
    expect(result.isLatest).toBe(false)
    expect(result.version).toEqual(DEFAULT_WA_VERSION)
    expect(result.error).toBeInstanceOf(Error)
  })

  it('deve fazer fallback seguro para DEFAULT_WA_VERSION em falha de rede ou HTTP erro', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Network unavailable'))

    const result = await fetchLatestWaWebVersion()
    expect(result.isLatest).toBe(false)
    expect(result.version).toEqual(DEFAULT_WA_VERSION)
    expect(result.error?.message).toContain('Network unavailable')
  })

  it('deve codificar ClientPayload Protobuf com a versão do WhatsApp Web configurada', () => {
    const customVersion: [number, number, number] = [2, 3000, 1056888888]
    const payload = buildClientPayload({ version: customVersion, countryCode: 'BR' })
    const topFields = readProtobufFields(payload)

    // field 5: userAgent, field 6: webInfo, field 12: connectType (1), field 13: connectReason (1)
    expect(topFields.get(12)).toEqual([1])
    expect(topFields.get(13)).toEqual([1])

    const userAgentBytes = topFields.get(5)?.[0]
    expect(userAgentBytes).toBeInstanceOf(Uint8Array)

    const uaFields = readProtobufFields(userAgentBytes as Uint8Array)
    expect(uaFields.get(1)).toEqual([14]) // Platform.WEB = 14

    const appVersionBytes = uaFields.get(2)?.[0]
    expect(appVersionBytes).toBeInstanceOf(Uint8Array)

    const appVersionFields = readProtobufFields(appVersionBytes as Uint8Array)
    expect(appVersionFields.get(1)).toEqual([2])
    expect(appVersionFields.get(2)).toEqual([3000])
    expect(appVersionFields.get(3)).toEqual([1056888888])
  })

  it('deve incluir devicePairingData com buildHash MD5 da versão quando ainda não autenticado', () => {
    const creds = initAuthCreds()
    const version: [number, number, number] = [2, 3000, 1056755207]
    const payload = buildClientPayload({
      version,
      auth: {
        creds,
        keys: {
          get: async () => ({}),
          set: async () => {},
        },
      },
    })

    const topFields = readProtobufFields(payload)
    const pairingBytes = topFields.get(19)?.[0]
    expect(pairingBytes).toBeInstanceOf(Uint8Array)

    const pairingFields = readProtobufFields(pairingBytes as Uint8Array)
    const buildHash = pairingFields.get(7)?.[0] as Uint8Array
    const expectedHash = createHash('md5').update('2.3000.1056755207').digest()
    expect(Buffer.from(buildHash).toString('hex')).toBe(expectedHash.toString('hex'))
  })

  it('deve incluir campos de login quando creds.me estiver presente', () => {
    const creds = initAuthCreds()
    creds.me = { id: '5511999999999:12@s.whatsapp.net', name: 'CDWA Test' }

    const payload = buildClientPayload({
      auth: {
        creds,
        keys: {
          get: async () => ({}),
          set: async () => {},
        },
      },
    })

    const topFields = readProtobufFields(payload)
    expect(topFields.get(1)).toEqual([5511999999999]) // username
    expect(topFields.get(3)).toEqual([1]) // passive = true
    expect(topFields.get(18)).toEqual([12]) // device = 12
    expect(topFields.get(33)).toEqual([1]) // pull = true
    expect(topFields.has(19)).toBe(false) // sem devicePairingData no login
  })

  it('deve expor waVersion padrão e customizada no WhatsAppSocket', () => {
    const defaultSocket = new WhatsAppSocket()
    expect(defaultSocket.waVersion).toEqual(DEFAULT_WA_VERSION)

    const customSocket = new WhatsAppSocket({ version: [2, 3000, 1056999000] })
    expect(customSocket.waVersion).toEqual([2, 3000, 1056999000])
  })

  it('deve conter perfis de navegadores modernos atualizados', () => {
    const chromeWin = MODERN_BROWSERS.find((b) => b.name === 'Chrome Windows')
    const edgeWin = MODERN_BROWSERS.find((b) => b.name === 'Edge Windows')

    expect(chromeWin?.version.startsWith('158.')).toBe(true)
    expect(edgeWin?.version.startsWith('158.')).toBe(true)

    const edgeUa = BrowserProfile.getUserAgent(edgeWin)
    expect(edgeUa).toContain('Edg/158.')
  })
})
