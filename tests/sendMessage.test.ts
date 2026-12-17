import { describe, it, expect, vi, afterEach } from 'vitest'
import { promises as fs } from 'fs'
import os from 'os'
import path from 'path'
import protobuf from 'protobufjs'
import makeWASocket, {
  useSecureAuthState,
  BinaryProtocol,
  CryptoEngine,
  ProtocolMessageType,
  encodeSignedDeviceIdentity,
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

function getParticipantEncNode(messageNode: BinaryNode, targetJid: string): BinaryNode | undefined {
  const participantsNode = BinaryProtocol.getChildNode(messageNode, 'participants')
  if (!participantsNode) return undefined
  const toNode = BinaryProtocol.getChildrenNodes(participantsNode, 'to').find(
    (n) => n.attrs.jid === targetJid
  )
  return toNode ? BinaryProtocol.getChildNode(toNode, 'enc') : undefined
}

function buildUsyncDevicesResult(iqId: string, users: Array<{ jid: string; devices: number[] }>): BinaryNode {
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
                u.devices.map((devId) => BinaryProtocol.createNode('device', { id: String(devId) }))
              ),
            ]),
          ])
        )
      ),
    ]),
  ])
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

    // Intercepta `sendNode` de Alice: responde automaticamente ao `<iq xmlns="usync">` e `<iq xmlns="encrypt">`
    vi.spyOn(aliceSock.socket, 'sendNode').mockImplementation((node: BinaryNode) => {
      if (node.tag === 'iq' && node.attrs.xmlns === 'usync') {
        queueMicrotask(() => {
          aliceSock.socket.emit(
            'node',
            buildUsyncDevicesResult(String(node.attrs.id), [
              { jid: bobJid, devices: [0] },
              { jid: aliceJid, devices: [0] },
            ])
          )
        })
        return
      }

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
        text: 'Veja a doc: https://cdwa.cdteambr.com/',
        linkPreview: {
          'matched-text': 'https://cdwa.cdteambr.com/',
          'canonical-url': 'https://cdwa.cdteambr.com/',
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

    // Verifica stanza E2EE enviada (<participants><to jid={bobJid}><enc v="2" type="pkmsg"/></to></participants>)
    expect(sentMessageNodes).toHaveLength(1)
    const encNode = getParticipantEncNode(sentMessageNodes[0]!, bobJid)
    expect(encNode?.attrs.v).toBe('2')
    expect(encNode?.attrs.type).toBe('pkmsg')
    expect(encNode?.content).toBeInstanceOf(Uint8Array)

    // Simula o servidor roteando o `<enc>` do `<to jid={bobJid}>` para o socket de Bob (round-trip E2EE real!)
    const bobReceived = new Promise<MessagesUpsertEvent>((resolve) => {
      bobSock.once('messages.upsert', (e: MessagesUpsertEvent) => resolve(e))
    })
    bobSock.socket.emit(
      'node',
      BinaryProtocol.createNode(
        'message',
        { ...sentMessageNodes[0]!.attrs, from: aliceJid, notify: 'Alice' },
        [encNode!]
      )
    )

    const upsert = await bobReceived
    expect(upsert.type).toBe('notify')
    expect(upsert.messages[0]!.message?.extendedTextMessage?.text).toBe(
      'Veja a doc: https://cdwa.cdteambr.com/'
    )
    expect(upsert.messages[0]!.message?.extendedTextMessage?.title).toBe('CDWA Oficial')
    expect(upsert.messages[0]!.message?.extendedTextMessage?.canonicalUrl).toBe(
      'https://cdwa.cdteambr.com/'
    )
    expect(Array.from(upsert.messages[0]!.message!.extendedTextMessage!.jpegThumbnail!)).toEqual(
      Array.from(thumbBytes)
    )

    // Segunda mensagem para o mesmo destinatário deve reutilizar a sessão Double Ratchet (`msg`, sem novo IQ encrypt)
    const sent2 = await aliceSock.sendMessage(bobJid, 'Segunda mensagem na sessão ativa')
    expect(sent2.key.fromMe).toBe(true)
    const encNode2 = getParticipantEncNode(sentMessageNodes[1]!, bobJid)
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
      if (node.tag === 'iq' && node.attrs.xmlns === 'usync') {
        queueMicrotask(() => {
          aliceSock.socket.emit(
            'node',
            buildUsyncDevicesResult(String(node.attrs.id), [
              { jid: bobJid, devices: [0] },
              { jid: aliceJid, devices: [0] },
            ])
          )
        })
        return
      }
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

    const audioEnc = getParticipantEncNode(sentMessages[0]!, bobJid)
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

    const stickerEnc = getParticipantEncNode(sentMessages[1]!, bobJid)
    expect(stickerEnc?.attrs.mediatype).toBe('sticker')

    // Bob decripta o áudio e a figurinha recebidos ponta-a-ponta
    const bobGotAudio = new Promise<MessagesUpsertEvent>((r) => bobSock.once('messages.upsert', r))
    bobSock.socket.emit(
      'node',
      BinaryProtocol.createNode('message', { ...sentMessages[0]!.attrs, from: aliceJid }, [
        audioEnc!,
      ])
    )
    const audioUpsert = await bobGotAudio
    expect(audioUpsert.messages[0]!.message?.audioMessage?.seconds).toBe(18)
    expect(audioUpsert.messages[0]!.message?.audioMessage?.directPath).toBe(
      '/v/t62.7117-24/audio123.enc'
    )

    const bobGotSticker = new Promise<MessagesUpsertEvent>((r) => bobSock.once('messages.upsert', r))
    bobSock.socket.emit(
      'node',
      BinaryProtocol.createNode('message', { ...sentMessages[1]!.attrs, from: aliceJid }, [
        stickerEnc!,
      ])
    )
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
    const groupJid = '120363042000000000@g.us'
    const selfJid = '5511999999999@s.whatsapp.net'
    vi.spyOn(sock.socket, 'sendNode').mockImplementation((n: BinaryNode) => {
      if (n.tag === 'iq' && n.attrs.xmlns === 'w:g2') {
        queueMicrotask(() => {
          sock.socket.emit(
            'node',
            BinaryProtocol.createNode('iq', { id: String(n.attrs.id), type: 'result' }, [
              BinaryProtocol.createNode('group', { id: groupJid, subject: 'Grupo Teste' }, [
                BinaryProtocol.createNode('participant', { jid: selfJid }),
              ]),
            ])
          )
        })
        return
      }
      if (n.tag === 'iq' && n.attrs.xmlns === 'usync') {
        queueMicrotask(() => {
          sock.socket.emit(
            'node',
            buildUsyncDevicesResult(String(n.attrs.id), [{ jid: selfJid, devices: [0] }])
          )
        })
        return
      }
      if (n.tag === 'message') {
        sentNodes.push(n)
      }
    })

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

  it('deve anexar <device-identity> com ADVSignedDeviceIdentity (incluindo accountSignatureKey) quando enviar <enc type="pkmsg"> e omitir em msg/skmsg', async () => {
    const aliceDir = await createTempDir()
    const bobDir = await createTempDir()
    const aliceAuth = await useSecureAuthState(aliceDir)
    const bobAuth = await useSecureAuthState(bobDir)

    const aliceJid = '5511999999999:7@s.whatsapp.net'
    const bobJid = '5511888888888@s.whatsapp.net'

    const primaryAccountKey = CryptoEngine.generateKeyPair()
    const devWriter = protobuf.Writer.create()
    devWriter.uint32(8).uint32(42)
    devWriter.uint32(16).uint64(1733000000)
    devWriter.uint32(24).uint32(7)
    const deviceDetails = devWriter.finish()

    const accountMsg = Buffer.concat([
      Buffer.from([6, 0]),
      Buffer.from(deviceDetails),
      Buffer.from(aliceAuth.creds.signedIdentityKey.public),
    ])
    const accountSignature = CryptoEngine.signCurve25519(primaryAccountKey.private, accountMsg)

    const deviceMsg = Buffer.concat([
      Buffer.from([6, 1]),
      Buffer.from(deviceDetails),
      Buffer.from(aliceAuth.creds.signedIdentityKey.public),
      Buffer.from(primaryAccountKey.public),
    ])
    const deviceSignature = CryptoEngine.signCurve25519(
      aliceAuth.creds.signedIdentityKey.private,
      deviceMsg
    )

    const account = {
      details: deviceDetails,
      accountSignatureKey: primaryAccountKey.public,
      accountSignature,
      deviceSignature,
    }

    // Verifica diferença entre includeSignatureKey = true (pkmsg) e false (pair-device-sign)
    const decodeAdv = (bytes: Uint8Array) => {
      const reader = protobuf.Reader.create(bytes)
      const fields: Record<number, Uint8Array> = {}
      while (reader.pos < reader.len) {
        const tag = reader.uint32()
        fields[tag >>> 3] = new Uint8Array(reader.bytes())
      }
      return fields
    }

    const withoutSigKey = decodeAdv(encodeSignedDeviceIdentity(account, false))
    expect(withoutSigKey[1]).toEqual(new Uint8Array(deviceDetails))
    expect(withoutSigKey[2]).toBeUndefined()
    expect(withoutSigKey[3]).toEqual(new Uint8Array(accountSignature))
    expect(withoutSigKey[4]).toEqual(new Uint8Array(deviceSignature))

    const withSigKey = decodeAdv(encodeSignedDeviceIdentity(account, true))
    expect(withSigKey[1]).toEqual(new Uint8Array(deviceDetails))
    expect(withSigKey[2]).toEqual(new Uint8Array(primaryAccountKey.public))
    expect(withSigKey[3]).toEqual(new Uint8Array(accountSignature))
    expect(withSigKey[4]).toEqual(new Uint8Array(deviceSignature))

    // Persiste creds.account no disco e recarrega para validar compatibilidade com BufferJSON
    const aliceInitSock = makeWASocket({ auth: aliceAuth })
    await aliceInitSock.updateCreds({
      registered: true,
      me: { id: aliceJid },
      account,
    })

    const reloadedAliceAuth = await useSecureAuthState(aliceDir)
    const aliceSock = makeWASocket({
      auth: reloadedAliceAuth,
      safety: { rateLimit: false, simulateHumanBehavior: false },
    })

    const sentMessages: BinaryNode[] = []
    const aliceBaseJid = '5511999999999@s.whatsapp.net'
    const groupJid = '120363042000000000@g.us'
    vi.spyOn(aliceSock.socket, 'sendNode').mockImplementation((node: BinaryNode) => {
      if (node.tag === 'iq' && node.attrs.xmlns === 'usync') {
        queueMicrotask(() => {
          aliceSock.socket.emit(
            'node',
            buildUsyncDevicesResult(String(node.attrs.id), [
              { jid: bobJid, devices: [0] },
              { jid: aliceBaseJid, devices: [7] },
            ])
          )
        })
        return
      }
      if (node.tag === 'iq' && node.attrs.xmlns === 'w:g2') {
        queueMicrotask(() => {
          aliceSock.socket.emit(
            'node',
            BinaryProtocol.createNode('iq', { id: String(node.attrs.id), type: 'result' }, [
              BinaryProtocol.createNode('group', { id: groupJid, subject: 'Grupo DevId' }, [
                BinaryProtocol.createNode('participant', { jid: aliceBaseJid }),
                BinaryProtocol.createNode('participant', { jid: bobJid }),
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

    const bobBundle = {
      registrationId: bobAuth.creds.registrationId,
      identityKey: bobAuth.creds.signedIdentityKey.public,
      signedPreKey: {
        keyId: bobAuth.creds.signedPreKey.keyId,
        public: bobAuth.creds.signedPreKey.public,
      },
    }

    // 1. Primeira mensagem 1:1 (pkmsg) -> DEVE conter <participants><to><enc type="pkmsg"> e <device-identity> com accountSignatureKey
    await aliceSock.sendMessage(bobJid, 'Primeira mensagem com device-identity', {
      remoteBundle: bobBundle,
    })
    expect(sentMessages).toHaveLength(1)
    const pkmsgStanza = sentMessages[0]!
    expect(getParticipantEncNode(pkmsgStanza, bobJid)?.attrs.type).toBe('pkmsg')

    const devIdNode = BinaryProtocol.getChildNode(pkmsgStanza, 'device-identity')
    expect(devIdNode).toBeDefined()
    expect(devIdNode!.attrs).toEqual({})
    expect(devIdNode!.content).toBeInstanceOf(Uint8Array)

    // Valida round-trip WABinary da stanza completa
    const decodedStanza = BinaryProtocol.decode(BinaryProtocol.encode(pkmsgStanza))
    const decodedDevIdNode = BinaryProtocol.getChildNode(decodedStanza, 'device-identity')
    expect(decodedDevIdNode?.content).toBeInstanceOf(Uint8Array)

    const parsedAdv = decodeAdv(decodedDevIdNode!.content as Uint8Array)
    expect(parsedAdv[1]).toEqual(new Uint8Array(deviceDetails))
    expect(parsedAdv[2]).toEqual(new Uint8Array(primaryAccountKey.public))
    expect(parsedAdv[3]).toEqual(new Uint8Array(accountSignature))
    expect(parsedAdv[4]).toEqual(new Uint8Array(deviceSignature))

    // Verifica criptograficamente que o destinatário consegue validar a assinatura do dispositivo
    expect(
      CryptoEngine.verifyCurve25519(
        parsedAdv[2]!,
        Buffer.concat([
          Buffer.from([6, 0]),
          Buffer.from(parsedAdv[1]!),
          Buffer.from(aliceAuth.creds.signedIdentityKey.public),
        ]),
        parsedAdv[3]!
      )
    ).toBe(true)

    // 2. Segunda mensagem 1:1 (msg, sessão já ativa) -> NÃO deve conter <device-identity>
    await aliceSock.sendMessage(bobJid, 'Segunda mensagem na mesma sessão')
    expect(sentMessages).toHaveLength(2)
    expect(getParticipantEncNode(sentMessages[1]!, bobJid)?.attrs.type).toBe('msg')
    expect(BinaryProtocol.getChildNode(sentMessages[1]!, 'device-identity')).toBeUndefined()

    // 3. Mensagem de grupo (skmsg + SKDM para Bob já em sessão `msg`, sem `pkmsg`) -> NÃO deve conter <device-identity>
    await aliceSock.sendMessage(groupJid, 'Mensagem de grupo')
    expect(sentMessages).toHaveLength(3)
    expect(BinaryProtocol.getChildNode(sentMessages[2]!, 'enc')?.attrs.type).toBe('skmsg')
    expect(getParticipantEncNode(sentMessages[2]!, bobJid)?.attrs.type).toBe('msg')
    expect(BinaryProtocol.getChildNode(sentMessages[2]!, 'device-identity')).toBeUndefined()
  })
})

describe('deleteMessage, editMessage e autoLinkPreview no WhatsAppClient', () => {
  async function setupPair(aliceConfigOverrides: { autoLinkPreview?: boolean } = {}) {
    const aliceDir = await createTempDir()
    const bobDir = await createTempDir()
    const aliceAuth = await useSecureAuthState(aliceDir)
    const bobAuth = await useSecureAuthState(bobDir)

    const aliceJid = '5511999999999@s.whatsapp.net'
    const bobJid = '5511888888888@s.whatsapp.net'
    const groupJid = '120363000000000000@g.us'

    const aliceSock = makeWASocket({
      auth: aliceAuth,
      safety: { rateLimit: false, simulateHumanBehavior: false },
      ...aliceConfigOverrides,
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

    const sentNodes: BinaryNode[] = []
    vi.spyOn(aliceSock.socket, 'sendNode').mockImplementation((node: BinaryNode) => {
      if (node.tag === 'iq' && node.attrs.xmlns === 'usync') {
        queueMicrotask(() => {
          aliceSock.socket.emit(
            'node',
            buildUsyncDevicesResult(String(node.attrs.id), [
              { jid: bobJid, devices: [0] },
              { jid: aliceJid, devices: [0] },
            ])
          )
        })
        return
      }
      if (node.tag === 'iq' && node.attrs.xmlns === 'w:g2') {
        queueMicrotask(() => {
          aliceSock.socket.emit(
            'node',
            BinaryProtocol.createNode('iq', { id: String(node.attrs.id), type: 'result', from: groupJid }, [
              BinaryProtocol.createNode('group', { id: '120363000000000000', subject: 'Grupo Teste' }, [
                BinaryProtocol.createNode('participant', { jid: aliceJid }),
                BinaryProtocol.createNode('participant', { jid: bobJid }),
              ]),
            ])
          )
        })
        return
      }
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
                ]),
              ]),
            ])
          )
        })
        return
      }
      if (node.tag === 'message') {
        sentNodes.push(node)
      }
    })

    return { aliceSock, bobSock, aliceJid, bobJid, groupJid, bobBundle, sentNodes }
  }

  it('deve enviar ProtocolMessage REVOKE via sock.deleteMessage(jid, key) e sock.sendMessage(jid, { delete: key }) em 1:1 e grupo', async () => {
    const { aliceSock, bobJid, groupJid, bobBundle, sentNodes } = await setupPair()

    const targetKey = {
      remoteJid: bobJid,
      id: '3EB0DELETETARGET01',
      fromMe: true,
    }

    const res1 = await aliceSock.deleteMessage(bobJid, targetKey, { remoteBundle: bobBundle })
    expect(res1.message.protocolMessage).toEqual({
      key: targetKey,
      type: ProtocolMessageType.REVOKE,
    })

    const res2 = await aliceSock.sendMessage(
      groupJid,
      {
        delete: {
          remoteJid: groupJid,
          id: '3EB0DELETETARGET02',
          fromMe: true,
        },
      }
    )
    expect(res2.message.protocolMessage?.type).toBe(ProtocolMessageType.REVOKE)
    expect(res2.message.protocolMessage?.key?.remoteJid).toBe(groupJid)
    expect(res2.message.protocolMessage?.key?.id).toBe('3EB0DELETETARGET02')

    const res3 = await aliceSock.deleteMessage(groupJid, {
      remoteJid: groupJid,
      id: '3EB0DELETETARGET03',
      fromMe: false,
      participant: bobJid,
    })
    expect(res3.message.protocolMessage?.type).toBe(ProtocolMessageType.REVOKE)
    expect(res3.message.protocolMessage?.key?.fromMe).toBe(false)

    await aliceSock.sendMessage(bobJid, { text: 'mensagem normal' }, { remoteBundle: bobBundle })

    expect(sentNodes).toHaveLength(4)
    expect(sentNodes[0]!.attrs.type).toBe('text')
    expect(sentNodes[0]!.attrs.edit).toBe('7')
    expect(sentNodes[1]!.attrs.to).toBe(groupJid)
    expect(sentNodes[1]!.attrs.edit).toBe('7')
    expect(BinaryProtocol.getChildNode(sentNodes[1]!, 'enc')?.attrs.type).toBe('skmsg')
    expect(sentNodes[2]!.attrs.to).toBe(groupJid)
    expect(sentNodes[2]!.attrs.edit).toBe('8')
    expect(sentNodes[3]!.attrs.edit).toBeUndefined()
  })

  it('deve enviar ProtocolMessage MESSAGE_EDIT via sock.editMessage(...) e sock.sendMessage(jid, { edit: key, text })', async () => {
    const { aliceSock, bobJid, groupJid, bobBundle, sentNodes } = await setupPair()

    const targetKey = {
      remoteJid: bobJid,
      id: '3EB0EDITTARGET01',
      fromMe: true,
    }

    const res1 = await aliceSock.editMessage(bobJid, targetKey, 'texto editado', {
      remoteBundle: bobBundle,
    })
    expect(res1.message.protocolMessage?.type).toBe(ProtocolMessageType.MESSAGE_EDIT)
    expect(res1.message.protocolMessage?.key).toEqual(targetKey)
    expect(res1.message.protocolMessage?.editedMessage).toEqual({
      conversation: 'texto editado',
    })

    const res2 = await aliceSock.sendMessage(groupJid, {
      edit: {
        remoteJid: groupJid,
        id: '3EB0EDITTARGET02',
        fromMe: true,
      },
      text: 'texto editado no grupo',
    })
    expect(res2.message.protocolMessage?.type).toBe(ProtocolMessageType.MESSAGE_EDIT)
    expect(res2.message.protocolMessage?.editedMessage).toEqual({
      conversation: 'texto editado no grupo',
    })

    expect(sentNodes).toHaveLength(2)
    expect(sentNodes[0]!.attrs.type).toBe('text')
    expect(sentNodes[0]!.attrs.edit).toBe('1')
    expect(sentNodes[1]!.attrs.to).toBe(groupJid)
    expect(sentNodes[1]!.attrs.edit).toBe('1')
    expect(BinaryProtocol.getChildNode(sentNodes[1]!, 'enc')?.attrs.type).toBe('skmsg')
  })

  it('deve gerar linkPreview automaticamente com autoLinkPreview via options e SocketConfig (com fetch mockado)', async () => {
    const mockFetch = vi.fn(async () => {
      return new Response(
        `<!doctype html>
        <html>
          <head>
            <meta property="og:title" content="Exemplo Oficial" />
            <meta property="og:description" content="Descrição da página de exemplo." />
            <link rel="canonical" href="https://exemplo.com/canonico" />
          </head>
          <body></body>
        </html>`,
        {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        }
      )
    })
    vi.stubGlobal('fetch', mockFetch)

    // 1. Por mensagem via options.autoLinkPreview: true
    const { aliceSock, bobJid, bobBundle } = await setupPair()
    const resOption = await aliceSock.sendMessage(
      bobJid,
      { text: 'Veja https://exemplo.com' },
      { autoLinkPreview: true, remoteBundle: bobBundle }
    )

    expect(mockFetch).toHaveBeenCalledTimes(1)
    expect(resOption.message.extendedTextMessage).toMatchObject({
      text: 'Veja https://exemplo.com',
      title: 'Exemplo Oficial',
      description: 'Descrição da página de exemplo.',
      matchedText: 'https://exemplo.com',
      canonicalUrl: 'https://exemplo.com/canonico',
    })

    // 2. Globalmente via SocketConfig { autoLinkPreview: true }
    const { aliceSock: autoSock, bobJid: bobJid2, bobBundle: bobBundle2 } = await setupPair({
      autoLinkPreview: true,
    })
    const resConfig = await autoSock.sendMessage(
      bobJid2,
      { text: 'Veja https://exemplo.com' },
      { remoteBundle: bobBundle2 }
    )

    expect(mockFetch).toHaveBeenCalledTimes(2)
    expect(resConfig.message.extendedTextMessage).toMatchObject({
      text: 'Veja https://exemplo.com',
      title: 'Exemplo Oficial',
      description: 'Descrição da página de exemplo.',
      matchedText: 'https://exemplo.com',
      canonicalUrl: 'https://exemplo.com/canonico',
    })
  })

  it('deve fazer upload na CDN apenas 1 vez com prepareMediaUpload e sendMessageBatch para múltiplos JIDs', async () => {
    const dir = await createTempDir()
    const auth = await useSecureAuthState(dir)
    const aliceJid = '5511999999999@s.whatsapp.net'
    const recipients = [
      '5511888888888@s.whatsapp.net',
      '5511777777777@s.whatsapp.net',
      '5511666666666@s.whatsapp.net',
    ]

    const aliceSock = makeWASocket({
      auth,
      safety: { rateLimit: false, simulateHumanBehavior: false },
    })
    await aliceSock.updateCreds({ registered: true, me: { id: aliceJid } })

    const recipientBundles = new Map<string, ReturnType<typeof CryptoEngine.generateKeyPair>>()
    for (const r of recipients) {
      recipientBundles.set(r, CryptoEngine.generateKeyPair())
    }

    vi.spyOn(aliceSock.socket, 'sendNode').mockImplementation((node: BinaryNode) => {
      if (node.tag === 'iq' && node.attrs.xmlns === 'usync') {
        const listNode = BinaryProtocol.getChildNode(
          BinaryProtocol.getChildNode(node, 'usync')!,
          'list'
        )
        const requestedUsers = BinaryProtocol.getChildrenNodes(listNode!, 'user').map((u) => ({
          jid: String(u.attrs.jid),
          devices: [0],
        }))
        queueMicrotask(() => {
          aliceSock.socket.emit('node', buildUsyncDevicesResult(String(node.attrs.id), requestedUsers))
        })
        return
      }

      if (node.tag === 'iq' && node.attrs.xmlns === 'encrypt') {
        const keyNode = BinaryProtocol.getChildNode(node, 'key')!
        const userNode = BinaryProtocol.getChildNode(keyNode, 'user')!
        const targetJid = String(userNode.attrs.jid)
        const identityPair = recipientBundles.get(targetJid) ?? CryptoEngine.generateKeyPair()
        const signedPreKey = CryptoEngine.generateKeyPair()
        const signedSig = CryptoEngine.signCurve25519(identityPair.private, signedPreKey.public)

        queueMicrotask(() => {
          aliceSock.socket.emit(
            'node',
            BinaryProtocol.createNode('iq', { id: node.attrs.id, type: 'result', from: 's.whatsapp.net' }, [
              BinaryProtocol.createNode('list', {}, [
                BinaryProtocol.createNode('user', { jid: targetJid }, [
                  BinaryProtocol.createNode('registration', {}, encodeBigEndian(1234, 4)),
                  BinaryProtocol.createNode('type', {}, new Uint8Array([5])),
                  BinaryProtocol.createNode('identity', {}, identityPair.public),
                  BinaryProtocol.createNode('skey', {}, [
                    BinaryProtocol.createNode('id', {}, encodeBigEndian(1, 3)),
                    BinaryProtocol.createNode('value', {}, signedPreKey.public),
                    BinaryProtocol.createNode('signature', {}, signedSig),
                  ]),
                ]),
              ]),
            ])
          )
        })
        return
      }
    })

    const mockFetch = vi.fn(async (url: string | URL) => {
      const parsedUrl = new URL(String(url))
      if (parsedUrl.hostname === 'mmg.whatsapp.net') {
        return new Response(
          JSON.stringify({
            url: 'https://mmg.whatsapp.net/v/t62.7118-24/batch-image.enc',
            direct_path: '/v/t62.7118-24/batch-image.enc',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      }
      return new Response(null, { status: 404 })
    })
    vi.stubGlobal('fetch', mockFetch)

    vi.spyOn(aliceSock, 'refreshMediaConn').mockResolvedValue({
      auth: 'media-auth-batch',
      ttl: 3600,
      fetchDate: new Date(),
      hosts: [{ hostname: 'mmg.whatsapp.net' }],
    })

    const imageBuffer = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4])
    const batchResults = await aliceSock.sendMessageBatch(
      recipients,
      { image: imageBuffer, caption: 'Lote CDN único', mimetype: 'image/jpeg' },
      { delayMs: 0 }
    )

    expect(mockFetch).toHaveBeenCalledTimes(1)
    expect(batchResults).toHaveLength(3)
    for (let i = 0; i < recipients.length; i++) {
      expect(batchResults[i]!.jid).toBe(recipients[i])
      expect(batchResults[i]!.error).toBeUndefined()
      expect(batchResults[i]!.result?.message.imageMessage).toMatchObject({
        url: 'https://mmg.whatsapp.net/v/t62.7118-24/batch-image.enc',
        directPath: '/v/t62.7118-24/batch-image.enc',
        caption: 'Lote CDN único',
        fileLength: imageBuffer.length,
      })
    }

    // Também valida prepareMediaUpload explícito + envio posterior com documento
    const docBuffer = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34])
    const preparedDoc = await aliceSock.prepareMediaUpload({
      document: docBuffer,
      mimetype: 'application/pdf',
      fileName: 'relatorio.pdf',
    })
    expect(mockFetch).toHaveBeenCalledTimes(2)

    const docBatch = await aliceSock.sendMessageBatch(recipients.slice(0, 2), preparedDoc)
    expect(mockFetch).toHaveBeenCalledTimes(2)
    expect(docBatch.every((r) => !r.error && r.result?.message.documentMessage?.directPath === '/v/t62.7118-24/batch-image.enc')).toBe(true)
  })
})
