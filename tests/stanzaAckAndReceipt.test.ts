import { describe, it, expect, vi, afterEach } from 'vitest'
import { promises as fs } from 'fs'
import os from 'os'
import path from 'path'
import { deflateSync } from 'zlib'
import makeWASocket, {
  useSecureAuthState,
  BinaryProtocol,
  CryptoEngine,
  HistorySyncType,
  MediaCrypto,
  MessageStubType,
  ProtocolMessageType,
  buildAckNode,
  buildDeliveryReceiptNode,
  encodeHistorySync,
  encodeWAMessage,
  padRandomMax16,
  type BinaryNode,
  type MessagesUpsertEvent,
  type MessagingHistorySetEvent,
} from '../src/index.js'

const tempDirs: string[] = []

async function createTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cdwa-ack-receipt-test-'))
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

function captureSentNodes(sock: ReturnType<typeof makeWASocket>): BinaryNode[] {
  const sent: BinaryNode[] = []
  vi.spyOn(sock.socket, 'sendNode').mockImplementation((node: BinaryNode) => {
    sent.push(node)
  })
  return sent
}

describe('Stanza <ack> & Delivery <receipt> Handling', () => {
  it('deve enviar <ack> e <receipt> de entrega em grupo (pkmsg com pre-key-16 + skmsg iter 0) e ser idempotente em eventual reentrega', async () => {
    const aliceDir = await createTempDir()
    const bobDir = await createTempDir()
    const aliceAuth = await useSecureAuthState(aliceDir)
    const bobAuth = await useSecureAuthState(bobDir)

    const groupId = '120363042000000000@g.us'
    const aliceJid = '5511999999999@s.whatsapp.net'
    const bobJid = '5511888888888@s.whatsapp.net'

    const aliceSock = makeWASocket({ auth: aliceAuth })
    const bobSock = makeWASocket({ auth: bobAuth })
    await aliceSock.updateCreds({ registered: true, me: { id: aliceJid } })
    await bobSock.updateCreds({ registered: true, me: { id: bobJid } })

    const sentByBob = captureSentNodes(bobSock)

    // Armazena one-time PreKey #16 no store de Bob (cenário relatado)
    const preKey16 = CryptoEngine.generateKeyPair()
    await bobAuth.keys.set({ 'pre-key': { '16': preKey16 } })

    const bobBundle = {
      registrationId: bobAuth.creds.registrationId,
      identityKey: bobAuth.creds.signedIdentityKey.public,
      signedPreKey: {
        keyId: bobAuth.creds.signedPreKey.keyId,
        public: bobAuth.creds.signedPreKey.public,
      },
      preKey: {
        keyId: 16,
        public: preKey16.public,
      },
    }

    const { distributionMessage } = await aliceSock.signal!.createSenderKeyDistribution(
      groupId,
      aliceJid
    )
    const skdmProto = padRandomMax16(
      encodeWAMessage({
        senderKeyDistributionMessage: {
          groupId,
          axolotlSenderKeyDistributionMessage: distributionMessage,
        },
      })
    )
    const pkmsg = await aliceSock.signal!.encryptMessage(bobJid, skdmProto, bobBundle)
    const skmsg0 = await aliceSock.signal!.encryptSenderKeyMessage(
      groupId,
      aliceJid,
      padRandomMax16(encodeWAMessage({ conversation: 'Primeira mensagem no grupo' }))
    )

    const upserts: MessagesUpsertEvent[] = []
    bobSock.on('messages.upsert', (ev: MessagesUpsertEvent) => upserts.push(ev))

    const groupMessageStanza = BinaryProtocol.createNode(
      'message',
      {
        id: 'GRP-PK16-001',
        from: groupId,
        participant: aliceJid,
        type: 'text',
        t: 1733001000,
      },
      [
        BinaryProtocol.createNode('enc', { type: 'pkmsg', v: '2' }, pkmsg.ciphertext),
        BinaryProtocol.createNode('enc', { type: 'skmsg', v: '2' }, skmsg0),
      ]
    )

    // 1ª entrega
    const firstUpsert = new Promise<MessagesUpsertEvent>((resolve) =>
      bobSock.once('messages.upsert', resolve)
    )
    bobSock.socket.emit('node', groupMessageStanza)
    const ev1 = await firstUpsert

    expect(ev1.messages[0]!.message?.conversation).toBe('Primeira mensagem no grupo')
    expect(ev1.messages[0]!.messageStubType).toBeUndefined()

    // PreKey #16 foi consumida na 1ª entrega
    const remainingPreKey = await bobAuth.keys.get('pre-key', ['16'])
    expect(remainingPreKey['16']).toBeUndefined()

    // Bob deve ter enviado <ack class="message" .../> e <receipt .../>
    expect(sentByBob).toEqual([
      {
        tag: 'ack',
        attrs: {
          id: 'GRP-PK16-001',
          to: groupId,
          class: 'message',
          participant: aliceJid,
        },
      },
      {
        tag: 'receipt',
        attrs: {
          id: 'GRP-PK16-001',
          to: groupId,
          participant: aliceJid,
        },
      },
    ])

    // Verifica round-trip WABinary dos nós enviados
    for (const node of sentByBob) {
      expect(BinaryProtocol.decode(BinaryProtocol.encode(node))).toEqual(node)
    }

    // 2ª entrega duplicada da MESMA stanza (simula reentrega de rede):
    // NÃO deve gerar "Invalid PreKey ID: 16" nem "old iteration 0 < 1", nem emitir CIPHERTEXT/duplicata
    const sentBeforeRedelivery = sentByBob.length
    bobSock.socket.emit('node', groupMessageStanza)

    // Próxima mensagem real no grupo (skmsg iteration 1) garante que a fila drenou e o estado continua intacto
    const skmsg1 = await aliceSock.signal!.encryptSenderKeyMessage(
      groupId,
      aliceJid,
      padRandomMax16(encodeWAMessage({ conversation: 'Segunda mensagem no grupo' }))
    )
    const secondUpsert = new Promise<MessagesUpsertEvent>((resolve) =>
      bobSock.once('messages.upsert', resolve)
    )
    bobSock.socket.emit(
      'node',
      BinaryProtocol.createNode(
        'message',
        {
          id: 'GRP-PK16-002',
          from: groupId,
          participant: aliceJid,
          type: 'text',
          t: 1733001005,
        },
        [BinaryProtocol.createNode('enc', { type: 'skmsg', v: '2' }, skmsg1)]
      )
    )

    const ev2 = await secondUpsert
    expect(ev2.messages[0]!.message?.conversation).toBe('Segunda mensagem no grupo')
    expect(ev2.messages[0]!.messageStubType).toBeUndefined()
    expect(upserts).toHaveLength(2)

    // Reentrega também reconfirmou <ack> + <receipt>, e a 2ª mensagem enviou seus próprios <ack> + <receipt>
    const subsequentNodes = sentByBob.slice(sentBeforeRedelivery)
    expect(subsequentNodes).toContainEqual({
      tag: 'ack',
      attrs: { id: 'GRP-PK16-001', to: groupId, class: 'message', participant: aliceJid },
    })
    expect(subsequentNodes).toContainEqual({
      tag: 'receipt',
      attrs: { id: 'GRP-PK16-001', to: groupId, participant: aliceJid },
    })
    expect(subsequentNodes).toContainEqual({
      tag: 'ack',
      attrs: { id: 'GRP-PK16-002', to: groupId, class: 'message', participant: aliceJid },
    })
    expect(subsequentNodes).toContainEqual({
      tag: 'receipt',
      attrs: { id: 'GRP-PK16-002', to: groupId, participant: aliceJid },
    })
  })

  it('deve enviar <ack> para <notification>, <receipt>, <call> e <status>', () => {
    const sock = makeWASocket()
    const sent = captureSentNodes(sock)

    const groupJid = '120363042000000000@g.us'
    const userJid = '5511999999999@s.whatsapp.net'

    // 1. <notification type="w:gp2"> com participant
    sock.socket.emit(
      'node',
      BinaryProtocol.createNode(
        'notification',
        { id: 'NOTIF-GP2', from: groupJid, type: 'w:gp2', participant: userJid, t: 1733002000 },
        [BinaryProtocol.createNode('subject', { subject: 'Novo Assunto' })]
      )
    )

    // 2. <notification type="encrypt"> do servidor s.whatsapp.net
    sock.socket.emit(
      'node',
      BinaryProtocol.createNode(
        'notification',
        { id: 'NOTIF-ENC', from: 's.whatsapp.net', type: 'encrypt', t: 1733002001 },
        [BinaryProtocol.createNode('count', { value: '12' })]
      )
    )

    // 3. <receipt type="read">
    sock.socket.emit(
      'node',
      BinaryProtocol.createNode('receipt', {
        id: 'RCPT-READ-1',
        from: userJid,
        type: 'read',
      })
    )

    // 4. <receipt> de entrega em grupo (sem type)
    sock.socket.emit(
      'node',
      BinaryProtocol.createNode('receipt', {
        id: 'RCPT-DELIV-1',
        from: groupJid,
        participant: userJid,
      })
    )

    // 5. <call> e <status> top-level
    sock.socket.emit(
      'node',
      BinaryProtocol.createNode('call', { id: 'CALL-1', from: userJid })
    )
    sock.socket.emit(
      'node',
      BinaryProtocol.createNode('status', { id: 'STATUS-1', from: userJid })
    )

    expect(sent).toEqual([
      {
        tag: 'ack',
        attrs: {
          id: 'NOTIF-GP2',
          to: groupJid,
          class: 'notification',
          participant: userJid,
          type: 'w:gp2',
        },
      },
      {
        tag: 'ack',
        attrs: {
          id: 'NOTIF-ENC',
          to: 's.whatsapp.net',
          class: 'notification',
          type: 'encrypt',
        },
      },
      {
        tag: 'ack',
        attrs: {
          id: 'RCPT-READ-1',
          to: userJid,
          class: 'receipt',
          type: 'read',
        },
      },
      {
        tag: 'ack',
        attrs: {
          id: 'RCPT-DELIV-1',
          to: groupJid,
          class: 'receipt',
          participant: userJid,
        },
      },
      {
        tag: 'ack',
        attrs: {
          id: 'CALL-1',
          to: userJid,
          class: 'call',
        },
      },
      {
        tag: 'ack',
        attrs: {
          id: 'STATUS-1',
          to: userJid,
          class: 'status',
        },
      },
    ])

    for (const node of sent) {
      expect(BinaryProtocol.decode(BinaryProtocol.encode(node))).toEqual(node)
    }
  })

  it('deve enviar <receipt> com type="sender" para deviceSentMessage, type="peer_msg" para peer e omitir <receipt> para newsletter, ignored e CIPHERTEXT', async () => {
    const dir = await createTempDir()
    const auth = await useSecureAuthState(dir)
    const myWebJid = '5511777777777:12@s.whatsapp.net'
    const myPhoneJid = '5511777777777:0@s.whatsapp.net'
    const customerJid = '5511555555555@s.whatsapp.net'
    const ignoredJid = '5511444444444@s.whatsapp.net'

    const sock = makeWASocket({
      auth,
      shouldIgnoreJid: (jid) => jid === ignoredJid,
    })
    await sock.updateCreds({ registered: true, me: { id: myWebJid } })
    const sent = captureSentNodes(sock)

    // 1. deviceSentMessage (fromMe=true com recipient) -> <ack> + <receipt type="sender">
    const dsmPromise = new Promise<MessagesUpsertEvent>((resolve) =>
      sock.once('messages.upsert', resolve)
    )
    sock.socket.emit(
      'node',
      BinaryProtocol.createNode(
        'message',
        { id: 'DSM-ACK-1', from: myPhoneJid, recipient: customerJid, type: 'text' },
        [
          BinaryProtocol.createNode(
            'plaintext',
            {},
            encodeWAMessage({
              deviceSentMessage: {
                destinationJid: customerJid,
                message: { conversation: 'Enviado do celular' },
              },
            })
          ),
        ]
      )
    )
    await dsmPromise

    expect(sent.slice(0, 2)).toEqual([
      {
        tag: 'ack',
        attrs: {
          id: 'DSM-ACK-1',
          to: myPhoneJid,
          class: 'message',
          recipient: customerJid,
        },
      },
      {
        tag: 'receipt',
        attrs: {
          id: 'DSM-ACK-1',
          to: myPhoneJid,
          recipient: customerJid,
          type: 'sender',
        },
      },
    ])

    // 2. Mensagem category="peer" (HISTORY_SYNC_NOTIFICATION) -> <ack> + <receipt type="peer_msg">
    const histPromise = new Promise<MessagingHistorySetEvent>((resolve) =>
      sock.once('messaging-history.set', resolve)
    )
    const compressedHistory = new Uint8Array(
      deflateSync(
        encodeHistorySync({
          syncType: HistorySyncType.RECENT,
          progress: 100,
          conversations: [],
          pushnames: [],
          phoneNumberToLidMappings: [],
        })
      )
    )
    sock.socket.emit(
      'node',
      BinaryProtocol.createNode(
        'message',
        { id: 'PEER-HS-1', from: myPhoneJid, category: 'peer', type: 'text' },
        [
          BinaryProtocol.createNode(
            'plaintext',
            {},
            encodeWAMessage({
              protocolMessage: {
                type: ProtocolMessageType.HISTORY_SYNC_NOTIFICATION,
                historySyncNotification: {
                  syncType: HistorySyncType.RECENT,
                  progress: 100,
                  initialHistBootstrapInlinePayload: compressedHistory,
                },
              },
            })
          ),
        ]
      )
    )
    await histPromise

    expect(sent.slice(2, 4)).toEqual([
      {
        tag: 'ack',
        attrs: { id: 'PEER-HS-1', to: myPhoneJid, class: 'message' },
      },
      {
        tag: 'receipt',
        attrs: { id: 'PEER-HS-1', to: myPhoneJid, type: 'peer_msg' },
      },
    ])

    // 3. Newsletter -> apenas <ack>, sem <receipt>
    const newsletterPromise = new Promise<MessagesUpsertEvent>((resolve) =>
      sock.once('messages.upsert', resolve)
    )
    sock.socket.emit(
      'node',
      BinaryProtocol.createNode(
        'message',
        { id: 'NEWS-1', from: '120363000000@newsletter', type: 'text' },
        [BinaryProtocol.createNode('plaintext', {}, encodeWAMessage({ conversation: 'Canal' }))]
      )
    )
    await newsletterPromise
    expect(sent.slice(4)).toEqual([
      {
        tag: 'ack',
        attrs: { id: 'NEWS-1', to: '120363000000@newsletter', class: 'message' },
      },
    ])

    // 4. JID ignorado por shouldIgnoreJid -> envia <ack>, mas NÃO envia <receipt> e NÃO emite upsert
    const ignoredUpserts: MessagesUpsertEvent[] = []
    sock.on('messages.upsert', (ev: MessagesUpsertEvent) => {
      if (ev.messages[0]?.key.remoteJid === ignoredJid) ignoredUpserts.push(ev)
    })
    sock.socket.emit(
      'node',
      BinaryProtocol.createNode('message', { id: 'IGN-1', from: ignoredJid, type: 'text' }, [
        BinaryProtocol.createNode('plaintext', {}, encodeWAMessage({ conversation: 'Ignorar' })),
      ])
    )

    // 5. Falha de decriptação (CIPHERTEXT) -> envia <ack> + <receipt type="retry"> (NÃO delivery receipt), e permite retry futuro com o mesmo id
    const errPromise = new Promise<MessagesUpsertEvent>((resolve) =>
      sock.once('messages.upsert', resolve)
    )
    sock.socket.emit(
      'node',
      BinaryProtocol.createNode('message', { id: 'FAIL-RETRY-1', from: customerJid, type: 'text', t: 1733002500 }, [
        BinaryProtocol.createNode('enc', { type: 'msg', v: '2' }, new Uint8Array([0x33, 1, 2, 3, 4, 5, 6, 7, 8, 9])),
      ])
    )
    const errEv = await errPromise
    expect(errEv.messages[0]!.messageStubType).toBe(MessageStubType.CIPHERTEXT)
    expect(ignoredUpserts).toHaveLength(0)

    expect(sent.slice(5, 7)).toEqual([
      { tag: 'ack', attrs: { id: 'IGN-1', to: ignoredJid, class: 'message' } },
      { tag: 'ack', attrs: { id: 'FAIL-RETRY-1', to: customerJid, class: 'message' } },
    ])
    const retryReceipt = sent[7]
    expect(retryReceipt?.tag).toBe('receipt')
    expect(retryReceipt?.attrs).toEqual({
      id: 'FAIL-RETRY-1',
      to: customerJid,
      type: 'retry',
    })
    expect(BinaryProtocol.getChildNode(retryReceipt!, 'retry')?.attrs).toEqual({
      v: '1',
      id: 'FAIL-RETRY-1',
      t: '1733002500',
      count: '1',
    })
    expect(BinaryProtocol.getChildNode(retryReceipt!, 'keys')).toBeDefined()

    // Retry bem-sucedido com o mesmo id 'FAIL-RETRY-1' deve ser processado e enviar delivery <receipt>
    const retryOkPromise = new Promise<MessagesUpsertEvent>((resolve) =>
      sock.once('messages.upsert', resolve)
    )
    sock.socket.emit(
      'node',
      BinaryProtocol.createNode(
        'message',
        { id: 'FAIL-RETRY-1', from: customerJid, type: 'text', retry: '1' },
        [BinaryProtocol.createNode('plaintext', {}, encodeWAMessage({ conversation: 'Retry OK' }))]
      )
    )
    const retryEv = await retryOkPromise
    expect(retryEv.messages[0]!.message?.conversation).toBe('Retry OK')
    expect(sent.slice(8)).toEqual([
      { tag: 'ack', attrs: { id: 'FAIL-RETRY-1', to: customerJid, class: 'message' } },
      { tag: 'receipt', attrs: { id: 'FAIL-RETRY-1', to: customerJid } },
    ])
  })

  it('deve serializar rajada de mensagens Signal (pkmsg + msg) sem condição de corrida', async () => {
    const aliceDir = await createTempDir()
    const bobDir = await createTempDir()
    const aliceAuth = await useSecureAuthState(aliceDir)
    const bobAuth = await useSecureAuthState(bobDir)

    const aliceJid = '5511999999999@s.whatsapp.net'
    const bobJid = '5511888888888@s.whatsapp.net'

    const aliceSock = makeWASocket({ auth: aliceAuth })
    const bobSock = makeWASocket({ auth: bobAuth })
    await aliceSock.updateCreds({ registered: true, me: { id: aliceJid } })
    await bobSock.updateCreds({ registered: true, me: { id: bobJid } })
    captureSentNodes(bobSock)

    const bobBundle = {
      registrationId: bobAuth.creds.registrationId,
      identityKey: bobAuth.creds.signedIdentityKey.public,
      signedPreKey: {
        keyId: bobAuth.creds.signedPreKey.keyId,
        public: bobAuth.creds.signedPreKey.public,
      },
    }

    const enc1 = await aliceSock.signal!.encryptMessage(
      bobJid,
      padRandomMax16(encodeWAMessage({ conversation: 'Burst 1' })),
      bobBundle
    )
    const enc2 = await aliceSock.signal!.encryptMessage(
      bobJid,
      padRandomMax16(encodeWAMessage({ conversation: 'Burst 2' }))
    )
    const enc3 = await aliceSock.signal!.encryptMessage(
      bobJid,
      padRandomMax16(encodeWAMessage({ conversation: 'Burst 3' }))
    )

    const received: string[] = []
    const allThree = new Promise<void>((resolve) => {
      bobSock.on('messages.upsert', (ev: MessagesUpsertEvent) => {
        received.push(ev.messages[0]!.message?.conversation ?? 'CIPHERTEXT')
        if (received.length === 3) resolve()
      })
    })

    // Dispara as 3 stanzas sincronamente no mesmo tick (como um lote offline do servidor)
    bobSock.socket.emit(
      'node',
      BinaryProtocol.createNode('message', { id: 'B-1', from: aliceJid, t: 1733003001 }, [
        BinaryProtocol.createNode('enc', { type: enc1.type, v: '2' }, enc1.ciphertext),
      ])
    )
    bobSock.socket.emit(
      'node',
      BinaryProtocol.createNode('message', { id: 'B-2', from: aliceJid, t: 1733003002 }, [
        BinaryProtocol.createNode('enc', { type: enc2.type, v: '2' }, enc2.ciphertext),
      ])
    )
    bobSock.socket.emit(
      'node',
      BinaryProtocol.createNode('message', { id: 'B-3', from: aliceJid, t: 1733003003 }, [
        BinaryProtocol.createNode('enc', { type: enc3.type, v: '2' }, enc3.ciphertext),
      ])
    )

    await allThree
    expect(received).toEqual(['Burst 1', 'Burst 2', 'Burst 3'])
  })

  it('buildAckNode e buildDeliveryReceiptNode devem tratar atributos especiais (<unavailable>, errorCode e ausência de id/from)', () => {
    expect(buildAckNode(BinaryProtocol.createNode('message', { from: 'a@s.whatsapp.net' }))).toBeNull()
    expect(buildAckNode(BinaryProtocol.createNode('message', { id: '1' }))).toBeNull()
    expect(buildDeliveryReceiptNode(BinaryProtocol.createNode('message', { id: '1' }))).toBeNull()

    const unavailableMsg = BinaryProtocol.createNode(
      'message',
      { id: 'U-1', from: '5511999999999@s.whatsapp.net', type: 'text' },
      [BinaryProtocol.createNode('unavailable')]
    )
    expect(buildAckNode(unavailableMsg, { meId: '5511888888888:1@s.whatsapp.net' })).toEqual({
      tag: 'ack',
      attrs: {
        id: 'U-1',
        to: '5511999999999@s.whatsapp.net',
        class: 'message',
        type: 'text',
        from: '5511888888888:1@s.whatsapp.net',
      },
    })

    const errorAck = buildAckNode(
      BinaryProtocol.createNode('message', {
        id: 'E-1',
        from: '5511999999999@s.whatsapp.net',
        type: 'media',
      }),
      { errorCode: 491 }
    )
    expect(errorAck).toEqual({
      tag: 'ack',
      attrs: {
        id: 'E-1',
        to: '5511999999999@s.whatsapp.net',
        class: 'message',
        error: '491',
        type: 'media',
      },
    })
  })

  it('deve enviar <receipt type="peer_msg"> somente após conclusão do download de HISTORY_SYNC_NOTIFICATION e omitir em falha permanente', async () => {
    const dir = await createTempDir()
    const auth = await useSecureAuthState(dir)
    const myWebJid = '5511777777777:12@s.whatsapp.net'
    const myPhoneJid = '5511777777777:0@s.whatsapp.net'

    const sock = makeWASocket({ auth, syncFullHistory: true })
    await sock.updateCreds({ registered: true, me: { id: myWebJid } })
    const sent = captureSentNodes(sock)

    const rawHistory = encodeHistorySync({
      syncType: HistorySyncType.RECENT,
      progress: 100,
      conversations: [
        {
          id: '5511999991111@s.whatsapp.net',
          name: 'Contato Histórico',
          messages: [
            {
              key: { remoteJid: '5511999991111@s.whatsapp.net', fromMe: false, id: 'HS-DEFERRED-1' },
              message: { conversation: 'Baixado da CDN' },
              messageTimestamp: 1733040000,
            },
          ],
        },
      ],
      pushnames: [],
      phoneNumberToLidMappings: [],
    })
    const encryptedHist = MediaCrypto.encryptMedia(new Uint8Array(deflateSync(rawHistory)), 'md-msg-hist')

    // 1. Download controlado por gate: <ack> imediato, <receipt type="peer_msg"> só após download concluir
    let releaseDownload!: () => void
    const downloadGate = new Promise<void>((resolve) => {
      releaseDownload = resolve
    })
    const gatedFetch = vi.fn(async () => {
      await downloadGate
      return {
        ok: true,
        status: 200,
        arrayBuffer: async () =>
          encryptedHist.ciphertext.buffer.slice(
            encryptedHist.ciphertext.byteOffset,
            encryptedHist.ciphertext.byteOffset + encryptedHist.ciphertext.byteLength
          ),
      } as Response
    }) as unknown as typeof fetch

    vi.stubGlobal('fetch', gatedFetch)

    const histPromise = new Promise<MessagingHistorySetEvent>((resolve) =>
      sock.once('messaging-history.set', resolve)
    )

    sock.socket.emit(
      'node',
      BinaryProtocol.createNode(
        'message',
        { id: 'PEER-CDN-OK', from: myPhoneJid, category: 'peer', type: 'text' },
        [
          BinaryProtocol.createNode(
            'plaintext',
            {},
            encodeWAMessage({
              protocolMessage: {
                type: ProtocolMessageType.HISTORY_SYNC_NOTIFICATION,
                historySyncNotification: {
                  syncType: HistorySyncType.RECENT,
                  progress: 100,
                  mediaKey: encryptedHist.mediaKey,
                  directPath: '/v/t62.7118-24/deferred-receipt.enc',
                  fileSha256: encryptedHist.fileSha256,
                  fileEncSha256: encryptedHist.fileEncSha256,
                },
              },
            })
          ),
        ]
      )
    )

    // Aguarda handleIncomingMessage enfileirar e iniciar o fetch
    await new Promise((r) => setTimeout(r, 30))
    expect(gatedFetch).toHaveBeenCalledTimes(1)
    // Apenas <ack> foi enviado; <receipt type="peer_msg"> NÃO foi enviado antes do download terminar
    expect(sent).toEqual([
      { tag: 'ack', attrs: { id: 'PEER-CDN-OK', to: myPhoneJid, class: 'message' } },
    ])

    // Libera download e aguarda evento de histórico
    releaseDownload()
    const histEv = await histPromise
    expect(histEv.messages[0]!.key.id).toBe('HS-DEFERRED-1')

    expect(sent).toEqual([
      { tag: 'ack', attrs: { id: 'PEER-CDN-OK', to: myPhoneJid, class: 'message' } },
      { tag: 'receipt', attrs: { id: 'PEER-CDN-OK', to: myPhoneJid, type: 'peer_msg' } },
    ])

    // 2. Falha permanente (erro determinístico de HMAC): envia <ack>, emite 'error' e NÃO envia <receipt type="peer_msg">
    const tampered = new Uint8Array(encryptedHist.ciphertext)
    tampered[0] = tampered[0]! ^ 0xff
    const badFetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      arrayBuffer: async () =>
        tampered.buffer.slice(tampered.byteOffset, tampered.byteOffset + tampered.byteLength),
    })) as unknown as typeof fetch
    vi.stubGlobal('fetch', badFetch)

    const errorPromise = new Promise<Error>((resolve) => sock.once('error', resolve))
    const failingStanza = BinaryProtocol.createNode(
      'message',
      { id: 'PEER-CDN-FAIL', from: myPhoneJid, category: 'peer', type: 'text' },
      [
        BinaryProtocol.createNode(
          'plaintext',
          {},
          encodeWAMessage({
            protocolMessage: {
              type: ProtocolMessageType.HISTORY_SYNC_NOTIFICATION,
              historySyncNotification: {
                syncType: HistorySyncType.RECENT,
                progress: 100,
                mediaKey: encryptedHist.mediaKey,
                directPath: '/v/t62.7118-24/failing-receipt.enc',
              },
            },
          })
        ),
      ]
    )

    sock.socket.emit('node', failingStanza)
    const err = await errorPromise
    expect(err.message).toContain('Media HMAC verification failed')

    // Apenas <ack> foi enviado para PEER-CDN-FAIL; nenhum <receipt type="peer_msg">
    expect(sent.slice(2)).toEqual([
      { tag: 'ack', attrs: { id: 'PEER-CDN-FAIL', to: myPhoneJid, class: 'message' } },
    ])

    // Como NÃO foi marcado como processado após falha, reentrega posterior com CDN saudável deve processar e enviar <receipt type="peer_msg">
    const okFetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      arrayBuffer: async () =>
        encryptedHist.ciphertext.buffer.slice(
          encryptedHist.ciphertext.byteOffset,
          encryptedHist.ciphertext.byteOffset + encryptedHist.ciphertext.byteLength
        ),
    })) as unknown as typeof fetch
    vi.stubGlobal('fetch', okFetch)

    const retryHistPromise = new Promise<MessagingHistorySetEvent>((resolve) =>
      sock.once('messaging-history.set', resolve)
    )
    sock.socket.emit('node', failingStanza)
    const retryEv = await retryHistPromise
    expect(retryEv.messages[0]!.key.id).toBe('HS-DEFERRED-1')

    expect(sent.slice(3)).toEqual([
      { tag: 'ack', attrs: { id: 'PEER-CDN-FAIL', to: myPhoneJid, class: 'message' } },
      { tag: 'receipt', attrs: { id: 'PEER-CDN-FAIL', to: myPhoneJid, type: 'peer_msg' } },
    ])

    vi.unstubAllGlobals()
  })
})
