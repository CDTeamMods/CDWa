import { describe, it, expect, vi, afterEach } from 'vitest'
import { promises as fs } from 'fs'
import os from 'os'
import path from 'path'
import protobuf from 'protobufjs'
import { sha256 } from '@noble/hashes/sha2.js'
import makeWASocket, {
  useSecureAuthState,
  BinaryProtocol,
  CryptoEngine,
  MessageBuilder,
  decodeWAMessage,
  encodeWAMessage,
  normalizeMessageContent,
  decodeIncomingMessageNode,
  downloadAudioStickerMedia,
  downloadMediaMessage,
  injectStickerExif,
  extractStickerExif,
  type BinaryNode,
  type EncryptedMediaResult,
  type MediaType,
} from '../src/index.js'

const tempDirs: string[] = []

async function createTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cdwa-audio-sticker-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true })
  }
})

/**
 * Cria um container RIFF WebP mínimo válido com VP8X + ANIM (figurinha animada)
 * ou VP8 simples (sem VP8X) para testar injeção e leitura de EXIF.
 */
function createMinimalWebP(mode: 'animated-vp8x' | 'simple-vp8' = 'animated-vp8x'): Uint8Array {
  const writeFourCC = (buf: Uint8Array, offset: number, fourCC: string) => {
    for (let i = 0; i < 4; i++) buf[offset + i] = fourCC.charCodeAt(i)
  }
  const writeU32LE = (buf: Uint8Array, offset: number, val: number) => {
    buf[offset] = val & 0xff
    buf[offset + 1] = (val >>> 8) & 0xff
    buf[offset + 2] = (val >>> 16) & 0xff
    buf[offset + 3] = (val >>> 24) & 0xff
  }

  if (mode === 'animated-vp8x') {
    const vp8xPayload = new Uint8Array(10)
    vp8xPayload[0] = 0x02 // ANIMATION flag
    // 512x512 => width-1 = 511 (0x01ff), height-1 = 511 (0x01ff)
    vp8xPayload[4] = 0xff
    vp8xPayload[5] = 0x01
    vp8xPayload[7] = 0xff
    vp8xPayload[8] = 0x01

    const animPayload = new Uint8Array(6) // bgra (4b) + loop count (2b)
    const bodyLen = 4 + (8 + vp8xPayload.length) + (8 + animPayload.length)
    const out = new Uint8Array(8 + bodyLen)
    writeFourCC(out, 0, 'RIFF')
    writeU32LE(out, 4, bodyLen)
    writeFourCC(out, 8, 'WEBP')
    writeFourCC(out, 12, 'VP8X')
    writeU32LE(out, 16, vp8xPayload.length)
    out.set(vp8xPayload, 20)
    writeFourCC(out, 30, 'ANIM')
    writeU32LE(out, 34, animPayload.length)
    out.set(animPayload, 38)
    return out
  }

  // VP8 keyframe mínimo com assinatura 0x9d 0x01 0x2a e dimensões 512x512
  const vp8Payload = new Uint8Array(10)
  vp8Payload[3] = 0x9d
  vp8Payload[4] = 0x01
  vp8Payload[5] = 0x2a
  vp8Payload[6] = 0x00 // 512 LE = 0x0200
  vp8Payload[7] = 0x02
  vp8Payload[8] = 0x00
  vp8Payload[9] = 0x02

  const bodyLen = 4 + (8 + vp8Payload.length)
  const out = new Uint8Array(8 + bodyLen)
  writeFourCC(out, 0, 'RIFF')
  writeU32LE(out, 4, bodyLen)
  writeFourCC(out, 8, 'WEBP')
  writeFourCC(out, 12, 'VP8 ')
  writeU32LE(out, 16, vp8Payload.length)
  out.set(vp8Payload, 20)
  return out
}

function buildUsyncDevicesResult(
  iqId: string,
  users: Array<{ jid: string; devices: number[] }>
): BinaryNode {
  return BinaryProtocol.createNode('iq', { id: iqId, type: 'result', from: 's.whatsapp.net' }, [
    BinaryProtocol.createNode('usync', { mode: 'query', last: 'true', index: '0' }, [
      BinaryProtocol.createNode(
        'list',
        {},
        users.map((u) =>
          BinaryProtocol.createNode('user', { jid: u.jid }, [
            BinaryProtocol.createNode('devices', {}, [
              BinaryProtocol.createNode(
                'device-list',
                {},
                u.devices.map((id) => BinaryProtocol.createNode('device', { id: String(id) }))
              ),
            ]),
          ])
        )
      ),
    ]),
  ])
}

describe('Figurinhas com Áudio (Sound Stickers / audioStickerMessage)', () => {
  it('injeta e extrai EXIF com sound-sha256 em WebP animado e WebP simples', () => {
    const animated = createMinimalWebP('animated-vp8x')
    const injected = injectStickerExif(animated, {
      'sticker-pack-id': 'pack-123',
      'sticker-pack-name': 'Meus Sons',
      'sticker-pack-publisher': 'CDWA',
      emojis: ['🔊', '🔥'],
      'sound-sha256': 'YWJjMTIz',
    })

    // Verifica flag EXIF (0x08) e preservação da flag ANIM (0x02) no VP8X
    expect(injected[20]! & 0x08).toBe(0x08)
    expect(injected[20]! & 0x02).toBe(0x02)

    const extracted = extractStickerExif(injected)
    expect(extracted).toEqual({
      'sticker-pack-id': 'pack-123',
      'sticker-pack-name': 'Meus Sons',
      'sticker-pack-publisher': 'CDWA',
      emojis: ['🔊', '🔥'],
      'sound-sha256': 'YWJjMTIz',
    })

    // Atualiza sound-sha256 preservando metadados existentes
    const updated = injectStickerExif(injected, { 'sound-sha256': 'bmV3LWhhc2g=' })
    const extractedUpdated = extractStickerExif(updated)
    expect(extractedUpdated?.['sticker-pack-name']).toBe('Meus Sons')
    expect(extractedUpdated?.['sound-sha256']).toBe('bmV3LWhhc2g=')

    // Upgrade automático de VP8 simples para VP8X + EXIF
    const simple = createMinimalWebP('simple-vp8')
    const simpleWithExif = injectStickerExif(simple, { 'sound-sha256': 'c2ltcGxl' })
    expect(String.fromCharCode(...simpleWithExif.subarray(12, 16))).toBe('VP8X')
    expect(extractStickerExif(simpleWithExif)?.['sound-sha256']).toBe('c2ltcGxl')

    // Buffer não-RIFF é retornado inalterado sem lançar erro
    const rawNonWebp = new Uint8Array([1, 2, 3, 4, 5])
    expect(injectStickerExif(rawNonWebp, { 'sound-sha256': 'x' })).toBe(rawNonWebp)
    expect(extractStickerExif(rawNonWebp)).toBeNull()
  })

  it('codifica e decodifica o wire format Protobuf (campo 134 -> FutureProof -> stickerMessage 26 -> emojis 25 + audioMessage 26)', () => {
    const stickerSha = new Uint8Array(32).fill(1)
    const audioSha = new Uint8Array(32).fill(2)
    const mediaKey = new Uint8Array(32).fill(3)

    const encoded = encodeWAMessage({
      audioStickerMessage: {
        message: {
          stickerMessage: {
            url: 'https://mmg.whatsapp.net/mms/image/sticker',
            directPath: '/mms/image/sticker',
            mimetype: 'image/webp',
            width: 512,
            height: 512,
            isAnimated: true,
            fileLength: 12345,
            fileSha256: stickerSha,
            mediaKey,
            emojis: '🔊😂',
            audioMessage: {
              url: 'https://mmg.whatsapp.net/mms/audio/sound',
              directPath: '/mms/audio/sound',
              mimetype: 'audio/ogg; codecs=opus',
              seconds: 5,
              ptt: false,
              fileLength: 6789,
              fileSha256: audioSha,
              mediaKey,
            },
          },
        },
      },
    })

    // Verifica que o campo raiz no wire format é exatamente o field 134 (wire type 2)
    const reader = protobuf.Reader.create(encoded)
    const tag = reader.uint32()
    expect(tag >>> 3).toBe(134)
    expect(tag & 7).toBe(2)

    const decoded = decodeWAMessage(encoded)
    expect(decoded.audioStickerMessage?.message?.stickerMessage?.emojis).toBe('🔊😂')
    expect(decoded.audioStickerMessage?.message?.stickerMessage?.isAnimated).toBe(true)
    expect(decoded.audioStickerMessage?.message?.stickerMessage?.audioMessage?.seconds).toBe(5)
    expect(decoded.audioStickerMessage?.message?.stickerMessage?.audioMessage?.mimetype).toBe(
      'audio/ogg; codecs=opus'
    )

    // normalizeMessageContent desembrulha audioStickerMessage automaticamente
    const unwrapped = normalizeMessageContent(decoded)
    expect(unwrapped?.stickerMessage?.emojis).toBe('🔊😂')
    expect(unwrapped?.stickerMessage?.audioMessage?.directPath).toBe('/mms/audio/sound')
  })

  it('MessageBuilder.buildProtoMessage e buildMessageNode montam figurinha com áudio, injetam sound-sha256 e respeitam injectExif: false', async () => {
    const webp = createMinimalWebP('animated-vp8x')
    const audio = new TextEncoder().encode('OggS-fake-opus-audio-stream')
    const expectedSoundSha = Buffer.from(sha256(audio)).toString('base64')

    const uploadedTypes: MediaType[] = []
    const built = await MessageBuilder.buildProtoMessage(
      {
        audioSticker: {
          sticker: webp,
          audio,
          seconds: 3,
          emojis: ['🔊'],
          packName: 'Pack Teste',
          packPublisher: 'CDWA',
        },
      },
      {
        uploadMedia: async (_enc, mediaType) => {
          uploadedTypes.push(mediaType)
          return {
            url: `https://mmg.whatsapp.net/mms/${mediaType}/uploaded`,
            directPath: `/mms/${mediaType}/uploaded`,
            mediaKeyTimestamp: 1700000000,
          }
        },
      }
    )

    expect(built.stanzaType).toBe('media')
    expect(built.mediaTypeAttr).toBe('sticker')
    expect(uploadedTypes.sort()).toEqual(['audio', 'sticker'])

    const stickerMsg = built.protoMessage.audioStickerMessage?.message?.stickerMessage
    expect(stickerMsg).toBeDefined()
    expect(stickerMsg?.isAnimated).toBe(true)
    expect(stickerMsg?.emojis).toBe('🔊')
    expect(stickerMsg?.fileLength).toBeGreaterThan(webp.length) // EXIF foi injetado
    expect(stickerMsg?.audioMessage?.seconds).toBe(3)
    expect(stickerMsg?.audioMessage?.mimetype).toBe('audio/ogg; codecs=opus')
    expect(Buffer.from(stickerMsg!.audioMessage!.fileSha256!).toString('base64')).toBe(
      expectedSoundSha
    )

    // Com injectExif: false, o tamanho do WebP permanece intacto
    const builtNoExif = await MessageBuilder.buildProtoMessage({
      audioSticker: {
        sticker: webp,
        audio,
        injectExif: false,
      },
    })
    expect(
      builtNoExif.protoMessage.audioStickerMessage?.message?.stickerMessage?.fileLength
    ).toBe(webp.length)

    // buildMessageNode de baixo nível
    const { node } = await MessageBuilder.buildMessageNode('5511999999999@s.whatsapp.net', {
      audioSticker: {
        sticker: webp,
        audio,
        seconds: 4,
      },
    })
    expect(node.attrs.type).toBe('media')
    expect(node.attrs.mediatype).toBe('sticker')
    const audioStickerNode = BinaryProtocol.getChildNode(node, 'audio_sticker')
    expect(audioStickerNode).toBeDefined()
    expect(BinaryProtocol.getChildNode(audioStickerNode!, 'audio')?.attrs.seconds).toBe(4)
  })

  it('envia, descriptografa via Signal E2EE e baixa ambos os arquivos com sendAudioSticker() + downloadAudioStickerMedia()', async () => {
    const aliceDir = await createTempDir()
    const bobDir = await createTempDir()

    const aliceAuth = await useSecureAuthState(aliceDir)
    const bobAuth = await useSecureAuthState(bobDir)

    aliceAuth.creds.me = { id: '5511111111111:1@s.whatsapp.net', name: 'Alice' }
    bobAuth.creds.me = { id: '5511222222222:1@s.whatsapp.net', name: 'Bob' }

    const alice = makeWASocket({
      auth: aliceAuth,
      safety: { simulateHumanBehavior: false, rateLimit: false },
    })
    const bob = makeWASocket({
      auth: bobAuth,
      safety: { simulateHumanBehavior: false, rateLimit: false },
    })

    const bobOneTimePreKey = CryptoEngine.generateKeyPair()
    await bobAuth.keys.set({ 'pre-key': { '42': bobOneTimePreKey } })
    const bobBundle = {
      registrationId: bobAuth.creds.registrationId,
      identityKey: bobAuth.creds.signedIdentityKey.public,
      signedPreKey: {
        keyId: bobAuth.creds.signedPreKey.keyId,
        public: bobAuth.creds.signedPreKey.public,
        signature: bobAuth.creds.signedPreKey.signature,
      },
      preKey: {
        keyId: 42,
        public: bobOneTimePreKey.public,
      },
    }
    const bobJid = '5511222222222@s.whatsapp.net'

    const sentNodes: BinaryNode[] = []
    vi.spyOn(alice.socket, 'sendNode').mockImplementation((node: BinaryNode) => {
      sentNodes.push(node)
    })
    vi.spyOn(alice.socket, 'query').mockImplementation(async (node: BinaryNode) => {
      if (node.tag === 'iq' && node.attrs.xmlns === 'usync') {
        const queryNode = BinaryProtocol.getChildNode(node, 'usync')
        const innerQuery = queryNode ? BinaryProtocol.getChildNode(queryNode, 'query') : undefined
        if (innerQuery && BinaryProtocol.getChildNode(innerQuery, 'devices')) {
          return buildUsyncDevicesResult(String(node.attrs.id), [
            { jid: bobJid, devices: [0] },
            { jid: '5511111111111@s.whatsapp.net', devices: [1] },
          ])
        }
      }
      throw new Error(`Unexpected IQ: ${node.attrs.xmlns}`)
    })

    // CDN em memória para upload e download
    const cdnStore = new Map<string, Uint8Array>()
    const uploadMedia = async (encrypted: EncryptedMediaResult, mediaType: MediaType) => {
      const directPath = `/mms/${mediaType}/${Buffer.from(encrypted.fileEncSha256).toString('hex').slice(0, 16)}`
      const url = `https://mmg.whatsapp.net${directPath}`
      cdnStore.set(url, encrypted.ciphertext)
      return { url, directPath, mediaKeyTimestamp: 1700000001 }
    }

    const webp = createMinimalWebP('animated-vp8x')
    const opusAudio = new TextEncoder().encode('OggS-real-sound-sticker-audio-payload')
    const expectedSoundSha = Buffer.from(sha256(opusAudio)).toString('base64')

    const sendRes = await alice.sendAudioSticker(
      bobJid,
      {
        sticker: webp,
        audio: opusAudio,
        seconds: 4,
        emojis: ['🔊', '😂'],
        packName: 'CDWA Sons',
        packPublisher: 'CDTeam',
      },
      {
        remoteBundle: bobBundle,
        uploadMedia,
      }
    )

    expect(sendRes.key.remoteJid).toBe(bobJid)
    expect(sendRes.message.audioStickerMessage?.message?.stickerMessage?.audioMessage?.seconds).toBe(4)

    const msgStanza = sentNodes.find((n) => n.tag === 'message')
    expect(msgStanza).toBeDefined()

    const participants = BinaryProtocol.getChildNode(msgStanza!, 'participants')
    const toBob = BinaryProtocol.getChildrenNodes(participants!, 'to').find(
      (n) => n.attrs.jid === bobJid
    )
    const encNode = BinaryProtocol.getChildNode(toBob!, 'enc')
    expect(encNode?.attrs.mediatype).toBe('sticker')
    expect(encNode?.attrs.type).toBe('pkmsg')

    // Bob recebe e descriptografa a stanza
    const incomingNode = BinaryProtocol.createNode(
      'message',
      {
        id: sendRes.messageId,
        from: '5511111111111:1@s.whatsapp.net',
        type: 'media',
        t: String(sendRes.messageTimestamp),
      },
      [encNode!]
    )

    const { message: received } = await decodeIncomingMessageNode(incomingNode, {
      signal: bob.signal,
      creds: bobAuth.creds,
    })

    const receivedSticker = received.message?.audioStickerMessage?.message?.stickerMessage
    expect(receivedSticker).toBeDefined()
    expect(receivedSticker?.emojis).toBe('🔊😂')
    expect(receivedSticker?.audioMessage?.seconds).toBe(4)

    const mockFetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input.toString()
      const data = cdnStore.get(url)
      if (!data) {
        return new Response(null, { status: 404 })
      }
      return new Response(Buffer.from(data), { status: 200 })
    }) as typeof fetch

    // downloadAudioStickerMedia baixa e valida HMAC/SHA-256 de ambos os arquivos
    const downloaded = await downloadAudioStickerMedia(received, { fetchImpl: mockFetch })
    expect(downloaded.audio.equals(Buffer.from(opusAudio))).toBe(true)

    const downloadedExif = extractStickerExif(downloaded.sticker)
    expect(downloadedExif?.['sound-sha256']).toBe(expectedSoundSha)
    expect(downloadedExif?.['sticker-pack-name']).toBe('CDWA Sons')
    expect(downloadedExif?.['sticker-pack-publisher']).toBe('CDTeam')

    // downloadMediaMessage também funciona desembrulhando audioStickerMessage -> WebP
    const stickerOnly = await downloadMediaMessage(received, 'buffer', { fetchImpl: mockFetch })
    expect(stickerOnly.equals(downloaded.sticker)).toBe(true)

    // Erro claro ao chamar downloadAudioStickerMedia em uma figurinha comum sem áudio
    await expect(
      downloadAudioStickerMedia({
        stickerMessage: {
          url: 'https://mmg.whatsapp.net/mms/image/plain',
          mediaKey: new Uint8Array(32),
        },
      })
    ).rejects.toThrow(/audio sticker payload/i)
  })
})
