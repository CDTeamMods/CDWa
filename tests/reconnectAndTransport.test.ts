import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { EventEmitter } from 'events'
import WebSocket from 'ws'
import makeWASocket, {
  BinaryProtocol,
  DisconnectError,
  DisconnectReason,
  initAuthCreds,
  type AuthenticationState,
} from '../src/index.js'

function createTestAuth(): AuthenticationState {
  const creds = initAuthCreds()
  creds.registered = true
  creds.me = { id: '5511999999999:1@s.whatsapp.net', name: 'Reconnect Test' }
  return {
    creds,
    keys: {
      get: async () => ({}),
      set: async () => {},
    },
  }
}

class FakeWs extends EventEmitter {
  readyState: number = WebSocket.OPEN
  close = vi.fn(() => {
    this.readyState = WebSocket.CLOSED
  })
  send = vi.fn()
  ping = vi.fn()
  terminate = vi.fn()
}

describe('WhatsAppClient Auto-Reconnect, Backoff & Transport Readiness', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.spyOn(Math, 'random').mockReturnValue(0.5) // jitterFactor = 0.85 + 0.5 * 0.3 = 1.0 (exato)
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('não deve reconectar automaticamente por padrão quando autoReconnect não está habilitado', async () => {
    const client = makeWASocket({ auth: createTestAuth() })
    const connectSpy = vi.spyOn(client.socket, 'connect').mockResolvedValue()

    client.socket.emit('connection.update', {
      connection: 'close',
      lastDisconnect: { error: new DisconnectError(DisconnectReason.connectionClosed) },
    })

    await vi.advanceTimersByTimeAsync(60_000)
    expect(connectSpy).not.toHaveBeenCalled()
  })

  it('deve reconectar com backoff exponencial em quedas recuperáveis e respeitar maxRetries', async () => {
    const client = makeWASocket({
      auth: createTestAuth(),
      autoReconnect: true,
      reconnect: {
        baseDelayMs: 1000,
        maxDelayMs: 10_000,
        maxRetries: 3,
      },
    })

    const connectSpy = vi.spyOn(client.socket, 'connect').mockResolvedValue()

    // Tentativa 1: delay = 1000ms
    client.socket.emit('connection.update', {
      connection: 'close',
      lastDisconnect: { error: new DisconnectError(DisconnectReason.connectionClosed) },
    })
    await vi.advanceTimersByTimeAsync(999)
    expect(connectSpy).toHaveBeenCalledTimes(0)
    await vi.advanceTimersByTimeAsync(1)
    expect(connectSpy).toHaveBeenCalledTimes(1)

    // Tentativa 2: delay = 2000ms
    client.socket.emit('connection.update', {
      connection: 'close',
      lastDisconnect: { error: new DisconnectError(DisconnectReason.timedOut) },
    })
    await vi.advanceTimersByTimeAsync(1999)
    expect(connectSpy).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(connectSpy).toHaveBeenCalledTimes(2)

    // Tentativa 3: delay = 4000ms
    client.socket.emit('connection.update', {
      connection: 'close',
      lastDisconnect: { error: new DisconnectError(DisconnectReason.restartRequired) },
    })
    await vi.advanceTimersByTimeAsync(3999)
    expect(connectSpy).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(connectSpy).toHaveBeenCalledTimes(3)

    // Tentativa 4: excede maxRetries (3) -> não deve tentar novamente
    client.socket.emit('connection.update', {
      connection: 'close',
      lastDisconnect: { error: new DisconnectError(DisconnectReason.connectionClosed) },
    })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(connectSpy).toHaveBeenCalledTimes(3)
  })

  it('deve usar delay diferenciado para DisconnectReason.connectionReplaced (440)', async () => {
    const client = makeWASocket({
      auth: createTestAuth(),
      autoReconnect: true,
      reconnect: {
        baseDelayMs: 500,
        connectionReplacedDelayMs: 15_000,
      },
    })

    const connectSpy = vi.spyOn(client.socket, 'connect').mockResolvedValue()

    client.socket.emit('connection.update', {
      connection: 'close',
      lastDisconnect: { error: new DisconnectError(DisconnectReason.connectionReplaced) },
    })

    await vi.advanceTimersByTimeAsync(14_999)
    expect(connectSpy).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(1)
    expect(connectSpy).toHaveBeenCalledTimes(1)
  })

  it('não deve reconectar em códigos terminais (401, 500, 411, 403)', async () => {
    const terminalCodes = [
      DisconnectReason.loggedOut,
      DisconnectReason.badSession,
      DisconnectReason.multideviceMismatch,
      DisconnectReason.forbidden,
    ]

    for (const code of terminalCodes) {
      const client = makeWASocket({
        auth: createTestAuth(),
        autoReconnect: true,
        reconnect: { baseDelayMs: 100 },
      })
      const connectSpy = vi.spyOn(client.socket, 'connect').mockResolvedValue()

      client.socket.emit('connection.update', {
        connection: 'close',
        lastDisconnect: { error: new DisconnectError(code) },
      })

      await vi.advanceTimersByTimeAsync(30_000)
      expect(connectSpy).not.toHaveBeenCalled()
    }
  })

  it('não deve reconectar após disconnect() ou logout() e deve cancelar timers pendentes', async () => {
    const client = makeWASocket({
      auth: createTestAuth(),
      autoReconnect: true,
      reconnect: { baseDelayMs: 1000 },
    })
    const connectSpy = vi.spyOn(client.socket, 'connect').mockResolvedValue()

    // Agenda reconexão após queda
    client.socket.emit('connection.update', {
      connection: 'close',
      lastDisconnect: { error: new DisconnectError(DisconnectReason.connectionClosed) },
    })

    // Chama disconnect() antes do timer disparar -> deve cancelar timer e não reconectar
    await vi.advanceTimersByTimeAsync(500)
    client.disconnect()
    await vi.advanceTimersByTimeAsync(30_000)
    expect(connectSpy).not.toHaveBeenCalled()

    // Logout também não deve disparar reconexão
    const client2 = makeWASocket({
      auth: createTestAuth(),
      autoReconnect: true,
      reconnect: { baseDelayMs: 1000 },
    })
    const connectSpy2 = vi.spyOn(client2.socket, 'connect').mockResolvedValue()
    await client2.logout('manual', { timeoutMs: 0 })
    await vi.advanceTimersByTimeAsync(30_000)
    expect(connectSpy2).not.toHaveBeenCalled()
  })

  it('deve zerar contador de tentativas somente após permanecer conectado por stableSessionMs', async () => {
    const client = makeWASocket({
      auth: createTestAuth(),
      autoReconnect: true,
      reconnect: {
        baseDelayMs: 1000,
        maxDelayMs: 30_000,
        stableSessionMs: 30_000,
      },
    })
    const connectSpy = vi.spyOn(client.socket, 'connect').mockResolvedValue()

    // 1a queda -> tentativa 0 (delay 1000ms), reconnectAttempts vira 1
    client.socket.emit('connection.update', {
      connection: 'close',
      lastDisconnect: { error: new DisconnectError(DisconnectReason.connectionClosed) },
    })
    await vi.advanceTimersByTimeAsync(1000)
    expect(connectSpy).toHaveBeenCalledTimes(1)

    // Abre conexão mas cai após 10s (< stableSessionMs 30s) -> contador NÃO zera!
    client.socket.emit('connection.update', { connection: 'open' })
    await vi.advanceTimersByTimeAsync(10_000)
    client.socket.emit('connection.update', {
      connection: 'close',
      lastDisconnect: { error: new DisconnectError(DisconnectReason.connectionClosed) },
    })

    // Como contador não zerou (está em 1), próximo delay é 2000ms (e não 1000ms)
    await vi.advanceTimersByTimeAsync(1999)
    expect(connectSpy).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(connectSpy).toHaveBeenCalledTimes(2)

    // Agora abre conexão e permanece estável por >= 30s -> contador zera para 0!
    client.socket.emit('connection.update', { connection: 'open' })
    await vi.advanceTimersByTimeAsync(30_000)

    // Nova queda após sessão estável -> delay volta para baseDelayMs (1000ms)
    client.socket.emit('connection.update', {
      connection: 'close',
      lastDisconnect: { error: new DisconnectError(DisconnectReason.connectionClosed) },
    })
    await vi.advanceTimersByTimeAsync(999)
    expect(connectSpy).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(connectSpy).toHaveBeenCalledTimes(3)

    client.disconnect()
  })

  it('não deve emitir { connection: open } enquanto socket ativo estiver em handshake e deve expor isTransportReady/waitForTransportReady no WhatsAppClient', async () => {
    const client = makeWASocket({ auth: createTestAuth() })
    const fakeWs = new FakeWs()

    const internalSocket = client.socket as unknown as {
      ws: FakeWs | null
      state: string
      isHandshakeComplete: boolean
      writeCipher: { encryptWithAd: (ad: Uint8Array, data: Uint8Array) => Uint8Array } | null
    }
    internalSocket.ws = fakeWs
    internalSocket.state = 'connecting'
    internalSocket.isHandshakeComplete = false
    internalSocket.writeCipher = null

    expect(client.isTransportReady()).toBe(false)

    const updates: Array<{ connection?: string }> = []
    client.on('connection.update', (u) => updates.push(u))

    // Mesmo se <success> chegar enquanto transporte ainda não concluiu handshake,
    // WhatsAppClient aguarda waitForTransportReady() antes de emitir connection: 'open'
    vi.spyOn(client.socket, 'query').mockResolvedValue(
      BinaryProtocol.createNode('iq', { type: 'result' })
    )
    client.socket.emit('node', BinaryProtocol.createNode('success'))

    await vi.advanceTimersByTimeAsync(50)
    expect(updates).toEqual([])

    // Conclui handshake Noise
    internalSocket.writeCipher = { encryptWithAd: (_ad, d) => d }
    internalSocket.isHandshakeComplete = true
    client.socket.emit('handshake.complete')

    await client.waitForTransportReady(1000)
    expect(client.isTransportReady()).toBe(true)

    await Promise.resolve()
    expect(updates).toEqual([{ connection: 'open', isNewLogin: false }])
  })
})
