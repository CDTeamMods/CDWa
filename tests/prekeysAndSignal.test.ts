import { describe, it, expect, vi, afterEach } from 'vitest'
import { promises as fs } from 'fs'
import os from 'os'
import path from 'path'
import makeWASocket, {
  useSecureAuthState,
  BinaryProtocol,
  DJB_KEY_PREFIX,
  padRandomMax16,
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
})
