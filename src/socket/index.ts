import WebSocket from 'ws'
import { EventEmitter } from 'events'
import { inflateSync } from 'zlib'
import { NoiseHandshake, NoiseCipherState, frameNoisePayload } from '../crypto/noise.js'
import { BinaryProtocol } from '../binary/index.js'
import { BrowserProfile } from '../safety/browser.js'
import { DisconnectError, DisconnectReason } from './errors.js'
import { DEFAULT_WA_VERSION, buildClientPayload } from './version.js'
import type {
  SocketConfig,
  ConnectionState,
  ConnectionUpdate,
  BinaryNode,
  KeyPair,
  WAVersion,
  AuthenticationState,
} from '../types/index.js'

export * from './errors.js'
export * from './version.js'

/**
 * URL padrão do endpoint WebSocket do WhatsApp Web.
 */
export const DEFAULT_WA_WS_URL = 'wss://web.whatsapp.com/ws/chat'

/**
 * Tempo limite padrão para consultas IQ em milissegundos (60 segundos, compatível com WhatsApp Web/Baileys).
 */
export const DEFAULT_QUERY_TIMEOUT_MS = 60000

/**
 * Gerenciador da camada de transporte WebSocket com suporte nativo a Noise Handshake e WABinary framing.
 *
 * Responsável por abrir a conexão física, negociar chaves via protocolo Noise XX,
 * manter o canal ativo com pings periódicos e encapsular/desencapsular stanzas binárias.
 */
export class WhatsAppSocket extends EventEmitter {
  private ws: WebSocket | null = null
  private config: SocketConfig
  private pingInterval: NodeJS.Timeout | null = null
  private lastPongAt = 0
  private consecutivePingFailures = 0
  private pongListener: (() => void) | null = null
  private pongTargetWs: WebSocket | null = null
  private state: ConnectionState = 'close'

  // Noise Handshake & Ciphers
  private noise: NoiseHandshake | null = null
  private writeCipher: NoiseCipherState | null = null
  private readCipher: NoiseCipherState | null = null
  private isHandshakeComplete = false
  private isSessionAuthenticated = false
  private incomingBuffer: Uint8Array = new Uint8Array(0)
  private pendingSendQueue: Array<{
    node: BinaryNode
    resolve: () => void
    reject: (err: Error) => void
    settled: boolean
  }> = []

  /**
   * Cria uma nova instância do gerenciador de socket WebSocket.
   *
   * @param config - Configurações opcionais de conexão (url, timeouts, intervalos de keep-alive).
   */
  constructor(config: SocketConfig = {}) {
    super()
    this.config = {
      waWebSocketUrl: DEFAULT_WA_WS_URL,
      version: DEFAULT_WA_VERSION,
      connectTimeoutMs: 20000,
      defaultQueryTimeoutMs: DEFAULT_QUERY_TIMEOUT_MS,
      keepAliveIntervalMs: 30000,
      ...config,
    }
  }

  /**
   * Retorna a versão do WhatsApp Web configurada para este socket.
   */
  get waVersion(): WAVersion {
    return this.config.version ?? DEFAULT_WA_VERSION
  }

  /**
   * Atualiza a versão do WhatsApp Web configurada para este socket.
   *
   * @param version - Tupla `[major, minor, patch]` da versão do WhatsApp Web.
   */
  setWaVersion(version: WAVersion): void {
    this.config.version = [...version] as WAVersion
  }

  /**
   * Indica se o transporte cifrado Noise está pronto para enviar stanzas (`isHandshakeComplete && Boolean(writeCipher)`).
   */
  isTransportReady(): boolean {
    return this.isHandshakeComplete && Boolean(this.writeCipher)
  }

  /**
   * Marca a sessão do WhatsApp como autenticada (após recebimento de `<success>`),
   * liberando o envio de IQ pings (`xmlns="w:p"`) no keep-alive.
   */
  markSessionAuthenticated(): void {
    this.isSessionAuthenticated = true
  }

  private emitDebug(message: string): void {
    if (this.listenerCount('debug') > 0) {
      this.emit('debug', message)
    }
  }

  /**
   * Verifica se o socket está em processo ativo de conexão ou handshake Noise em andamento.
   *
   * @internal
   */
  private isConnectingOrHandshaking(): boolean {
    if (this.isTransportReady()) {
      return false
    }
    if (!this.ws) {
      return this.state === 'connecting'
    }
    return (
      this.state !== 'close' &&
      (this.ws.readyState === WebSocket.CONNECTING || this.ws.readyState === WebSocket.OPEN)
    )
  }

  /**
   * Aguarda a conclusão do handshake Noise até que o transporte esteja pronto para envio de stanzas.
   *
   * @param timeoutMs - Tempo máximo de espera em milissegundos (Padrão: `15000ms`).
   */
  waitForTransportReady(timeoutMs = 15_000): Promise<void> {
    if (this.isTransportReady()) {
      return Promise.resolve()
    }
    if (!this.isConnectingOrHandshaking()) {
      return Promise.reject(new Error('Cannot send stanza: Noise Handshake is not complete'))
    }

    return new Promise<void>((resolve, reject) => {
      let settled = false

      const cleanupListeners = () => {
        if (timer) clearTimeout(timer)
        this.off('handshake.complete', onHandshakeComplete)
        this.off('connection.update', onConnectionUpdate)
      }

      const onHandshakeComplete = () => {
        if (settled || !this.isTransportReady()) return
        settled = true
        cleanupListeners()
        resolve()
      }

      const onConnectionUpdate = (update: ConnectionUpdate) => {
        if (update.connection === 'close' && !settled) {
          settled = true
          cleanupListeners()
          const err = update.lastDisconnect?.error
          reject(
            err instanceof Error
              ? err
              : new Error('WebSocket closed before Noise Handshake completed')
          )
        }
      }

      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              if (settled) return
              settled = true
              cleanupListeners()
              reject(new Error(`Timed out waiting for Noise Handshake after ${timeoutMs}ms`))
            }, timeoutMs)
          : null
      timer?.unref?.()

      this.on('handshake.complete', onHandshakeComplete)
      this.on('connection.update', onConnectionUpdate)
    })
  }

  /**
   * Atualiza o estado de autenticação associado à configuração do socket.
   *
   * @param auth - Estado de autenticação contendo credenciais e armazenamento de chaves.
   */
  setAuthState(auth: AuthenticationState): void {
    this.config.auth = auth
  }

  /**
   * Retorna o estado atual da conexão WebSocket (`'connecting'`, `'open'` ou `'close'`).
   */
  get connectionState(): ConnectionState {
    return this.state
  }

  /**
   * Atualiza o estado da conexão e emite o evento `connection.update`.
   *
   * @param update - Objeto contendo os dados de mudança de estado da conexão.
   * @internal
   */
  private updateConnection(update: ConnectionUpdate): void {
    if (update.connection) {
      this.state = update.connection
    }
    this.emit('connection.update', update)
  }

  /**
   * Inicia a conexão WebSocket com os servidores do WhatsApp e dispara o handshake criptográfico Noise.
   *
   * @param staticKey - Par de chaves Curve25519 estático local do cliente (Noise Key).
   * @returns Promessa resolvida quando a conexão for aberta ou rejeitada em caso de falha imediata.
   * @example
   * ```ts
   * await socket.connect(creds.noiseKey)
   * ```
   */
  async connect(staticKey: KeyPair): Promise<void> {
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return
    }

    this.isHandshakeComplete = false
    this.isSessionAuthenticated = false
    this.writeCipher = null
    this.readCipher = null
    this.incomingBuffer = new Uint8Array(0)
    this.noise = new NoiseHandshake(staticKey)

    this.updateConnection({ connection: 'connecting' })

    const wsUrl = this.config.waWebSocketUrl || DEFAULT_WA_WS_URL
    const ws = new WebSocket(wsUrl, {
      origin: 'https://web.whatsapp.com',
      headers: {
        'User-Agent': BrowserProfile.getUserAgent(),
      },
    })
    this.ws = ws

    ws.on('open', () => {
      this.startKeepAlive()
      this.emit('open')
      this.initiateNoiseHandshake()
    })

    ws.on('message', (data: WebSocket.RawData) => {
      if (this.ws === ws && !this.isHandshakeComplete) {
        this.lastPongAt = Date.now()
      }
      const buffer = Buffer.isBuffer(data)
        ? data
        : Array.isArray(data)
          ? Buffer.concat(data)
          : Buffer.from(data)
      this.handleIncomingFrame(new Uint8Array(buffer))
    })

    this.ws.on('close', (code: number, reason: Buffer) => {
      this.cleanup()
      const disconnectError = new DisconnectError(code, undefined, reason)
      this.updateConnection({
        connection: 'close',
        lastDisconnect: {
          error: disconnectError,
          date: disconnectError.date,
        },
      })
    })

    this.ws.on('error', (err: Error) => {
      this.emit('error', err)
    })
  }

  /**
   * Envia a mensagem de início do Noise Handshake contendo o prólogo e a chave efêmera local.
   *
   * @internal
   */
  private initiateNoiseHandshake(): void {
    if (!this.noise) return
    const initialPayload = this.noise.startHandshake()
    this.sendRaw(initialPayload)
  }

  /**
   * Processa chunks brutos recebidos via WebSocket, reassemblando frames com cabeçalho de 3 bytes
   * Big Endian e delegando para o handshake Noise ou descriptografia WABinary.
   *
   * @param chunk - Bytes recebidos no evento `message` do WebSocket.
   * @internal
   */
  private handleIncomingFrame(chunk: Uint8Array): void {
    if (chunk.length === 0) return

    const merged = new Uint8Array(this.incomingBuffer.length + chunk.length)
    merged.set(this.incomingBuffer, 0)
    merged.set(chunk, this.incomingBuffer.length)
    this.incomingBuffer = merged

    while (this.incomingBuffer.length >= 3) {
      const frameLength =
        (this.incomingBuffer[0]! << 16) |
        (this.incomingBuffer[1]! << 8) |
        this.incomingBuffer[2]!

      if (this.incomingBuffer.length < 3 + frameLength) {
        break
      }

      const framePayload = this.incomingBuffer.slice(3, 3 + frameLength)
      this.incomingBuffer = this.incomingBuffer.slice(3 + frameLength)

      if (!this.isHandshakeComplete) {
        this.handleHandshakeFrame(framePayload)
        if (!this.isHandshakeComplete) {
          return
        }
      } else {
        this.handleEncryptedFrame(framePayload)
      }
    }
  }

  /**
   * Descriptografa um frame pós-handshake, aplica descompressão zlib quando sinalizada pelo byte de flags
   * e decodifica a stanza WABinary resultante.
   *
   * @param ciphertext - Payload cifrado extraído após o cabeçalho de 3 bytes.
   * @internal
   */
  private handleEncryptedFrame(ciphertext: Uint8Array): void {
    if (!this.readCipher || ciphertext.length === 0) return

    try {
      const decrypted = this.readCipher.decryptWithAd(new Uint8Array(0), ciphertext)
      if (decrypted.length === 0) return

      const flags = decrypted[0]!
      let payload = decrypted.slice(1)
      if ((flags & 2) !== 0) {
        payload = new Uint8Array(inflateSync(payload))
      }

      const node = BinaryProtocol.decode(payload)
      this.lastPongAt = Date.now()
      this.consecutivePingFailures = 0
      this.emitDebug(
        `[rx] <${node.tag} id="${node.attrs.id ?? ''}" type="${node.attrs.type ?? ''}" xmlns="${node.attrs.xmlns ?? ''}" from="${node.attrs.from ?? ''}"/>`
      )
      this.emit('node', node)
    } catch (err) {
      const msg = (err as Error).message
      this.emitDebug(`[rx] Failed to decode WABinary stanza: ${msg}`)
      this.emit('error', new Error(`Failed to decode WABinary stanza: ${msg}`))
    }
  }

  /**
   * Conclui as etapas de handshake com os dados recebidos do servidor do WhatsApp.
   *
   * @param frame - Payload Protobuf do Server Hello recebido (após remoção do tamanho de 3 bytes).
   * @internal
   */
  private handleHandshakeFrame(frame: Uint8Array): void {
    if (!this.noise) return

    try {
      // 1. Processa resposta do servidor (Server Hello)
      this.noise.processServerHello(frame)

      // 2. Monta o payload Protobuf do cliente (ClientPayload com versão do WhatsApp Web e credenciais)
      const clientPayload = buildClientPayload(this.config)
      const finish = this.noise.finishHandshake(clientPayload)

      this.writeCipher = finish.writeCipher
      this.readCipher = finish.readCipher
      this.isHandshakeComplete = true

      // Envia a resposta final do handshake (framed Protobuf ClientFinish)
      this.sendRaw(finish.handshakeMessage)

      // Envia stanzas que ficaram aguardando na janela do handshake em ordem FIFO
      this.flushPendingSendQueue()

      // Quando usado diretamente sem estado de autenticação gerenciado pelo WhatsAppClient, marca como aberto
      if (!this.config.auth && this.isTransportReady()) {
        this.updateConnection({ connection: 'open' })
      }
      this.emit('handshake.complete')
    } catch (err) {
      this.emit('error', new Error(`Noise Handshake failed: ${(err as Error).message}`))
      this.disconnect()
    }
  }

  /**
   * Cifra e envia imediatamente uma stanza estruturada usando o Noise Write Cipher ativo.
   *
   * @internal
   */
  private encryptAndSendNode(node: BinaryNode): void {
    if (!this.isHandshakeComplete || !this.writeCipher) {
      throw new Error('Cannot send stanza: Noise Handshake is not complete')
    }

    const encodedNode = BinaryProtocol.encode(node)
    this.emitDebug(
      `[tx] <${node.tag} id="${node.attrs.id ?? ''}" type="${node.attrs.type ?? ''}" xmlns="${node.attrs.xmlns ?? ''}" to="${node.attrs.to ?? ''}"/> (${encodedNode.length} bytes)`
    )
    // Byte de flags (0x00 = não comprimido) exigido pelo transporte Noise do WhatsApp Web
    const flaggedPayload = new Uint8Array(1 + encodedNode.length)
    flaggedPayload[0] = 0
    flaggedPayload.set(encodedNode, 1)

    const encrypted = this.writeCipher.encryptWithAd(new Uint8Array(0), flaggedPayload)
    const frame = frameNoisePayload(encrypted)
    this.sendRaw(frame)
  }

  /**
   * Drena a fila ordenada de stanzas pendentes após a conclusão do handshake Noise.
   *
   * @internal
   */
  private flushPendingSendQueue(): void {
    if (!this.isTransportReady() || this.pendingSendQueue.length === 0) {
      return
    }

    const queue = this.pendingSendQueue.splice(0, this.pendingSendQueue.length)
    for (const item of queue) {
      if (item.settled) continue
      item.settled = true
      try {
        this.encryptAndSendNode(item.node)
        item.resolve()
      } catch (err) {
        item.reject(err instanceof Error ? err : new Error(String(err)))
      }
    }
  }

  /**
   * Envia uma stanza estruturada, codificando em WABinary e criptografando com o Noise Write Cipher.
   *
   * Se o socket estiver conectando ou com handshake Noise em andamento, aguarda em fila ordenada
   * a conclusão do handshake antes de cifrar e enviar. Caso o socket esteja fechado/desconectado,
   * lança erro imediato.
   *
   * @param node - Estrutura `BinaryNode` a ser codificada e enviada.
   * @throws {Error} Se o socket estiver fechado ou o handshake Noise não estiver em andamento.
   * @example
   * ```ts
   * socket.sendNode({ tag: 'presence', attrs: { type: 'available' } })
   * ```
   */
  sendNode(node: BinaryNode): void | Promise<void> {
    if (this.isTransportReady()) {
      this.flushPendingSendQueue()
      this.encryptAndSendNode(node)
      return
    }

    if (!this.isConnectingOrHandshaking()) {
      throw new Error('Cannot send stanza: Noise Handshake is not complete')
    }

    return new Promise<void>((resolve, reject) => {
      const item = {
        node,
        resolve,
        reject,
        settled: false,
      }
      this.pendingSendQueue.push(item)

      void this.waitForTransportReady()
        .then(() => {
          this.flushPendingSendQueue()
          if (!item.settled) {
            item.settled = true
            try {
              this.encryptAndSendNode(item.node)
              item.resolve()
            } catch (err) {
              item.reject(err instanceof Error ? err : new Error(String(err)))
            }
          }
        })
        .catch((err) => {
          if (!item.settled) {
            item.settled = true
            const idx = this.pendingSendQueue.indexOf(item)
            if (idx !== -1) {
              this.pendingSendQueue.splice(idx, 1)
            }
            item.reject(err instanceof Error ? err : new Error(String(err)))
          }
        })
    })
  }

  /**
   * Envia uma stanza IQ e aguarda a resposta correspondente do servidor (identificada pelo mesmo `id`).
   *
   * @param node - Stanza `BinaryNode` (tipicamente `<iq>`) a ser enviada.
   * @param timeoutMs - Tempo máximo de espera pela resposta em milissegundos (Padrão: `config.defaultQueryTimeoutMs ?? 60000ms`).
   * @returns A stanza `BinaryNode` de resposta retornada pelo servidor.
   * @throws {Error} Em caso de timeout, fechamento do socket ou resposta `<iq type="error">`.
   */
  async query(node: BinaryNode, timeoutMs?: number): Promise<BinaryNode> {
    const effectiveTimeoutMs =
      timeoutMs ?? this.config.defaultQueryTimeoutMs ?? DEFAULT_QUERY_TIMEOUT_MS

    const id =
      node.attrs.id !== undefined && String(node.attrs.id).length > 0
        ? String(node.attrs.id)
        : `iq-${Date.now()}-${Math.floor(Math.random() * 100000)}`

    const nodeWithId: BinaryNode =
      node.attrs.id === id ? node : { ...node, attrs: { ...node.attrs, id } }

    return new Promise<BinaryNode>((resolve, reject) => {
      let settled = false
      let observedNodeCount = 0
      let lastObservedSummary: string | undefined

      const cleanupListeners = () => {
        if (timer) clearTimeout(timer)
        this.off('node', onNode)
        this.off('connection.update', onConnectionUpdate)
      }

      const onNode = (incoming: BinaryNode) => {
        observedNodeCount += 1
        lastObservedSummary = `<${incoming.tag} id="${incoming.attrs.id ?? ''}" type="${incoming.attrs.type ?? ''}" xmlns="${incoming.attrs.xmlns ?? ''}"/>`
        if (String(incoming.attrs.id ?? '') !== id) {
          return
        }
        if (settled) return
        settled = true
        cleanupListeners()

        if (incoming.attrs.type === 'error') {
          const errorChild = BinaryProtocol.getChildNode(incoming, 'error')
          const code = errorChild?.attrs.code ?? incoming.attrs.code ?? 'unknown'
          const text = errorChild?.attrs.text ?? 'IQ query failed'
          reject(new Error(`WhatsApp IQ error (${code}): ${text}`))
          return
        }

        resolve(incoming)
      }

      const onConnectionUpdate = (update: ConnectionUpdate) => {
        if (update.connection === 'close' && !settled) {
          settled = true
          cleanupListeners()
          reject(new Error('WebSocket closed while awaiting IQ response'))
        }
      }

      const timer =
        effectiveTimeoutMs > 0
          ? setTimeout(() => {
              if (settled) return
              settled = true
              cleanupListeners()
              const msSinceLastPong = this.lastPongAt > 0 ? Date.now() - this.lastPongAt : -1
              this.emitDebug(
                `[query] Timeout for "${id}" after ${effectiveTimeoutMs}ms (observedNodes=${observedNodeCount}, last=${lastObservedSummary ?? 'none'}, msSinceLastPong=${msSinceLastPong})`
              )
              reject(new Error(`IQ query "${id}" timed out after ${effectiveTimeoutMs}ms`))
            }, effectiveTimeoutMs)
          : null

      this.on('node', onNode)
      this.on('connection.update', onConnectionUpdate)

      try {
        const sendResult = this.sendNode(nodeWithId)
        if (sendResult && typeof (sendResult as Promise<void>).catch === 'function') {
          void (sendResult as Promise<void>).catch((err) => {
            if (!settled) {
              settled = true
              cleanupListeners()
              reject(err instanceof Error ? err : new Error(String(err)))
            }
          })
        }
      } catch (err) {
        if (!settled) {
          settled = true
          cleanupListeners()
          reject(err instanceof Error ? err : new Error(String(err)))
        }
      }
    })
  }

  /**
   * Envia dados binários diretamente pelo socket WebSocket subjacente.
   *
   * @param data - Bytes a serem transmitidos.
   * @throws {Error} Se o WebSocket não estiver no estado aberto (`OPEN`).
   * @internal
   */
  private sendRaw(data: Uint8Array): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error('Cannot send raw data: WebSocket is not open')
    }
    this.ws.send(data)
  }

  /**
   * Inicia o intervalo de keep-alive (WebSocket Ping/Pong RFC 6455 + IQ `<ping/>` no protocolo WhatsApp Web)
   * para manter a conexão aberta, detectar conexões zumbis e encerrar o socket em caso de timeout.
   *
   * @internal
   */
  private startKeepAlive(): void {
    this.stopKeepAlive()

    const ws = this.ws
    const interval = this.config.keepAliveIntervalMs ?? 30000
    if (!ws || interval <= 0) {
      return
    }

    this.lastPongAt = Date.now()
    this.consecutivePingFailures = 0

    if (typeof ws.on === 'function') {
      const onPong = () => {
        if (this.ws === ws) {
          this.lastPongAt = Date.now()
        }
      }
      this.pongListener = onPong
      this.pongTargetWs = ws
      ws.on('pong', onPong)
    }

    const pongTimeoutMs = interval * 2

    this.pingInterval = setInterval(() => {
      if (this.ws !== ws || ws.readyState !== WebSocket.OPEN) {
        return
      }

      if (
        (!this.isHandshakeComplete || this.consecutivePingFailures > 0) &&
        Date.now() - this.lastPongAt >= pongTimeoutMs
      ) {
        this.handleKeepAliveTimeout(ws)
        return
      }

      if (typeof ws.ping === 'function') {
        try {
          ws.ping()
        } catch {
          // Falha síncrona será tratada pela expiração de pong no próximo ciclo
        }
      }

      const canSendIqPing =
        this.isHandshakeComplete &&
        Boolean(this.writeCipher) &&
        (!this.config.auth || this.isSessionAuthenticated || this.state === 'open')

      if (this.isHandshakeComplete && this.writeCipher && !canSendIqPing) {
        this.emitDebug(
          '[keepalive] Skipping IQ ping: Noise handshake complete, awaiting <success> authentication'
        )
      }

      if (canSendIqPing) {
        this.query(
          BinaryProtocol.createNode(
            'iq',
            {
              to: 's.whatsapp.net',
              type: 'get',
              xmlns: 'w:p',
              id: `ping-${Date.now()}`,
            },
            [BinaryProtocol.createNode('ping')]
          ),
          20000
        )
          .then(() => {
            if (this.ws === ws) {
              this.consecutivePingFailures = 0
              this.lastPongAt = Date.now()
            }
          })
          .catch((err: unknown) => {
            if (this.ws !== ws || this.state === 'close') {
              return
            }
            const errorMessage = err instanceof Error ? err.message : String(err)
            this.consecutivePingFailures += 1
            this.emit(
              'debug',
              `[keepalive] IQ ping failed (${this.consecutivePingFailures}/2): ${errorMessage}`
            )
            if (this.listenerCount('error') > 0) {
              this.emit('error', new Error(`Keep-alive IQ ping failed: ${errorMessage}`))
            }
            if (this.consecutivePingFailures >= 2) {
              this.handleKeepAliveTimeout(ws)
            }
          })
      }
    }, interval)
    this.pingInterval.unref?.()
  }

  /**
   * Encerra forçadamente o WebSocket após falha consecutiva de keep-alive ou expiração de `pong`,
   * disparando `DisconnectReason.connectionLost` para permitir reconexão limpa.
   *
   * @internal
   */
  private handleKeepAliveTimeout(ws: WebSocket): void {
    if (this.ws !== ws || this.state === 'close') {
      return
    }
    this.stopKeepAlive()
    if (typeof ws.removeAllListeners === 'function') {
      ws.removeAllListeners()
    }
    if (typeof ws.on === 'function') {
      ws.on('error', () => {})
    }
    if (typeof ws.terminate === 'function') {
      try {
        ws.terminate()
      } catch {
        // Ignora erros ao encerrar forçadamente um socket já fechado
      }
    }
    this.disconnect(new DisconnectError(DisconnectReason.connectionLost))
  }

  /**
   * Interrompe o timer de keep-alive e remove o listener de `pong`.
   *
   * @internal
   */
  private stopKeepAlive(): void {
    if (this.pingInterval) {
      clearInterval(this.pingInterval)
      this.pingInterval = null
    }
    if (this.pongTargetWs && this.pongListener) {
      if (typeof this.pongTargetWs.off === 'function') {
        this.pongTargetWs.off('pong', this.pongListener)
      } else if (typeof this.pongTargetWs.removeListener === 'function') {
        this.pongTargetWs.removeListener('pong', this.pongListener)
      }
    }
    this.pongListener = null
    this.pongTargetWs = null
    this.consecutivePingFailures = 0
    this.lastPongAt = 0
  }

  /**
   * Limpa recursos internos, timers e listeners da conexão atual e fecha o WebSocket caso ainda esteja aberto.
   *
   * @internal
   */
  private cleanup(): void {
    this.stopKeepAlive()
    this.isHandshakeComplete = false
    this.isSessionAuthenticated = false
    this.writeCipher = null
    this.readCipher = null
    this.noise = null
    this.incomingBuffer = new Uint8Array(0)
    if (this.pendingSendQueue.length > 0) {
      const queue = this.pendingSendQueue.splice(0, this.pendingSendQueue.length)
      const err = new Error('Socket disconnected before Noise Handshake completed')
      for (const item of queue) {
        if (!item.settled) {
          item.settled = true
          item.reject(err)
        }
      }
    }
    if (this.ws) {
      const ws = this.ws
      this.ws = null
      ws.removeAllListeners()
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        try {
          ws.close()
        } catch {
          // Ignora erros de fechamento quando o socket já está sendo encerrado
        }
      }
    }
  }

  /**
   * Encerra a conexão WebSocket e emite status de conexão fechada.
   *
   * @param error - Erro de desconexão opcional a ser propagado em `lastDisconnect.error`.
   * @example
   * ```ts
   * socket.disconnect()
   * ```
   */
  disconnect(error?: DisconnectError | Error): void {
    this.cleanup()
    this.updateConnection({
      connection: 'close',
      ...(error
        ? {
            lastDisconnect: {
              error,
              date: error instanceof DisconnectError ? error.date : new Date(),
            },
          }
        : {}),
    })
  }
}
