import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { EventEmitter } from 'events'
import WebSocket, { WebSocketServer } from 'ws'
import { BinaryProtocol } from '../src/binary/index.js'
import {
  WhatsAppSocket,
  DisconnectReason,
  DisconnectError,
  shouldReconnect,
  isLoggedOut,
  getDisconnectStatusCode,
} from '../src/socket/index.js'

describe('Disconnect Error Inspection', () => {
  it('deve criar DisconnectError com informações estruturadas', () => {
    const error = new DisconnectError(401)
    expect(error.name).toBe('DisconnectError')
    expect(error.statusCode).toBe(401)
    expect(error.isLoggedOut).toBe(true)
    expect(error.shouldReconnect).toBe(false)
    expect(error.reason).toContain('Logged Out')
    expect(error.date).toBeInstanceOf(Date)
  })

  it('deve identificar desconexão recuperável (408, 428, 515)', () => {
    const timeoutErr = new DisconnectError(DisconnectReason.timedOut)
    expect(timeoutErr.shouldReconnect).toBe(true)
    expect(shouldReconnect(timeoutErr)).toBe(true)
    expect(isLoggedOut(timeoutErr)).toBe(false)

    const restartErr = new DisconnectError(DisconnectReason.restartRequired)
    expect(restartErr.shouldReconnect).toBe(true)
    expect(shouldReconnect(restartErr)).toBe(true)

    const closedErr = new DisconnectError(DisconnectReason.connectionClosed)
    expect(closedErr.shouldReconnect).toBe(true)
    expect(shouldReconnect(closedErr)).toBe(true)
  })

  it('deve identificar logout definitivo (401)', () => {
    const logoutErr = new DisconnectError(DisconnectReason.loggedOut)
    expect(logoutErr.isLoggedOut).toBe(true)
    expect(logoutErr.shouldReconnect).toBe(false)
    expect(isLoggedOut(logoutErr)).toBe(true)
    expect(shouldReconnect(logoutErr)).toBe(false)
  })

  it('deve extrair statusCode de diferentes formatos de erro (Boom / DisconnectError)', () => {
    const dcError = new DisconnectError(515)
    expect(getDisconnectStatusCode(dcError)).toBe(515)

    const boomLike = { output: { statusCode: 401 } }
    expect(getDisconnectStatusCode(boomLike)).toBe(401)
    expect(isLoggedOut(boomLike)).toBe(true)
    expect(shouldReconnect(boomLike)).toBe(false)

    const genericObj = { statusCode: 428 }
    expect(getDisconnectStatusCode(genericObj)).toBe(428)
    expect(shouldReconnect(genericObj)).toBe(true)

    expect(getDisconnectStatusCode(undefined)).toBeUndefined()
  })

  it('deve incluir rawReason quando fornecido', () => {
    const err = new DisconnectError(401, undefined, Buffer.from('device removed'))
    expect(err.rawReason).toBe('device removed')
    expect(err.message).toContain('device removed')
  })
})

class FakeWebSocket extends EventEmitter {
  readyState: number = WebSocket.OPEN
  ping = vi.fn()
  terminate = vi.fn(() => {
    this.readyState = WebSocket.CLOSED
  })
  close = vi.fn(() => {
    this.readyState = WebSocket.CLOSED
  })
  send = vi.fn()
}

describe('WhatsAppSocket Keep-Alive & Ping Timeout', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'))
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  function setupAuthenticatedSocket(keepAliveIntervalMs = 1000) {
    const socket = new WhatsAppSocket({ keepAliveIntervalMs })
    const fakeWs = new FakeWebSocket()
    const internal = socket as unknown as {
      ws: FakeWebSocket | null
      state: string
      isHandshakeComplete: boolean
      writeCipher: object | null
      lastPongAt: number
      startKeepAlive: () => void
      stopKeepAlive: () => void
    }
    internal.ws = fakeWs
    internal.state = 'open'
    internal.isHandshakeComplete = true
    internal.writeCipher = {}
    return { socket, fakeWs, internal }
  }

  it('não deve enviar ws.ping() RFC 6455 no startKeepAlive(), enviando apenas IQ <ping/>', async () => {
    const { socket, fakeWs, internal } = setupAuthenticatedSocket(1000)
    const querySpy = vi.spyOn(socket, 'query').mockResolvedValue({
      tag: 'iq',
      attrs: { type: 'result' },
    })

    internal.startKeepAlive()
    expect(fakeWs.listenerCount('pong')).toBe(0)

    await vi.advanceTimersByTimeAsync(1000)
    expect(fakeWs.ping).not.toHaveBeenCalled()
    expect(querySpy).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(1000)
    expect(fakeWs.ping).not.toHaveBeenCalled()
    expect(querySpy).toHaveBeenCalledTimes(2)

    socket.disconnect()
  })

  it('deve atualizar lastPongAt ao receber resposta de IQ <ping/> e evitar desconexão 408', async () => {
    const { socket, fakeWs, internal } = setupAuthenticatedSocket(1000)
    vi.spyOn(socket, 'query').mockResolvedValue({
      tag: 'iq',
      attrs: { type: 'result' },
    })
    const updates: unknown[] = []
    socket.on('connection.update', (u) => updates.push(u))

    internal.startKeepAlive()
    const initialPongAt = internal.lastPongAt

    for (let i = 0; i < 5; i++) {
      await vi.advanceTimersByTimeAsync(1000)
      await Promise.resolve()
    }

    expect(internal.lastPongAt).toBeGreaterThan(initialPongAt)
    expect(fakeWs.terminate).not.toHaveBeenCalled()
    expect(updates).toHaveLength(0)

    socket.disconnect()
  })

  it('deve atualizar lastPongAt ao receber frame em ws.on("message") em connect() e evitar desconexão 408', async () => {
    vi.useRealTimers()
    const wss = new WebSocketServer({ port: 0 })
    const address = wss.address()
    const port = typeof address === 'object' && address ? address.port : 0

    let serverWs: WebSocket | null = null
    wss.on('connection', (conn) => {
      serverWs = conn
    })

    const socket = new WhatsAppSocket({
      waWebSocketUrl: `ws://127.0.0.1:${port}`,
      keepAliveIntervalMs: 80,
    })

    const internal = socket as unknown as {
      ws: WebSocket | null
      lastPongAt: number
      consecutivePingFailures: number
      initiateNoiseHandshake: () => void
      handleIncomingFrame: (frame: Uint8Array) => void
    }
    internal.initiateNoiseHandshake = vi.fn()
    internal.handleIncomingFrame = vi.fn()

    const updates: Array<{ connection?: string; lastDisconnect?: { error?: unknown } }> = []
    socket.on('connection.update', (u) => updates.push(u))

    let messageTimer: ReturnType<typeof setInterval> | null = null
    try {
      await new Promise<void>((resolve, reject) => {
        socket.once('open', () => {
          resolve()
        })
        socket.once('error', reject)
        void socket.connect()
      })

      const initialPongAt = internal.lastPongAt

      messageTimer = setInterval(() => {
        if (serverWs && serverWs.readyState === WebSocket.OPEN) {
          serverWs.send(Buffer.from([0, 0, 0]))
        }
      }, 45)

      await new Promise((resolve) => setTimeout(resolve, 220))

      expect(internal.lastPongAt).toBeGreaterThan(initialPongAt)
      expect(internal.handleIncomingFrame).toHaveBeenCalled()
      expect(updates.some((u) => u.connection === 'close')).toBe(false)
    } finally {
      if (messageTimer) {
        clearInterval(messageTimer)
      }
      socket.disconnect()
      await new Promise<void>((resolve) => wss.close(() => resolve()))
    }
  })

  it('deve encerrar com ws.terminate() e DisconnectReason.connectionLost após 2 falhas consecutivas de IQ ping', async () => {
    const { socket, fakeWs, internal } = setupAuthenticatedSocket(1000)
    const querySpy = vi
      .spyOn(socket, 'query')
      .mockRejectedValueOnce(new Error('IQ query timed out'))
      .mockRejectedValueOnce(new Error('IQ query timed out'))

    const updates: Array<{ connection?: string; lastDisconnect?: { error?: unknown } }> = []
    socket.on('connection.update', (u) => updates.push(u))

    internal.startKeepAlive()

    // 1a falha de IQ ping
    await vi.advanceTimersByTimeAsync(1000)
    await Promise.resolve()
    expect(querySpy).toHaveBeenCalledTimes(1)
    expect(fakeWs.terminate).not.toHaveBeenCalled()
    expect(updates).toHaveLength(0)

    // 2a falha consecutiva de IQ ping -> deve disparar terminate() + connectionLost (408)
    await vi.advanceTimersByTimeAsync(1000)
    await Promise.resolve()
    expect(querySpy).toHaveBeenCalledTimes(2)
    expect(fakeWs.terminate).toHaveBeenCalledTimes(1)
    expect(updates).toHaveLength(1)
    expect(updates[0]?.connection).toBe('close')
    expect(updates[0]?.lastDisconnect?.error).toBeInstanceOf(DisconnectError)
    expect((updates[0]?.lastDisconnect?.error as DisconnectError).statusCode).toBe(
      DisconnectReason.connectionLost
    )
  })

  it('deve resetar contador de falhas consecutivas quando IQ ping tiver sucesso', async () => {
    const { socket, fakeWs, internal } = setupAuthenticatedSocket(1000)
    vi.spyOn(socket, 'query')
      .mockRejectedValueOnce(new Error('transient timeout'))
      .mockResolvedValueOnce({ tag: 'iq', attrs: { type: 'result' } })
      .mockRejectedValueOnce(new Error('transient timeout'))

    const updates: unknown[] = []
    socket.on('connection.update', (u) => updates.push(u))

    internal.startKeepAlive()

    // 1a falha -> contador = 1
    await vi.advanceTimersByTimeAsync(1000)
    await Promise.resolve()
    expect(fakeWs.terminate).not.toHaveBeenCalled()

    // Sucesso -> contador = 0
    await vi.advanceTimersByTimeAsync(1000)
    await Promise.resolve()
    expect(fakeWs.terminate).not.toHaveBeenCalled()

    // Nova falha isolada -> contador = 1 (não desconecta)
    await vi.advanceTimersByTimeAsync(1000)
    await Promise.resolve()
    expect(fakeWs.terminate).not.toHaveBeenCalled()
    expect(updates).toHaveLength(0)

    socket.disconnect()
    expect(updates).toHaveLength(1)
  })

  it('deve enviar IQ <ping/> com timeout de 20000ms, casar resposta em query() via WABinary/handleIncomingFrame e resetar falhas', async () => {
    const { socket, fakeWs, internal } = setupAuthenticatedSocket(30000)
    const extInternal = internal as unknown as {
      consecutivePingFailures: number
      writeCipher: { encryptWithAd: (ad: Uint8Array, data: Uint8Array) => Uint8Array } | null
      readCipher: { decryptWithAd: (ad: Uint8Array, data: Uint8Array) => Uint8Array } | null
      handleIncomingFrame: (chunk: Uint8Array) => void
    }

    const sentPayloads: Uint8Array[] = []
    extInternal.writeCipher = {
      encryptWithAd: (_ad: Uint8Array, data: Uint8Array) => {
        sentPayloads.push(data)
        return data
      },
    }
    extInternal.readCipher = {
      decryptWithAd: (_ad: Uint8Array, data: Uint8Array) => data,
    }

    const querySpy = vi.spyOn(socket, 'query')
    internal.startKeepAlive()
    extInternal.consecutivePingFailures = 1
    const initialPongAt = internal.lastPongAt

    // Avança 30s para disparar o ciclo de keep-alive
    await vi.advanceTimersByTimeAsync(30000)

    expect(querySpy).toHaveBeenCalledTimes(1)
    expect(querySpy.mock.calls[0]?.[1]).toBe(20000)
    expect(sentPayloads).toHaveLength(1)

    // Decodifica a stanza real enviada pelo socket (pula byte de flags 0x00)
    const sentNode = BinaryProtocol.decode(sentPayloads[0]!.slice(1))
    expect(sentNode.tag).toBe('iq')
    expect(sentNode.attrs.to).toBe('s.whatsapp.net')
    expect(sentNode.attrs.type).toBe('get')
    expect(sentNode.attrs.xmlns).toBe('w:p')
    expect(String(sentNode.attrs.id)).toMatch(/^ping-/)
    expect(sentNode.content).toEqual([{ tag: 'ping', attrs: {}, content: undefined }])

    // Simula resposta <iq from="s.whatsapp.net" type="result" id="ping-..."/> chegando via handleIncomingFrame
    const responseBytes = BinaryProtocol.encode(
      BinaryProtocol.createNode('iq', {
        from: 's.whatsapp.net',
        type: 'result',
        id: sentNode.attrs.id,
      })
    )
    const plainFrame = new Uint8Array(1 + responseBytes.length)
    plainFrame[0] = 0
    plainFrame.set(responseBytes, 1)
    const framed = new Uint8Array(3 + plainFrame.length)
    framed[0] = (plainFrame.length >> 16) & 0xff
    framed[1] = (plainFrame.length >> 8) & 0xff
    framed[2] = plainFrame.length & 0xff
    framed.set(plainFrame, 3)

    extInternal.handleIncomingFrame(framed)
    await Promise.resolve()
    await Promise.resolve()

    expect(extInternal.consecutivePingFailures).toBe(0)
    expect(internal.lastPongAt).toBeGreaterThan(initialPongAt)
    expect(fakeWs.terminate).not.toHaveBeenCalled()

    socket.disconnect()
  })

  it('deve emitir motivo real de erro no IQ <ping/> via debug/error sem engolir silenciosamente', async () => {
    const { socket, fakeWs, internal } = setupAuthenticatedSocket(1000)
    vi.spyOn(socket, 'query')
      .mockRejectedValueOnce(new Error('WhatsApp IQ error (503): service-unavailable'))
      .mockRejectedValueOnce(new Error('IQ query "ping-2" timed out after 20000ms'))

    const debugMessages: string[] = []
    const errorMessages: string[] = []
    socket.on('debug', (msg: string) => debugMessages.push(msg))
    socket.on('error', (err: Error) => errorMessages.push(err.message))

    internal.startKeepAlive()

    await vi.advanceTimersByTimeAsync(1000)
    await Promise.resolve()

    expect(debugMessages[0]).toContain('WhatsApp IQ error (503): service-unavailable')
    expect(errorMessages[0]).toContain('WhatsApp IQ error (503): service-unavailable')
    expect(fakeWs.terminate).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(1000)
    await Promise.resolve()

    expect(debugMessages[1]).toContain('timed out after 20000ms')
    expect(errorMessages[1]).toContain('timed out after 20000ms')
    expect(fakeWs.terminate).toHaveBeenCalledTimes(1)
  })

  it('deve atualizar lastPongAt e resetar consecutivePingFailures ao receber frame WABinary válido em handleIncomingFrame mesmo sem pong RFC 6455', async () => {
    const { socket, fakeWs, internal } = setupAuthenticatedSocket(30000)
    const extInternal = internal as unknown as {
      consecutivePingFailures: number
      readCipher: { decryptWithAd: (ad: Uint8Array, data: Uint8Array) => Uint8Array } | null
      handleIncomingFrame: (chunk: Uint8Array) => void
    }
    extInternal.readCipher = {
      decryptWithAd: (_ad: Uint8Array, data: Uint8Array) => data,
    }

    vi.spyOn(socket, 'query').mockImplementation(() => new Promise(() => {}))
    const updates: unknown[] = []
    socket.on('connection.update', (u) => updates.push(u))

    internal.startKeepAlive()
    extInternal.consecutivePingFailures = 1
    const initialPongAt = internal.lastPongAt

    // Avança 55s sem pong RFC 6455, então recebe um frame WABinary válido descriptografado
    await vi.advanceTimersByTimeAsync(55000)
    const stanzaBytes = BinaryProtocol.encode(
      BinaryProtocol.createNode('presence', { from: '5511999999999@s.whatsapp.net', type: 'available' })
    )
    const plainFrame = new Uint8Array(1 + stanzaBytes.length)
    plainFrame[0] = 0
    plainFrame.set(stanzaBytes, 1)
    const framed = new Uint8Array(3 + plainFrame.length)
    framed[0] = (plainFrame.length >> 16) & 0xff
    framed[1] = (plainFrame.length >> 8) & 0xff
    framed[2] = plainFrame.length & 0xff
    framed.set(plainFrame, 3)

    extInternal.handleIncomingFrame(framed)

    expect(internal.lastPongAt).toBeGreaterThan(initialPongAt)
    expect(extInternal.consecutivePingFailures).toBe(0)

    // Avança além de 60s (2 * keepAliveIntervalMs): não deve desconectar com 408
    await vi.advanceTimersByTimeAsync(10000)
    expect(fakeWs.terminate).not.toHaveBeenCalled()
    expect(updates).toHaveLength(0)

    socket.disconnect()
  })

  it('deve disparar timeout 408 após 2 falhas consecutivas de IQ <ping/> sem resposta nem tráfego válido', async () => {
    const { socket, fakeWs, internal } = setupAuthenticatedSocket(30000)
    const extInternal = internal as unknown as {
      writeCipher: { encryptWithAd: (ad: Uint8Array, data: Uint8Array) => Uint8Array } | null
    }
    extInternal.writeCipher = {
      encryptWithAd: (_ad: Uint8Array, data: Uint8Array) => data,
    }

    const updates: Array<{ connection?: string; lastDisconnect?: { error?: unknown } }> = []
    socket.on('connection.update', (u) => updates.push(u))

    internal.startKeepAlive()

    // 30s: envia 1o IQ <ping/> (timeout 20s)
    await vi.advanceTimersByTimeAsync(30000)
    expect(fakeWs.terminate).not.toHaveBeenCalled()

    // 50s: 1o IQ <ping/> expira após 20s (consecutivePingFailures = 1) -> ainda não desconecta
    await vi.advanceTimersByTimeAsync(20000)
    expect(fakeWs.terminate).not.toHaveBeenCalled()

    // 60s: envia 2o IQ <ping/> (timeout 20s)
    await vi.advanceTimersByTimeAsync(10000)
    expect(fakeWs.terminate).not.toHaveBeenCalled()

    // 80s: 2o IQ <ping/> expira após 20s (consecutivePingFailures = 2) -> desconecta com 408
    await vi.advanceTimersByTimeAsync(20000)
    expect(fakeWs.terminate).toHaveBeenCalledTimes(1)
    expect(updates).toHaveLength(1)
    expect(updates[0]?.connection).toBe('close')
    expect((updates[0]?.lastDisconnect?.error as DisconnectError).statusCode).toBe(
      DisconnectReason.connectionLost
    )
  })

  it('não deve enviar IQ <ping/> (w:p) antes da autenticação (<success>) quando config.auth estiver presente e deve liberar após markSessionAuthenticated()', async () => {
    const socket = new WhatsAppSocket({
      keepAliveIntervalMs: 30000,
      auth: {} as unknown as import('../src/types/index.js').AuthenticationState,
    })
    const fakeWs = new FakeWebSocket()
    const internal = socket as unknown as {
      ws: FakeWebSocket | null
      state: string
      isHandshakeComplete: boolean
      writeCipher: { encryptWithAd: (ad: Uint8Array, data: Uint8Array) => Uint8Array } | null
      startKeepAlive: () => void
    }
    internal.ws = fakeWs
    internal.state = 'connecting'
    internal.isHandshakeComplete = true
    internal.writeCipher = {
      encryptWithAd: (_ad: Uint8Array, data: Uint8Array) => data,
    }

    const querySpy = vi.spyOn(socket, 'query').mockResolvedValue({
      tag: 'iq',
      attrs: { type: 'result' },
    })
    const debugMessages: string[] = []
    socket.on('debug', (msg: string) => debugMessages.push(msg))

    internal.startKeepAlive()

    // Antes de <success>: não envia ws.ping() nem IQ <ping/>
    await vi.advanceTimersByTimeAsync(30000)
    expect(fakeWs.ping).not.toHaveBeenCalled()
    expect(querySpy).not.toHaveBeenCalled()
    expect(debugMessages.some((m) => m.includes('Skipping IQ ping'))).toBe(true)

    // Após <success>: libera IQ <ping/>
    socket.markSessionAuthenticated()
    await vi.advanceTimersByTimeAsync(30000)
    expect(fakeWs.ping).not.toHaveBeenCalled()
    expect(querySpy).toHaveBeenCalledTimes(1)

    socket.disconnect()
  })

  it('deve emitir diagnóstico detalhado via debug quando query() expirar por timeout', async () => {
    const { socket, fakeWs, internal } = setupAuthenticatedSocket(30000)
    const extInternal = internal as unknown as {
      writeCipher: { encryptWithAd: (ad: Uint8Array, data: Uint8Array) => Uint8Array } | null
    }
    extInternal.writeCipher = {
      encryptWithAd: (_ad: Uint8Array, data: Uint8Array) => data,
    }

    const debugMessages: string[] = []
    socket.on('debug', (msg: string) => debugMessages.push(msg))

    const promise = socket.query(
      BinaryProtocol.createNode('iq', { to: 's.whatsapp.net', type: 'get', xmlns: 'w:p', id: 'ping-diag-1' }, [
        BinaryProtocol.createNode('ping'),
      ]),
      5000
    )

    // Emite outro nó sem o id esperado para validar contagem de nós observados
    socket.emit('node', BinaryProtocol.createNode('presence', { from: '123@s.whatsapp.net' }))
    const rejectionExpectation = expect(promise).rejects.toThrow(
      'IQ query "ping-diag-1" timed out after 5000ms'
    )
    await vi.advanceTimersByTimeAsync(5000)
    await rejectionExpectation

    expect(
      debugMessages.some(
        (m) => m.includes('[query] Timeout for "ping-diag-1"') && m.includes('observedNodes=1')
      )
    ).toBe(true)
    expect(fakeWs.send).toHaveBeenCalledTimes(1)
  })
})

describe('WhatsAppSocket Transport Readiness & Noise Handshake Queue', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('deve lançar erro imediato em sendNode e rejeitar waitForTransportReady quando socket estiver fechado/desconectado', async () => {
    const socket = new WhatsAppSocket()
    expect(socket.isTransportReady()).toBe(false)

    expect(() =>
      socket.sendNode(BinaryProtocol.createNode('presence', { type: 'available' }))
    ).toThrow('Cannot send stanza: Noise Handshake is not complete')

    await expect(socket.waitForTransportReady(1000)).rejects.toThrow(
      'Cannot send stanza: Noise Handshake is not complete'
    )
  })

  it('deve enfileirar stanzas em ordem FIFO durante handshake em andamento e enviar após conclusão', async () => {
    const socket = new WhatsAppSocket()
    const fakeWs = new FakeWebSocket()
    fakeWs.readyState = WebSocket.OPEN

    const sentFrames: Uint8Array[] = []
    const encryptMock = vi.fn((_ad: Uint8Array, data: Uint8Array) => data)

    const internal = socket as unknown as {
      ws: FakeWebSocket | null
      state: string
      isHandshakeComplete: boolean
      writeCipher: { encryptWithAd: (ad: Uint8Array, data: Uint8Array) => Uint8Array } | null
      flushPendingSendQueue: () => void
    }
    internal.ws = fakeWs
    internal.state = 'connecting'
    internal.isHandshakeComplete = false
    internal.writeCipher = null

    fakeWs.send.mockImplementation((data: Uint8Array) => {
      sentFrames.push(data)
    })

    expect(socket.isTransportReady()).toBe(false)

    const node1 = BinaryProtocol.createNode('presence', { type: 'available' })
    const node2 = BinaryProtocol.createNode('iq', { id: 'iq-1', type: 'get', xmlns: 'w:p' })

    const p1 = socket.sendNode(node1)
    const p2 = socket.sendNode(node2)
    expect(sentFrames).toHaveLength(0)

    // Simula conclusão do handshake Noise
    internal.writeCipher = { encryptWithAd: encryptMock }
    internal.isHandshakeComplete = true
    internal.flushPendingSendQueue()
    socket.emit('handshake.complete')

    await Promise.all([p1, p2])

    expect(socket.isTransportReady()).toBe(true)
    expect(encryptMock).toHaveBeenCalledTimes(2)
    expect(sentFrames).toHaveLength(2)

    // Verifica ordem FIFO: 1o frame é <presence>, 2o frame é <iq>
    const decoded1 = BinaryProtocol.decode(encryptMock.mock.calls[0]![1].slice(1))
    const decoded2 = BinaryProtocol.decode(encryptMock.mock.calls[1]![1].slice(1))
    expect(decoded1.tag).toBe('presence')
    expect(decoded2.tag).toBe('iq')
    expect(decoded2.attrs.id).toBe('iq-1')
  })

  it('deve aguardar handshake em query() e resolver quando resposta IQ chegar', async () => {
    const socket = new WhatsAppSocket()
    const fakeWs = new FakeWebSocket()
    fakeWs.readyState = WebSocket.CONNECTING

    const internal = socket as unknown as {
      ws: FakeWebSocket | null
      state: string
      isHandshakeComplete: boolean
      writeCipher: { encryptWithAd: (ad: Uint8Array, data: Uint8Array) => Uint8Array } | null
      flushPendingSendQueue: () => void
    }
    internal.ws = fakeWs
    internal.state = 'connecting'

    const queryPromise = socket.query(
      BinaryProtocol.createNode('iq', { id: 'test-q-1', type: 'get', xmlns: 'w:p' }),
      5000
    )

    // Conclui handshake após abertura do WebSocket
    fakeWs.readyState = WebSocket.OPEN
    internal.writeCipher = { encryptWithAd: (_ad, data) => data }
    internal.isHandshakeComplete = true
    internal.flushPendingSendQueue()
    socket.emit('handshake.complete')

    // Simula resposta IQ do servidor
    socket.emit('node', BinaryProtocol.createNode('iq', { id: 'test-q-1', type: 'result' }))

    const response = await queryPromise
    expect(response.tag).toBe('iq')
    expect(response.attrs.id).toBe('test-q-1')
    expect(response.attrs.type).toBe('result')
  })

  it('deve rejeitar waitForTransportReady() em timeout ou desconexão antes do handshake', async () => {
    const socket = new WhatsAppSocket()
    const fakeWs = new FakeWebSocket()
    fakeWs.readyState = WebSocket.CONNECTING

    const internal = socket as unknown as {
      ws: FakeWebSocket | null
      state: string
    }
    internal.ws = fakeWs
    internal.state = 'connecting'

    const waitTimeout = socket.waitForTransportReady(500)
    const timeoutAssertion = expect(waitTimeout).rejects.toThrow(
      'Timed out waiting for Noise Handshake after 500ms'
    )
    await vi.advanceTimersByTimeAsync(500)
    await timeoutAssertion

    const waitDisconnect = socket.waitForTransportReady(5000)
    const disconnectAssertion = expect(waitDisconnect).rejects.toThrow('Connection closed')
    socket.disconnect(new Error('Connection closed'))
    await disconnectAssertion
  })
})
