import { describe, it, expect, vi, afterEach } from 'vitest'
import { promises as fs } from 'fs'
import os from 'os'
import path from 'path'
import makeWASocket, {
  useSecureAuthState,
  BinaryProtocol,
  CryptoEngine,
  DJB_KEY_PREFIX,
  encodePreKeyWhisperMessage,
  encodeSenderKeyDistributionMessage,
  initInitiatorSession,
  padRandomMax16,
  ratchetEncrypt,
  encodeWAMessage,
  type AuthenticationCreds,
  type BinaryNode,
  type LIDPNPair,
  type MessagesUpsertEvent,
} from '../src/index.js'

const tempDirs: string[] = []

async function createTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cdwa-prekeys-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  vi.restoreAllMocks()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true })
  }
})

describe('PreKey Management, Signal Repository & LID Mapping', () => {
  it('deve gerar e persistir PreKeys localmente ANTES de enviar IQ encrypt e avançar nextPreKeyId', async () => {
    const dir = await createTempDir()
    const auth = await useSecureAuthState(dir)
    const sock = makeWASocket({ auth })

    const sentNodes: BinaryNode[] = []
    let persistedBeforeIq = false

    vi.spyOn(sock.socket, 'sendNode').mockImplementation((node: BinaryNode) => {
      sentNodes.push(node)
      // Confirma que as chaves 1..5 já foram gravadas no store ANTES do envio da stanza IQ
      void auth.keys.get('pre-key', ['1', '5']).then((found) => {
        persistedBeforeIq = Boolean(found['1'] && found['5'])
        sock.socket.emit(
          'node',
          BinaryProtocol.createNode('iq', { id: String(node.attrs.id), type: 'result' })
        )
      })
    })

    const credsEvents: Array<Partial<AuthenticationCreds>> = []
    sock.on('creds.update', (u: Partial<AuthenticationCreds>) => credsEvents.push(u))

    const res = await sock.uploadPreKeys(5)

    expect(persistedBeforeIq).toBe(true)
    expect(res).toEqual({
      count: 5,
      startPreKeyId: 1,
      nextPreKeyId: 6,
    })

    // Verifica estrutura oficial da stanza `<iq type="set" xmlns="encrypt">`
    expect(sentNodes).toHaveLength(1)
    const iq = sentNodes[0]!
    expect(iq.tag).toBe('iq')
    expect(iq.attrs.to).toBe('s.whatsapp.net')
    expect(iq.attrs.type).toBe('set')
    expect(iq.attrs.xmlns).toBe('encrypt')

    expect(BinaryProtocol.getChildNode(iq, 'registration')?.content).toBeInstanceOf(Uint8Array)
    expect(Array.from(BinaryProtocol.getChildNode(iq, 'type')!.content as Uint8Array)).toEqual([
      DJB_KEY_PREFIX,
    ])
    expect(BinaryProtocol.getChildNode(iq, 'identity')?.content).toBeInstanceOf(Uint8Array)

    const listNode = BinaryProtocol.getChildNode(iq, 'list')
    const keyNodes = listNode ? BinaryProtocol.getChildrenNodes(listNode, 'key') : []
    expect(keyNodes).toHaveLength(5)

    const skeyNode = BinaryProtocol.getChildNode(iq, 'skey')
    expect(BinaryProtocol.getChildNode(skeyNode!, 'id')?.content).toBeInstanceOf(Uint8Array)
    expect(BinaryProtocol.getChildNode(skeyNode!, 'value')?.content).toBeInstanceOf(Uint8Array)
    expect(BinaryProtocol.getChildNode(skeyNode!, 'signature')?.content).toBeInstanceOf(Uint8Array)

    // Verifica persistência real no disco e evento creds.update
    expect(auth.creds.nextPreKeyId).toBe(6)
    expect(auth.creds.firstUnuploadedPreKeyId).toBe(6)
    expect(credsEvents).toEqual([{ nextPreKeyId: 6, firstUnuploadedPreKeyId: 6 }])

    const reloaded = await useSecureAuthState(dir)
    expect(reloaded.creds.nextPreKeyId).toBe(6)
    const storedKeys = await reloaded.keys.get('pre-key', ['1', '2', '3', '4', '5'])
    expect(Object.keys(storedKeys)).toHaveLength(5)
  })

  it('deve serializar chamadas concorrentes de uploadPreKeys sem colisão de IDs', async () => {
    const dir = await createTempDir()
    const auth = await useSecureAuthState(dir)
    const sock = makeWASocket({ auth })

    vi.spyOn(sock.socket, 'sendNode').mockImplementation((node: BinaryNode) => {
      setTimeout(() => {
        sock.socket.emit(
          'node',
          BinaryProtocol.createNode('iq', { id: String(node.attrs.id), type: 'result' })
        )
      }, 15)
    })

    const [first, second] = await Promise.all([sock.uploadPreKeys(3), sock.uploadPreKeys(4)])

    expect(first).toEqual({ count: 3, startPreKeyId: 1, nextPreKeyId: 4 })
    expect(second).toEqual({ count: 4, startPreKeyId: 4, nextPreKeyId: 8 })
    expect(auth.creds.nextPreKeyId).toBe(8)
  })

  it('deve verificar contagem no servidor em uploadPreKeysToServerIfRequired()', async () => {
    const dir = await createTempDir()
    const auth = await useSecureAuthState(dir)
    const sock = makeWASocket({ auth })

    let serverCount = 10
    vi.spyOn(sock.socket, 'sendNode').mockImplementation((node: BinaryNode) => {
      queueMicrotask(() => {
        if (node.attrs.type === 'get' && BinaryProtocol.getChildNode(node, 'count')) {
          sock.socket.emit(
            'node',
            BinaryProtocol.createNode('iq', { id: String(node.attrs.id), type: 'result' }, [
              BinaryProtocol.createNode('count', { value: serverCount }),
            ])
          )
        } else {
          sock.socket.emit(
            'node',
            BinaryProtocol.createNode('iq', { id: String(node.attrs.id), type: 'result' })
          )
        }
      })
    })

    // 10 >= 5 -> não precisa enviar
    const skipped = await sock.uploadPreKeysToServerIfRequired(5, 10)
    expect(skipped).toBeNull()
    expect(auth.creds.nextPreKeyId).toBe(1)

    // 2 < 5 -> envia lote de 10
    serverCount = 2
    const uploaded = await sock.uploadPreKeysToServerIfRequired(5, 10)
    expect(uploaded).toEqual({ count: 10, startPreKeyId: 1, nextPreKeyId: 11 })
  })

  it('deve expor signalRepository (jidToSignalProtocolAddress, deleteSession, lidMapping) e authState/user compatíveis', async () => {
    const dir = await createTempDir()
    const auth = await useSecureAuthState(dir)
    const sock = makeWASocket({ auth })

    await sock.updateCreds({
      registered: true,
      me: { id: '5511999999999:5@s.whatsapp.net', name: 'Eduarda CRM' },
    })

    expect(sock.authState).toBe(auth)
    expect(sock.user?.id).toBe('5511999999999:5@s.whatsapp.net')
    expect(sock.signalRepository).toBe(sock.signal)

    const repo = sock.signalRepository!
    expect(repo.jidToSignalProtocolAddress('5511888888888@s.whatsapp.net')).toBe('5511888888888.0')
    expect(repo.jidToSignalProtocolAddress('5511888888888:12@s.whatsapp.net')).toBe('5511888888888.12')
    expect(repo.jidToSignalProtocolAddress('238615548432422@lid')).toBe('238615548432422_1.0')

    // Armazena mapeamento LID <-> PN e valida persistência em disco + preservação de dispositivo
    await repo.lidMapping.storeLIDPNMapping('238615548432422@lid', '5514998540460@s.whatsapp.net')
    expect(await repo.lidMapping.getPNForLID('238615548432422@lid')).toBe('5514998540460@s.whatsapp.net')
    expect(await repo.lidMapping.getPNForLID('238615548432422:2@lid')).toBe('5514998540460:2@s.whatsapp.net')
    expect(await repo.lidMapping.getLIDForPN('5514998540460@s.whatsapp.net')).toBe('238615548432422@lid')

    // Recarrega do disco para garantir que lid-mapping-<lid>_reverse foi gravado no padrão compatível
    repo.lidMapping.clearCache()
    const rawReverse = await auth.keys.get<string>('lid-mapping', ['238615548432422_reverse'])
    expect(rawReverse['238615548432422_reverse']).toBe('5514998540460')
    expect(await repo.lidMapping.getPNForLID('238615548432422@lid')).toBe('5514998540460@s.whatsapp.net')

    // Salva e expurga múltiplas sessões Signal (por JID e por endereço direto)
    await repo.saveSession('5514998540460.0', { dummy: true })
    await repo.saveSession('238615548432422_1.0', { dummy: true })
    expect(await repo.getSession('5514998540460.0')).not.toBeNull()
    expect(await repo.getSession('238615548432422_1.0')).not.toBeNull()

    await repo.deleteSession(['5514998540460@s.whatsapp.net', '238615548432422@lid'])
    expect(await repo.getSession('5514998540460.0')).toBeNull()
    expect(await repo.getSession('238615548432422_1.0')).toBeNull()
  })

  it('deve descobrir e emitir lid-mapping.update automaticamente em mensagens recebidas e pair-success', async () => {
    const aliceDir = await createTempDir()
    const bobDir = await createTempDir()
    const aliceAuth = await useSecureAuthState(aliceDir)
    const bobAuth = await useSecureAuthState(bobDir)

    const aliceSock = makeWASocket({ auth: aliceAuth })
    const bobSock = makeWASocket({ auth: bobAuth })

    const mappings: LIDPNPair[] = []
    bobSock.on('lid-mapping.update', (m: LIDPNPair) => mappings.push(m))

    // 1. pair-success com jid + lid deve registrar o próprio mapeamento
    const opened = new Promise<void>((r) => bobSock.once('connection.update', () => r()))
    bobSock.socket.emit(
      'node',
      BinaryProtocol.createNode('iq', { id: 'p1', type: 'set', xmlns: 'md' }, [
        BinaryProtocol.createNode('pair-success', {}, [
          BinaryProtocol.createNode('device', {
            jid: '5511888888888:3@s.whatsapp.net',
            lid: '9988776655@lid',
          }),
        ]),
      ])
    )
    await opened

    expect(mappings).toContainEqual({
      lid: '9988776655@lid',
      pn: '5511888888888@s.whatsapp.net',
    })

    // 2. Mensagem recebida com from=@lid e sender_pn=@s.whatsapp.net deve registrar e emitir lid-mapping.update
    const bobBundle = {
      registrationId: bobAuth.creds.registrationId,
      identityKey: bobAuth.creds.signedIdentityKey.public,
      signedPreKey: {
        keyId: bobAuth.creds.signedPreKey.keyId,
        public: bobAuth.creds.signedPreKey.public,
      },
    }
    const enc = await aliceSock.signal!.encryptMessage(
      '5511888888888@s.whatsapp.net',
      padRandomMax16(encodeWAMessage({ conversation: 'Oi via LID!' })),
      bobBundle
    )

    const gotMsg = new Promise<MessagesUpsertEvent>((r) => bobSock.once('messages.upsert', r))
    bobSock.socket.emit(
      'node',
      BinaryProtocol.createNode(
        'message',
        {
          id: 'LID-MSG-1',
          from: '112233445566@lid',
          sender_pn: '5511999999999@s.whatsapp.net',
          t: 1733003000,
        },
        [BinaryProtocol.createNode('enc', { type: 'pkmsg', v: '2' }, enc.ciphertext)]
      )
    )
    await gotMsg

    expect(await bobSock.signalRepository!.lidMapping.getPNForLID('112233445566@lid')).toBe(
      '5511999999999@s.whatsapp.net'
    )
    expect(mappings).toContainEqual({
      lid: '112233445566@lid',
      pn: '5511999999999@s.whatsapp.net',
    })
  })

  it('deve reutilizar sessão existente em pkmsg consecutivas com a mesma remoteBaseKey após consumo de pre-key-16 (inclusive fora de ordem e após reload do disco)', async () => {
    const aliceDir = await createTempDir()
    const bobDir = await createTempDir()
    const aliceAuth = await useSecureAuthState(aliceDir)
    const bobAuth = await useSecureAuthState(bobDir)

    const aliceJid = '5511999999999@s.whatsapp.net'
    const bobJid = '5511888888888@s.whatsapp.net'

    const bobSock = makeWASocket({ auth: bobAuth })
    await bobSock.updateCreds({ registered: true, me: { id: bobJid } })

    const preKey16 = CryptoEngine.generateKeyPair()
    const preKey17 = CryptoEngine.generateKeyPair()
    await bobAuth.keys.set({
      'pre-key': {
        '16': preKey16,
        '17': preKey17,
      },
    })

    // Alice inicia sessão X3DH usando pre-key-16 e envia 3 mensagens consecutivas como `pkmsg`
    // com a MESMA baseKey e o MESMO preKeyId=16 (comportamento real do Signal até Bob responder).
    const { session: aliceSession1, baseKey: baseKey1 } = initInitiatorSession({
      localIdentityKey: aliceAuth.creds.signedIdentityKey,
      remoteBundle: {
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
      },
    })

    const makePkmsg = (
      session: typeof aliceSession1,
      baseKey: typeof baseKey1,
      preKeyId: number,
      text: string
    ) => {
      const inner = ratchetEncrypt(session, new TextEncoder().encode(text))
      return encodePreKeyWhisperMessage({
        registrationId: aliceAuth.creds.registrationId,
        preKeyId,
        signedPreKeyId: bobAuth.creds.signedPreKey.keyId,
        baseKey: baseKey.public,
        identityKey: aliceAuth.creds.signedIdentityKey.public,
        message: inner,
      })
    }

    const pkmsg1 = makePkmsg(aliceSession1, baseKey1, 16, 'Mensagem 1 via pkmsg')
    const pkmsg2 = makePkmsg(aliceSession1, baseKey1, 16, 'Mensagem 2 via pkmsg')
    const pkmsg3 = makePkmsg(aliceSession1, baseKey1, 16, 'Mensagem 3 via pkmsg')

    // 1. Primeira mensagem cria sessão, salva remoteBaseKey e consome pre-key-16
    const dec1 = await bobSock.signal!.decryptPreKeyWhisperMessage(aliceJid, pkmsg1)
    expect(new TextDecoder().decode(dec1)).toBe('Mensagem 1 via pkmsg')
    expect((await bobAuth.keys.get('pre-key', ['16']))['16']).toBeUndefined()

    const savedSession = await bobSock.signal!.getSession(bobSock.signal!.jidToSignalAddress(aliceJid))
    expect(savedSession?.remoteBaseKey).toBeDefined()

    // 2. Recarrega auth do disco (valida BufferJSON round-trip de remoteBaseKey) e entrega pkmsg3 ANTES de pkmsg2
    const reloadedBobAuth = await useSecureAuthState(bobDir)
    const reloadedBobSock = makeWASocket({ auth: reloadedBobAuth })

    const dec3 = await reloadedBobSock.signal!.decryptPreKeyWhisperMessage(aliceJid, pkmsg3)
    expect(new TextDecoder().decode(dec3)).toBe('Mensagem 3 via pkmsg')

    const dec2 = await reloadedBobSock.signal!.decryptPreKeyWhisperMessage(aliceJid, pkmsg2)
    expect(new TextDecoder().decode(dec2)).toBe('Mensagem 2 via pkmsg')

    // 3. Nova sessão X3DH com nova baseKey + pre-key-17 deve exigir e consumir pre-key-17
    const { session: aliceSession2, baseKey: baseKey2 } = initInitiatorSession({
      localIdentityKey: aliceAuth.creds.signedIdentityKey,
      remoteBundle: {
        registrationId: bobAuth.creds.registrationId,
        identityKey: bobAuth.creds.signedIdentityKey.public,
        signedPreKey: {
          keyId: bobAuth.creds.signedPreKey.keyId,
          public: bobAuth.creds.signedPreKey.public,
        },
        preKey: {
          keyId: 17,
          public: preKey17.public,
        },
      },
    })
    const pkmsgNewSession = makePkmsg(aliceSession2, baseKey2, 17, 'Nova sessao X3DH')
    const decNew = await reloadedBobSock.signal!.decryptPreKeyWhisperMessage(
      aliceJid,
      pkmsgNewSession
    )
    expect(new TextDecoder().decode(decNew)).toBe('Nova sessao X3DH')
    expect((await reloadedBobAuth.keys.get('pre-key', ['17']))['17']).toBeUndefined()

    // 4. Nova baseKey referenciando PreKey inexistente (99) deve continuar falhando com Invalid PreKey ID: 99
    const fakePreKey = CryptoEngine.generateKeyPair()
    const { session: aliceSession3, baseKey: baseKey3 } = initInitiatorSession({
      localIdentityKey: aliceAuth.creds.signedIdentityKey,
      remoteBundle: {
        registrationId: bobAuth.creds.registrationId,
        identityKey: bobAuth.creds.signedIdentityKey.public,
        signedPreKey: {
          keyId: bobAuth.creds.signedPreKey.keyId,
          public: bobAuth.creds.signedPreKey.public,
        },
        preKey: {
          keyId: 99,
          public: fakePreKey.public,
        },
      },
    })
    const pkmsgMissingPreKey = makePkmsg(aliceSession3, baseKey3, 99, 'PreKey ausente')
    await expect(
      reloadedBobSock.signal!.decryptPreKeyWhisperMessage(aliceJid, pkmsgMissingPreKey)
    ).rejects.toThrow('Invalid PreKey ID: 99')
  })

  it('deve suportar retrocompatibilidade com sessões legadas sem remoteBaseKey em pkmsg consecutiva', async () => {
    const aliceDir = await createTempDir()
    const bobDir = await createTempDir()
    const aliceAuth = await useSecureAuthState(aliceDir)
    const bobAuth = await useSecureAuthState(bobDir)

    const aliceJid = '5511999999999@s.whatsapp.net'
    const bobSock = makeWASocket({ auth: bobAuth })

    const preKey16 = CryptoEngine.generateKeyPair()
    await bobAuth.keys.set({ 'pre-key': { '16': preKey16 } })

    const { session: aliceSession, baseKey } = initInitiatorSession({
      localIdentityKey: aliceAuth.creds.signedIdentityKey,
      remoteBundle: {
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
      },
    })

    const pkmsg1 = encodePreKeyWhisperMessage({
      registrationId: aliceAuth.creds.registrationId,
      preKeyId: 16,
      signedPreKeyId: bobAuth.creds.signedPreKey.keyId,
      baseKey: baseKey.public,
      identityKey: aliceAuth.creds.signedIdentityKey.public,
      message: ratchetEncrypt(aliceSession, new TextEncoder().encode('Legado 1')),
    })
    const pkmsg2 = encodePreKeyWhisperMessage({
      registrationId: aliceAuth.creds.registrationId,
      preKeyId: 16,
      signedPreKeyId: bobAuth.creds.signedPreKey.keyId,
      baseKey: baseKey.public,
      identityKey: aliceAuth.creds.signedIdentityKey.public,
      message: ratchetEncrypt(aliceSession, new TextEncoder().encode('Legado 2')),
    })

    await bobSock.signal!.decryptPreKeyWhisperMessage(aliceJid, pkmsg1)

    // Simula sessão salva por versão anterior (sem remoteBaseKey)
    const addr = bobSock.signal!.jidToSignalAddress(aliceJid)
    const legacySession = (await bobSock.signal!.getSession(addr))!
    delete legacySession.remoteBaseKey
    await bobSock.signal!.saveSession(addr, legacySession)

    // Mesmo sem pre-key-16 e sem remoteBaseKey, decifra via fallback e preenche remoteBaseKey
    const dec2 = await bobSock.signal!.decryptPreKeyWhisperMessage(aliceJid, pkmsg2)
    expect(new TextDecoder().decode(dec2)).toBe('Legado 2')

    const migrated = await bobSock.signal!.getSession(addr)
    expect(migrated?.remoteBaseKey).toBeDefined()
  })

  it('processSenderKeyDistributionMessage não deve sobrescrever estado do mesmo keyId quando iteration existente >= recebida, preservando messageKeys', async () => {
    const aliceDir = await createTempDir()
    const bobDir = await createTempDir()
    const aliceAuth = await useSecureAuthState(aliceDir)
    const bobAuth = await useSecureAuthState(bobDir)

    const groupId = '120363042000000000@g.us'
    const aliceJid = '5511999999999@s.whatsapp.net'

    const aliceSock = makeWASocket({ auth: aliceAuth })
    const bobSock = makeWASocket({ auth: bobAuth })

    // 1. Alice cria SenderKey (iteration 0) e distribui para Bob
    const { state: aliceInitialState, distributionMessage: skdmIter0 } =
      await aliceSock.signal!.createSenderKeyDistribution(groupId, aliceJid)

    await bobSock.signal!.processSenderKeyDistributionMessage(groupId, aliceJid, skdmIter0)

    // Alice cifra 3 mensagens: iter 0, iter 1 e iter 2
    const skmsg0 = await aliceSock.signal!.encryptSenderKeyMessage(
      groupId,
      aliceJid,
      new TextEncoder().encode('Grupo iter 0')
    )
    const skmsg1 = await aliceSock.signal!.encryptSenderKeyMessage(
      groupId,
      aliceJid,
      new TextEncoder().encode('Grupo iter 1 (atrasada)')
    )
    const skmsg2 = await aliceSock.signal!.encryptSenderKeyMessage(
      groupId,
      aliceJid,
      new TextEncoder().encode('Grupo iter 2')
    )

    // Bob decifra iter 0 e depois iter 2 (pulando iter 1 -> gera messageKeys['1'] e avança iteration para 3)
    expect(
      new TextDecoder().decode(await bobSock.signal!.decryptSenderKeyMessage(groupId, aliceJid, skmsg0))
    ).toBe('Grupo iter 0')
    expect(
      new TextDecoder().decode(await bobSock.signal!.decryptSenderKeyMessage(groupId, aliceJid, skmsg2))
    ).toBe('Grupo iter 2')

    const beforeRedist = await bobSock.signal!.getGroupSenderKey(groupId, aliceJid)
    expect(beforeRedist?.keyId).toBe(aliceInitialState.keyId)
    expect(beforeRedist?.iteration).toBe(3)
    expect(beforeRedist?.messageKeys['1']).toBeDefined()

    // 2. Reenvio da MESMA SenderKeyDistributionMessage (mesmo keyId, iteration 0 < 3) NÃO deve regredir nem apagar messageKeys
    const afterRedist = await bobSock.signal!.processSenderKeyDistributionMessage(
      groupId,
      aliceJid,
      skdmIter0
    )
    expect(afterRedist.keyId).toBe(aliceInitialState.keyId)
    expect(afterRedist.iteration).toBe(3)
    expect(afterRedist.messageKeys['1']).toBeDefined()

    // Mensagem atrasada iter 1 ainda decifra usando messageKeys['1'] preservada!
    expect(
      new TextDecoder().decode(await bobSock.signal!.decryptSenderKeyMessage(groupId, aliceJid, skmsg1))
    ).toBe('Grupo iter 1 (atrasada)')

    // 3. Redistribuição do mesmo keyId com iteration mais avançada (ex.: iteration 5 > 3) avança preservando messageKeys
    const aliceAfterIter2 = (await aliceSock.signal!.getGroupSenderKey(groupId, aliceJid))!
    // Simula mensagem pulada guardada antes de receber SKDM mais recente
    const skmsg3 = await aliceSock.signal!.encryptSenderKeyMessage(
      groupId,
      aliceJid,
      new TextEncoder().encode('Grupo iter 3')
    )
    const skmsg4 = await aliceSock.signal!.encryptSenderKeyMessage(
      groupId,
      aliceJid,
      new TextEncoder().encode('Grupo iter 4')
    )
    // Bob decifra iter 4 (salva messageKeys['3'], iteration = 5)
    expect(
      new TextDecoder().decode(await bobSock.signal!.decryptSenderKeyMessage(groupId, aliceJid, skmsg4))
    ).toBe('Grupo iter 4')

    // Alice avança mais uma iteração e envia SKDM no estado iteration = 6
    await aliceSock.signal!.encryptSenderKeyMessage(
      groupId,
      aliceJid,
      new TextEncoder().encode('Grupo iter 5')
    )
    const aliceAt6 = (await aliceSock.signal!.getGroupSenderKey(groupId, aliceJid))!
    expect(aliceAt6.iteration).toBe(6)
    const skdmIter6 = encodeSenderKeyDistributionMessage({
      id: aliceAfterIter2.keyId,
      iteration: aliceAt6.iteration,
      chainKey: aliceAt6.chainKey,
      signingKey: aliceAt6.signingPublicKey,
    })

    const advanced = await bobSock.signal!.processSenderKeyDistributionMessage(
      groupId,
      aliceJid,
      skdmIter6
    )
    expect(advanced.iteration).toBe(6)
    expect(advanced.messageKeys['3']).toBeDefined()
    expect(
      new TextDecoder().decode(await bobSock.signal!.decryptSenderKeyMessage(groupId, aliceJid, skmsg3))
    ).toBe('Grupo iter 3')

    // 4. Novo keyId (rotação de SenderKey) substitui o estado e decifra normalmente
    const { state: rotatedState, distributionMessage: rotatedSkdm } =
      await aliceSock.signal!.createSenderKeyDistribution(groupId, aliceJid)
    expect(rotatedState.keyId).not.toBe(aliceInitialState.keyId)

    const bobRotated = await bobSock.signal!.processSenderKeyDistributionMessage(
      groupId,
      aliceJid,
      rotatedSkdm
    )
    expect(bobRotated.keyId).toBe(rotatedState.keyId)
    expect(bobRotated.iteration).toBe(0)
    expect(bobRotated.messageKeys).toEqual({})

    const rotatedMsg = await aliceSock.signal!.encryptSenderKeyMessage(
      groupId,
      aliceJid,
      new TextEncoder().encode('Mensagem apos rotacao')
    )
    expect(
      new TextDecoder().decode(
        await bobSock.signal!.decryptSenderKeyMessage(groupId, aliceJid, rotatedMsg)
      )
    ).toBe('Mensagem apos rotacao')
  })
})
