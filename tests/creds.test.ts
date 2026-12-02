import { describe, it, expect, afterEach } from 'vitest'
import { promises as fs } from 'fs'
import os from 'os'
import path from 'path'
import makeWASocket, {
  useSecureAuthState,
  BinaryProtocol,
  initAuthCreds,
  type AuthenticationCreds,
  type ConnectionUpdate,
} from '../src/index.js'

const tempDirs: string[] = []

async function createTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cdwa-creds-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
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

  it('não deve solicitar novo QR após handshake quando creds já estiverem registradas e salvas', async () => {
    const dir = await createTempDir()
    const auth = await useSecureAuthState(dir)
    const sock = makeWASocket({ auth })

    await sock.updateCreds({
      registered: true,
      me: { id: '5511777777777:2@s.whatsapp.net', name: 'Persistido' },
    })

    const reloaded = await useSecureAuthState(dir)
    const reconnectedSock = makeWASocket({ auth: reloaded })

    let update: ConnectionUpdate | undefined
    reconnectedSock.on('connection.update', (u: ConnectionUpdate) => {
      update = u
    })

    reconnectedSock.socket.emit('handshake.complete')
    expect(update).toEqual({ connection: 'open', isNewLogin: false })
  })
})
