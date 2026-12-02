import { describe, it, expect, vi, afterEach } from 'vitest'
import { createHmac } from 'crypto'
import { promises as fs } from 'fs'
import os from 'os'
import path from 'path'
import protobuf from 'protobufjs'
import makeWASocket, {
  useSecureAuthState,
  BinaryProtocol,
  CryptoEngine,
  initAuthCreds,
  type AuthenticationCreds,
  type BinaryNode,
  type ConnectionUpdate,
} from '../src/index.js'

const tempDirs: string[] = []

async function createTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cdwa-creds-test-'))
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

describe('Creds Persistence & pair-success Handling', () => {
  it('deve inicializar registered como false em initAuthCreds()', () => {
    const creds = initAuthCreds()
    expect(creds.registered).toBe(false)
    expect(creds.me).toBeUndefined()
  })

  it('deve persistir creds.me e creds.registered no disco (criptografado) e emitir creds.update em pair-success MD', async () => {
    const dir = await createTempDir()
    const passphrase = 'test-master-passphrase'
    const auth = await useSecureAuthState(dir, passphrase)

    expect(auth.creds.registered).toBe(false)
    expect(typeof auth.saveCreds).toBe('function')

    const sock = makeWASocket({ auth })
    const eventsOrder: string[] = []
    let credsUpdatePayload: Partial<AuthenticationCreds> | undefined
    let openUpdate: ConnectionUpdate | undefined

    const opened = new Promise<void>((resolve) => {
      sock.on('creds.update', (update: Partial<AuthenticationCreds>) => {
        eventsOrder.push('creds.update')
        credsUpdatePayload = update
      })

      sock.on('connection.update', (update: ConnectionUpdate) => {
        eventsOrder.push('connection.update')
        openUpdate = update
        resolve()
      })
    })

    const pairSuccessStanza = BinaryProtocol.createNode(
      'iq',
      { id: '123', type: 'set', from: 's.whatsapp.net', xmlns: 'md' },
      [
        BinaryProtocol.createNode('pair-success', {}, [
          BinaryProtocol.createNode('device', {
            jid: '5511999999999:12@s.whatsapp.net',
            lid: '1234567890@lid',
          }),
          BinaryProtocol.createNode('biz', { name: 'CDWA Bot' }),
          BinaryProtocol.createNode('platform', { name: 'android' }),
        ]),
      ]
    )

    sock.socket.emit('node', pairSuccessStanza)
    await opened

    expect(eventsOrder).toEqual(['creds.update', 'connection.update'])
    expect(openUpdate).toEqual({ connection: 'open', isNewLogin: true })
    expect(credsUpdatePayload).toEqual({
      registered: true,
      me: {
        id: '5511999999999:12@s.whatsapp.net',
        name: 'CDWA Bot',
        lid: '1234567890@lid',
      },
      platform: 'android',
    })

    expect(auth.creds.registered).toBe(true)
    expect(auth.creds.me).toEqual({
      id: '5511999999999:12@s.whatsapp.net',
      name: 'CDWA Bot',
      lid: '1234567890@lid',
    })
    expect(auth.creds.platform).toBe('android')

    // Recarrega do disco com uma nova instância de useSecureAuthState para comprovar persistência real
    const reloaded = await useSecureAuthState(dir, passphrase)
    expect(reloaded.creds.registered).toBe(true)
    expect(reloaded.creds.me).toEqual({
      id: '5511999999999:12@s.whatsapp.net',
      name: 'CDWA Bot',
      lid: '1234567890@lid',
    })
    expect(reloaded.creds.platform).toBe('android')
  })

  it('deve tratar stanza legada com xmlns="pair-success" e persistir registered=true mesmo sem filho <device>', async () => {
    const dir = await createTempDir()
    const auth = await useSecureAuthState(dir)
    const sock = makeWASocket({ auth })

    let emittedCreds: Partial<AuthenticationCreds> | undefined
    const done = new Promise<void>((resolve) => {
      sock.on('creds.update', (update: Partial<AuthenticationCreds>) => {
        emittedCreds = update
      })
      sock.on('connection.update', () => resolve())
    })

    sock.socket.emit(
      'node',
      BinaryProtocol.createNode('iq', {
        type: 'set',
        xmlns: 'pair-success',
        jid: '5511888888888:1@s.whatsapp.net',
      })
    )

    await done

    expect(emittedCreds).toEqual({
      registered: true,
      me: { id: '5511888888888:1@s.whatsapp.net' },
    })

    const reloaded = await useSecureAuthState(dir)
    expect(reloaded.creds.registered).toBe(true)
    expect(reloaded.creds.me).toEqual({ id: '5511888888888:1@s.whatsapp.net' })
  })

  it('deve emitir creds.update e persistir em disco sempre que updateCreds() for chamado', async () => {
    const dir = await createTempDir()
    const auth = await useSecureAuthState(dir)
    const sock = makeWASocket({ auth })

    const updates: Array<Partial<AuthenticationCreds>> = []
    sock.on('creds.update', (u: Partial<AuthenticationCreds>) => updates.push(u))

    await sock.updateCreds({ lastAccountSyncTimestamp: 1733000000, myAppStateKeyId: 'key-abc' })

    expect(updates).toEqual([{ lastAccountSyncTimestamp: 1733000000, myAppStateKeyId: 'key-abc' }])
    expect(auth.creds.lastAccountSyncTimestamp).toBe(1733000000)
    expect(auth.creds.myAppStateKeyId).toBe('key-abc')

    const reloaded = await useSecureAuthState(dir)
    expect(reloaded.creds.lastAccountSyncTimestamp).toBe(1733000000)
    expect(reloaded.creds.myAppStateKeyId).toBe('key-abc')
  })

  it('não deve solicitar novo QR após handshake quando creds já estiverem registradas e só deve abrir ao receber <success>', async () => {
    const dir = await createTempDir()
    const auth = await useSecureAuthState(dir)
    const sock = makeWASocket({ auth })

    await sock.updateCreds({
      registered: true,
      me: { id: '5511777777777:2@s.whatsapp.net', name: 'Persistido' },
    })

    const reloaded = await useSecureAuthState(dir)
    const reconnectedSock = makeWASocket({ auth: reloaded })

    const updates: ConnectionUpdate[] = []
    const opened = new Promise<void>((resolve) => {
      reconnectedSock.on('connection.update', (u: ConnectionUpdate) => {
        updates.push(u)
        if (u.connection === 'open') resolve()
      })
    })

    reconnectedSock.socket.emit('handshake.complete')
    expect(updates).toEqual([])

    reconnectedSock.socket.emit('node', BinaryProtocol.createNode('success'))
    await opened
    expect(updates).toEqual([{ connection: 'open', isNewLogin: false }])
  })

  it('deve assinar device-identity e responder <pair-device-sign> em pair-success real com ADV HMAC', async () => {
    const dir = await createTempDir()
    const auth = await useSecureAuthState(dir)
    const sock = makeWASocket({ auth })

    const primaryAccountKey = CryptoEngine.generateKeyPair()

    // ADVDeviceIdentity { rawId: 42, timestamp: 1733000000, keyIndex: 7 }
    const devWriter = protobuf.Writer.create()
    devWriter.uint32(8).uint32(42)
    devWriter.uint32(16).uint64(1733000000)
    devWriter.uint32(24).uint32(7)
    const deviceDetails = devWriter.finish()

    // accountSignature = XEdDSA(primaryAccountKey.private, [6, 0] || deviceDetails || companionIdentityPub)
    const accountMsg = Buffer.concat([
      Buffer.from([6, 0]),
      Buffer.from(deviceDetails),
      Buffer.from(auth.creds.signedIdentityKey.public),
    ])
    const accountSignature = CryptoEngine.signCurve25519(primaryAccountKey.private, accountMsg)

    // ADVSignedDeviceIdentity { details, accountSignatureKey, accountSignature }
    const signedWriter = protobuf.Writer.create()
    signedWriter.uint32((1 << 3) | 2).bytes(deviceDetails)
    signedWriter.uint32((2 << 3) | 2).bytes(primaryAccountKey.public)
    signedWriter.uint32((3 << 3) | 2).bytes(accountSignature)
    const signedDetails = signedWriter.finish()

    // ADVSignedDeviceIdentityHMAC { details, hmac }
    const hmac = createHmac('sha256', Buffer.from(auth.creds.advSecretKey, 'base64'))
      .update(signedDetails)
      .digest()
    const hmacWriter = protobuf.Writer.create()
    hmacWriter.uint32((1 << 3) | 2).bytes(signedDetails)
    hmacWriter.uint32((2 << 3) | 2).bytes(hmac)
    const deviceIdentityPayload = hmacWriter.finish()

    const sentNodes: BinaryNode[] = []
    vi.spyOn(sock.socket, 'sendNode').mockImplementation((n: BinaryNode) => {
      sentNodes.push(n)
    })

    const updates: ConnectionUpdate[] = []
    const paired = new Promise<void>((resolve) => {
      sock.on('connection.update', (u: ConnectionUpdate) => {
        updates.push(u)
        resolve()
      })
    })

    sock.socket.emit(
      'node',
      BinaryProtocol.createNode('iq', { id: 'pair-99', type: 'set', from: 's.whatsapp.net', xmlns: 'md' }, [
        BinaryProtocol.createNode('pair-success', {}, [
          BinaryProtocol.createNode('device-identity', {}, deviceIdentityPayload),
          BinaryProtocol.createNode('device', {
            jid: '5511999999999:7@s.whatsapp.net',
            lid: '777888999@lid',
          }),
          BinaryProtocol.createNode('platform', { name: 'android' }),
        ]),
      ])
    )

    await paired

    expect(updates).toEqual([{ isNewLogin: true, qr: undefined }])
    expect(sentNodes).toHaveLength(1)
    const reply = sentNodes[0]!
    expect(reply.tag).toBe('iq')
    expect(reply.attrs).toEqual({
      to: 's.whatsapp.net',
      type: 'result',
      id: 'pair-99',
    })
    const signNode = BinaryProtocol.getChildNode(reply, 'pair-device-sign')
    expect(signNode).toBeDefined()
    const devIdReply = BinaryProtocol.getChildNode(signNode!, 'device-identity')
    expect(devIdReply?.attrs['key-index']).toBe('7')
    expect(devIdReply?.content).toBeInstanceOf(Uint8Array)
    expect(auth.creds.registered).toBe(true)
    expect(auth.creds.me?.id).toBe('5511999999999:7@s.whatsapp.net')
  })
})
