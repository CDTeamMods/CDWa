import { describe, it, expect, vi, afterEach } from 'vitest'
import { promises as fs } from 'fs'
import os from 'os'
import path from 'path'
import WebSocket from 'ws'
import makeWASocket, {
  useSecureAuthState,
  BinaryProtocol,
  DisconnectError,
  DisconnectReason,
  isLoggedOut,
  shouldReconnect,
  type AuthenticationCreds,
  type BinaryNode,
  type ConnectionUpdate,
} from '../src/index.js'

const tempDirs: string[] = []

async function createTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cdwa-logout-test-'))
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

describe('Server-Side Logout (sock.logout)', () => {
  it('deve enviar stanza remove-companion-device, aguardar confirmação, limpar registro em creds e fechar com 401', async () => {
    const dir = await createTempDir()
    const auth = await useSecureAuthState(dir)
    const sock = makeWASocket({ auth })

    await sock.updateCreds({
      registered: true,
      me: { id: '5511999999999:12@s.whatsapp.net', name: 'CDWA Bot' },
    })

    const sentNodes: BinaryNode[] = []
    vi.spyOn(sock.socket, 'sendNode').mockImplementation((node: BinaryNode) => {
      sentNodes.push(node)
      // Simula confirmação IQ do servidor WhatsApp
      queueMicrotask(() => {
        sock.socket.emit(
          'node',
          BinaryProtocol.createNode('iq', {
            id: String(node.attrs.id),
            type: 'result',
            from: 's.whatsapp.net',
          })
        )
      })
    })

    const credsEvents: Array<Partial<AuthenticationCreds>> = []
    const connectionEvents: ConnectionUpdate[] = []
    sock.on('creds.update', (update: Partial<AuthenticationCreds>) => {
      credsEvents.push(update)
    })
    sock.on('connection.update', (update: ConnectionUpdate) => {
      connectionEvents.push(update)
    })

    await sock.logout()

    // 1. Verifica stanza enviada ao servidor
    expect(sentNodes).toHaveLength(1)
    const iqNode = sentNodes[0]!
    expect(iqNode.tag).toBe('iq')
    expect(iqNode.attrs.to).toBe('s.whatsapp.net')
    expect(iqNode.attrs.type).toBe('set')
    expect(iqNode.attrs.xmlns).toBe('md')
    expect(typeof iqNode.attrs.id).toBe('string')

    const removeNode = BinaryProtocol.getChildNode(iqNode, 'remove-companion-device')
    expect(removeNode).toBeDefined()
    expect(removeNode!.attrs).toEqual({
      jid: '5511999999999:12@s.whatsapp.net',
      reason: 'user_initiated',
    })

    // Garante que a stanza serializa em WABinary sem erros
    const encoded = BinaryProtocol.encode(iqNode)
    expect(encoded.length).toBeGreaterThan(20)

    // 2. Verifica redefinição e persistência de creds no disco
    expect(auth.creds.registered).toBe(false)
    expect(auth.creds.me).toBeUndefined()
    expect(auth.creds.pairingCode).toBeUndefined()
    expect(credsEvents).toEqual([
      {
        registered: false,
        me: undefined,
        pairingCode: undefined,
      },
    ])

    const reloaded = await useSecureAuthState(dir)
    expect(reloaded.creds.registered).toBe(false)
    expect(reloaded.creds.me).toBeUndefined()

    // 3. Verifica evento connection.update único com DisconnectError 401
    expect(connectionEvents).toHaveLength(1)
    const closeUpdate = connectionEvents[0]!
    expect(closeUpdate.connection).toBe('close')
    expect(closeUpdate.lastDisconnect?.error).toBeInstanceOf(DisconnectError)
    const err = closeUpdate.lastDisconnect!.error as DisconnectError
    expect(err.statusCode).toBe(DisconnectReason.loggedOut)
    expect(err.message).toBe('Intentional Logout')
    expect(err.rawReason).toBe('user_initiated')
    expect(isLoggedOut(err)).toBe(true)
    expect(shouldReconnect(err)).toBe(false)
  })

  it('deve suprimir fechamento prematuro com código genérico se o servidor fechar o WS logo após o logout', async () => {
    const dir = await createTempDir()
    const auth = await useSecureAuthState(dir)
    const sock = makeWASocket({ auth })

    await sock.updateCreds({
      registered: true,
      me: { id: '5511888888888:4@s.whatsapp.net' },
    })

    vi.spyOn(sock.socket, 'sendNode').mockImplementation(() => {
      // Simula servidor fechando o WebSocket imediatamente com código 1000 antes de enviar <iq type="result">
      queueMicrotask(() => {
        sock.socket.emit('connection.update', {
          connection: 'close',
          lastDisconnect: {
            error: new DisconnectError(1000, 'Normal Closure'),
            date: new Date(),
          },
        })
      })
    })

    const connectionEvents: ConnectionUpdate[] = []
    sock.on('connection.update', (u: ConnectionUpdate) => connectionEvents.push(u))

    await sock.logout('Desconectado pelo painel CRM')

    // Apenas um evento de fechamento deve chegar ao consumidor, e sempre como loggedOut (401)
    expect(connectionEvents).toHaveLength(1)
    const err = connectionEvents[0]!.lastDisconnect?.error as DisconnectError
    expect(err).toBeInstanceOf(DisconnectError)
    expect(err.statusCode).toBe(401)
    expect(err.message).toBe('Desconectado pelo painel CRM')
    expect(isLoggedOut(err)).toBe(true)
    expect(shouldReconnect(err)).toBe(false)
  })

  it('deve encerrar normalmente por timeout caso o servidor não responda à stanza de logout', async () => {
    const dir = await createTempDir()
    const auth = await useSecureAuthState(dir)
    const sock = makeWASocket({ auth })

    await sock.updateCreds({
      registered: true,
      me: { id: '5511777777777:1@s.whatsapp.net' },
    })

    const sendSpy = vi.spyOn(sock.socket, 'sendNode').mockImplementation(() => {})

    const connectionEvents: ConnectionUpdate[] = []
    sock.on('connection.update', (u: ConnectionUpdate) => connectionEvents.push(u))

    await sock.logout(undefined, { timeoutMs: 30 })

    expect(sendSpy).toHaveBeenCalledTimes(1)
    expect(auth.creds.registered).toBe(false)
    expect(auth.creds.me).toBeUndefined()
    expect(connectionEvents).toHaveLength(1)
    expect(isLoggedOut(connectionEvents[0]!.lastDisconnect?.error)).toBe(true)
  })

  it('não deve falhar quando chamado com socket fechado ou sem conta vinculada', async () => {
    const dir = await createTempDir()
    const auth = await useSecureAuthState(dir)
    const sockWithClosedSocket = makeWASocket({ auth })

    await sockWithClosedSocket.updateCreds({
      registered: true,
      me: { id: '5511666666666:1@s.whatsapp.net' },
    })

    // sendNode real lançará erro pois o handshake não está completo
    const closedEvents: ConnectionUpdate[] = []
    sockWithClosedSocket.on('connection.update', (u: ConnectionUpdate) => closedEvents.push(u))

    await expect(sockWithClosedSocket.logout()).resolves.toBeUndefined()
    expect(auth.creds.registered).toBe(false)
    expect(auth.creds.me).toBeUndefined()
    expect(closedEvents).toHaveLength(1)
    expect(isLoggedOut(closedEvents[0]!.lastDisconnect?.error)).toBe(true)

    // Cliente sem auth configurado também deve encerrar sem erro
    const sockWithoutAuth = makeWASocket()
    const noAuthEvents: ConnectionUpdate[] = []
    sockWithoutAuth.on('connection.update', (u: ConnectionUpdate) => noAuthEvents.push(u))

    await expect(sockWithoutAuth.logout()).resolves.toBeUndefined()
    expect(noAuthEvents).toHaveLength(1)
    expect(isLoggedOut(noAuthEvents[0]!.lastDisconnect?.error)).toBe(true)
  })

  it('deve fechar o WebSocket subjacente ao chamar disconnect() ou logout()', async () => {
    const sock = makeWASocket()
    const closeSpy = vi.fn()
    const removeAllListenersSpy = vi.fn()

    ;(sock.socket as unknown as { ws: Partial<WebSocket> }).ws = {
      readyState: WebSocket.OPEN,
      close: closeSpy,
      removeAllListeners: removeAllListenersSpy,
    }

    await sock.logout()

    expect(removeAllListenersSpy).toHaveBeenCalledTimes(1)
    expect(closeSpy).toHaveBeenCalledTimes(1)
  })
})
