import { describe, it, expect, afterEach } from 'vitest'
import { promises as fs } from 'fs'
import os from 'os'
import path from 'path'
import makeWASocket, {
  useSecureAuthState,
  BinaryProtocol,
  CryptoEngine,
  SignalEngine,
  MessageStubType,
  encodeWAMessage,
  decodeWAMessage,
  normalizeMessageContent,
  padRandomMax16,
  type MessagesUpsertEvent,
  type WAMessageContent,
} from '../src/index.js'

const tempDirs: string[] = []

async function createTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cdwa-upsert-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true })
  }
})

function waitForUpsert(sock: ReturnType<typeof makeWASocket>): Promise<MessagesUpsertEvent> {
  return new Promise((resolve) => {
    sock.once('messages.upsert', (event: MessagesUpsertEvent) => resolve(event))
  })
}

describe('messages.upsert E2EE Signal Decryption & Protobuf Decoding', () => {
  it('deve decriptar fluxo completo 1:1 X3DH (pkmsg) -> Double Ratchet (msg) com entrega fora de ordem e rotação DH', async () => {
    const aliceDir = await createTempDir()
    const bobDir = await createTempDir()
    const aliceAuth = await useSecureAuthState(aliceDir)
    const bobAuth = await useSecureAuthState(bobDir)

    const aliceJid = '5511999999999@s.whatsapp.net'
    const bobJid = '5511888888888@s.whatsapp.net'

    const aliceSock = makeWASocket({ auth: aliceAuth })
    const bobSock = makeWASocket({ auth: bobAuth })
    await aliceSock.updateCreds({ registered: true, me: { id: aliceJid, name: 'Alice' } })
    await bobSock.updateCreds({ registered: true, me: { id: bobJid, name: 'Bob' } })

    // Bob armazena uma one-time PreKey #7 no SignalKeyStore
    const bobOneTimePreKey = CryptoEngine.generateKeyPair()
    await bobAuth.keys.set({ 'pre-key': { '7': bobOneTimePreKey } })

    const aliceSignal = aliceSock.signal!
    const bobBundle = {
      registrationId: bobAuth.creds.registrationId,
      identityKey: bobAuth.creds.signedIdentityKey.public,
      signedPreKey: {
        keyId: bobAuth.creds.signedPreKey.keyId,
        public: bobAuth.creds.signedPreKey.public,
      },
      preKey: {
        keyId: 7,
        public: bobOneTimePreKey.public,
      },
    }

    // 1. Alice cifra primeira mensagem como `pkmsg` (X3DH + Double Ratchet)
    const msg1Bytes = padRandomMax16(encodeWAMessage({ conversation: 'Olá Bob via X3DH!' }))
    const enc1 = await aliceSignal.encryptMessage(bobJid, msg1Bytes, bobBundle)
    expect(enc1.type).toBe('pkmsg')

    const upsert1Promise = waitForUpsert(bobSock)
    bobSock.socket.emit(
      'node',
      BinaryProtocol.createNode(
        'message',
        {
          id: 'MSG-001',
          from: aliceJid,
          t: 1733000100,
          notify: 'Alice',
          sender_lid: '100200300@lid',
        },
        [BinaryProtocol.createNode('enc', { type: 'pkmsg', v: '2' }, enc1.ciphertext)]
      )
    )

    const event1 = await upsert1Promise
    expect(event1.type).toBe('notify')
    expect(event1.messages).toHaveLength(1)
    expect(event1.messages[0]!.key).toEqual({
      remoteJid: aliceJid,
      fromMe: false,
      id: 'MSG-001',
      remoteJidAlt: '100200300@lid',
    })
    expect(event1.messages[0]!.pushName).toBe('Alice')
    expect(event1.messages[0]!.messageTimestamp).toBe(1733000100)
    expect(event1.messages[0]!.message?.conversation).toBe('Olá Bob via X3DH!')
    expect(event1.messages[0]!.messageStubType).toBeUndefined()

    // A one-time PreKey #7 deve ter sido consumida no store de Bob
    const remainingPreKey = await bobAuth.keys.get('pre-key', ['7'])
    expect(remainingPreKey['7']).toBeUndefined()

    // 2. Alice envia 2 mensagens subsequentes `msg`, mas chegam FORA DE ORDEM (msg3 antes de msg2)
    const msg2Bytes = padRandomMax16(
      encodeWAMessage({
        extendedTextMessage: {
          text: 'Segunda mensagem (chegou atrasada)',
          title: 'CDWA Docs',
          canonicalUrl: 'https://cdteammods.github.io/CDWa/',
        },
      })
    )
    const msg3Bytes = padRandomMax16(encodeWAMessage({ conversation: 'Terceira mensagem (chegou antes)' }))

    const enc2 = await aliceSignal.encryptMessage(bobJid, msg2Bytes)
    const enc3 = await aliceSignal.encryptMessage(bobJid, msg3Bytes)
    expect(enc2.type).toBe('msg')
    expect(enc3.type).toBe('msg')

    // Bob recebe msg3 primeiro
    const upsert3Promise = waitForUpsert(bobSock)
    bobSock.socket.emit(
      'node',
      BinaryProtocol.createNode('message', { id: 'MSG-003', from: aliceJid, t: 1733000103 }, [
        BinaryProtocol.createNode('enc', { type: 'msg', v: '2' }, enc3.ciphertext),
      ])
    )
    const event3 = await upsert3Promise
    expect(event3.messages[0]!.message?.conversation).toBe('Terceira mensagem (chegou antes)')

    // Bob recebe msg2 depois (deve decriptar usando skippedKeys!)
    const upsert2Promise = waitForUpsert(bobSock)
    bobSock.socket.emit(
      'node',
      BinaryProtocol.createNode('message', { id: 'MSG-002', from: aliceJid, t: 1733000102 }, [
        BinaryProtocol.createNode('enc', { type: 'msg', v: '2' }, enc2.ciphertext),
      ])
    )
    const event2 = await upsert2Promise
    expect(event2.messages[0]!.message?.extendedTextMessage?.text).toBe(
      'Segunda mensagem (chegou atrasada)'
    )
    expect(event2.messages[0]!.message?.extendedTextMessage?.title).toBe('CDWA Docs')

    // 3. Bob responde para Alice (testa rotação DH Ratchet reversa!)
    const replyBytes = padRandomMax16(encodeWAMessage({ conversation: 'Recebido com sucesso, Alice!' }))
    const bobReply = await bobSock.signal!.encryptMessage(aliceJid, replyBytes)
    expect(bobReply.type).toBe('msg')

    const aliceUpsertPromise = waitForUpsert(aliceSock)
    aliceSock.socket.emit(
      'node',
      BinaryProtocol.createNode('message', { id: 'MSG-004', from: bobJid, t: 1733000110 }, [
        BinaryProtocol.createNode('enc', { type: 'msg', v: '2' }, bobReply.ciphertext),
      ])
    )
    const aliceEvent = await aliceUpsertPromise
    expect(aliceEvent.messages[0]!.message?.conversation).toBe('Recebido com sucesso, Alice!')
  })

  it('deve processar senderKeyDistributionMessage + skmsg na MESMA stanza de grupo e decriptar mensagens seguintes', async () => {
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

    const bobBundle = {
      registrationId: bobAuth.creds.registrationId,
      identityKey: bobAuth.creds.signedIdentityKey.public,
      signedPreKey: {
        keyId: bobAuth.creds.signedPreKey.keyId,
        public: bobAuth.creds.signedPreKey.public,
      },
    }

    // 1. Alice cria sua Sender Key para o grupo e gera a SenderKeyDistributionMessage
    const { distributionMessage } = await aliceSock.signal!.createSenderKeyDistribution(
      groupId,
      aliceJid
    )

    // Envelopa a distribuição em um `pkmsg` 1:1 destinado a Bob
    const skdmProto = padRandomMax16(
      encodeWAMessage({
        senderKeyDistributionMessage: {
          groupId,
          axolotlSenderKeyDistributionMessage: distributionMessage,
        },
      })
    )
    const pkmsgForBob = await aliceSock.signal!.encryptMessage(bobJid, skdmProto, bobBundle)

    // Cifra a mensagem real do grupo em `skmsg`
    const groupMsg1Proto = padRandomMax16(
      encodeWAMessage({
        imageMessage: {
          caption: 'Foto do grupo!',
          mimetype: 'image/jpeg',
          fileLength: 2048,
          url: 'https://mmg.whatsapp.net/v/t62.7118-24/sample',
        },
      })
    )
    const skmsg1 = await aliceSock.signal!.encryptSenderKeyMessage(groupId, aliceJid, groupMsg1Proto)

    // Envia skmsg ANTES de pkmsg na lista de filhos para testar a ordenação inteligente do decoder!
    const upsert1Promise = waitForUpsert(bobSock)
    bobSock.socket.emit(
      'node',
      BinaryProtocol.createNode(
        'message',
        {
          id: 'GRP-001',
          from: groupId,
          participant: aliceJid,
          participant_pn: '5511999999999@s.whatsapp.net',
          notify: 'Alice',
          t: 1733000200,
        },
        [
          BinaryProtocol.createNode('enc', { type: 'skmsg', v: '2' }, skmsg1),
          BinaryProtocol.createNode('enc', { type: 'pkmsg', v: '2' }, pkmsgForBob.ciphertext),
        ]
      )
    )

    const event1 = await upsert1Promise
    expect(event1.type).toBe('notify')
    expect(event1.messages[0]!.key).toEqual({
      remoteJid: groupId,
      fromMe: false,
      id: 'GRP-001',
      participant: aliceJid,
      participantAlt: '5511999999999@s.whatsapp.net',
    })
    expect(event1.messages[0]!.message?.imageMessage?.caption).toBe('Foto do grupo!')
    expect(event1.messages[0]!.message?.imageMessage?.mimetype).toBe('image/jpeg')

    // 2. Segunda mensagem no grupo enviada apenas com `skmsg` (reutilizando Sender Key persistida)
    const groupMsg2Proto = padRandomMax16(encodeWAMessage({ conversation: 'Segunda msg no grupo!' }))
    const skmsg2 = await aliceSock.signal!.encryptSenderKeyMessage(groupId, aliceJid, groupMsg2Proto)

    const upsert2Promise = waitForUpsert(bobSock)
    bobSock.socket.emit(
      'node',
      BinaryProtocol.createNode(
        'message',
        { id: 'GRP-002', from: groupId, participant: aliceJid, t: 1733000205 },
        [BinaryProtocol.createNode('enc', { type: 'skmsg', v: '2' }, skmsg2)]
      )
    )

    const event2 = await upsert2Promise
    expect(event2.messages[0]!.message?.conversation).toBe('Segunda msg no grupo!')
  })

  it('deve emitir type="append" para mensagens offline/peer e desempacotar deviceSentMessage como fromMe=true', async () => {
    const phoneDir = await createTempDir()
    const webDir = await createTempDir()
    const phoneAuth = await useSecureAuthState(phoneDir)
    const webAuth = await useSecureAuthState(webDir)

    const myPhoneJid = '5511777777777:0@s.whatsapp.net'
    const myWebJid = '5511777777777:12@s.whatsapp.net'
    const customerJid = '5511555555555@s.whatsapp.net'

    const phoneSignal = new SignalEngine(phoneAuth.keys, phoneAuth.creds)
    const webSock = makeWASocket({ auth: webAuth })
    await webSock.updateCreds({ registered: true, me: { id: myWebJid } })

    const webBundle = {
      registrationId: webAuth.creds.registrationId,
      identityKey: webAuth.creds.signedIdentityKey.public,
      signedPreKey: {
        keyId: webAuth.creds.signedPreKey.keyId,
        public: webAuth.creds.signedPreKey.public,
      },
    }

    const dsmPayload = padRandomMax16(
      encodeWAMessage({
        deviceSentMessage: {
          destinationJid: customerJid,
          message: { conversation: 'Mensagem enviada pelo meu celular' },
        },
      })
    )
    const enc = await phoneSignal.encryptMessage(myWebJid, dsmPayload, webBundle)

    const upsertPromise = waitForUpsert(webSock)
    webSock.socket.emit(
      'node',
      BinaryProtocol.createNode(
        'message',
        {
          id: 'DSM-001',
          from: myPhoneJid,
          recipient: customerJid,
          offline: '1',
          t: 1733000300,
        },
        [BinaryProtocol.createNode('enc', { type: 'pkmsg', v: '2' }, enc.ciphertext)]
      )
    )

    const event = await upsertPromise
    expect(event.type).toBe('append')
    expect(event.messages[0]!.key.fromMe).toBe(true)
    expect(event.messages[0]!.key.remoteJid).toBe(customerJid)
    expect(event.messages[0]!.message?.conversation).toBe('Mensagem enviada pelo meu celular')
  })

  it('deve ler recipient_lid em remoteJidAlt e registrar mapeamento LID <-> PN após desempacotar deviceSentMessage', async () => {
    const phoneDir = await createTempDir()
    const webDir = await createTempDir()
    const phoneAuth = await useSecureAuthState(phoneDir)
    const webAuth = await useSecureAuthState(webDir)

    const myPhoneJid = '5511777777777:0@s.whatsapp.net'
    const myWebJid = '5511777777777:12@s.whatsapp.net'
    const peer1Lid = '888111222@lid'
    const peer1Pn = '5511666666666@s.whatsapp.net'
    const peer2Lid = '999333444@lid'
    const peer2Pn = '5511555555555@s.whatsapp.net'

    const phoneSignal = new SignalEngine(phoneAuth.keys, phoneAuth.creds)
    const webSock = makeWASocket({ auth: webAuth })
    await webSock.updateCreds({ registered: true, me: { id: myWebJid } })

    const webBundle = {
      registrationId: webAuth.creds.registrationId,
      identityKey: webAuth.creds.signedIdentityKey.public,
      signedPreKey: {
        keyId: webAuth.creds.signedPreKey.keyId,
        public: webAuth.creds.signedPreKey.public,
      },
    }

    const lidEvents: Array<{ lid: string; pn: string }> = []
    webSock.ev.on('lid-mapping.update', (m: { lid: string; pn: string }) => lidEvents.push(m))

    // Caso 1: deviceSentMessage com destinationJid em @lid e stanza com recipient_pn (sem attr recipient)
    const dsm1Payload = padRandomMax16(
      encodeWAMessage({
        deviceSentMessage: {
          destinationJid: peer1Lid,
          message: { conversation: 'Enviada para peer1 em LID' },
        },
      })
    )
    const enc1 = await phoneSignal.encryptMessage(myWebJid, dsm1Payload, webBundle)

    const upsert1Promise = waitForUpsert(webSock)
    webSock.socket.emit(
      'node',
      BinaryProtocol.createNode(
        'message',
        {
          id: 'DSM-LID-1',
          from: myPhoneJid,
          recipient_pn: peer1Pn,
          t: 1733000310,
        },
        [BinaryProtocol.createNode('enc', { type: 'pkmsg', v: '2' }, enc1.ciphertext)]
      )
    )

    const event1 = await upsert1Promise
    expect(event1.messages[0]!.key.fromMe).toBe(true)
    expect(event1.messages[0]!.key.remoteJid).toBe(peer1Lid)
    expect(event1.messages[0]!.key.remoteJidAlt).toBe(peer1Pn)
    expect(lidEvents).toContainEqual({ lid: peer1Lid, pn: peer1Pn })
    expect(await webSock.signal!.lidMapping.getPNForLID(peer1Lid)).toBe(peer1Pn)

    // Caso 2: deviceSentMessage com destinationJid em @s.whatsapp.net e stanza com recipient_lid (sem attr recipient)
    const dsm2Payload = padRandomMax16(
      encodeWAMessage({
        deviceSentMessage: {
          destinationJid: peer2Pn,
          message: { conversation: 'Enviada para peer2 em PN' },
        },
      })
    )
    const enc2 = await phoneSignal.encryptMessage(myWebJid, dsm2Payload)

    const upsert2Promise = waitForUpsert(webSock)
    webSock.socket.emit(
      'node',
      BinaryProtocol.createNode(
        'message',
        {
          id: 'DSM-LID-2',
          from: myPhoneJid,
          recipient_lid: peer2Lid,
          t: 1733000320,
        },
        [BinaryProtocol.createNode('enc', { type: 'msg', v: '2' }, enc2.ciphertext)]
      )
    )

    const event2 = await upsert2Promise
    expect(event2.messages[0]!.key.fromMe).toBe(true)
    expect(event2.messages[0]!.key.remoteJid).toBe(peer2Pn)
    expect(event2.messages[0]!.key.remoteJidAlt).toBe(peer2Lid)
    expect(lidEvents).toContainEqual({ lid: peer2Lid, pn: peer2Pn })
    expect(await webSock.signal!.lidMapping.getPNForLID(peer2Lid)).toBe(peer2Pn)
    // Garante que `from` (meu próprio número) NÃO foi mapeado erroneamente para o `recipient_lid` do peer
    expect(await webSock.signal!.lidMapping.getLIDForPN(myPhoneJid)).toBeNull()
  })

  it('deve emitir stub MessageStubType.CIPHERTEXT estruturado quando a decriptação Signal falhar', async () => {
    const dir = await createTempDir()
    const auth = await useSecureAuthState(dir)
    const sock = makeWASocket({ auth })
    await sock.updateCreds({ registered: true, me: { id: '5511888888888@s.whatsapp.net' } })

    const upsertPromise = waitForUpsert(sock)
    sock.socket.emit(
      'node',
      BinaryProtocol.createNode(
        'message',
        { id: 'ERR-001', from: '5511999999999@s.whatsapp.net', t: 1733000400 },
        [BinaryProtocol.createNode('enc', { type: 'msg', v: '2' }, new Uint8Array([0x33, 1, 2, 3, 4, 5, 6, 7, 8, 9]))]
      )
    )

    const event = await upsertPromise
    expect(event.type).toBe('notify')
    expect(event.messages).toHaveLength(1)
    expect(event.messages[0]!.key.id).toBe('ERR-001')
    expect(event.messages[0]!.message).toBeUndefined()
    expect(event.messages[0]!.messageStubType).toBe(MessageStubType.CIPHERTEXT)
    expect(event.messages[0]!.messageStubParameters?.[0]).toContain('No matching sessions')
  })

  it('deve fazer round-trip completo dos tipos Protobuf e desembrulhar envelopes via normalizeMessageContent()', () => {
    const original: WAMessageContent = {
      ephemeralMessage: {
        message: {
          viewOnceMessageV2: {
            message: {
              audioMessage: {
                url: 'https://mmg.whatsapp.net/audio.ogg',
                mimetype: 'audio/ogg; codecs=opus',
                seconds: 12,
                ptt: true,
                fileLength: 4096,
              },
            },
          },
        },
      },
    }

    const encoded = encodeWAMessage(original)
    const decoded = decodeWAMessage(encoded)
    const unwrapped = normalizeMessageContent(decoded)

    expect(unwrapped?.audioMessage?.ptt).toBe(true)
    expect(unwrapped?.audioMessage?.seconds).toBe(12)
    expect(unwrapped?.audioMessage?.mimetype).toBe('audio/ogg; codecs=opus')

    const reaction = decodeWAMessage(
      encodeWAMessage({
        reactionMessage: {
          text: '🚀',
          key: { remoteJid: '5511999999999@s.whatsapp.net', id: 'MSG-1', fromMe: false },
          senderTimestampMs: 1733000500000,
        },
      })
    )
    expect(reaction.reactionMessage?.text).toBe('🚀')
    expect(reaction.reactionMessage?.key?.id).toBe('MSG-1')
  })
})
