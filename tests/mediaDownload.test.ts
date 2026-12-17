import { describe, it, expect, vi, afterEach } from 'vitest'
import {
  MediaCrypto,
  downloadContentFromMessage,
  downloadMediaMessage,
  type WAMessage,
} from '../src/index.js'

afterEach(() => {
  vi.restoreAllMocks()
})

describe('Media Decryption & Download (downloadMediaMessage / downloadContentFromMessage)', () => {
  it('deve descriptografar corretamente mídias cifradas por MediaCrypto.encryptMedia para todos os tipos', () => {
    const types = ['image', 'video', 'audio', 'document', 'sticker'] as const

    for (const type of types) {
      const original = Buffer.from(`conteudo-original-de-teste-${type}-1234567890`)
      const encrypted = MediaCrypto.encryptMedia(new Uint8Array(original), type)

      const decrypted = MediaCrypto.decryptMedia(encrypted.ciphertext, encrypted.mediaKey, type, {
        fileSha256: encrypted.fileSha256,
        fileEncSha256: encrypted.fileEncSha256,
      })

      expect(Buffer.isBuffer(decrypted)).toBe(true)
      expect(decrypted.equals(original)).toBe(true)
    }
  })

  it('deve rejeitar mídia adulterada na validação de HMAC-SHA256 ou hash SHA-256', () => {
    const original = Buffer.from('arquivo-confidencial-do-crm')
    const encrypted = MediaCrypto.encryptMedia(new Uint8Array(original), 'document')

    // Adultera 1 byte do corpo cifrado
    const tamperedBody = new Uint8Array(encrypted.ciphertext)
    tamperedBody[0] = tamperedBody[0]! ^ 0xff
    expect(() =>
      MediaCrypto.decryptMedia(tamperedBody, encrypted.mediaKey, 'document')
    ).toThrow('Media HMAC verification failed')

    // Adultera 1 byte do trailer HMAC (últimos 10 bytes)
    const tamperedMac = new Uint8Array(encrypted.ciphertext)
    tamperedMac[tamperedMac.length - 1] = tamperedMac[tamperedMac.length - 1]! ^ 0x01
    expect(() =>
      MediaCrypto.decryptMedia(tamperedMac, encrypted.mediaKey, 'document')
    ).toThrow('Media HMAC verification failed')

    // Falha quando fileEncSha256 não confere
    expect(() =>
      MediaCrypto.decryptMedia(encrypted.ciphertext, encrypted.mediaKey, 'document', {
        fileEncSha256: new Uint8Array(32).fill(0),
      })
    ).toThrow('Media fileEncSha256 verification failed')

    // Falha quando fileSha256 não confere
    expect(() =>
      MediaCrypto.decryptMedia(encrypted.ciphertext, encrypted.mediaKey, 'document', {
        fileSha256: new Uint8Array(32).fill(1),
      })
    ).toThrow('Media fileSha256 verification failed')
  })

  it('deve baixar e descriptografar via downloadContentFromMessage retornando Readable stream com fallback para directPath', async () => {
    const original = Buffer.from('bytes-da-imagem-em-alta-resolucao')
    const encrypted = MediaCrypto.encryptMedia(new Uint8Array(original), 'image')

    const calledUrls: string[] = []
    const mockFetch = vi.fn(async (url: string | URL) => {
      const urlStr = String(url)
      calledUrls.push(urlStr)
      // Simula URL expirada (410) e sucesso via fallback no directPath em mmg.whatsapp.net
      const parsedUrl = new URL(urlStr)
      if (parsedUrl.hostname === 'expired-mmg.whatsapp.net') {
        return { ok: false, status: 410, arrayBuffer: async () => new ArrayBuffer(0) } as Response
      }
      return {
        ok: true,
        status: 200,
        arrayBuffer: async () =>
          encrypted.ciphertext.buffer.slice(
            encrypted.ciphertext.byteOffset,
            encrypted.ciphertext.byteOffset + encrypted.ciphertext.byteLength
          ),
      } as Response
    }) as unknown as typeof fetch

    const stream = await downloadContentFromMessage(
      {
        url: 'https://expired-mmg.whatsapp.net/v/old.enc',
        directPath: '/v/t62.7118-24/fresh.enc',
        mediaKey: Buffer.from(encrypted.mediaKey).toString('base64'),
        fileSha256: encrypted.fileSha256,
        fileEncSha256: encrypted.fileEncSha256,
      },
      'image',
      { fetchImpl: mockFetch }
    )

    const chunks: Buffer[] = []
    for await (const chunk of stream) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    }

    expect(calledUrls).toEqual([
      'https://expired-mmg.whatsapp.net/v/old.enc',
      'https://mmg.whatsapp.net/v/t62.7118-24/fresh.enc',
    ])
    expect(Buffer.concat(chunks).equals(original)).toBe(true)
  })

  it('deve baixar mídia desembrulhando envelopes (ephemeralMessage / viewOnceMessageV2) em downloadMediaMessage()', async () => {
    const originalAudio = Buffer.from('OggS-audio-ptt-criptografado')
    const encrypted = MediaCrypto.encryptMedia(new Uint8Array(originalAudio), 'audio')

    const mockFetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      arrayBuffer: async () =>
        encrypted.ciphertext.buffer.slice(
          encrypted.ciphertext.byteOffset,
          encrypted.ciphertext.byteOffset + encrypted.ciphertext.byteLength
        ),
    })) as unknown as typeof fetch

    const waMsg: WAMessage = {
      key: {
        remoteJid: '5511999999999@s.whatsapp.net',
        fromMe: false,
        id: 'MEDIA-001',
      },
      messageTimestamp: 1733002000,
      message: {
        ephemeralMessage: {
          message: {
            viewOnceMessageV2: {
              message: {
                audioMessage: {
                  url: 'https://mmg.whatsapp.net/v/t62.7117-24/ptt.enc',
                  mediaKey: encrypted.mediaKey,
                  fileSha256: encrypted.fileSha256,
                  fileEncSha256: encrypted.fileEncSha256,
                  mimetype: 'audio/ogg; codecs=opus',
                  ptt: true,
                  seconds: 7,
                },
              },
            },
          },
        },
      },
    }

    // Modo 'buffer' (incluindo 4º argumento opcional de compatibilidade estilo Baileys)
    const buf = await downloadMediaMessage(waMsg, 'buffer', { fetchImpl: mockFetch }, {})
    expect(Buffer.isBuffer(buf)).toBe(true)
    expect(buf.equals(originalAudio)).toBe(true)

    // Modo 'stream'
    const stream = await downloadMediaMessage(waMsg, 'stream', { fetchImpl: mockFetch })
    const chunks: Buffer[] = []
    for await (const c of stream) {
      chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c))
    }
    expect(Buffer.concat(chunks).equals(originalAudio)).toBe(true)
  })

  it('deve lançar erro descritivo quando a mensagem não contiver mídia baixável', async () => {
    const textMsg: WAMessage = {
      key: { remoteJid: '5511999999999@s.whatsapp.net', fromMe: false, id: 'TXT-1' },
      messageTimestamp: 1733002001,
      message: { conversation: 'Apenas texto' },
    }

    await expect(downloadMediaMessage(textMsg, 'buffer')).rejects.toThrow(
      'Message does not contain a downloadable media payload'
    )
  })

  it('deve fazer retry com backoff exponencial em erros transitórios de rede e HTTP 5xx/429/408', async () => {
    const original = Buffer.from('conteudo-historico-resiliente')
    const encrypted = MediaCrypto.encryptMedia(new Uint8Array(original), 'md-msg-hist')

    let calls = 0
    const mockFetch = vi.fn(async () => {
      calls++
      if (calls === 1) {
        throw new TypeError('fetch failed: ECONNRESET')
      }
      if (calls === 2) {
        return { ok: false, status: 503, arrayBuffer: async () => new ArrayBuffer(0) } as Response
      }
      if (calls === 3) {
        return { ok: false, status: 429, arrayBuffer: async () => new ArrayBuffer(0) } as Response
      }
      return {
        ok: true,
        status: 200,
        arrayBuffer: async () =>
          encrypted.ciphertext.buffer.slice(
            encrypted.ciphertext.byteOffset,
            encrypted.ciphertext.byteOffset + encrypted.ciphertext.byteLength
          ),
      } as Response
    }) as unknown as typeof fetch

    const stream = await downloadContentFromMessage(
      {
        directPath: '/v/t62.7118-24/hist-retry.enc',
        mediaKey: encrypted.mediaKey,
        fileSha256: encrypted.fileSha256,
        fileEncSha256: encrypted.fileEncSha256,
      },
      'md-msg-hist',
      {
        fetchImpl: mockFetch,
        maxRetries: 3,
        retryDelayMs: 5,
      }
    )

    const chunks: Buffer[] = []
    for await (const chunk of stream) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    }

    expect(calls).toBe(4)
    expect(Buffer.concat(chunks).equals(original)).toBe(true)
  })

  it('deve usar fallback para hosts de media_conn via refreshMediaConn (forceGet=false e depois true) quando mmg.whatsapp.net falha', async () => {
    const original = Buffer.from('chunk-baixado-via-host-alternativo')
    const encrypted = MediaCrypto.encryptMedia(new Uint8Array(original), 'md-msg-hist')

    const calledUrls: string[] = []
    const refreshCalls: boolean[] = []

    const refreshMediaConn = vi.fn(async (forceGet = false) => {
      refreshCalls.push(forceGet)
      if (!forceGet) {
        return {
          auth: 'auth-1',
          ttl: 3600,
          fetchDate: new Date(),
          hosts: [{ hostname: 'mmg-f1.whatsapp.net' }],
        }
      }
      return {
        auth: 'auth-2',
        ttl: 3600,
        fetchDate: new Date(),
        hosts: [{ hostname: 'mmg-f2.whatsapp.net' }],
      }
    })

    const mockFetch = vi.fn(async (url: string | URL) => {
      const urlStr = String(url)
      calledUrls.push(urlStr)
      const parsedUrl = new URL(urlStr)
      if (parsedUrl.hostname === 'mmg-f2.whatsapp.net') {
        return {
          ok: true,
          status: 200,
          arrayBuffer: async () =>
            encrypted.ciphertext.buffer.slice(
              encrypted.ciphertext.byteOffset,
              encrypted.ciphertext.byteOffset + encrypted.ciphertext.byteLength
            ),
        } as Response
      }
      return { ok: false, status: 503, arrayBuffer: async () => new ArrayBuffer(0) } as Response
    }) as unknown as typeof fetch

    const stream = await downloadContentFromMessage(
      {
        directPath: '/v/t62.7118-24/hist-fallback.enc',
        mediaKey: encrypted.mediaKey,
        fileSha256: encrypted.fileSha256,
        fileEncSha256: encrypted.fileEncSha256,
      },
      'md-msg-hist',
      {
        fetchImpl: mockFetch,
        maxRetries: 2,
        retryDelayMs: 5,
        refreshMediaConn,
      }
    )

    const chunks: Buffer[] = []
    for await (const chunk of stream) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    }

    expect(refreshCalls).toEqual([false, true])
    expect(calledUrls).toContain('https://mmg.whatsapp.net/v/t62.7118-24/hist-fallback.enc')
    expect(calledUrls).toContain('https://mmg-f1.whatsapp.net/v/t62.7118-24/hist-fallback.enc')
    expect(calledUrls).toContain('https://mmg-f2.whatsapp.net/v/t62.7118-24/hist-fallback.enc')
    expect(Buffer.concat(chunks).equals(original)).toBe(true)
  })

  it('não deve desperdiçar retries nem acionar refreshMediaConn em falhas determinísticas de integridade criptográfica', async () => {
    const original = Buffer.from('payload-adulterado')
    const encrypted = MediaCrypto.encryptMedia(new Uint8Array(original), 'md-msg-hist')
    const tampered = new Uint8Array(encrypted.ciphertext)
    tampered[0] = tampered[0]! ^ 0xff

    const mockFetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      arrayBuffer: async () =>
        tampered.buffer.slice(tampered.byteOffset, tampered.byteOffset + tampered.byteLength),
    })) as unknown as typeof fetch

    const refreshMediaConn = vi.fn(async () => ({
      auth: 'auth-unused',
      ttl: 3600,
      fetchDate: new Date(),
      hosts: [{ hostname: 'mmg-alt.whatsapp.net' }],
    }))

    await expect(
      downloadContentFromMessage(
        {
          directPath: '/v/t62.7118-24/tampered.enc',
          mediaKey: encrypted.mediaKey,
        },
        'md-msg-hist',
        {
          fetchImpl: mockFetch,
          maxRetries: 3,
          retryDelayMs: 5,
          refreshMediaConn,
        }
      )
    ).rejects.toThrow('Media HMAC verification failed')

    expect(mockFetch).toHaveBeenCalledTimes(1)
    expect(refreshMediaConn).not.toHaveBeenCalled()
  })

  it('deve normalizar hosts de mediaConn com múltiplas barras finais sem backtracking', async () => {
    const original = Buffer.from('conteudo-normalizacao-host')
    const encrypted = MediaCrypto.encryptMedia(new Uint8Array(original), 'image')
    const manySlashes = '/'.repeat(10000)

    const calledUrls: string[] = []
    const mockFetch = vi.fn(async (url: string | URL) => {
      const urlStr = String(url)
      calledUrls.push(urlStr)
      const parsedUrl = new URL(urlStr)
      if (parsedUrl.hostname === 'mmg-bare.whatsapp.net') {
        return {
          ok: true,
          status: 200,
          arrayBuffer: async () =>
            encrypted.ciphertext.buffer.slice(
              encrypted.ciphertext.byteOffset,
              encrypted.ciphertext.byteOffset + encrypted.ciphertext.byteLength
            ),
        } as Response
      }
      return { ok: false, status: 503, arrayBuffer: async () => new ArrayBuffer(0) } as Response
    }) as unknown as typeof fetch

    const stream = await downloadContentFromMessage(
      {
        directPath: 'v/t62.7118-24/normalized.enc',
        mediaKey: encrypted.mediaKey,
        fileSha256: encrypted.fileSha256,
        fileEncSha256: encrypted.fileEncSha256,
      },
      'image',
      {
        fetchImpl: mockFetch,
        mediaConn: {
          auth: 'auth-test',
          ttl: 3600,
          fetchDate: new Date(),
          hosts: [
            { hostname: `https://mmg-proto.whatsapp.net${manySlashes}` },
            { hostname: `mmg-bare.whatsapp.net${manySlashes}` },
          ],
        },
      }
    )

    const chunks: Buffer[] = []
    for await (const chunk of stream) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    }

    expect(calledUrls).toEqual([
      'https://mmg.whatsapp.net/v/t62.7118-24/normalized.enc',
      'https://mmg-proto.whatsapp.net/v/t62.7118-24/normalized.enc',
      'https://mmg-bare.whatsapp.net/v/t62.7118-24/normalized.enc',
    ])
    expect(Buffer.concat(chunks).equals(original)).toBe(true)
  })
})
