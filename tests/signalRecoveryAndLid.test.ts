import { describe, it, expect, vi, afterEach } from 'vitest'
import { promises as fs } from 'fs'
import os from 'os'
import path from 'path'
import makeWASocket, {
  useSecureAuthState,
  BinaryProtocol,
  CryptoEngine,
  MessageStubType,
  encodeWAMessage,
  padRandomMax16,
  type BinaryNode,
  type LIDPNPair,
  type MessagesUpsertEvent,
} from '../src/index.js'

const tempDirs: string[] = []

async function createTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cdwa-signal-recovery-lid-'))
  tempDirs.push(dir)
  return dir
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

describe('Signal Recovery, PreKey Health & Unified LID Resolution', () => {
  it('purgeSignalSession() deve remover sessão do JID e seu mapeamento alternativo PN <-> LID', async () => {
    const dir = await createTempDir()
    const auth = await useSecureAuthState(dir)
    const sock = makeWASocket({ auth })

    const pnJid = '5511999999999@s.whatsapp.net'
    const lidJid = '12345678901234@lid'

    await sock.signal!.storeLIDPNMappings([{ lid: lidJid, pn: pnJid }])
    await sock.signal!.saveSession(sock.signal!.jidToSignalAddress(pnJid), { fake: 'pn-session' })
    await sock.signal!.saveSession(sock.signal!.jidToSignalAddress(lidJid), { fake: 'lid-session' })

    expect(await sock.signal!.getSession(sock.signal!.jidToSignalAddress(pnJid))).not.toBeNull()
    expect(await sock.signal!.getSession(sock.signal!.jidToSignalAddress(lidJid))).not.toBeNull()

    await sock.purgeSignalSession(pnJid)

    expect(await sock.signal!.getSession(sock.signal!.jidToSignalAddress(pnJid))).toBeNull()
    expect(await sock.signal!.getSession(sock.signal!.jidToSignalAddress(lidJid))).toBeNull()
  })

  it('deve purgar sessão corrompida em Bad MAC e respeitar cooldown de 30s em rajadas', async () => {
    const aliceDir = await createTempDir()
    const bobDir = await createTempDir()
    const aliceAuth = await useSecureAuthState(aliceDir)
    const bobAuth = await useSecureAuthState(bobDir)

    const aliceJid = '5511999999999@s.whatsapp.net'
    const bobJid = '5511888888888@s.whatsapp.net'

    const aliceSock = makeWASocket({ auth: aliceAuth })
    const bobSock = makeWASocket({ auth: bobAuth })
    await aliceSock.updateCreds({ registered: true, me: { id: aliceJid } })
    await bobSock.updateCreds({ registered: true, me: { id: bobJid }, nextPreKeyId: 10 })

    vi.spyOn(bobSock.socket, 'sendNode').mockImplementation(() => {})

    // Estabelece sessão válida Alice -> Bob
    const goodEnc1 = await aliceSock.signal!.encryptMessage(
      bobJid,
      padRandomMax16(encodeWAMessage({ conversation: 'msg 1' })),
      {
        registrationId: bobAuth.creds.registrationId,
        identityKey: bobAuth.creds.signedIdentityKey.public,
        signedPreKey: {
          keyId: bobAuth.creds.signedPreKey.keyId,
          public: bobAuth.creds.signedPreKey.public,
        },
      }
    )

    const p1 = waitForUpsert(bobSock)
    bobSock.socket.emit(
      'node',
      BinaryProtocol.createNode('message', { id: 'MSG-OK-1', from: aliceJid, t: 1733008001 }, [
        BinaryProtocol.createNode('enc', { type: 'pkmsg', v: '2' }, goodEnc1.ciphertext),
      ])
    )
    await p1

    const aliceAddr = bobSock.signal!.jidToSignalAddress(aliceJid)
    expect(await bobSock.signal!.getSession(aliceAddr)).not.toBeNull()

    const purgeSpy = vi.spyOn(bobSock, 'purgeSignalSession')

    // Envia primeira mensagem com MAC adulterado -> Bad MAC -> purga sessão
    const goodEnc2 = await aliceSock.signal!.encryptMessage(
      bobJid,
      padRandomMax16(encodeWAMessage({ conversation: 'msg 2' }))
    )
    const tampered1 = new Uint8Array(goodEnc2.ciphertext)
    tampered1[tampered1.length - 1] = tampered1[tampered1.length - 1]! ^ 0xff

    const pBad1 = waitForUpsert(bobSock)
    bobSock.socket.emit(
      'node',
      BinaryProtocol.createNode('message', { id: 'MSG-BAD-1', from: aliceJid, t: 1733008002 }, [
        BinaryProtocol.createNode('enc', { type: 'msg', v: '2' }, tampered1),
      ])
    )
    const evBad1 = await pBad1
    expect(evBad1.messages[0]!.messageStubType).toBe(MessageStubType.CIPHERTEXT)
    expect(evBad1.messages[0]!.messageStubParameters?.[0]).toContain('Bad MAC')
    expect(purgeSpy).toHaveBeenCalledTimes(1)
    expect(purgeSpy).toHaveBeenCalledWith(aliceJid)
    expect(await bobSock.signal!.getSession(aliceAddr)).toBeNull()

    // Rajada imediata (dentro do cooldown de 30s) -> não deve chamar purgeSignalSession novamente
    const pBad2 = waitForUpsert(bobSock)
    bobSock.socket.emit(
      'node',
      BinaryProtocol.createNode('message', { id: 'MSG-BAD-2', from: aliceJid, t: 1733008003 }, [
        BinaryProtocol.createNode('enc', { type: 'msg', v: '2' }, tampered1),
      ])
    )
    const evBad2 = await pBad2
    expect(evBad2.messages[0]!.messageStubType).toBe(MessageStubType.CIPHERTEXT)
    expect(purgeSpy).toHaveBeenCalledTimes(1)
  })

  it('verifyLocalPreKeyHealth() deve detectar PreKeys locais baixas, repor via servidor e ser acionado em Invalid PreKey ID', async () => {
    const dir = await createTempDir()
    const auth = await useSecureAuthState(dir)
    const sock = makeWASocket({ auth })
    await sock.updateCreds({ registered: true, me: { id: '5511888888888@s.whatsapp.net' }, nextPreKeyId: 1 })

    vi.spyOn(sock.socket, 'sendNode').mockImplementation((node: BinaryNode) => {
      if (node.tag === 'iq' && node.attrs.xmlns === 'encrypt' && node.attrs.type === 'get') {
        sock.socket.emit(
          'node',
          BinaryProtocol.createNode('iq', { id: String(node.attrs.id), type: 'result' }, [
            BinaryProtocol.createNode('count', { value: '2' }),
          ])
        )
      } else if (node.tag === 'iq' && node.attrs.xmlns === 'encrypt' && node.attrs.type === 'set') {
        sock.socket.emit(
          'node',
          BinaryProtocol.createNode('iq', { id: String(node.attrs.id), type: 'result' })
        )
      }
    })

    // 1. Sem PreKeys locais -> availableCount = 0 -> aciona uploadPreKeysToServerIfRequired -> replenished = true
    const healthBefore = await sock.verifyLocalPreKeyHealth(5)
    expect(healthBefore).toEqual({ availableCount: 0, replenished: true })
    expect(auth.creds.nextPreKeyId).toBe(31)

    // 2. Agora existem 30 PreKeys locais válidas -> não deve repor
    const uploadSpy = vi.spyOn(sock, 'uploadPreKeysToServerIfRequired')
    const healthAfter = await sock.verifyLocalPreKeyHealth(5)
    expect(healthAfter).toEqual({ availableCount: 30, replenished: false })
    expect(uploadSpy).not.toHaveBeenCalled()

    // 3. Disparo em background quando ocorre Invalid PreKey ID (com cooldown)
    const senderDir = await createTempDir()
    const senderAuth = await useSecureAuthState(senderDir)
    const senderSock = makeWASocket({ auth: senderAuth })
    await senderSock.updateCreds({ registered: true, me: { id: '5511999999999@s.whatsapp.net' } })

    const stalePair = CryptoEngine.generateKeyPair()
    const staleEnc = await senderSock.signal!.encryptMessage(
      '5511888888888@s.whatsapp.net',
      padRandomMax16(encodeWAMessage({ conversation: 'stale prekey' })),
      {
        registrationId: auth.creds.registrationId,
        identityKey: auth.creds.signedIdentityKey.public,
        signedPreKey: {
          keyId: auth.creds.signedPreKey.keyId,
          public: auth.creds.signedPreKey.public,
        },
        preKey: { keyId: 9999, public: stalePair.public },
      }
    )

    const healthSpy = vi.spyOn(sock, 'verifyLocalPreKeyHealth')
    const pErr1 = waitForUpsert(sock)
    sock.socket.emit(
      'node',
      BinaryProtocol.createNode(
        'message',
        { id: 'INV-PK-1', from: '5511999999999@s.whatsapp.net', t: 1733008100 },
        [BinaryProtocol.createNode('enc', { type: 'pkmsg', v: '2' }, staleEnc.ciphertext)]
      )
    )
    const evErr1 = await pErr1
    expect(evErr1.messages[0]!.messageStubParameters?.[0]).toContain('Invalid PreKey ID')
    expect(healthSpy).toHaveBeenCalledTimes(1)

    // Segunda falha imediata -> respeita cooldown e não chama verifyLocalPreKeyHealth novamente
    const pErr2 = waitForUpsert(sock)
    sock.socket.emit(
      'node',
      BinaryProtocol.createNode(
        'message',
        { id: 'INV-PK-2', from: '5511999999999@s.whatsapp.net', t: 1733008101 },
        [BinaryProtocol.createNode('enc', { type: 'pkmsg', v: '2' }, staleEnc.ciphertext)]
      )
    )
    await pErr2
    expect(healthSpy).toHaveBeenCalledTimes(1)
  })

  it('resolveJidToPhone() deve resolver PN direto, creds.me, lidMapping, cache, grupos e fallback USync', async () => {
    const dir = await createTempDir()
    const auth = await useSecureAuthState(dir)
    const sock = makeWASocket({ auth })

    await sock.updateCreds({
      registered: true,
      me: {
        id: '5511911112222:1@s.whatsapp.net',
        lid: '999888777666:1@lid',
      },
    })

    // 1. JIDs PN diretos e não-usuário
    expect(await sock.resolveJidToPhone('5511999998888@s.whatsapp.net')).toBe('5511999998888')
    expect(await sock.resolveJidToPhone('5511999998888:12@s.whatsapp.net')).toBe('5511999998888')
    expect(await sock.resolveJidToPhone('5511999998888@c.us')).toBe('5511999998888')
    expect(await sock.resolveJidToPhone('+55 11 99999-8888')).toBe('5511999998888')
    expect(await sock.resolveJidToPhone('120363042000000000@g.us')).toBeNull()
    expect(await sock.resolveJidToPhone('status@broadcast')).toBeNull()
    expect(await sock.resolveJidToPhone('120363000000@newsletter')).toBeNull()

    // 2. creds.me (@lid próprio)
    expect(await sock.resolveJidToPhone('999888777666@lid')).toBe('5511911112222')
    expect(await sock.resolveJidToPhone('999888777666:4@lid')).toBe('5511911112222')

    // 3. lidMapping + atualização de cache via storeLIDPNMappings e lid-mapping.update
    await sock.signal!.storeLIDPNMappings([
      { lid: '111222333444@lid', pn: '5521988887777@s.whatsapp.net' },
    ])
    expect(await sock.resolveJidToPhone('111222333444@lid')).toBe('5521988887777')

    // Atualiza o mapeamento via evento lid-mapping.update -> cache deve refletir imediatamente
    sock.emit('lid-mapping.update', {
      lid: '111222333444@lid',
      pn: '5521900001111@s.whatsapp.net',
    } satisfies LIDPNPair)
    expect(await sock.resolveJidToPhone('111222333444@lid')).toBe('5521900001111')

    // 4. Fallback via USync quando transporte está pronto
    vi.spyOn(sock, 'isTransportReady').mockReturnValue(true)
    vi.spyOn(sock.socket, 'sendNode').mockImplementation((node: BinaryNode) => {
      if (node.tag === 'iq' && node.attrs.xmlns === 'usync') {
        sock.socket.emit(
          'node',
          BinaryProtocol.createNode('iq', { id: String(node.attrs.id), type: 'result' }, [
            BinaryProtocol.createNode('usync', {}, [
              BinaryProtocol.createNode('list', {}, [
                BinaryProtocol.createNode('user', { jid: '5531977776666@s.whatsapp.net' }, [
                  BinaryProtocol.createNode('contact', { type: 'in' }),
                  BinaryProtocol.createNode('lid', { val: '444555666777@lid' }),
                ]),
              ]),
            ]),
          ])
        )
      }
    })

    const emittedMappings: LIDPNPair[] = []
    sock.on('lid-mapping.update', (pair) => emittedMappings.push(pair))

    // fetchUSync: false não consulta rede
    expect(await sock.resolveJidToPhone('444555666777@lid', { fetchUSync: false })).toBeNull()

    // fetchUSync padrão (true) resolve via USync, persiste em lidMapping e emite lid-mapping.update
    expect(await sock.resolveJidToPhone('444555666777@lid')).toBe('5531977776666')
    expect(await sock.signal!.lidMapping.getPNForLID('444555666777@lid')).toBe(
      '5531977776666@s.whatsapp.net'
    )
    expect(emittedMappings).toEqual([
      { lid: '444555666777@lid', pn: '5531977776666@s.whatsapp.net' },
    ])

    // 5. JID @lid inexistente no servidor retorna null
    vi.spyOn(sock.socket, 'sendNode').mockImplementation((node: BinaryNode) => {
      if (node.tag === 'iq' && node.attrs.xmlns === 'usync') {
        sock.socket.emit(
          'node',
          BinaryProtocol.createNode('iq', { id: String(node.attrs.id), type: 'result' }, [
            BinaryProtocol.createNode('usync', {}, [BinaryProtocol.createNode('list', {}, [])]),
          ])
        )
      }
    })
    expect(await sock.resolveJidToPhone('000000000000@lid')).toBeNull()
  })
})
