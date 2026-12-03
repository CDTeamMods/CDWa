import { describe, it, expect, vi, afterEach } from 'vitest'
import { promises as fs } from 'fs'
import os from 'os'
import path from 'path'
import makeWASocket, {
  useSecureAuthState,
  BinaryProtocol,
  CryptoEngine,
  DJB_KEY_PREFIX,
  MessageStubType,
  buildRetryReceiptNode,
  encodeBigEndian,
  encodeWAMessage,
  padRandomMax16,
  type BinaryNode,
  type KeyPair,
  type MessagesUpsertEvent,
  type RemotePreKeyBundle,
} from '../src/index.js'

const tempDirs: string[] = []

async function createTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cdwa-retry-receipt-test-'))
  tempDirs.push(dir)
  return dir
}

function readBigEndianUint(bytes: Uint8Array | undefined): number {
  if (!bytes || bytes.length === 0) return 0
  let val = 0
  for (let i = 0; i < bytes.length; i++) {
    val = (val << 8) | (bytes[i]! & 0xff)
  }
  return val >>> 0
}

function captureSentNodes(sock: ReturnType<typeof makeWASocket>): BinaryNode[] {
  const sent: BinaryNode[] = []
  vi.spyOn(sock.socket, 'sendNode').mockImplementation((node: BinaryNode) => {
    sent.push(node)
  })
  return sent
}

function waitForUpsert(sock: ReturnType<typeof makeWASocket>): Promise<MessagesUpsertEvent> {
  return new Promise((resolve) => {
    sock.once('messages.upsert', resolve)
  })
}

afterEach(async () => {
  vi.restoreAllMocks()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true })
  }
})

describe('CIPHERTEXT <receipt type="retry"> Handling', () => {
  it('deve enviar <receipt type="retry"> com nova PreKey em <keys> para Invalid PreKey ID e permitir que dispositivo @lid recrie sessão X3DH e reenvie', async () => {
    const senderDir = await createTempDir()
    const receiverDir = await createTempDir()
    const senderAuth = await useSecureAuthState(senderDir)
    const receiverAuth = await useSecureAuthState(receiverDir)

    const groupId = '120363042000000000@g.us'
    const lidParticipant = '10892624285804:48@lid'
    const receiverJid = '5511888888888@s.whatsapp.net'

    const senderSock = makeWASocket({ auth: senderAuth })
    const receiverSock = makeWASocket({ auth: receiverAuth })
    await senderSock.updateCreds({ registered: true, me: { id: '5511999999999@s.whatsapp.net', lid: lidParticipant } })
    await receiverSock.updateCreds({ registered: true, me: { id: receiverJid }, nextPreKeyId: 31 })

    const orderLog: string[] = []
    const origSet = receiverAuth.keys.set.bind(receiverAuth.keys)
    vi.spyOn(receiverAuth.keys, 'set').mockImplementation(async (data) => {
      if (data['pre-key']?.['31']) {
        orderLog.push('save-prekey-31')
      }
      return origSet(data)
    })
    receiverSock.on('creds.update', (partial) => {
      if (partial.nextPreKeyId === 32) {
        orderLog.push('update-creds-32')
      }
    })

    const sentByReceiver: BinaryNode[] = []
    vi.spyOn(receiverSock.socket, 'sendNode').mockImplementation((node: BinaryNode) => {
      if (node.tag === 'receipt' && node.attrs.type === 'retry') {
        orderLog.push('send-retry-receipt')
      }
      sentByReceiver.push(node)
    })

    // 1. Dispositivo @lid cifra usando PreKey #16 que NÃO existe mais no store do receptor
    const stalePreKey16 = CryptoEngine.generateKeyPair()
    const staleBundle: RemotePreKeyBundle = {
      registrationId: receiverAuth.creds.registrationId,
      identityKey: receiverAuth.creds.signedIdentityKey.public,
      signedPreKey: {
        keyId: receiverAuth.creds.signedPreKey.keyId,
        public: receiverAuth.creds.signedPreKey.public,
      },
      preKey: {
        keyId: 16,
        public: stalePreKey16.public,
      },
    }

    const { distributionMessage } = await senderSock.signal!.createSenderKeyDistribution(
      groupId,
      lidParticipant
    )
    const skdmPadded = padRandomMax16(
      encodeWAMessage({
        senderKeyDistributionMessage: {
          groupId,
          axolotlSenderKeyDistributionMessage: distributionMessage,
        },
      })
    )
    const stalePkmsg = await senderSock.signal!.encryptMessage(receiverJid, skdmPadded, staleBundle)
    const skmsg0 = await senderSock.signal!.encryptSenderKeyMessage(
      groupId,
      lidParticipant,
      padRandomMax16(encodeWAMessage({ conversation: 'Mensagem recuperada via retry!' }))
    )

    const firstUpsertPromise = waitForUpsert(receiverSock)
    receiverSock.socket.emit(
      'node',
      BinaryProtocol.createNode(
        'message',
        {
          id: 'LID-RETRY-001',
          from: groupId,
          participant: lidParticipant,
          type: 'text',
          t: 1733005000,
        },
        [
          BinaryProtocol.createNode('enc', { type: 'pkmsg', v: '2' }, stalePkmsg.ciphertext),
          BinaryProtocol.createNode('enc', { type: 'skmsg', v: '2' }, skmsg0),
        ]
      )
    )

    const ev1 = await firstUpsertPromise
    expect(ev1.messages[0]!.messageStubType).toBe(MessageStubType.CIPHERTEXT)
    expect(ev1.messages[0]!.messageStubParameters?.[0]).toContain('Invalid PreKey ID: 16')

    // 2. Verifica ordem obrigatória: salvar PreKey -> avançar nextPreKeyId -> enviar <receipt type="retry">
    expect(orderLog).toEqual(['save-prekey-31', 'update-creds-32', 'send-retry-receipt'])
    expect(receiverAuth.creds.nextPreKeyId).toBe(32)

    const storedPreKey31 = await receiverAuth.keys.get<KeyPair>('pre-key', ['31'])
    expect(storedPreKey31['31']).toBeDefined()
    expect(storedPreKey31['31']!.public).toHaveLength(32)

    // 3. Verifica estrutura completa da stanza <receipt type="retry"> e round-trip WABinary
    const retryReceipt = sentByReceiver.find(
      (n) => n.tag === 'receipt' && n.attrs.type === 'retry'
    )
    expect(retryReceipt).toBeDefined()
    expect(retryReceipt!.attrs).toEqual({
      to: groupId,
      id: 'LID-RETRY-001',
      type: 'retry',
      participant: lidParticipant,
    })

    const decodedRetryReceipt = BinaryProtocol.decode(BinaryProtocol.encode(retryReceipt!))
    expect(decodedRetryReceipt).toEqual(retryReceipt)

    const retryChild = BinaryProtocol.getChildNode(decodedRetryReceipt, 'retry')
    expect(retryChild?.attrs).toEqual({
      v: '1',
      id: 'LID-RETRY-001',
      t: '1733005000',
      count: '1',
    })

    const regChild = BinaryProtocol.getChildNode(decodedRetryReceipt, 'registration')
    expect(regChild?.content).toBeInstanceOf(Uint8Array)
    expect((regChild!.content as Uint8Array).length).toBe(4)
    expect(readBigEndianUint(regChild!.content as Uint8Array)).toBe(
      receiverAuth.creds.registrationId
    )

    const keysChild = BinaryProtocol.getChildNode(decodedRetryReceipt, 'keys')
    expect(keysChild).toBeDefined()
    expect(BinaryProtocol.getChildNode(keysChild!, 'type')?.content).toEqual(
      new Uint8Array([DJB_KEY_PREFIX])
    )
    expect(BinaryProtocol.getChildNode(keysChild!, 'identity')?.content).toEqual(
      new Uint8Array(receiverAuth.creds.signedIdentityKey.public)
    )

    const keyNode = BinaryProtocol.getChildNode(keysChild!, 'key')
    const keyIdBytes = BinaryProtocol.getChildNode(keyNode!, 'id')?.content as Uint8Array
    const keyValBytes = BinaryProtocol.getChildNode(keyNode!, 'value')?.content as Uint8Array
    expect(keyIdBytes.length).toBe(3)
    expect(readBigEndianUint(keyIdBytes)).toBe(31)
    expect(keyValBytes).toEqual(new Uint8Array(storedPreKey31['31']!.public))

    const skeyNode = BinaryProtocol.getChildNode(keysChild!, 'skey')
    const skeyIdBytes = BinaryProtocol.getChildNode(skeyNode!, 'id')?.content as Uint8Array
    const skeyValBytes = BinaryProtocol.getChildNode(skeyNode!, 'value')?.content as Uint8Array
    const skeySigBytes = BinaryProtocol.getChildNode(skeyNode!, 'signature')?.content as Uint8Array
    expect(skeyIdBytes.length).toBe(3)
    expect(readBigEndianUint(skeyIdBytes)).toBe(receiverAuth.creds.signedPreKey.keyId)
    expect(skeyValBytes).toEqual(new Uint8Array(receiverAuth.creds.signedPreKey.public))
    expect(skeySigBytes).toEqual(new Uint8Array(receiverAuth.creds.signedPreKey.signature))

    // 4. Dispositivo 10892624285804:48@lid usa o <keys> do <receipt type="retry"> para recriar X3DH e reenviar
    await senderSock.signal!.deleteSession(receiverJid)
    const freshBundle: RemotePreKeyBundle = {
      registrationId: readBigEndianUint(regChild!.content as Uint8Array),
      identityKey: BinaryProtocol.getChildNode(keysChild!, 'identity')!.content as Uint8Array,
      signedPreKey: {
        keyId: readBigEndianUint(skeyIdBytes),
        public: skeyValBytes,
      },
      preKey: {
        keyId: readBigEndianUint(keyIdBytes),
        public: keyValBytes,
      },
    }

    const freshPkmsg = await senderSock.signal!.encryptMessage(receiverJid, skdmPadded, freshBundle)
    expect(freshPkmsg.type).toBe('pkmsg')

    const retryUpsertPromise = waitForUpsert(receiverSock)
    receiverSock.socket.emit(
      'node',
      BinaryProtocol.createNode(
        'message',
        {
          id: 'LID-RETRY-001',
          from: groupId,
          participant: lidParticipant,
          type: 'text',
          t: 1733005000,
          retry: '1',
        },
        [
          BinaryProtocol.createNode('enc', { type: 'pkmsg', v: '2' }, freshPkmsg.ciphertext),
          BinaryProtocol.createNode('enc', { type: 'skmsg', v: '2' }, skmsg0),
        ]
      )
    )

    const ev2 = await retryUpsertPromise
    expect(ev2.messages[0]!.messageStubType).toBeUndefined()
    expect(ev2.messages[0]!.message?.conversation).toBe('Mensagem recuperada via retry!')

    // PreKey #31 foi consumida e delivery receipt padrão foi enviado
    const afterPreKey31 = await receiverAuth.keys.get('pre-key', ['31'])
    expect(afterPreKey31['31']).toBeUndefined()
    const deliveryReceipt = sentByReceiver.find(
      (n) => n.tag === 'receipt' && n.attrs.id === 'LID-RETRY-001' && n.attrs.type === undefined
    )
    expect(deliveryReceipt).toEqual({
      tag: 'receipt',
      attrs: {
        id: 'LID-RETRY-001',
        to: groupId,
        participant: lidParticipant,
      },
    })
  })

  it('deve omitir <keys> no 1º retry para No sender key session e incluir <keys> a partir do 2º retry (retryCount >= 2)', async () => {
    const dir = await createTempDir()
    const auth = await useSecureAuthState(dir)
    const sock = makeWASocket({ auth })
    await sock.updateCreds({ registered: true, me: { id: '5511888888888@s.whatsapp.net' }, nextPreKeyId: 50 })

    const sent = captureSentNodes(sock)
    const groupId = '120363042000000000@g.us'
    const participant = '5511999999999@s.whatsapp.net'

    const skmsgNode = BinaryProtocol.createNode(
      'message',
      { id: 'GRP-NOSK-1', from: groupId, participant, type: 'text', t: 1733006000 },
      [BinaryProtocol.createNode('enc', { type: 'skmsg', v: '2' }, new Uint8Array(70).fill(0x33))]
    )

    // 1ª falha: No sender key session -> retry count=1 SEM <keys> e sem consumir nextPreKeyId
    const p1 = waitForUpsert(sock)
    sock.socket.emit('node', skmsgNode)
    const ev1 = await p1
    expect(ev1.messages[0]!.messageStubType).toBe(MessageStubType.CIPHERTEXT)
    expect(ev1.messages[0]!.messageStubParameters?.[0]).toContain('No sender key session')
    expect(auth.creds.nextPreKeyId).toBe(50)

    const retry1 = sent.filter((n) => n.tag === 'receipt' && n.attrs.type === 'retry')[0]!
    expect(BinaryProtocol.getChildNode(retry1, 'retry')?.attrs).toEqual({
      v: '1',
      id: 'GRP-NOSK-1',
      t: '1733006000',
      count: '1',
    })
    expect(BinaryProtocol.getChildNode(retry1, 'registration')?.content).toEqual(
      encodeBigEndian(auth.creds.registrationId, 4)
    )
    expect(BinaryProtocol.getChildNode(retry1, 'keys')).toBeUndefined()

    // 2ª falha do mesmo msgId: retryCount >= 2 -> DEVE incluir <keys> e avançar nextPreKeyId para 51
    const p2 = waitForUpsert(sock)
    sock.socket.emit('node', skmsgNode)
    await p2
    expect(auth.creds.nextPreKeyId).toBe(51)

    const retry2 = sent.filter((n) => n.tag === 'receipt' && n.attrs.type === 'retry')[1]!
    expect(BinaryProtocol.getChildNode(retry2, 'retry')?.attrs).toEqual({
      v: '1',
      id: 'GRP-NOSK-1',
      t: '1733006000',
      count: '2',
    })
    const keysNode = BinaryProtocol.getChildNode(retry2, 'keys')
    expect(keysNode).toBeDefined()
    const keyNode = BinaryProtocol.getChildNode(keysNode!, 'key')
    expect(readBigEndianUint(BinaryProtocol.getChildNode(keyNode!, 'id')?.content as Uint8Array)).toBe(50)
  })

  it('deve incluir <keys> imediatamente no 1º retry para Missing SignedPreKey, Bad MAC e No matching sessions', async () => {
    const aliceDir = await createTempDir()
    const bobDir = await createTempDir()
    const aliceAuth = await useSecureAuthState(aliceDir)
    const bobAuth = await useSecureAuthState(bobDir)

    const aliceJid = '5511999999999@s.whatsapp.net'
    const bobJid = '5511888888888@s.whatsapp.net'

    const aliceSock = makeWASocket({ auth: aliceAuth })
    const bobSock = makeWASocket({ auth: bobAuth })
    await aliceSock.updateCreds({ registered: true, me: { id: aliceJid } })
    await bobSock.updateCreds({ registered: true, me: { id: bobJid }, nextPreKeyId: 100 })
    const sentByBob = captureSentNodes(bobSock)

    // Caso 1: Missing SignedPreKey (pkmsg apontando para signedPreKeyId inexistente 999)
    const fakeSignedPreKey = CryptoEngine.generateKeyPair()
    const badSpkPkmsg = await aliceSock.signal!.encryptMessage(
      bobJid,
      padRandomMax16(encodeWAMessage({ conversation: 'bad spk' })),
      {
        registrationId: bobAuth.creds.registrationId,
        identityKey: bobAuth.creds.signedIdentityKey.public,
        signedPreKey: { keyId: 999, public: fakeSignedPreKey.public },
      }
    )

    const pSpk = waitForUpsert(bobSock)
    bobSock.socket.emit(
      'node',
      BinaryProtocol.createNode('message', { id: 'ERR-SPK', from: aliceJid, t: 1733007001 }, [
        BinaryProtocol.createNode('enc', { type: 'pkmsg', v: '2' }, badSpkPkmsg.ciphertext),
      ])
    )
    const evSpk = await pSpk
    expect(evSpk.messages[0]!.messageStubParameters?.[0]).toContain('Missing SignedPreKey: 999')
    const retrySpk = sentByBob.find((n) => n.tag === 'receipt' && n.attrs.id === 'ERR-SPK')!
    expect(BinaryProtocol.getChildNode(retrySpk, 'retry')?.attrs.count).toBe('1')
    expect(BinaryProtocol.getChildNode(retrySpk, 'keys')).toBeDefined()
    expect(bobAuth.creds.nextPreKeyId).toBe(101)

    // Caso 2: No matching sessions (enc type="msg" sem sessão)
    const pNoSess = waitForUpsert(bobSock)
    bobSock.socket.emit(
      'node',
      BinaryProtocol.createNode(
        'message',
        { id: 'ERR-NOSESS', from: '5511777777777@s.whatsapp.net', recipient: bobJid, t: 1733007002 },
        [BinaryProtocol.createNode('enc', { type: 'msg', v: '2' }, new Uint8Array([0x33, 1, 2, 3, 4, 5, 6, 7, 8, 9]))]
      )
    )
    const evNoSess = await pNoSess
    expect(evNoSess.messages[0]!.messageStubParameters?.[0]).toContain('No matching sessions')
    const retryNoSess = sentByBob.find((n) => n.tag === 'receipt' && n.attrs.id === 'ERR-NOSESS')!
    expect(retryNoSess.attrs.recipient).toBe(bobJid)
    expect(BinaryProtocol.getChildNode(retryNoSess, 'keys')).toBeDefined()
    expect(bobAuth.creds.nextPreKeyId).toBe(102)

    // Caso 3: Bad MAC (estabelece sessão válida com Alice e adultera o MAC de uma msg)
    await aliceSock.signal!.deleteSession(bobJid)
    const goodEnc1 = await aliceSock.signal!.encryptMessage(
      bobJid,
      padRandomMax16(encodeWAMessage({ conversation: 'ok 1' })),
      {
        registrationId: bobAuth.creds.registrationId,
        identityKey: bobAuth.creds.signedIdentityKey.public,
        signedPreKey: {
          keyId: bobAuth.creds.signedPreKey.keyId,
          public: bobAuth.creds.signedPreKey.public,
        },
      }
    )
    const pOk1 = waitForUpsert(bobSock)
    bobSock.socket.emit(
      'node',
      BinaryProtocol.createNode('message', { id: 'OK-MAC-1', from: aliceJid, t: 1733007003 }, [
        BinaryProtocol.createNode('enc', { type: 'pkmsg', v: '2' }, goodEnc1.ciphertext),
      ])
    )
    await pOk1

    const goodEnc2 = await aliceSock.signal!.encryptMessage(
      bobJid,
      padRandomMax16(encodeWAMessage({ conversation: 'tampered' }))
    )
    const tampered = new Uint8Array(goodEnc2.ciphertext)
    tampered[tampered.length - 1] = tampered[tampered.length - 1]! ^ 0xff

    const pBadMac = waitForUpsert(bobSock)
    bobSock.socket.emit(
      'node',
      BinaryProtocol.createNode('message', { id: 'ERR-BADMAC', from: aliceJid, t: 1733007004 }, [
        BinaryProtocol.createNode('enc', { type: 'msg', v: '2' }, tampered),
      ])
    )
    const evBadMac = await pBadMac
    expect(evBadMac.messages[0]!.messageStubParameters?.[0]).toContain('Bad MAC')
    const retryBadMac = sentByBob.find((n) => n.tag === 'receipt' && n.attrs.id === 'ERR-BADMAC')!
    expect(BinaryProtocol.getChildNode(retryBadMac, 'retry')?.attrs.count).toBe('1')
    expect(BinaryProtocol.getChildNode(retryBadMac, 'keys')).toBeDefined()
    expect(bobAuth.creds.nextPreKeyId).toBe(103)
  })

  it('deve ignorar retry para erros de duplicata (Message key used already or never filled e Received SenderKeyMessage with old iteration)', async () => {
    const aliceDir = await createTempDir()
    const bobDir = await createTempDir()
    const aliceAuth = await useSecureAuthState(aliceDir)
    const bobAuth = await useSecureAuthState(bobDir)

    const aliceJid = '5511999999999@s.whatsapp.net'
    const bobJid = '5511888888888@s.whatsapp.net'
    const groupId = '120363042000000000@g.us'

    const aliceSock = makeWASocket({ auth: aliceAuth })
    const bobSock = makeWASocket({ auth: bobAuth })
    await aliceSock.updateCreds({ registered: true, me: { id: aliceJid } })
    await bobSock.updateCreds({ registered: true, me: { id: bobJid }, nextPreKeyId: 70 })

    // 1. Estabelece sessão 1:1 e decifra msg #1 + #2
    const enc1 = await aliceSock.signal!.encryptMessage(
      bobJid,
      padRandomMax16(encodeWAMessage({ conversation: 'dm 1' })),
      {
        registrationId: bobAuth.creds.registrationId,
        identityKey: bobAuth.creds.signedIdentityKey.public,
        signedPreKey: {
          keyId: bobAuth.creds.signedPreKey.keyId,
          public: bobAuth.creds.signedPreKey.public,
        },
      }
    )
    const enc2 = await aliceSock.signal!.encryptMessage(
      bobJid,
      padRandomMax16(encodeWAMessage({ conversation: 'dm 2' }))
    )

    const pDm1 = waitForUpsert(bobSock)
    bobSock.socket.emit(
      'node',
      BinaryProtocol.createNode('message', { id: 'DM-1', from: aliceJid, t: 1733008001 }, [
        BinaryProtocol.createNode('enc', { type: 'pkmsg', v: '2' }, enc1.ciphertext),
      ])
    )
    await pDm1

    const pDm2 = waitForUpsert(bobSock)
    bobSock.socket.emit(
      'node',
      BinaryProtocol.createNode('message', { id: 'DM-2', from: aliceJid, t: 1733008002 }, [
        BinaryProtocol.createNode('enc', { type: 'msg', v: '2' }, enc2.ciphertext),
      ])
    )
    await pDm2

    // 2. Distribui SenderKey e decifra skmsg iteration 0
    const { distributionMessage } = await aliceSock.signal!.createSenderKeyDistribution(groupId, aliceJid)
    await bobSock.signal!.processSenderKeyDistributionMessage(groupId, aliceJid, distributionMessage)
    const skmsg0 = await aliceSock.signal!.encryptSenderKeyMessage(
      groupId,
      aliceJid,
      padRandomMax16(encodeWAMessage({ conversation: 'grp 0' }))
    )
    const pGrp0 = waitForUpsert(bobSock)
    bobSock.socket.emit(
      'node',
      BinaryProtocol.createNode(
        'message',
        { id: 'GRP-0', from: groupId, participant: aliceJid, t: 1733008003 },
        [BinaryProtocol.createNode('enc', { type: 'skmsg', v: '2' }, skmsg0)]
      )
    )
    await pGrp0

    // Simula restart do cliente (novo client carregando auth do disco -> processedMessageIds vazio)
    const bobRestartedAuth = await useSecureAuthState(bobDir)
    const bobRestarted = makeWASocket({ auth: bobRestartedAuth })
    const sentAfterRestart = captureSentNodes(bobRestarted)

    // Reentrega da DM-2 (counter já usado) -> "Message key used already or never filled"
    const pDupDm = waitForUpsert(bobRestarted)
    bobRestarted.socket.emit(
      'node',
      BinaryProtocol.createNode('message', { id: 'DM-2', from: aliceJid, t: 1733008002 }, [
        BinaryProtocol.createNode('enc', { type: 'msg', v: '2' }, enc2.ciphertext),
      ])
    )
    const dupDmEv = await pDupDm
    expect(dupDmEv.messages[0]!.messageStubType).toBe(MessageStubType.CIPHERTEXT)
    expect(dupDmEv.messages[0]!.messageStubParameters?.[0]).toContain(
      'Message key used already or never filled'
    )

    // Reentrega da GRP-0 (iteration 0 < 1) -> "Received SenderKeyMessage with old iteration 0 < 1"
    const pDupGrp = waitForUpsert(bobRestarted)
    bobRestarted.socket.emit(
      'node',
      BinaryProtocol.createNode(
        'message',
        { id: 'GRP-0', from: groupId, participant: aliceJid, t: 1733008003 },
        [BinaryProtocol.createNode('enc', { type: 'skmsg', v: '2' }, skmsg0)]
      )
    )
    const dupGrpEv = await pDupGrp
    expect(dupGrpEv.messages[0]!.messageStubType).toBe(MessageStubType.CIPHERTEXT)
    expect(dupGrpEv.messages[0]!.messageStubParameters?.[0]).toContain(
      'Received SenderKeyMessage with old iteration 0 < 1'
    )

    // Nenhum <receipt type="retry"> pode ter sido enviado, nem nextPreKeyId alterado
    const retryReceipts = sentAfterRestart.filter(
      (n) => n.tag === 'receipt' && n.attrs.type === 'retry'
    )
    expect(retryReceipts).toHaveLength(0)
    expect(bobRestartedAuth.creds.nextPreKeyId).toBe(70)
  })

  it('deve respeitar limite maxMsgRetryCount = 5 e expirar o contador após TTL de 5 minutos', async () => {
    const dir = await createTempDir()
    const auth = await useSecureAuthState(dir)
    const sock = makeWASocket({ auth })
    await sock.updateCreds({ registered: true, me: { id: '5511888888888@s.whatsapp.net' }, nextPreKeyId: 200 })

    const sent = captureSentNodes(sock)
    let fakeNow = 1_733_010_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => fakeNow)

    const failingNode = BinaryProtocol.createNode(
      'message',
      { id: 'LIMIT-MSG-1', from: '5511999999999@s.whatsapp.net', type: 'text', t: 1733010000 },
      [BinaryProtocol.createNode('enc', { type: 'msg', v: '2' }, new Uint8Array([0x33, 1, 2, 3, 4, 5, 6, 7, 8, 9]))]
    )

    // Dispara 7 falhas dentro da janela de 5 minutos -> apenas 5 retries enviados (count 1..5)
    for (let i = 0; i < 7; i++) {
      const p = waitForUpsert(sock)
      sock.socket.emit('node', failingNode)
      await p
    }

    const retriesBeforeTtl = sent.filter((n) => n.tag === 'receipt' && n.attrs.type === 'retry')
    expect(retriesBeforeTtl).toHaveLength(5)
    expect(
      retriesBeforeTtl.map((r) => BinaryProtocol.getChildNode(r, 'retry')?.attrs.count)
    ).toEqual(['1', '2', '3', '4', '5'])
    expect(auth.creds.nextPreKeyId).toBe(205)

    // Avança 5 minutos + 1 segundo -> entrada expira e o próximo erro recomeça em count="1"
    fakeNow += 5 * 60 * 1000 + 1000
    const pAfterTtl = waitForUpsert(sock)
    sock.socket.emit('node', failingNode)
    await pAfterTtl

    const retriesAfterTtl = sent.filter((n) => n.tag === 'receipt' && n.attrs.type === 'retry')
    expect(retriesAfterTtl).toHaveLength(6)
    expect(BinaryProtocol.getChildNode(retriesAfterTtl[5]!, 'retry')?.attrs.count).toBe('1')
    expect(auth.creds.nextPreKeyId).toBe(206)
  })

  it('buildRetryReceiptNode deve retornar null para newsletter ou ausência de id/from', () => {
    expect(
      buildRetryReceiptNode(
        BinaryProtocol.createNode('message', { id: 'N-1', from: '120363000000@newsletter' }),
        { retryCount: 1, registrationId: 12345 }
      )
    ).toBeNull()
    expect(
      buildRetryReceiptNode(BinaryProtocol.createNode('message', { from: '5511@s.whatsapp.net' }), {
        retryCount: 1,
        registrationId: 12345,
      })
    ).toBeNull()
    expect(
      buildRetryReceiptNode(BinaryProtocol.createNode('message', { id: '1' }), {
        retryCount: 1,
        registrationId: 12345,
      })
    ).toBeNull()
  })
})
