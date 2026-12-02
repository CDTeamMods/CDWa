import WebSocket from 'ws'
import { EventEmitter } from 'events'
import { NoiseHandshake, NoiseCipherState } from '../crypto/noise.js'
import { BinaryProtocol } from '../binary/index.js'
import { BrowserProfile } from '../safety/browser.js'
import { DisconnectError } from './errors.js'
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
 * Gerenciador da camada de transporte WebSocket com suporte nativo a Noise Handshake e WABinary framing.
 *
 * Responsável por abrir a conexão física, negociar chaves via protocolo Noise XX,
 * manter o canal ativo com pings periódicos e encapsular/desencapsular stanzas binárias.
 */
export class WhatsAppSocket extends EventEmitter {
  private ws: WebSocket | null = null
  private config: SocketConfig
  private pingInterval: NodeJS.Timeout | null = null
  private state: ConnectionState = 'close'

  // Noise Handshake & Ciphers
  private noise: NoiseHandshake | null = null
  private writeCipher: NoiseCipherState | null = null
  private readCipher: NoiseCipherState | null = null
  private isHandshakeComplete = false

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
    this.writeCipher = null
    this.readCipher = null
    this.noise = new NoiseHandshake(staticKey)

    this.updateConnection({ connection: 'connecting' })

    const wsUrl = this.config.waWebSocketUrl || DEFAULT_WA_WS_URL
    this.ws = new WebSocket(wsUrl, {
      origin: 'https://web.whatsapp.com',
      headers: {
        'User-Agent': BrowserProfile.getUserAgent(),
      },
    })

    this.ws.on('open', () => {
      this.startKeepAlive()
      this.emit('open')
      this.initiateNoiseHandshake()
    })

    this.ws.on('message', (data: WebSocket.RawData) => {
      const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer)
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
   * Processa frames brutos recebidos via WebSocket, delegando para handshake ou descriptografia WABinary.
   *
   * @param frame - Bytes recebidos no frame do WebSocket.
   * @internal
   */
  private handleIncomingFrame(frame: Uint8Array): void {
    if (!this.isHandshakeComplete) {
      this.handleHandshakeFrame(frame)
      return
    }

    // Após o handshake, os frames de dados possuem 3 bytes de tamanho + payload encriptado
    if (this.readCipher && frame.length > 3) {
      const ciphertext = frame.slice(3)
      const decrypted = this.readCipher.decryptWithAd(new Uint8Array(0), ciphertext)

      try {
        const node = BinaryProtocol.decode(decrypted)
        this.emit('node', node)
      } catch (err) {
        this.emit('error', new Error(`Failed to decode WABinary stanza: ${(err as Error).message}`))
      }
    }
  }

  /**
   * Conclui as etapas de handshake com os dados recebidos do servidor do WhatsApp.
   *
   * @param frame - Frame com o Server Hello recebido.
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

      // Envia a resposta final do handshake
      this.sendRaw(finish.handshakeMessage)

      // Conexão segura estabelecida
      this.updateConnection({ connection: 'open' })
      this.emit('handshake.complete')
    } catch (err) {
      this.emit('error', new Error(`Noise Handshake failed: ${(err as Error).message}`))
      this.disconnect()
    }
  }

  /**
   * Envia uma stanza estruturada, codificando em WABinary e criptografando com o Noise Write Cipher.
   *
   * @param node - Estrutura `BinaryNode` a ser codificada e enviada.
   * @throws {Error} Se o handshake Noise ainda não tiver sido concluído.
   * @example
   * ```ts
   * socket.sendNode({ tag: 'presence', attrs: { type: 'available' } })
   * ```
   */
  sendNode(node: BinaryNode): void {
    if (!this.isHandshakeComplete || !this.writeCipher) {
      throw new Error('Cannot send stanza: Noise Handshake is not complete')
    }

    const encodedNode = BinaryProtocol.encode(node)
    const encrypted = this.writeCipher.encryptWithAd(new Uint8Array(0), encodedNode)

    // Formata o frame com 3 bytes de tamanho (Big Endian)
    const length = encrypted.length
    const frame = new Uint8Array(3 + length)
    frame[0] = (length >> 16) & 0xff
    frame[1] = (length >> 8) & 0xff
    frame[2] = length & 0xff
    frame.set(encrypted, 3)

    this.sendRaw(frame)
  }

  /**
   * Envia uma stanza IQ e aguarda a resposta correspondente do servidor (identificada pelo mesmo `id`).
   *
   * @param node - Stanza `BinaryNode` (tipicamente `<iq>`) a ser enviada.
   * @param timeoutMs - Tempo máximo de espera pela resposta em milissegundos (Padrão: 10000ms).
   * @returns A stanza `BinaryNode` de resposta retornada pelo servidor.
   * @throws {Error} Em caso de timeout, fechamento do socket ou resposta `<iq type="error">`.
   */
  async query(node: BinaryNode, timeoutMs = 10000): Promise<BinaryNode> {
    const id =
      node.attrs.id !== undefined && String(node.attrs.id).length > 0
        ? String(node.attrs.id)
        : `iq-${Date.now()}-${Math.floor(Math.random() * 100000)}`

    const nodeWithId: BinaryNode =
      node.attrs.id === id ? node : { ...node, attrs: { ...node.attrs, id } }

    return new Promise<BinaryNode>((resolve, reject) => {
      let settled = false

      const cleanupListeners = () => {
        clearTimeout(timer)
        this.off('node', onNode)
        this.off('connection.update', onConnectionUpdate)
      }

      const onNode = (incoming: BinaryNode) => {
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

      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        cleanupListeners()
        reject(new Error(`IQ query "${id}" timed out after ${timeoutMs}ms`))
      }, timeoutMs)

      this.on('node', onNode)
      this.on('connection.update', onConnectionUpdate)

      try {
        this.sendNode(nodeWithId)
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
   * Inicia o intervalo de keep-alive (WebSocket Ping) para manter a conexão aberta.
   *
   * @internal
   */
  private startKeepAlive(): void {
    this.stopKeepAlive()
    this.pingInterval = setInterval(() => {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.ws.ping()
      }
    }, this.config.keepAliveIntervalMs)
  }

  /**
   * Interrompe o timer de keep-alive.
   *
   * @internal
   */
  private stopKeepAlive(): void {
    if (this.pingInterval) {
      clearInterval(this.pingInterval)
      this.pingInterval = null
    }
  }

  /**
   * Limpa recursos internos, timers e listeners da conexão atual e fecha o WebSocket caso ainda esteja aberto.
   *
   * @internal
   */
  private cleanup(): void {
    this.stopKeepAlive()
    this.isHandshakeComplete = false
    this.writeCipher = null
    this.readCipher = null
    this.noise = null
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
