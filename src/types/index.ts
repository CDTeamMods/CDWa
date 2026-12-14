import type { DisconnectError } from '../socket/errors.js'
import type { WAMessageContent, WAMessageKey } from '../messages/proto.js'

/**
 * Tipos fundamentais do protocolo CDWA e do cliente WhatsApp Web Multi-Device.
 */

/**
 * Par de chaves assimétricas Curve25519 (X25519).
 */
export interface KeyPair {
  /** Chave pública em formato de bytes (32 bytes) */
  public: Uint8Array
  /** Chave privada em formato de bytes (32 bytes) */
  private: Uint8Array
}

/**
 * Pré-chave assinada com identificador numérico e assinatura digital.
 */
export interface SignedKeyPair extends KeyPair {
  /** Identificador único da pré-chave */
  keyId: number
  /** Assinatura criptográfica calculada com a chave de identidade */
  signature: Uint8Array
}

/**
 * Identidade assinada do dispositivo vinculado (`ADVSignedDeviceIdentity`),
 * recebida em `pair-success` e anexada como `<device-identity>` em stanzas `<enc type="pkmsg">`.
 */
export interface ADVSignedDeviceIdentity {
  details?: Uint8Array
  accountSignatureKey?: Uint8Array
  accountSignature?: Uint8Array
  deviceSignature?: Uint8Array
  [key: string]: unknown
}

/**
 * Credenciais completas de autenticação para a sessão Multi-Device.
 */
export interface AuthenticationCreds {
  /** Chave estática do cliente para o handshake Noise */
  noiseKey: KeyPair
  /** Par de chaves efêmeras para o processo de pareamento inicial */
  pairingEphemeralKeyPair: KeyPair
  /** Chave de identidade estática do protocolo Signal */
  signedIdentityKey: KeyPair
  /** Pré-chave assinada do protocolo Signal */
  signedPreKey: SignedKeyPair
  /** Identificador de registro único da instalação */
  registrationId: number
  /** Chave secreta de pareamento advSecretKey em base64 */
  advSecretKey: string
  /** Dados do usuário autenticado após pareamento bem-sucedido */
  me?: {
    id: string
    name?: string
    lid?: string
  }
  /** Indica se o dispositivo já concluiu o registro/pareamento Multi-Device */
  registered: boolean
  /** Código de pareamento de 8 dígitos gerado via `requestPairingCode(phoneNumber)` */
  pairingCode?: string
  /** Metadados da conta associada (`ADVSignedDeviceIdentity`) */
  account?: ADVSignedDeviceIdentity
  /** Identidades de dispositivos vinculados */
  signalIdentities?: Array<unknown>
  /** Identificador de estado do AppState */
  myAppStateKeyId?: string
  /** Próximo ID de pré-chave não enviada */
  firstUnuploadedPreKeyId: number
  /** Próximo ID sequencial de pré-chave */
  nextPreKeyId: number
  /** Timestamp da última sincronização */
  lastAccountSyncTimestamp?: number
  /** Plataforma do cliente WhatsApp */
  platform?: string
}

/**
 * Interface de armazenamento persistente de chaves e sessões do protocolo Signal.
 */
export interface SignalKeyStore {
  /**
   * Recupera chaves ou sessões por tipo e IDs.
   *
   * @template T - Tipo esperado dos dados retornados.
   * @param type - Categoria da chave (ex: `'session'`, `'pre-key'`, `'sender-key'`).
   * @param ids - Lista de identificadores das chaves a serem recuperadas.
   */
  get<T>(type: string, ids: string[]): Promise<Record<string, T>>

  /**
   * Persiste um lote de chaves categorizadas por tipo e ID.
   *
   * @param data - Dicionário estruturado `[tipo][id] -> valor`.
   */
  set(data: Record<string, Record<string, unknown>>): Promise<void>

  /**
   * Limpa todas as chaves armazenadas.
   */
  clear?(): Promise<void>
}

/**
 * Estrutura agregada do estado de autenticação contendo credenciais e key store.
 */
export interface AuthenticationState {
  /** Credenciais de criptografia da conta */
  creds: AuthenticationCreds
  /** Repositório de persistência de chaves criptográficas do Signal */
  keys: SignalKeyStore
  /** Callback opcional para persistir atualizações de `creds` no armazenamento */
  saveCreds?: () => Promise<void>
}

/**
 * Tupla de versão do cliente WhatsApp Web no formato `[major, minor, patch]`.
 *
 * @example `[2, 3000, 1056755207]`
 */
export type WAVersion = [number, number, number]

/**
 * Tupla de descrição do navegador anunciada no handshake: `[sistemaOperacional, navegador, versao]`.
 *
 * @example `['Windows', 'Chrome', '158.0.8127.89']`
 */
export type WABrowserDescription = [string, string, string]

/**
 * Opções de configuração do cliente `WhatsAppClient` e `WhatsAppSocket`.
 */
export interface SocketConfig {
  /** URL do endpoint WebSocket do WhatsApp (Padrão: `wss://web.whatsapp.com/ws/chat`) */
  waWebSocketUrl?: string
  /** Versão do WhatsApp Web enviada no ClientPayload do handshake (ex: `[2, 3000, 1056755207]`) */
  version?: WAVersion
  /** Resolve automaticamente a versão mais recente do WhatsApp Web via `resolveWaWebVersion()` ao conectar quando `version` não for informada (Padrão: `false`) */
  autoResolveVersion?: boolean
  /** Habilita reconexão automática com backoff exponencial ao fechar a conexão (Padrão: `false`) */
  autoReconnect?: boolean
  /** Configurações de reconexão automática e detecção de sessão estável */
  reconnect?: {
    /** Número máximo de tentativas consecutivas de reconexão antes de parar (Padrão: ilimitado) */
    maxRetries?: number
    /** Atraso base inicial do backoff exponencial em milissegundos (Padrão: 1000ms) */
    baseDelayMs?: number
    /** Atraso máximo entre tentativas de reconexão em milissegundos (Padrão: 30000ms) */
    maxDelayMs?: number
    /** Tempo mínimo conectado para considerar a sessão estável e zerar o contador de tentativas (Padrão: 30000ms) */
    stableSessionMs?: number
    /** Atraso base diferenciado para `DisconnectReason.connectionReplaced` (código 440) em milissegundos (Padrão: 15000ms) */
    connectionReplacedDelayMs?: number
  }
  /** Identificação do navegador no formato `[os, browser, version]` (ex: `['Windows', 'Chrome', '158.0.8127.89']`) */
  browser?: WABrowserDescription
  /** Código ISO 3166-1 alpha-2 do país do cliente (Padrão: `'BR'`) */
  countryCode?: string
  /** Tempo limite de conexão em milissegundos (Padrão: 20000ms) */
  connectTimeoutMs?: number
  /** Tempo limite padrão para consultas IQ (ex.: `groupFetchAllParticipating`, `onWhatsApp`) em milissegundos (Padrão: 60000ms) */
  defaultQueryTimeoutMs?: number
  /** Intervalo entre pings de keep-alive em milissegundos (Padrão: 30000ms) */
  keepAliveIntervalMs?: number
  /** Imprimir QR Code no terminal automaticamente quando gerado */
  printQRInTerminal?: boolean
  /** Enviar presença global `<presence type="available"/>` automaticamente ao conectar (Padrão: `true`) */
  markOnlineOnConnect?: boolean
  /** Solicitar sincronização completa do histórico de conversas no pareamento inicial (Padrão: false) */
  syncFullHistory?: boolean
  /** Tempo máximo de inatividade (em ms) antes de emitir `'messaging-history.complete'` após abertura/chunks de histórico (Padrão: 15000ms) */
  historySyncIdleTimeoutMs?: number
  /** Callback opcional para decidir se um lote de sincronização de histórico deve ser processado */
  shouldSyncHistoryMessage?: (notification: {
    syncType?: number
    chunkOrder?: number
    progress?: number
  }) => boolean
  /** Callback opcional para ignorar eventos de determinados JIDs (ex.: newsletters, status@broadcast) */
  shouldIgnoreJid?: (jid: string) => boolean
  /** Número máximo de tentativas de `<receipt type="retry">` por mensagem com falha de decriptação (Padrão: 5) */
  maxMsgRetryCount?: number
  /** Callback opcional para recuperar uma mensagem enviada ao processar `<receipt type="retry">` recebido */
  getMessage?: (key: WAMessageKey) => Promise<WAMessageContent | undefined>
  /** Habilita geração automática de prévia de link (`linkPreview`) em mensagens de texto/edição quando `linkPreview` não for informado */
  autoLinkPreview?: boolean
  /** Estado de autenticação obtido via `useSecureAuthState()` */
  auth?: AuthenticationState
  /** Configurações de segurança para armazenamento em disco */
  security?: {
    /** Senha mestra para encriptação at-rest com AES-256-GCM */
    storagePassphrase?: string
    /** Ativa encriptação dos arquivos de sessão no disco */
    enableEncryptedStorage?: boolean
  }
  /** Recursos anti-ban e de segurança operacional */
  safety?: {
    /** Simulação automática de presença humana (digitando... / gravando áudio...) antes do envio */
    simulateHumanBehavior?: boolean
    /** Fila anti-flood com intervalo humano aleatório (jitter) */
    rateLimit?: boolean
    /** Limite máximo de mensagens disparadas por minuto (Padrão: 25) */
    maxMessagesPerMinute?: number
    /** Atraso mínimo entre mensagens em milissegundos (Padrão: 1200ms) */
    minDelayMs?: number
    /** Atraso máximo entre mensagens em milissegundos (Padrão: 3500ms) */
    maxDelayMs?: number
  }
}

/**
 * Dicionário de atributos de um nó WABinary.
 */
export interface BinaryNodeAttributes {
  [key: string]: string | number | undefined
}

/**
 * Representação em árvore de um nó binário do WhatsApp (WABinary stanza).
 */
export interface BinaryNode {
  /** Tag do elemento XML/WABinary (ex: `'message'`, `'iq'`, `'presence'`) */
  tag: string
  /** Atributos associados ao nó */
  attrs: BinaryNodeAttributes
  /** Conteúdo do nó: lista de nós filhos, texto em string ou buffer de bytes */
  content?: BinaryNode[] | string | Uint8Array
}

/**
 * Estados possíveis da conexão WebSocket.
 */
export type ConnectionState = 'close' | 'connecting' | 'open'

/**
 * Notificação de atualização do estado da conexão emitida no evento `'connection.update'`.
 */
export interface ConnectionUpdate {
  /** Novo status da conexão (`'connecting'`, `'open'` ou `'close'`) */
  connection?: ConnectionState
  /** Detalhes do motivo do encerramento caso a conexão tenha caído */
  lastDisconnect?: {
    error?: DisconnectError | Error
    date?: Date
  }
  /** String bruta do QR Code de pareamento gerada pelo servidor */
  qr?: string
  /** Indica se a conexão atual é um novo login recém-pareado */
  isNewLogin?: boolean
}
