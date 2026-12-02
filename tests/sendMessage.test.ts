import { describe, it, expect, vi, afterEach } from 'vitest'
import { promises as fs } from 'fs'
import os from 'os'
import path from 'path'
import makeWASocket, {
  useSecureAuthState,
  BinaryProtocol,
  CryptoEngine,
  uploadEncryptedMediaToMeta,
  type BinaryNode,
  type MessagesUpsertEvent,
} from '../src/index.js'

const tempDirs: string[] = []

async function createTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cdwa-send-test-'))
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

function encodeBigEndian(value: number, byteLength: number): Uint8Array {
  const buf = new Uint8Array(byteLength)
  let v = value
  for (let i = byteLength - 1; i >= 0; i--) {
    buf[i] = v & 0xff
    v >>>= 8
  }
  return buf
}

describe('sendMessage E2EE Signal + Meta CDN Upload + Sticker/LinkPreview/PTT', () => {
  it('deve buscar PreKeyBundle via IQ, cifrar Protobuf com linkPreview via Signal E2EE e ser decriptado ponta-a-ponta pelo destinatário', async () => {
    const aliceDir = await createTempDir()
    const bobDir = await createTempDir()
    const aliceAuth = await useSecureAuthState(aliceDir)
    const bobAuth = await useSecureAuthState(bobDir)

    const aliceJid = '5511999999999@s.whatsapp.net'
    const bobJid = '5511888888888@s.whatsapp.net'

    const aliceSock = makeWASocket({
      auth: aliceAuth,
      safety: { rateLimit: false, simulateHumanBehavior: false },
    })
    const bobSock = makeWASocket({
      auth: bobAuth,
      safety: { rateLimit: false, simulateHumanBehavior: false },
    })

    await aliceSock.updateCreds({ registered: true, me: { id: aliceJid } })
    await bobSock.updateCreds({ registered: true, me: { id: bobJid } })

    const bobOneTimePreKey = CryptoEngine.generateKeyPair()
    await bobAuth.keys.set({ 'pre-key': { '42': bobOneTimePreKey } })

    const sentMessageNodes: BinaryNode[] = []

    // Intercepta `sendNode` de Alice: responde automaticamente ao `<iq xmlns="encrypt">` com o PreKeyBundle de Bob
    vi.spyOn(aliceSock.socket, 'sendNode').mockImplementation((node: BinaryNode) => {
      if (node.tag === 'iq' && node.attrs.xmlns === 'encrypt') {
        queueMicrotask(() => {
          aliceSock.socket.emit(
            'node',
            BinaryProtocol.createNode('iq', { id: String(node.attrs.id), type: 'result' }, [
              BinaryProtocol.createNode('list', {}, [
                BinaryProtocol.createNode('user', { jid: bobJid }, [
                  BinaryProtocol.createNode(
                    'registration',
                    {},
                    encodeBigEndian(bobAuth.creds.registrationId, 4)
                  ),
                  BinaryProtocol.createNode('identity', {}, bobAuth.creds.signedIdentityKey.public),
                  BinaryProtocol.createNode('skey', {}, [
                    BinaryProtocol.createNode(
                      'id',
                      {},
                      encodeBigEndian(bobAuth.creds.signedPreKey.keyId, 3)
                    ),
                    BinaryProtocol.createNode('value', {}, bobAuth.creds.signedPreKey.public),
                  ]),
                  BinaryProtocol.createNode('key', {}, [
                    BinaryProtocol.createNode('id', {}, encodeBigEndian(42, 3)),
                    BinaryProtocol.createNode('value', {}, bobOneTimePreKey.public),
                  ]),
                ]),
              ]),
            ])
          )
        })
        return
      }

      if (node.tag === 'message') {
        sentMessageNodes.push(node)
      }
    })

    const thumbBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3])
    const sent = await aliceSock.sendMessage(
      bobJid,
      {
        text: 'Veja a doc: https://cdteammods.github.io/CDWa/',
        linkPreview: {
          'matched-text': 'https://cdteammods.github.io/CDWa/',
          'canonical-url': 'https://cdteammods.github.io/CDWa/',
          title: 'CDWA Oficial',
          description: 'Biblioteca WhatsApp Web Multi-Device',
          jpegThumbnail: thumbBytes,
        },
      },
      { timestamp: 1733001000 }
    )

    // Verifica retorno estruturado { key, messageTimestamp, messageId, message }
    expect(sent.messageId).toMatch(/^3EB0/)
    expect(sent.key).toEqual({
      id: sent.messageId,
      remoteJid: bobJid,
      fromMe: true,
    })
    expect(sent.messageTimestamp).toBe(1733001000)
    expect(sent.message.extendedTextMessage?.title).toBe('CDWA Oficial')

    // Verifica stanza E2EE enviada (<enc v="2" type="pkmsg">)
    expect(sentMessageNodes).toHaveLength(1)
    const encNode = BinaryProtocol.getChildNode(sentMessageNodes[0]!, 'enc')
    expect(encNode?.attrs.v).toBe('2')
    expect(encNode?.attrs.type).toBe('pkmsg')
    expect(encNode?.content).toBeInstanceOf(Uint8Array)

    // Entrega a stanza cifrada diretamente no socket de Bob para provar round-trip E2EE real!
    const bobReceived = new Promise<MessagesUpsertEvent>((resolve) => {
      bobSock.once('messages.upsert', (e: MessagesUpsertEvent) => resolve(e))
    })
    bobSock.socket.emit('node', {
      ...sentMessageNodes[0]!,
      attrs: { ...sentMessageNodes[0]!.attrs, from: aliceJid, notify: 'Alice' },
    })

    const upsert = await bobReceived
    expect(upsert.type).toBe('notify')
    expect(upsert.messages[0]!.message?.extendedTextMessage?.text).toBe(
      'Veja a doc: https://cdteammods.github.io/CDWa/'
    )
    expect(upsert.messages[0]!.message?.extendedTextMessage?.title).toBe('CDWA Oficial')
    expect(upsert.messages[0]!.message?.extendedTextMessage?.canonicalUrl).toBe(
      'https://cdteammods.github.io/CDWa/'
    )
    expect(Array.from(upsert.messages[0]!.message!.extendedTextMessage!.jpegThumbnail!)).toEqual(
      Array.from(thumbBytes)
    )

    // Segunda mensagem para o mesmo destinatário deve reutilizar a sessão Double Ratchet (`msg`, sem novo IQ encrypt)
    const sent2 = await aliceSock.sendMessage(bobJid, 'Segunda mensagem na sessão ativa')
    expect(sent2.key.fromMe).toBe(true)
    const encNode2 = BinaryProtocol.getChildNode(sentMessageNodes[1]!, 'enc')
    expect(encNode2?.attrs.type).toBe('msg')
  })

  it('deve consultar media_conn, fazer upload da mídia cifrada na CDN da Meta e incluir url/directPath em sticker e áudio PTT com seconds', async () => {
    const aliceDir = await createTempDir()
    const bobDir = await createTempDir()
    const aliceAuth = await useSecureAuthState(aliceDir)
    const bobAuth = await useSecureAuthState(bobDir)

    const aliceJid = '5511999999999@s.whatsapp.net'
    const bobJid = '5511888888888@s.whatsapp.net'

    const aliceSock = makeWASocket({
      auth: aliceAuth,
      safety: { rateLimit: false, simulateHumanBehavior: false },
    })
    const bobSock = makeWASocket({
      auth: bobAuth,
      safety: { rateLimit: false, simulateHumanBehavior: false },
    })

    await aliceSock.updateCreds({ registered: true, me: { id: aliceJid } })
    await bobSock.updateCreds({ registered: true, me: { id: bobJid } })

    const bobBundle = {
      registrationId: bobAuth.creds.registrationId,
      identityKey: bobAuth.creds.signedIdentityKey.public,
      signedPreKey: {
        keyId: bobAuth.creds.signedPreKey.keyId,
        public: bobAuth.creds.signedPreKey.public,
      },
    }

    let mediaConnCalls = 0
    const sentMessages: BinaryNode[] = []

    vi.spyOn(aliceSock.socket, 'sendNode').mockImplementation((node: BinaryNode) => {
      if (node.tag === 'iq' && node.attrs.xmlns === 'w:m') {
        mediaConnCalls++
        queueMicrotask(() => {
          aliceSock.socket.emit(
            'node',
            BinaryProtocol.createNode('iq', { id: String(node.attrs.id), type: 'result' }, [
              BinaryProtocol.createNode('media_conn', { auth: 'cdn-auth-token-123', ttl: '3600' }, [
                BinaryProtocol.createNode('host', { hostname: 'mmg-test.whatsapp.net' }),
              ]),
            ])
          )
        })
        return
      }
      if (node.tag === 'message') {
        sentMessages.push(node)
      }
    })

    const uploadedUrls: string[] = []
    const fetchMock = vi.fn(async (url: string | URL) => {
      const urlStr = String(url)
      uploadedUrls.push(urlStr)
      const isAudio = urlStr.includes('/mms/audio/')
      return {
        ok: true,
        status: 200,
        json: async () => ({
          url: isAudio
            ? 'https://mmg-test.whatsapp.net/v/t62.7117-24/audio123.enc'
            : 'https://mmg-test.whatsapp.net/v/t62.15575-24/sticker123.enc',
          direct_path: isAudio
            ? '/v/t62.7117-24/audio123.enc'
            : '/v/t62.15575-24/sticker123.enc',
        }),
      }
    })
    vi.stubGlobal('fetch', fetchMock)

    // 1. Envia áudio PTT com `seconds`
    const audioRes = await aliceSock.sendMessage(
      bobJid,
      {
        audio: new Uint8Array([0x4f, 0x67, 0x67, 0x53, 1, 2, 3, 4]),
        ptt: true,
        seconds: 18,
      },
      { remoteBundle: bobBundle }
    )

    expect(audioRes.message.audioMessage?.ptt).toBe(true)
    expect(audioRes.message.audioMessage?.seconds).toBe(18)
    expect(audioRes.message.audioMessage?.url).toBe(
      'https://mmg-test.whatsapp.net/v/t62.7117-24/audio123.enc'
    )
    expect(audioRes.message.audioMessage?.directPath).toBe('/v/t62.7117-24/audio123.enc')
    expect(audioRes.message.audioMessage?.mimetype).toBe('audio/ogg; codecs=opus')
    expect(uploadedUrls[0]).toContain('https://mmg-test.whatsapp.net/mms/audio/')
    expect(uploadedUrls[0]).toContain('auth=cdn-auth-token-123')

    const audioEnc = BinaryProtocol.getChildNode(sentMessages[0]!, 'enc')
    expect(audioEnc?.attrs.mediatype).toBe('ptt')

    // 2. Envia Sticker WebP (deve reusar o cache de media_conn!)
    const stickerRes = await aliceSock.sendMessage(bobJid, {
      sticker: new Uint8Array([0x52, 0x49, 0x46, 0x46, 10, 20, 30]),
      width: 512,
      height: 512,
      isAnimated: true,
    })

    expect(mediaConnCalls).toBe(1) // Reutilizou cache de media_conn!
    expect(stickerRes.message.stickerMessage?.mimetype).toBe('image/webp')
    expect(stickerRes.message.stickerMessage?.url).toBe(
      'https://mmg-test.whatsapp.net/v/t62.15575-24/sticker123.enc'
    )
    expect(stickerRes.message.stickerMessage?.directPath).toBe('/v/t62.15575-24/sticker123.enc')
    expect(stickerRes.message.stickerMessage?.isAnimated).toBe(true)
    expect(uploadedUrls[1]).toContain('https://mmg-test.whatsapp.net/mms/image/')

    const stickerEnc = BinaryProtocol.getChildNode(sentMessages[1]!, 'enc')
    expect(stickerEnc?.attrs.mediatype).toBe('sticker')

    // Bob decripta o áudio e a figurinha recebidos ponta-a-ponta
    const bobGotAudio = new Promise<MessagesUpsertEvent>((r) => bobSock.once('messages.upsert', r))
    bobSock.socket.emit('node', {
      ...sentMessages[0]!,
      attrs: { ...sentMessages[0]!.attrs, from: aliceJid },
    })
    const audioUpsert = await bobGotAudio
    expect(audioUpsert.messages[0]!.message?.audioMessage?.seconds).toBe(18)
    expect(audioUpsert.messages[0]!.message?.audioMessage?.directPath).toBe(
      '/v/t62.7117-24/audio123.enc'
    )

    const bobGotSticker = new Promise<MessagesUpsertEvent>((r) => bobSock.once('messages.upsert', r))
    bobSock.socket.emit('node', {
      ...sentMessages[1]!,
      attrs: { ...sentMessages[1]!.attrs, from: aliceJid },
    })
    const stickerUpsert = await bobGotSticker
    expect(stickerUpsert.messages[0]!.message?.stickerMessage?.directPath).toBe(
      '/v/t62.15575-24/sticker123.enc'
    )
    expect(stickerUpsert.messages[0]!.message?.stickerMessage?.isAnimated).toBe(true)
  })

  it('deve cifrar mensagens de grupo com Sender Keys (skmsg) e retornar key com JID do grupo', async () => {
    const dir = await createTempDir()
    const auth = await useSecureAuthState(dir)
    const sock = makeWASocket({
      auth,
      safety: { rateLimit: false, simulateHumanBehavior: false },
    })
    await sock.updateCreds({ registered: true, me: { id: '5511999999999@s.whatsapp.net' } })

    const sentNodes: BinaryNode[] = []
    vi.spyOn(sock.socket, 'sendNode').mockImplementation((n: BinaryNode) => sentNodes.push(n))

    const groupJid = '120363042000000000@g.us'
    const res = await sock.sendMessage(groupJid, { text: 'Olá grupo!' })

    expect(res.key).toEqual({
      id: res.messageId,
      remoteJid: groupJid,
      fromMe: true,
    })
    expect(res.message.conversation).toBe('Olá grupo!')

    const encNode = BinaryProtocol.getChildNode(sentNodes[0]!, 'enc')
    expect(encNode?.attrs.type).toBe('skmsg')
    expect(encNode?.attrs.v).toBe('2')
    expect(encNode?.content).toBeInstanceOf(Uint8Array)
  })

  it('deve fazer fallback para o segundo host da CDN em uploadEncryptedMediaToMeta quando o primeiro falhar', async () => {
    const encrypted = {
      mediaKey: new Uint8Array(32).fill(1),
      ciphertext: new Uint8Array([1, 2, 3, 4]),
      fileSha256: new Uint8Array(32).fill(2),
      fileEncSha256: new Uint8Array(32).fill(3),
      mac: new Uint8Array(10).fill(4),
    }

    let attempts = 0
    const mockFetch = (async (url: string | URL) => {
      attempts++
      if (String(url).includes('bad-host')) {
        return { ok: false, status: 503, json: async () => ({}) } as unknown as Response
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          url: 'https://good-host.whatsapp.net/v/file.enc',
          direct_path: '/v/file.enc',
        }),
      } as unknown as Response
    }) as unknown as typeof fetch

    const uploaded = await uploadEncryptedMediaToMeta({
      encrypted,
      mediaType: 'image',
      mediaConn: {
        auth: 'tok',
        ttl: 3600,
        fetchDate: new Date(),
        hosts: [{ hostname: 'bad-host.whatsapp.net' }, { hostname: 'good-host.whatsapp.net' }],
      },
      fetchImpl: mockFetch,
    })

    expect(attempts).toBe(2)
    expect(uploaded.url).toBe('https://good-host.whatsapp.net/v/file.enc')
    expect(uploaded.directPath).toBe('/v/file.enc')
  })
})
