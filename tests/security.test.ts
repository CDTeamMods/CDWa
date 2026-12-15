import { describe, it, expect, vi, afterEach } from 'vitest'
import { gzipSync, deflateSync } from 'node:zlib'
import { mkdtempSync, rmSync, existsSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {
  isPrivateOrReservedIp,
  isBlockedInternalHostname,
  validateExternalUrl,
  safeFetch,
  readResponseBytesLimited,
} from '../src/utils/networkSecurity.js'
import { generateLinkPreview } from '../src/messages/linkPreview.js'
import { downloadContentFromMessage, MediaCrypto } from '../src/messages/media.js'
import { MessageBuilder } from '../src/messages/builder.js'
import { decodeHistorySync } from '../src/messages/proto.js'
import { EncryptedFileAuthState, initAuthCreds } from '../src/auth/index.js'
import { WhatsAppSocket } from '../src/socket/index.js'
import { NoiseCipherState } from '../src/crypto/noise.js'

describe('Security Protections', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  describe('SSRF & Open Redirect (networkSecurity / linkPreview / builder)', () => {
    it('deve identificar corretamente IPs privados, loopback, link-local, CGNAT e IPv4-mapped IPv6', () => {
      expect(isPrivateOrReservedIp('127.0.0.1')).toBe(true)
      expect(isPrivateOrReservedIp('10.0.0.1')).toBe(true)
      expect(isPrivateOrReservedIp('172.16.5.4')).toBe(true)
      expect(isPrivateOrReservedIp('192.168.1.10')).toBe(true)
      expect(isPrivateOrReservedIp('169.254.169.254')).toBe(true)
      expect(isPrivateOrReservedIp('100.64.0.1')).toBe(true)
      expect(isPrivateOrReservedIp('224.0.0.1')).toBe(true)
      expect(isPrivateOrReservedIp('0.0.0.0')).toBe(true)
      expect(isPrivateOrReservedIp('::1')).toBe(true)
      expect(isPrivateOrReservedIp('[::1]')).toBe(true)
      expect(isPrivateOrReservedIp('fe80::1')).toBe(true)
      expect(isPrivateOrReservedIp('fc00::1')).toBe(true)
      expect(isPrivateOrReservedIp('::ffff:127.0.0.1')).toBe(true)
      expect(isPrivateOrReservedIp('::ffff:169.254.169.254')).toBe(true)

      expect(isPrivateOrReservedIp('8.8.8.8')).toBe(false)
      expect(isPrivateOrReservedIp('1.1.1.1')).toBe(false)
      expect(isPrivateOrReservedIp('2606:4700:4700::1111')).toBe(false)
    })

    it('deve bloquear hostnames internos óbvios', () => {
      expect(isBlockedInternalHostname('localhost')).toBe(true)
      expect(isBlockedInternalHostname('sub.localhost')).toBe(true)
      expect(isBlockedInternalHostname('service.local')).toBe(true)
      expect(isBlockedInternalHostname('metadata.google.internal')).toBe(true)
      expect(isBlockedInternalHostname('example.com')).toBe(false)
    })

    it('deve bloquear resolução DNS que aponte para IP privado', async () => {
      await expect(
        validateExternalUrl('https://rebind.attacker.test/path', {
          dnsLookupImpl: async () => [{ address: '127.0.0.1', family: 4 }],
        })
      ).rejects.toThrow(/Blocked SSRF target/)

      await expect(
        validateExternalUrl('https://rebind6.attacker.test/path', {
          dnsLookupImpl: async () => [{ address: '::ffff:169.254.169.254', family: 6 }],
        })
      ).rejects.toThrow(/Blocked SSRF target/)
    })

    it('deve bloquear Open Redirect para IP privado ou hostname interno em safeFetch', async () => {
      const fetchMock = vi.fn().mockResolvedValueOnce({
        ok: false,
        status: 302,
        headers: new Headers({ location: 'http://169.254.169.254/latest/meta-data/' }),
      })

      await expect(
        safeFetch('https://public.example.com/start', {
          fetchImpl: fetchMock as unknown as typeof fetch,
          dnsLookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
        })
      ).rejects.toThrow(/Blocked/)

      expect(fetchMock).toHaveBeenCalledTimes(1)
    })

    it('deve limitar redirecionamentos em safeFetch ao máximo configurado', async () => {
      const fetchMock = vi.fn().mockResolvedValue({
        ok: false,
        status: 302,
        headers: new Headers({ location: 'https://public.example.com/loop' }),
      })

      await expect(
        safeFetch('https://public.example.com/start', {
          maxRedirects: 2,
          fetchImpl: fetchMock as unknown as typeof fetch,
          dnsLookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
        })
      ).rejects.toThrow(/Too many redirects/)

      expect(fetchMock).toHaveBeenCalledTimes(3)
    })

    it('generateLinkPreview deve bloquear URLs internas/privadas sem chamar fetch', async () => {
      const fetchMock = vi.fn()
      vi.stubGlobal('fetch', fetchMock)

      expect(await generateLinkPreview('Veja http://127.0.0.1:8080/admin')).toBeUndefined()
      expect(await generateLinkPreview('Veja http://169.254.169.254/latest/meta-data/')).toBeUndefined()
      expect(await generateLinkPreview('Veja http://localhost:3000/secret')).toBeUndefined()
      expect(await generateLinkPreview('Veja http://[::1]/secret')).toBeUndefined()
      expect(fetchMock).not.toHaveBeenCalled()
    })

    it('MessageBuilder deve bloquear SSRF ao resolver mídia via { url }', async () => {
      const fetchMock = vi.fn()
      vi.stubGlobal('fetch', fetchMock)

      await expect(
        MessageBuilder.buildProtoMessage({
          image: { url: 'http://169.254.169.254/latest/meta-data/' },
        })
      ).rejects.toThrow(/Blocked/)

      expect(fetchMock).not.toHaveBeenCalled()
    })

    it('readResponseBytesLimited deve rejeitar resposta que excede maxBytes via stream sem confiar apenas em content-length', async () => {
      const chunk = new Uint8Array(1024).fill(0x41)
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(chunk)
          controller.enqueue(chunk)
          controller.close()
        },
      })
      const response = new Response(stream, {
        status: 200,
        headers: { 'content-length': '10' }, // Header mentiroso
      })

      await expect(readResponseBytesLimited(response, 1500, { throwOnExceed: true })).rejects.toThrow(
        /exceeds maximum allowed size/
      )
    })
  })

  describe('Media Download Security (media.ts)', () => {
    it('deve rejeitar downloadable.url fora da allowlist da CDN da Meta/WhatsApp', async () => {
      const fetchMock = vi.fn()
      await expect(
        downloadContentFromMessage(
          {
            url: 'https://evil.attacker.example/payload.enc',
            mediaKey: new Uint8Array(32).fill(1),
          },
          'image',
          { fetchImpl: fetchMock as unknown as typeof fetch }
        )
      ).rejects.toThrow(/missing url and directPath/)

      expect(fetchMock).not.toHaveBeenCalled()
    })

    it('deve bloquear redirect de host permitido para host fora da allowlist', async () => {
      const fetchMock = vi.fn().mockResolvedValueOnce({
        ok: false,
        status: 302,
        headers: new Headers({ location: 'https://evil.attacker.example/steal' }),
      })

      await expect(
        downloadContentFromMessage(
          {
            url: 'https://mmg.whatsapp.net/v/t62.7118-24/media.enc',
            mediaKey: new Uint8Array(32).fill(1),
          },
          'image',
          { fetchImpl: fetchMock as unknown as typeof fetch }
        )
      ).rejects.toThrow(/Hostname not in allowlist/)
    })

    it('deve impor maxBytes no download de mídia via stream', async () => {
      const original = Buffer.from('conteudo-de-teste')
      const encrypted = MediaCrypto.encryptMedia(new Uint8Array(original), 'image')

      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encrypted.ciphertext)
          controller.close()
        },
      })

      const fetchMock = vi.fn().mockResolvedValueOnce(
        new Response(stream, {
          status: 200,
        })
      )

      await expect(
        downloadContentFromMessage(
          {
            url: 'https://mmg.whatsapp.net/v/t62.7118-24/media.enc',
            mediaKey: encrypted.mediaKey,
          },
          'image',
          {
            fetchImpl: fetchMock as unknown as typeof fetch,
            maxBytes: 16,
          }
        )
      ).rejects.toThrow(/exceeds maximum allowed size/)
    })
  })

  describe('Decompression Limits (ERR_BUFFER_TOO_LARGE)', () => {
    it('decodeHistorySync deve rejeitar payload gzip que exceda maxOutputLength', () => {
      const hugeZeroes = Buffer.alloc(65 * 1024 * 1024, 0)
      const compressed = gzipSync(hugeZeroes)

      expect(() => decodeHistorySync(new Uint8Array(compressed))).toThrow(/exceeds maxOutputLength/)
    })

    it('decodeHistorySync deve rejeitar payload zlib que exceda maxOutputLength', () => {
      const hugeZeroes = Buffer.alloc(65 * 1024 * 1024, 0)
      const compressed = deflateSync(hugeZeroes)

      expect(() => decodeHistorySync(new Uint8Array(compressed))).toThrow(/exceeds maxOutputLength/)
    })

    it('WhatsAppSocket deve emitir erro claro quando frame comprimido excede maxOutputLength', () => {
      const socket = new WhatsAppSocket()
      const key = new Uint8Array(32).fill(7)
      const writeCipher = new NoiseCipherState(key)
      const readCipher = new NoiseCipherState(key)

      ;(socket as unknown as { readCipher: NoiseCipherState }).readCipher = readCipher

      const hugeZeroes = Buffer.alloc(33 * 1024 * 1024, 0)
      const compressed = deflateSync(hugeZeroes)
      const frame = new Uint8Array(1 + compressed.length)
      frame[0] = 2 // flag de compressão zlib
      frame.set(compressed, 1)

      const ciphertext = writeCipher.encryptWithAd(new Uint8Array(0), frame)

      const errors: Error[] = []
      socket.on('error', (err: Error) => errors.push(err))

      ;(socket as unknown as { handleEncryptedFrame: (c: Uint8Array) => void }).handleEncryptedFrame(
        ciphertext
      )

      expect(errors.length).toBe(1)
      expect(errors[0]!.message).toContain('maxOutputLength')
    })
  })

  describe('Auth State Path Traversal & Randomness (auth/index.ts)', () => {
    it('deve sanitizar .. e \\ em EncryptedFileAuthState evitando escape do diretório', async () => {
      const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'cdwa-auth-sec-'))
      const authDir = path.join(tempRoot, 'auth')
      const outsideTarget = path.join(tempRoot, 'pwned.json')

      try {
        const state = new EncryptedFileAuthState(authDir)
        await state.save('../pwned', { secret: true })
        await state.save('..\\pwned2', { secret: true })

        expect(existsSync(outsideTarget)).toBe(false)
        expect(existsSync(path.join(tempRoot, 'pwned2.json'))).toBe(false)

        const loaded = await state.load<{ secret: boolean }>('../pwned')
        expect(loaded).toEqual({ secret: true })

        await expect(state.save('', { a: 1 })).rejects.toThrow(/Invalid auth state key/)
        await expect(state.save('bad\0key', { a: 1 })).rejects.toThrow(/Invalid auth state key/)
      } finally {
        rmSync(tempRoot, { recursive: true, force: true })
      }
    })

    it('initAuthCreds deve gerar registrationId criptograficamente aleatório no intervalo [1, 16383]', () => {
      const creds = initAuthCreds()
      expect(creds.registrationId).toBeGreaterThanOrEqual(1)
      expect(creds.registrationId).toBeLessThan(16384)
    })
  })
})
