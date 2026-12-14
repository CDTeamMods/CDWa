import { EventEmitter } from 'events'
import { createHmac, randomBytes } from 'crypto'
import protobuf from 'protobufjs'
import {
  WhatsAppSocket,
  DEFAULT_WA_BROWSER,
  DisconnectError,
  DisconnectReason,
  getCompanionPlatformId,
  getDisconnectStatusCode,
  resolveWaWebVersion,
} from '../socket/index.js'
import { CryptoEngine, bytesToCrockford } from '../crypto/index.js'
import {
  SignalEngine,
  DJB_KEY_PREFIX,
  encodeSenderKeyDistributionMessage,
  jidToSignalAddress,
  padRandomMax16,
  type LIDPNPair,
  type RemotePreKeyBundle,
} from '../signal/index.js'
import { BinaryProtocol } from '../binary/index.js'
import {
  MessageBuilder,
  HistorySyncType,
  MessageStubType,
  ProtocolMessageType,
  createMediaConnQueryNode,
  decodeHistorySync,
  decodeIncomingMessageNode,
  downloadContentFromMessage,
  encodeWAMessage,
  normalizeMessageContent,
  parseMediaConnResponse,
  uploadEncryptedMediaToMeta,
  type AnyMessageContent,
  type AudioStickerPayload,
  type DownloadMediaOptions,
  type EncryptedMediaResult,
  type MediaConnectionInfo,
  type MediaType,
  type MediaUploadFn,
  type MediaUploadResult,
  type MessageKeyInput,
  type MessageOptions,
  type MessagesUpsertEvent,
  type SendMessageResult,
  type WAHistorySync,
  type WAHistorySyncNotification,
  type WAMessageContent,
  type WAMessageKey,
} from '../messages/index.js'
import {
  buildAckNode,
  buildDeliveryReceiptNode,
  buildHistorySyncEvent,
  buildRetryReceiptNode,
  encodeBigEndian,
  parseContactAndChatNotificationNode,
  parseGroupNotificationNode,
  parsePresenceNode,
  parseReceiptNode,
  type Chat,
  type Contact,
  type GroupParticipantsUpdateEvent,
  type GroupUpdate,
  type MessageDeleteEvent,
  type MessageUpdateEvent,
  type MessagingHistoryCompleteEvent,
  type MessagingHistorySetEvent,
  type PresenceUpdateEvent,
  type RetryReceiptKeysBundle,
} from './events.js'
import {
  ALL_WA_PATCH_NAMES,
  createAppStateSyncQueryNode,
  createChatModifySyncdPatches,
  decodeSyncdMutations,
  decodeSyncdPatch,
  decodeSyncdSnapshot,
  decryptSyncdMutation,
  parseAppStateSyncResponse,
  processSyncdMutationsToEvents,
  type AppStateSyncKeyRecord,
  type AppStateSyncVersionState,
  type ChatModification,
  type StarMessageItem,
  type SyncdMutationResult,
  type WAPatchName,
} from './appState.js'
import {
  createGroupFetchAllParticipatingQueryNode,
  createGroupLeaveQueryNode,
  createGroupMetadataQueryNode,
  createOnWhatsAppQueryNode,
  createProfilePictureQueryNode,
  createUSyncDevicesQueryNode,
  extractGroupMetadata,
  normalizeDeviceJid,
  normalizeUserJid,
  parseOnWhatsAppResponse,
  parseProfilePictureResponse,
  parseUSyncDevicesResponse,
  type GroupMetadata,
  type OnWhatsAppResult,
} from './queries.js'
import { SafeMessageQueue, PresenceSimulator, type PresenceType } from '../safety/index.js'
import type {
  ADVSignedDeviceIdentity,
  SocketConfig,
  AuthenticationState,
  AuthenticationCreds,
  ConnectionUpdate,
  BinaryNode,
  KeyPair,
} from '../types/index.js'

export interface ClientEvents {
  'connection.update': (update: ConnectionUpdate) => void
  'creds.update': (creds: Partial<AuthenticationCreds>) => void
  'messages.upsert': (event: MessagesUpsertEvent) => void
  'messages.update': (updates: MessageUpdateEvent) => void
  'messages.delete': (event: MessageDeleteEvent) => void
  'messaging-history.set': (event: MessagingHistorySetEvent) => void
  'messaging-history.complete': (event: MessagingHistoryCompleteEvent) => void
  'presence.update': (event: PresenceUpdateEvent) => void
  'contacts.upsert': (contacts: Contact[]) => void
  'contacts.update': (contacts: Array<Partial<Contact> & { id: string }>) => void
  'chats.upsert': (chats: Chat[]) => void
  'chats.update': (chats: Array<Partial<Chat> & { id: string }>) => void
  'chats.delete': (chatIds: string[]) => void
  'groups.upsert': (groups: GroupMetadata[]) => void
  'groups.update': (updates: GroupUpdate[]) => void
  'group-participants.update': (event: GroupParticipantsUpdateEvent) => void
  'lid-mapping.update': (mapping: LIDPNPair) => void
  debug: (message: string) => void
}

/** Alias compatível para os eventos do `WhatsAppClient`. */
export type WhatsAppClientEvents = ClientEvents

/**
 * Resultado retornado por `sock.uploadPreKeys(count)` após persistência local e confirmação do servidor.
 */
export interface UploadPreKeysResult {
  /** Quantidade de novas PreKeys enviadas ao servidor */
  count: number
  /** Primeiro ID de PreKey incluído no lote enviado */
  startPreKeyId: number
  /** Próximo `nextPreKeyId` atualizado nas credenciais */
  nextPreKeyId: number
}

/**
 * Opções complementares para encerramento e desvinculação da sessão no servidor (`sock.logout()`).
 */
export interface LogoutOptions {
  /** Tempo máximo em milissegundos aguardando a confirmação do servidor antes de fechar o socket (Padrão: 3000ms) */
  timeoutMs?: number
}

/**
 * Cliente principal da biblioteca CDWA (Next-generation WhatsApp Web Multi-Device Protocol Engine).
 *
 * Gerencia a conexão WebSocket com os servidores do WhatsApp, autenticação Noise Handshake,
 * criptografia ponta-a-ponta (Signal Protocol), simulação de comportamento humano e fila inteligente de mensagens.
 *
 * @example
 * ```ts
 * import makeWASocket, { useSecureAuthState } from 'cdwa'
 *
 * const auth = await useSecureAuthState('./auth_info')
 * const sock = makeWASocket({ auth })
 *
 * sock.on('connection.update', ({ connection, qr }) => {
 *   if (qr) console.log('QR Code:', qr)
 *   if (connection === 'open') console.log('Conectado com sucesso!')
 * })
 *
 * await sock.connect()
 * ```
 */
const WA_ADV_ACCOUNT_SIG_PREFIX = new Uint8Array([6, 0])
const WA_ADV_DEVICE_SIG_PREFIX = new Uint8Array([6, 1])
const WA_ADV_HOSTED_ACCOUNT_SIG_PREFIX = new Uint8Array([6, 5])
const DEFAULT_MAX_MSG_RETRY_COUNT = 5
const MSG_RETRY_TTL_MS = 5 * 60 * 1000
const SESSION_RECOVERY_COOLDOWN_MS = 30_000
const PREKEY_HEALTH_COOLDOWN_MS = 30_000
const LOCAL_PREKEY_HEALTH_SCAN_WINDOW = 200
const USER_DEVICES_CACHE_TTL_MS = 5 * 60 * 1000
const GROUP_METADATA_CACHE_TTL_MS = 5 * 60 * 1000
const HISTORY_SYNC_LID_USYNC_TTL_MS = 5 * 60 * 1000
const HISTORY_SYNC_LID_USYNC_BATCH_SIZE = 50
const TERMINAL_DISCONNECT_CODES = new Set<number>([
  DisconnectReason.loggedOut,
  DisconnectReason.forbidden,
  DisconnectReason.multideviceMismatch,
  DisconnectReason.badSession,
])

function isDuplicateDecryptionError(errorText: string): boolean {
  return (
    errorText.includes('Message key used already or never filled') ||
    errorText.includes('Received SenderKeyMessage with old iteration')
  )
}

function shouldForceRetryKeysForError(errorText: string): boolean {
  return (
    errorText.includes('Invalid PreKey ID') ||
    errorText.includes('Missing SignedPreKey') ||
    errorText.includes('Bad MAC') ||
    errorText.includes('No matching sessions')
  )
}

function isSessionCorruptionError(errorText: string): boolean {
  return (
    errorText.includes('Bad MAC') ||
    errorText.includes('Invalid MAC') ||
    errorText.includes('No matching sessions')
  )
}

function isPreKeyHealthError(errorText: string): boolean {
  return (
    errorText.includes('Invalid PreKey ID') ||
    errorText.includes('Missing SignedPreKey')
  )
}

function extractPhoneDigitsFromJid(jid: string): string | null {
  if (!jid || typeof jid !== 'string') return null
  const trimmed = jid.trim()
  if (!trimmed) return null

  if (!trimmed.includes('@')) {
    const digits = trimmed.replace(/\D/g, '')
    return digits.length > 0 ? digits : null
  }

  const [userPart = '', server = ''] = trimmed.split('@')
  if (server !== 's.whatsapp.net' && server !== 'c.us') {
    return null
  }
  const [user = ''] = userPart.split(':')
  const digits = user.replace(/\D/g, '')
  return digits.length > 0 ? digits : null
}

function extractPnFromLidUsyncResponse(iqNode: BinaryNode, targetBaseLid: string): string | null {
  const usyncNode = BinaryProtocol.getChildNode(iqNode, 'usync')
  const listNode = usyncNode ? BinaryProtocol.getChildNode(usyncNode, 'list') : undefined
  if (!listNode) return null

  const users = BinaryProtocol.getChildrenNodes(listNode, 'user')
  for (const userNode of users) {
    const userJid = typeof userNode.attrs.jid === 'string' ? userNode.attrs.jid.trim() : ''
    if (!userJid) continue

    const contactNode = BinaryProtocol.getChildNode(userNode, 'contact')
    const lidNode = BinaryProtocol.getChildNode(userNode, 'lid')
    const pnNode = BinaryProtocol.getChildNode(userNode, 'pn')

    if (!userJid.endsWith('@lid')) {
      const pnDigits = extractPhoneDigitsFromJid(userJid)
      if (!pnDigits) continue
      const rawLidVal = typeof lidNode?.attrs.val === 'string' ? lidNode.attrs.val.trim() : ''
      const lidMatches =
        rawLidVal.length > 0 && normalizeUserJid(rawLidVal) === targetBaseLid
      const singleInContact = users.length === 1 && contactNode?.attrs.type === 'in'
      if (lidMatches || singleInContact) {
        return normalizeUserJid(userJid)
      }
      continue
    }

    if (normalizeUserJid(userJid) === targetBaseLid) {
      const candidates = [
        typeof pnNode?.attrs.val === 'string' ? pnNode.attrs.val : undefined,
        typeof contactNode?.attrs.jid === 'string' ? contactNode.attrs.jid : undefined,
        typeof contactNode?.attrs.val === 'string' ? contactNode.attrs.val : undefined,
        typeof contactNode?.content === 'string' ? contactNode.content : undefined,
      ]
      for (const candidate of candidates) {
        if (!candidate) continue
        const normalizedCandidate = normalizeUserJid(candidate)
        if (extractPhoneDigitsFromJid(normalizedCandidate)) {
          return normalizedCandidate
        }
      }
    }
  }

  return null
}

function concatUint8Arrays(...arrays: Uint8Array[]): Uint8Array {
  const total = arrays.reduce((sum, arr) => sum + arr.length, 0)
  const out = new Uint8Array(total)
  let offset = 0
  for (const arr of arrays) {
    out.set(arr, offset)
    offset += arr.length
  }
  return out
}

function toUint8Array(value: unknown): Uint8Array | undefined {
  if (value instanceof Uint8Array) {
    return value
  }
  if (typeof value === 'string' && value.length > 0) {
    return new Uint8Array(Buffer.from(value, 'base64'))
  }
  if (
    value &&
    typeof value === 'object' &&
    'type' in value &&
    (value as { type?: unknown }).type === 'Buffer' &&
    'data' in value &&
    Array.isArray((value as { data?: unknown }).data)
  ) {
    return new Uint8Array((value as { data: number[] }).data)
  }
  return undefined
}

/**
 * Codifica `ADVSignedDeviceIdentity` em Protobuf para uso em:
 * - `<device-identity>` de mensagens com `<enc type="pkmsg">` (`includeSignatureKey = true`, padrão);
 * - `<pair-device-sign><device-identity>` durante o pareamento (`includeSignatureKey = false`).
 */
export function encodeSignedDeviceIdentity(
  account: ADVSignedDeviceIdentity,
  includeSignatureKey = true
): Uint8Array {
  const details = toUint8Array(account.details)
  const accountSignatureKey = toUint8Array(account.accountSignatureKey)
  const accountSignature = toUint8Array(account.accountSignature)
  const deviceSignature = toUint8Array(account.deviceSignature)

  const writer = protobuf.Writer.create()
  if (details && details.length > 0) {
    writer.uint32((1 << 3) | 2).bytes(details)
  }
  if (includeSignatureKey && accountSignatureKey && accountSignatureKey.length > 0) {
    writer.uint32((2 << 3) | 2).bytes(accountSignatureKey)
  }
  if (accountSignature && accountSignature.length > 0) {
    writer.uint32((3 << 3) | 2).bytes(accountSignature)
  }
  if (deviceSignature && deviceSignature.length > 0) {
    writer.uint32((4 << 3) | 2).bytes(deviceSignature)
  }
  return new Uint8Array(writer.finish())
}

function signPairDeviceIdentity(
  deviceIdentityBytes: Uint8Array,
  creds: Pick<AuthenticationCreds, 'advSecretKey' | 'signedIdentityKey'>
): {
  keyIndex: number
  encodedAccount: Uint8Array
  account: {
    details: Uint8Array
    accountSignatureKey: Uint8Array
    accountSignature: Uint8Array
    deviceSignature: Uint8Array
  }
} {
  // 1. Decodifica ADVSignedDeviceIdentityHMAC { 1: details, 2: hmac, 3: accountType }
  const hmacReader = protobuf.Reader.create(deviceIdentityBytes)
  let details: Uint8Array = new Uint8Array(0)
  let hmac: Uint8Array = new Uint8Array(0)
  let hmacAccountType = 0

  while (hmacReader.pos < hmacReader.len) {
    const tag = hmacReader.uint32()
    const field = tag >>> 3
    const wire = tag & 7
    if (field === 1 && wire === 2) details = hmacReader.bytes()
    else if (field === 2 && wire === 2) hmac = hmacReader.bytes()
    else if (field === 3 && wire === 0) hmacAccountType = hmacReader.uint32()
    else hmacReader.skipType(wire)
  }

  const hmacPrefix = hmacAccountType === 1 ? WA_ADV_HOSTED_ACCOUNT_SIG_PREFIX : new Uint8Array(0)
  const expectedHmac = createHmac('sha256', Buffer.from(creds.advSecretKey, 'base64'))
    .update(concatUint8Arrays(hmacPrefix, details))
    .digest()

  if (hmac.length > 0 && Buffer.compare(Buffer.from(hmac), expectedHmac) !== 0) {
    throw new Error('Invalid ADV account HMAC signature in pair-success')
  }

  // 2. Decodifica ADVSignedDeviceIdentity { 1: details, 2: accountSignatureKey, 3: accountSignature, 4: deviceSignature }
  const accountReader = protobuf.Reader.create(details)
  let deviceDetails: Uint8Array = new Uint8Array(0)
  let accountSignatureKey: Uint8Array = new Uint8Array(0)
  let accountSignature: Uint8Array = new Uint8Array(0)

  while (accountReader.pos < accountReader.len) {
    const tag = accountReader.uint32()
    const field = tag >>> 3
    const wire = tag & 7
    if (field === 1 && wire === 2) deviceDetails = accountReader.bytes()
    else if (field === 2 && wire === 2) accountSignatureKey = accountReader.bytes()
    else if (field === 3 && wire === 2) accountSignature = accountReader.bytes()
    else accountReader.skipType(wire)
  }

  // 3. Decodifica ADVDeviceIdentity { 1: rawId, 2: timestamp, 3: keyIndex, 4: accountType, 5: deviceType }
  const devReader = protobuf.Reader.create(deviceDetails)
  let keyIndex = 0
  let deviceType = 0
  while (devReader.pos < devReader.len) {
    const tag = devReader.uint32()
    const field = tag >>> 3
    const wire = tag & 7
    if (field === 3 && wire === 0) keyIndex = devReader.uint32()
    else if (field === 5 && wire === 0) deviceType = devReader.uint32()
    else devReader.skipType(wire)
  }

  const accountSigPrefix =
    deviceType === 1 ? WA_ADV_HOSTED_ACCOUNT_SIG_PREFIX : WA_ADV_ACCOUNT_SIG_PREFIX
  const accountMsg = concatUint8Arrays(
    accountSigPrefix,
    deviceDetails,
    creds.signedIdentityKey.public
  )
  if (
    accountSignatureKey.length > 0 &&
    accountSignature.length > 0 &&
    !CryptoEngine.verifyCurve25519(accountSignatureKey, accountMsg, accountSignature)
  ) {
    throw new Error('Failed to verify ADV account signature in pair-success')
  }

  const deviceMsg = concatUint8Arrays(
    WA_ADV_DEVICE_SIG_PREFIX,
    deviceDetails,
    creds.signedIdentityKey.public,
    accountSignatureKey
  )
  const deviceSignature = CryptoEngine.signCurve25519(creds.signedIdentityKey.private, deviceMsg)

  const account = {
    details: deviceDetails,
    accountSignatureKey,
    accountSignature,
    deviceSignature,
  }

  // Codifica ADVSignedDeviceIdentity sem accountSignatureKey (exigido em pair-device-sign)
  const encodedAccount = encodeSignedDeviceIdentity(account, false)

  return {
    keyIndex,
    encodedAccount,
    account,
  }
}

export class WhatsAppClient extends EventEmitter {
  public socket: WhatsAppSocket
  public auth: AuthenticationState | null = null
  public signal: SignalEngine | null = null
  public readonly config: SocketConfig
  public readonly safeQueue: SafeMessageQueue
  public readonly presence: PresenceSimulator
  private isLoggingOut = false
  private isManualDisconnect = false
  private hasOpenedSession = false
  private reconnectAttempts = 0
  private reconnectTimer: NodeJS.Timeout | null = null
  private stableSessionTimer: NodeJS.Timeout | null = null
  private mediaConnCache: MediaConnectionInfo | null = null
  private preKeyUploadChain: Promise<void> = Promise.resolve()
  private incomingMessageChain: Promise<void> = Promise.resolve()
  private historySyncChain: Promise<void> = Promise.resolve()
  private historySyncIdleTimer: NodeJS.Timeout | null = null
  private pendingHistorySyncCount = 0
  private historySyncState = {
    chunksProcessed: 0,
    totalChats: 0,
    totalContacts: 0,
    totalMessages: 0,
    lastSyncType: undefined as number | undefined,
    sawFull: false,
    completed: false,
  }
  private appStateSyncChain: Promise<void> = Promise.resolve()
  private processedMessageIds: Map<string, { fromMe: boolean; ignored: boolean }> = new Map()
  private msgRetryCounterMap: Map<string, { count: number; expiresAt: number }> = new Map()
  private sessionPurgeCooldownMap: Map<string, number> = new Map()
  private preKeyHealthCooldownUntil = 0
  private resolvedPhoneCache: Map<string, string> = new Map()
  private historySyncLidLookupCache: Map<string, number> = new Map()
  private userDevicesCache: Map<string, { devices: string[]; expiresAt: number }> = new Map()
  private groupMetadataCache: Map<string, { metadata: GroupMetadata; expiresAt: number }> = new Map()
  private knownSenderKeyMemoryGroups: Set<string> = new Set()
  private qrTimer: NodeJS.Timeout | null = null
  private passiveIqRetryTimer: NodeJS.Timeout | null = null
  private isPassiveActive = false

  /**
   * Alias de acesso ao estado de autenticação (compatível com `sock.authState` do Baileys).
   */
  public get authState(): AuthenticationState | null {
    return this.auth
  }

  /**
   * Alias de acesso ao repositório Signal / LID (compatível com `sock.signalRepository` do Baileys).
   */
  public get signalRepository(): SignalEngine | null {
    return this.signal
  }

  /**
   * Alias de acesso ao emissor de eventos (compatível com `sock.ev.on(...)` do Baileys).
   */
  public get ev(): this {
    return this
  }

  /**
   * Dados do usuário autenticado (`auth.creds.me`), compatível com `sock.user` do Baileys.
   */
  public get user(): AuthenticationCreds['me'] {
    return this.auth?.creds.me
  }

  /**
   * Inicializa uma nova instância do cliente WhatsApp.
   *
   * @param config - Configurações opcionais de conexão, autenticação e parâmetros de segurança/rate limiting.
   */
  constructor(config: SocketConfig = {}) {
    super()
    this.config = config
    this.socket = new WhatsAppSocket(config)

    // Configuração do motor de segurança e rate limiting
    this.safeQueue = new SafeMessageQueue({
      minDelayMs: config.safety?.minDelayMs,
      maxDelayMs: config.safety?.maxDelayMs,
      maxMessagesPerMinute: config.safety?.maxMessagesPerMinute,
    })

    this.presence = new PresenceSimulator({
      autoTyping: config.safety?.simulateHumanBehavior ?? true,
      autoRecording: config.safety?.simulateHumanBehavior ?? true,
    })

    if (config.auth) {
      this.setAuthState(config.auth)
    }

    this.setupListeners()
  }

  /**
   * Configura ou atualiza o estado de autenticação e inicializa o motor criptográfico Signal.
   *
   * @param auth - Estrutura de autenticação contendo credenciais e armazenamento de chaves (SignalKeyStore).
   */
  public setAuthState(auth: AuthenticationState): void {
    this.auth = auth
    this.signal = new SignalEngine(auth.keys, auth.creds)
    this.signal.setOnLidMappingsStored((pairs) => {
      for (const pair of pairs) {
        this.updateResolvedPhoneCacheFromPair(pair)
      }
    })
    this.processedMessageIds.clear()
    this.msgRetryCounterMap.clear()
    this.sessionPurgeCooldownMap.clear()
    this.preKeyHealthCooldownUntil = 0
    this.resolvedPhoneCache.clear()
    this.historySyncLidLookupCache.clear()
    this.userDevicesCache.clear()
    this.groupMetadataCache.clear()
    this.knownSenderKeyMemoryGroups.clear()
    this.socket.setAuthState(auth)
  }

  /**
   * Atualiza campos de `auth.creds`, persiste automaticamente quando `auth.saveCreds` estiver disponível
   * e emite o evento `'creds.update'` com os campos modificados.
   *
   * @param partial - Subconjunto de propriedades de `AuthenticationCreds` a mesclar e persistir.
   */
  public async updateCreds(partial: Partial<AuthenticationCreds>): Promise<void> {
    if (!this.auth) {
      return
    }

    Object.assign(this.auth.creds, partial)

    if (this.auth.saveCreds) {
      await this.auth.saveCreds()
    }

    this.emit('creds.update', partial)
  }

  /**
   * Indica se o transporte cifrado Noise do socket subjacente está pronto para envio de stanzas.
   */
  public isTransportReady(): boolean {
    return this.socket.isTransportReady()
  }

  /**
   * Aguarda a conclusão do handshake Noise até que o transporte esteja pronto para envio de stanzas.
   *
   * @param timeoutMs - Tempo máximo de espera em milissegundos (Padrão: `15000ms`).
   */
  public waitForTransportReady(timeoutMs?: number): Promise<void> {
    return this.socket.waitForTransportReady(timeoutMs)
  }

  /**
   * Envia uma stanza estruturada pelo socket subjacente, aguardando o handshake caso esteja em andamento.
   */
  public sendNode(node: BinaryNode): void | Promise<void> {
    return this.socket.sendNode(node)
  }

  /**
   * Envia uma stanza IQ pelo socket subjacente e aguarda a resposta correspondente.
   */
  public query(node: BinaryNode, timeoutMs?: number): Promise<BinaryNode> {
    return this.socket.query(node, timeoutMs)
  }

  /**
   * Configura os ouvintes de eventos internos do WebSocket e propaga para a instância do cliente.
   *
   * @internal
   */
  private setupListeners(): void {
    this.socket.on('connection.update', (update: ConnectionUpdate) => {
      if (update.connection === 'close') {
        this.clearQrTimer()
        this.clearStableSessionTimer()
        this.clearHistorySyncTimer()
        this.clearPassiveIqRetryTimer()
        this.isPassiveActive = false
        this.hasOpenedSession = false
        if (this.isLoggingOut) {
          return
        }
        this.emit('connection.update', update)
        this.scheduleReconnectIfNeeded(update.lastDisconnect?.error)
        return
      }

      if (update.connection === 'open') {
        if (this.socket.connectionState === 'connecting' && !this.socket.isTransportReady()) {
          return
        }
        this.emitConnectionOpen(update)
        return
      }

      this.emit('connection.update', update)
    })

    this.socket.on('handshake.complete', () => {
      this.onHandshakeComplete()
    })

    this.socket.on('node', (node: BinaryNode) => {
      this.handleIncomingNode(node)
    })

    this.socket.on('error', (err: Error) => {
      this.emit('error', err)
    })

    this.socket.on('debug', (message: string) => {
      this.emit('debug', message)
    })

    this.on('lid-mapping.update', (mapping: LIDPNPair) => {
      this.updateResolvedPhoneCacheFromPair(mapping)
    })
  }

  private updateResolvedPhoneCacheFromPair(mapping: LIDPNPair): void {
    const baseLid = this.normalizeLidUserJid(mapping.lid)
    if (!baseLid) return
    const digits = extractPhoneDigitsFromJid(mapping.pn)
    if (digits) {
      this.resolvedPhoneCache.set(baseLid, digits)
    } else {
      this.resolvedPhoneCache.delete(baseLid)
    }
  }

  /**
   * Disparado após a conclusão bem-sucedida do handshake criptografado Noise.
   *
   * No protocolo Multi-Device do WhatsApp Web, após o `ClientFinish` o servidor envia:
   * - `<success>` quando a sessão já está registrada (autenticada), momento em que ativamos
   *   a sessão (`passive` -> `active`) e emitimos `{ connection: 'open' }`; ou
   * - `<iq type="set" xmlns="md"><pair-device>` com os tokens de QR Code quando ainda não pareada.
   *
   * @internal
   */
  private async onHandshakeComplete(): Promise<void> {
    // Aguarda `<success>` (sessão autenticada) ou `<iq xmlns="md"><pair-device>` (novo pareamento)
  }

  /**
   * Cancela o temporizador de reconexão pendente.
   *
   * @internal
   */
  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
  }

  /**
   * Cancela o temporizador de detecção de sessão estável.
   *
   * @internal
   */
  private clearStableSessionTimer(): void {
    if (this.stableSessionTimer) {
      clearTimeout(this.stableSessionTimer)
      this.stableSessionTimer = null
    }
  }

  /**
   * Cancela todos os temporizadores de reconexão e sessão estável.
   *
   * @internal
   */
  private clearReconnectTimers(): void {
    this.clearReconnectTimer()
    this.clearStableSessionTimer()
  }

  /**
   * Inicia o temporizador de sessão estável ao abrir a conexão: somente após permanecer conectado
   * por `stableSessionMs` o contador de tentativas (`reconnectAttempts`) é zerado.
   *
   * @internal
   */
  private startStableSessionTimer(): void {
    this.clearStableSessionTimer()
    if (!this.config.autoReconnect) {
      return
    }
    const stableSessionMs = this.config.reconnect?.stableSessionMs ?? 30_000
    if (stableSessionMs <= 0) {
      this.reconnectAttempts = 0
      return
    }
    this.stableSessionTimer = setTimeout(() => {
      this.stableSessionTimer = null
      this.reconnectAttempts = 0
    }, stableSessionMs)
    this.stableSessionTimer.unref?.()
  }

  private clearPassiveIqRetryTimer(): void {
    if (this.passiveIqRetryTimer) {
      clearTimeout(this.passiveIqRetryTimer)
      this.passiveIqRetryTimer = null
    }
  }

  private sendAvailablePresenceOnConnect(): void {
    if (this.config.markOnlineOnConnect === false) {
      return
    }
    try {
      const presenceNode = BinaryProtocol.createNode('presence', { type: 'available' })
      const result = this.socket.sendNode(presenceNode)
      if (result && typeof (result as Promise<void>).catch === 'function') {
        void (result as Promise<void>).catch((err) => {
          const msg = err instanceof Error ? err.message : String(err)
          this.emit('debug', `[presence] Failed to send available presence on connect: ${msg}`)
        })
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      this.emit('debug', `[presence] Failed to send available presence on connect: ${msg}`)
    }
  }

  /**
   * Emite `{ connection: 'open', ... }` após garantir que o transporte esteja pronto quando em conexão ativa
   * e inicia o timer de sessão estável.
   *
   * @internal
   */
  private emitConnectionOpen(update: ConnectionUpdate): void {
    this.sendAvailablePresenceOnConnect()
    this.emit('connection.update', update)
    this.startStableSessionTimer()
    if (this.auth?.creds.registered) {
      this.resetHistorySyncCycle()
      this.scheduleHistorySyncIdleTimer()
    }
  }

  private resetHistorySyncCycle(): void {
    this.clearHistorySyncTimer()
    this.pendingHistorySyncCount = 0
    this.historySyncState = {
      chunksProcessed: 0,
      totalChats: 0,
      totalContacts: 0,
      totalMessages: 0,
      lastSyncType: undefined,
      sawFull: false,
      completed: false,
    }
  }

  private clearHistorySyncTimer(): void {
    if (this.historySyncIdleTimer) {
      clearTimeout(this.historySyncIdleTimer)
      this.historySyncIdleTimer = null
    }
  }

  private scheduleHistorySyncIdleTimer(): void {
    if (this.historySyncState.completed) {
      return
    }
    this.clearHistorySyncTimer()
    const timeoutMs = this.config.historySyncIdleTimeoutMs ?? 15_000
    if (timeoutMs <= 0) {
      return
    }
    this.historySyncIdleTimer = setTimeout(() => {
      this.historySyncIdleTimer = null
      if (this.historySyncState.completed) {
        return
      }
      if (this.pendingHistorySyncCount > 0) {
        this.scheduleHistorySyncIdleTimer()
        return
      }
      if (this.historySyncState.chunksProcessed > 0) {
        this.completeHistorySync(
          this.historySyncState.sawFull ? 'idle_timeout' : 'idle_timeout_without_full'
        )
      }
    }, timeoutMs)
    this.historySyncIdleTimer.unref?.()
  }

  private completeHistorySync(reason: MessagingHistoryCompleteEvent['reason']): void {
    if (this.historySyncState.completed) {
      return
    }
    this.historySyncState.completed = true
    this.clearHistorySyncTimer()
    this.emit('messaging-history.complete', {
      reason,
      chunksProcessed: this.historySyncState.chunksProcessed,
      totalChats: this.historySyncState.totalChats,
      totalContacts: this.historySyncState.totalContacts,
      totalMessages: this.historySyncState.totalMessages,
      ...(this.historySyncState.lastSyncType !== undefined
        ? { lastSyncType: this.historySyncState.lastSyncType }
        : {}),
    })
  }

  /**
   * Agenda reconexão automática com backoff exponencial + jitter caso `autoReconnect` esteja ativo
   * e o motivo da queda não seja manual ou terminal.
   *
   * @internal
   */
  private scheduleReconnectIfNeeded(error?: unknown): void {
    if (this.config.autoReconnect !== true) {
      return
    }
    if (this.isManualDisconnect || this.isLoggingOut || !this.auth) {
      return
    }
    if (this.reconnectTimer) {
      return
    }

    const statusCode = getDisconnectStatusCode(error)
    if (statusCode !== undefined && TERMINAL_DISCONNECT_CODES.has(statusCode)) {
      return
    }

    const maxRetries = this.config.reconnect?.maxRetries
    if (maxRetries !== undefined && this.reconnectAttempts >= maxRetries) {
      return
    }

    const baseDelayMs = this.config.reconnect?.baseDelayMs ?? 1_000
    const maxDelayMs = this.config.reconnect?.maxDelayMs ?? 30_000
    const connectionReplacedDelayMs = this.config.reconnect?.connectionReplacedDelayMs ?? 15_000

    const isReplaced = statusCode === DisconnectReason.connectionReplaced
    const effectiveBase = isReplaced ? connectionReplacedDelayMs : baseDelayMs
    const effectiveMax = isReplaced ? Math.max(maxDelayMs, connectionReplacedDelayMs) : maxDelayMs

    const expDelay = Math.min(effectiveMax, effectiveBase * Math.pow(2, this.reconnectAttempts))
    const jitterFactor = 0.85 + Math.random() * 0.3
    const delayMs = Math.max(0, Math.round(expDelay * jitterFactor))

    this.reconnectAttempts += 1

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      if (this.isManualDisconnect || this.isLoggingOut) {
        return
      }
      void this.connect().catch((err) => {
        this.emit('error', err instanceof Error ? err : new Error(String(err)))
      })
    }, delayMs)
    this.reconnectTimer.unref?.()
  }

  /**
   * Cancela o temporizador de rotação de QR Codes pendentes.
   *
   * @internal
   */
  private clearQrTimer(): void {
    if (this.qrTimer) {
      clearTimeout(this.qrTimer)
      this.qrTimer = null
    }
  }

  /**
   * Emite o QR Code formatado no padrão oficial do WhatsApp Web e agenda a rotação
   * para os demais tokens `<ref>` fornecidos pelo servidor.
   *
   * @param refs - Lista de tokens `ref` enviados na stanza `pair-device`.
   * @internal
   */
  private scheduleQrRefs(refs: string[]): void {
    if (!this.auth || refs.length === 0) return

    this.clearQrTimer()
    const remaining = [...refs]
    const auth = this.auth

    const emitNextQr = (isFirst: boolean) => {
      const ref = remaining.shift()
      if (!ref || auth.creds.registered) {
        this.clearQrTimer()
        return
      }

      const pubKey = Buffer.from(auth.creds.signedIdentityKey.public).toString('base64')
      const noisePub = Buffer.from(auth.creds.noiseKey.public).toString('base64')

      // Formato padrão do QR Code do WhatsApp Web: ref,noisePublicKey,identityPublicKey,advSecretKey
      const qrString = `${ref},${noisePub},${pubKey},${auth.creds.advSecretKey}`
      this.emit('connection.update', { qr: qrString })

      if (this.config.printQRInTerminal) {
        import('qrcode-terminal')
          .then((qrcode) => {
            const qrGen =
              (
                qrcode as unknown as {
                  default?: { generate: (text: string, opts?: { small: boolean }) => void }
                  generate: (text: string, opts?: { small: boolean }) => void
                }
              ).default || qrcode
            qrGen.generate(qrString, { small: true })
          })
          .catch(() => {
            console.log('📌 QR Code gerado:', qrString)
            console.log(
              '💡 Dica: instale `qrcode-terminal` (npm install qrcode-terminal) para renderizar o QR Code graficamente no terminal.'
            )
          })
      }

      if (remaining.length > 0) {
        this.qrTimer = setTimeout(() => emitNextQr(false), isFirst ? 60000 : 20000)
        this.qrTimer.unref?.()
      }
    }

    emitNextQr(true)
  }

  /**
   * Solicita pareamento por número de telefone gerando um código de 8 dígitos (estilo WhatsApp Web Multi-Device).
   *
   * Envia a stanza `link_code_companion_reg` (estágio `companion_hello`) com a chave efêmera de pareamento
   * cifrada via PBKDF2-HMAC-SHA256 (131.072 iterações) + AES-256-CTR, persiste `creds.pairingCode` e `creds.me`
   * e emite `'creds.update'`.
   *
   * @param phoneNumber - Número de telefone em formato internacional E.164 (ex: `'5511999999999'` ou `'+55 (11) 99999-9999'`).
   * @param customPairingCode - Código customizado opcional com exatamente 8 caracteres alfanuméricos.
   * @returns O código de pareamento de 8 caracteres para o usuário digitar no WhatsApp do celular.
   * @throws {Error} Se `auth` não tiver sido configurado, se o número de telefone for inválido ou se `customPairingCode` não tiver 8 caracteres.
   * @example
   * ```ts
   * const code = await sock.requestPairingCode('5511999999999')
   * console.log('Código de pareamento:', code) // ex: "ABCD1234"
   * ```
   */
  async requestPairingCode(phoneNumber: string, customPairingCode?: string): Promise<string> {
    if (!this.auth) {
      throw new Error('AuthenticationState must be provided before calling requestPairingCode()')
    }

    const sanitizedPhone = phoneNumber.replace(/\D/g, '')
    if (sanitizedPhone.length < 7 || sanitizedPhone.length > 15) {
      throw new Error(
        'Invalid phone number: provide digits in E.164 international format without symbols (e.g. "5511999999999")'
      )
    }

    if (customPairingCode !== undefined) {
      const normalizedCustom = customPairingCode.trim().toUpperCase()
      if (normalizedCustom.length !== 8) {
        throw new Error('Custom pairing code must be exactly 8 characters')
      }
      customPairingCode = normalizedCustom
    }

    const pairingCode = customPairingCode ?? bytesToCrockford(new Uint8Array(randomBytes(5)))
    const jid = `${sanitizedPhone}@s.whatsapp.net`
    const browser = this.config.browser ?? DEFAULT_WA_BROWSER
    const platformId = getCompanionPlatformId(browser[1])

    await this.updateCreds({
      pairingCode,
      me: {
        id: jid,
        name: '~',
      },
    })

    const wrappedEphemeralKey = await CryptoEngine.wrapPairingEphemeralKey(
      pairingCode,
      this.auth.creds.pairingEphemeralKeyPair.public
    )

    const pairNode = BinaryProtocol.createNode(
      'iq',
      {
        to: 's.whatsapp.net',
        type: 'set',
        id: `pair-code-${Date.now()}`,
        xmlns: 'md',
      },
      [
        BinaryProtocol.createNode(
          'link_code_companion_reg',
          {
            jid,
            stage: 'companion_hello',
            should_show_push_notification: 'true',
          },
          [
            BinaryProtocol.createNode(
              'link_code_pairing_wrapped_companion_ephemeral_pub',
              {},
              wrappedEphemeralKey
            ),
            BinaryProtocol.createNode(
              'companion_server_auth_key_pub',
              {},
              this.auth.creds.noiseKey.public
            ),
            BinaryProtocol.createNode('companion_platform_id', {}, platformId),
            BinaryProtocol.createNode(
              'companion_platform_display',
              {},
              `${browser[1]} (${browser[0]})`
            ),
            BinaryProtocol.createNode('link_code_pairing_nonce', {}, '0'),
          ]
        ),
      ]
    )

    this.socket.sendNode(pairNode)

    return pairingCode
  }

  /**
   * Processa stanzas binárias recebidas do servidor do WhatsApp Web (como QR code, mensagens, stanzas iq).
   *
   * @param node - Estrutura BinaryNode recebida decodificada do WABinary.
   * @internal
   */
  private handleIncomingNode(node: BinaryNode): void {
    this.emit('raw.node', node)

    // Trata encerramento limpo do stream pelo servidor (<xmlstreamend />)
    if (node.tag === 'xmlstreamend') {
      this.socket.disconnect(new DisconnectError(DisconnectReason.connectionClosed))
      return
    }

    // Trata confirmação de login autenticado (<success lid="..." />) -> ativa sessão e emite connection: 'open'
    if (node.tag === 'success') {
      this.socket.markSessionAuthenticated()
      void this.handleSuccess(node)
      return
    }

    // Trata stanzas de informação/sincronização inicial (<ib><offline_preview .../></ib>)
    if (node.tag === 'ib') {
      if (BinaryProtocol.getChildNode(node, 'offline_preview')) {
        try {
          this.socket.sendNode(
            BinaryProtocol.createNode('ib', {}, [
              BinaryProtocol.createNode('offline_batch', { count: '100' }),
            ])
          )
        } catch {
          // Ignora quando disparado em testes unitários sem socket ativo
        }
      }
      return
    }

    // Responde pings enviados pelo servidor (<iq type="get" xmlns="urn:xmpp:ping" /> ou <ping/>)
    if (
      node.tag === 'iq' &&
      node.attrs.type === 'get' &&
      node.attrs.id !== undefined &&
      (node.attrs.xmlns === 'urn:xmpp:ping' || Boolean(BinaryProtocol.getChildNode(node, 'ping')))
    ) {
      try {
        this.socket.sendNode(
          BinaryProtocol.createNode('iq', {
            to: 's.whatsapp.net',
            type: 'result',
            id: String(node.attrs.id),
          })
        )
      } catch {
        // Ignora quando disparado em testes unitários sem socket ativo
      }
      return
    }

    // Trata rejeição de autenticação (<failure reason="405|401|..."/>) e erros de stream (<stream:error code="515|408|..."/>)
    if (node.tag === 'failure' || node.tag === 'stream:error') {
      const rawCode = node.attrs.reason ?? node.attrs.code
      let statusCode = rawCode !== undefined ? Number(rawCode) : Number.NaN
      let reasonLabel: string | undefined

      if (Array.isArray(node.content) && node.content.length > 0) {
        const firstChild = node.content[0]
        if (firstChild) {
          reasonLabel = firstChild.attrs.type
            ? `${firstChild.tag}:${firstChild.attrs.type}`
            : firstChild.tag
          if (Number.isNaN(statusCode) && firstChild.tag === 'conflict') {
            statusCode = DisconnectReason.connectionReplaced
          }
        }
      }

      if (Number.isNaN(statusCode) || statusCode <= 0) {
        statusCode = DisconnectReason.connectionClosed
      }

      this.socket.disconnect(new DisconnectError(statusCode, undefined, reasonLabel))
      return
    }

    // Trata stanza de pareamento (QR Code): o servidor WhatsApp envia `<iq type="set" xmlns="md"><pair-device><ref>...</ref></pair-device></iq>`
    if (node.tag === 'iq' && (node.attrs.type === 'set' || node.attrs.type === 'result')) {
      const pairDevice = BinaryProtocol.getChildNode(node, 'pair-device')
      if (pairDevice && this.auth) {
        if (node.attrs.type === 'set' && node.attrs.id !== undefined) {
          try {
            this.socket.sendNode(
              BinaryProtocol.createNode('iq', {
                to: 's.whatsapp.net',
                type: 'result',
                id: String(node.attrs.id),
              })
            )
          } catch {
            // Ignora quando disparado em testes unitários sem socket ativo
          }
        }

        const refs = BinaryProtocol.getChildrenNodes(pairDevice, 'ref')
          .map((refNode) => {
            if (typeof refNode.content === 'string') return refNode.content
            if (refNode.content instanceof Uint8Array) {
              return new TextDecoder().decode(refNode.content)
            }
            return ''
          })
          .filter((ref) => ref.length > 0)

        if (refs.length > 0) {
          this.scheduleQrRefs(refs)
        }
      }
    }

    // Trata sucesso de pareamento (tanto `<iq xmlns="md"><pair-success>...</pair-success></iq>` quanto `<iq xmlns="pair-success">`)
    if (node.tag === 'iq') {
      const pairSuccessNode =
        BinaryProtocol.getChildNode(node, 'pair-success') ??
        (node.attrs.xmlns === 'pair-success' ? node : undefined)

      if (pairSuccessNode) {
        void this.handlePairSuccess(node, pairSuccessNode)
      }
    }

    // Trata presença online/offline e indicadores de digitação/gravação (`presence.update`)
    if (node.tag === 'presence' || node.tag === 'chatstate') {
      const presenceUpdate = parsePresenceNode(node)
      if (presenceUpdate && !this.config.shouldIgnoreJid?.(presenceUpdate.id)) {
        this.emit('presence.update', presenceUpdate)
      }
      return
    }

    // Trata recibos de entrega, leitura, reprodução e retry (`messages.update`)
    if (node.tag === 'receipt') {
      this.sendMessageAck(node)
      const updates = parseReceiptNode(node, this.auth?.creds.me?.id)
      const filtered = this.config.shouldIgnoreJid
        ? updates.filter((u) => !this.config.shouldIgnoreJid!(u.key.remoteJid))
        : updates
      if (filtered.length > 0) {
        this.emit('messages.update', filtered)
      }
      if (node.attrs.type === 'retry') {
        void this.handleIncomingRetryReceipt(node).catch((err) => {
          this.emit('error', err instanceof Error ? err : new Error(String(err)))
        })
      }
      return
    }

    // Trata notificações de grupos, contatos, foto de perfil, criptografia e conversas
    if (node.tag === 'notification') {
      this.sendMessageAck(node)
      void this.handleIncomingNotification(node)
      return
    }

    // Confirma recebimento de stanzas de chamada e status top-level para evitar desconexão por ack timeout
    if (node.tag === 'call' || node.tag === 'status') {
      this.sendMessageAck(node)
      return
    }

    // Trata mensagens recebidas (envia <ack> imediato exceto para category="peer", que adia <ack> até conclusão)
    if (node.tag === 'message') {
      if (node.attrs.category !== 'peer') {
        this.sendMessageAck(node)
      }
      this.incomingMessageChain = this.incomingMessageChain
        .then(() => this.handleIncomingMessage(node))
        .catch(() => {
          // Erros de processamento já são capturados e emitidos por handleIncomingMessage
        })
    }
  }

  /**
   * Envia uma stanza `<ack>` ao servidor do WhatsApp confirmando o recebimento de uma stanza
   * (`<message>`, `<notification>`, `<receipt>`, `<call>` ou `<status>`), impedindo que o servidor
   * reentregue a mesma stanza (o que causaria reuso de PreKeys consumidas ou iteração antiga de SenderKeys).
   *
   * @param node - Stanza recebida a confirmar.
   * @param errorCode - Código de erro opcional (ex.: NACK) caso aplicável.
   */
  public sendMessageAck(node: BinaryNode, errorCode?: number): void {
    const ackNode = buildAckNode(node, {
      errorCode,
      meId: this.auth?.creds.me?.id,
    })
    if (!ackNode) {
      return
    }
    try {
      this.socket.sendNode(ackNode)
    } catch {
      // Ignora quando disparado sem socket/handshake ativo (ex.: testes unitários)
    }
  }

  /**
   * Envia o recibo de entrega (`<receipt>`) correspondente a uma `<message>` decifrada com sucesso.
   *
   * @internal
   */
  private sendDeliveryReceipt(node: BinaryNode, fromMe: boolean): void {
    const receiptNode = buildDeliveryReceiptNode(node, { fromMe })
    if (!receiptNode) {
      return
    }
    try {
      this.socket.sendNode(receiptNode)
    } catch {
      // Ignora quando disparado sem socket/handshake ativo (ex.: testes unitários)
    }
  }

  /**
   * Gera e persiste 1 nova one-time PreKey (`keyId = creds.nextPreKeyId`), avançando
   * `creds.nextPreKeyId` via `updateCreds()` de forma serializada com `uploadPreKeys()`.
   *
   * @internal
   */
  private allocateSinglePreKey(): Promise<{ keyId: number; pair: KeyPair }> {
    const execute = async (): Promise<{ keyId: number; pair: KeyPair }> => {
      const auth = this.auth
      if (!auth) {
        throw new Error('AuthenticationState must be provided before allocating a PreKey')
      }

      const keyId = Math.max(1, auth.creds.nextPreKeyId || 1)
      const pair = CryptoEngine.generateKeyPair()

      await auth.keys.set({
        'pre-key': {
          [String(keyId)]: pair,
        },
      })

      await this.updateCreds({
        nextPreKeyId: keyId + 1,
      })

      return { keyId, pair }
    }

    const resultPromise = this.preKeyUploadChain.then(execute, execute)
    this.preKeyUploadChain = resultPromise.then(
      () => undefined,
      () => undefined
    )
    return resultPromise
  }

  /**
   * Envia uma stanza `<receipt type="retry">` solicitando ao remetente o reenvio de uma mensagem
   * que falhou na decriptação Signal (`MessageStubType.CIPHERTEXT`), respeitando:
   * - Ignora erros de duplicata (`Message key used already or never filled`, `Received SenderKeyMessage with old iteration`).
   * - Controla tentativas por `msgId` com TTL de 5 min e limite `maxMsgRetryCount` (padrão: 5).
   * - Anexa `<keys>` (gerando e persistindo 1 nova one-time PreKey antes do envio) quando
   *   `retryCount >= 2` ou em erros de sessão/chave (`Invalid PreKey ID`, `Missing SignedPreKey`, `Bad MAC`, `No matching sessions`).
   *
   * @internal
   */
  private async sendRetryRequest(node: BinaryNode, errors: string[]): Promise<void> {
    const auth = this.auth
    if (!auth) {
      return
    }

    const rawId = node.attrs.id
    const msgId =
      typeof rawId === 'string' && rawId.length > 0
        ? rawId
        : typeof rawId === 'number' && Number.isFinite(rawId)
          ? String(rawId)
          : undefined
    const from = typeof node.attrs.from === 'string' && node.attrs.from.length > 0 ? node.attrs.from : undefined
    if (!msgId || !from || from.endsWith('@newsletter')) {
      return
    }

    // 1. Ignora retry para erros de duplicata (mensagem/iteração já processada anteriormente)
    if (errors.some(isDuplicateDecryptionError)) {
      return
    }

    const now = Date.now()

    // 1.1 Auto-recuperação de sessão corrompida (Bad MAC / Invalid MAC / No matching sessions) com cooldown
    if (errors.some(isSessionCorruptionError)) {
      const senderJid =
        from.endsWith('@g.us') &&
        typeof node.attrs.participant === 'string' &&
        node.attrs.participant.length > 0
          ? node.attrs.participant
          : from
      const cooldownKey = normalizeDeviceJid(senderJid)
      const cooldownUntil = this.sessionPurgeCooldownMap.get(cooldownKey) ?? 0
      if (now >= cooldownUntil) {
        this.sessionPurgeCooldownMap.set(cooldownKey, now + SESSION_RECOVERY_COOLDOWN_MS)
        await this.purgeSignalSession(senderJid).catch(() => undefined)
      }
    }

    // 1.2 Auto-recuperação de saúde das PreKeys locais/servidor em background (Invalid PreKey ID / Missing SignedPreKey)
    if (errors.some(isPreKeyHealthError) && now >= this.preKeyHealthCooldownUntil) {
      this.preKeyHealthCooldownUntil = now + PREKEY_HEALTH_COOLDOWN_MS
      void this.verifyLocalPreKeyHealth().catch(() => undefined)
    }

    // 2. Expurga entradas vencidas e verifica o contador de retry com TTL de 5 min
    for (const [id, entry] of this.msgRetryCounterMap) {
      if (entry.expiresAt <= now) {
        this.msgRetryCounterMap.delete(id)
      }
    }

    const maxRetries = Math.max(0, this.config.maxMsgRetryCount ?? DEFAULT_MAX_MSG_RETRY_COUNT)
    const existingEntry = this.msgRetryCounterMap.get(msgId)
    const currentCount = existingEntry && existingEntry.expiresAt > now ? existingEntry.count : 0
    const retryCount = currentCount + 1

    if (retryCount > maxRetries) {
      return
    }

    this.msgRetryCounterMap.set(msgId, {
      count: retryCount,
      expiresAt: now + MSG_RETRY_TTL_MS,
    })

    // 3. Gera nova one-time PreKey e anexa `<keys>` quando necessário para recriar a sessão X3DH
    const shouldIncludeKeys = retryCount >= 2 || errors.some(shouldForceRetryKeysForError)
    let keys: RetryReceiptKeysBundle | undefined

    if (shouldIncludeKeys) {
      const { keyId, pair } = await this.allocateSinglePreKey()
      const creds = auth.creds
      keys = {
        identityKey: creds.signedIdentityKey.public,
        preKey: {
          keyId,
          public: pair.public,
        },
        signedPreKey: {
          keyId: creds.signedPreKey.keyId,
          public: creds.signedPreKey.public,
          signature: creds.signedPreKey.signature,
        },
        ...(creds.account
          ? { deviceIdentity: encodeSignedDeviceIdentity(creds.account, true) }
          : {}),
      }
    }

    const retryNode = buildRetryReceiptNode(node, {
      retryCount,
      registrationId: auth.creds.registrationId,
      ...(keys ? { keys } : {}),
    })
    if (!retryNode) {
      return
    }

    try {
      this.socket.sendNode(retryNode)
    } catch {
      // Ignora quando disparado sem socket/handshake ativo (ex.: testes unitários)
    }
  }

  /**
   * Gera chave de deduplicação para stanzas `<message>` já decifradas com sucesso nesta sessão.
   *
   * @internal
   */
  private getMessageDedupKey(node: BinaryNode): string | null {
    const id = typeof node.attrs.id === 'string' && node.attrs.id.length > 0 ? node.attrs.id : null
    const from =
      typeof node.attrs.from === 'string' && node.attrs.from.length > 0 ? node.attrs.from : null
    if (!id || !from) {
      return null
    }
    const participant =
      typeof node.attrs.participant === 'string' && node.attrs.participant.length > 0
        ? node.attrs.participant
        : ''
    return `${from}|${participant}|${id}`
  }

  /**
   * Registra uma mensagem decifrada com sucesso no cache FIFO limitado para evitar
   * reprocessamento destrutivo de PreKeys/SenderKeys em caso de reentrega duplicada pelo servidor.
   *
   * @internal
   */
  private rememberProcessedMessage(key: string, fromMe: boolean, ignored: boolean): void {
    const MAX_PROCESSED_MESSAGE_IDS = 1000
    if (this.processedMessageIds.size >= MAX_PROCESSED_MESSAGE_IDS) {
      const oldestKey = this.processedMessageIds.keys().next().value
      if (oldestKey !== undefined) {
        this.processedMessageIds.delete(oldestKey)
      }
    }
    this.processedMessageIds.set(key, { fromMe, ignored })
  }

  /**
   * Processa uma stanza `<receipt type="retry">` recebida de um destinatário, recuperando a
   * mensagem original via `config.getMessage`, renovando a sessão Signal quando `<keys>` está
   * presente e reenviando a mensagem cifrada para o dispositivo solicitante.
   *
   * @internal
   */
  private async handleIncomingRetryReceipt(node: BinaryNode): Promise<void> {
    if (!this.signal) {
      return
    }

    const rawId = node.attrs.id
    const msgId =
      typeof rawId === 'string' && rawId.length > 0
        ? rawId
        : typeof rawId === 'number' && Number.isFinite(rawId)
          ? String(rawId)
          : undefined
    const from =
      typeof node.attrs.from === 'string' && node.attrs.from.length > 0 ? node.attrs.from : undefined
    const participant =
      typeof node.attrs.participant === 'string' && node.attrs.participant.length > 0
        ? node.attrs.participant
        : undefined
    const recipient =
      typeof node.attrs.recipient === 'string' && node.attrs.recipient.length > 0
        ? node.attrs.recipient
        : undefined

    if (!msgId || !from || from.endsWith('@newsletter')) {
      return
    }
    if (this.config.shouldIgnoreJid?.(from)) {
      return
    }

    const retryNode = BinaryProtocol.getChildNode(node, 'retry')
    const rawRetryCount = Number(retryNode?.attrs.count ?? 1)
    const retryCount = Number.isFinite(rawRetryCount) && rawRetryCount > 0 ? rawRetryCount : 1
    const maxRetries = Math.max(0, this.config.maxMsgRetryCount ?? DEFAULT_MAX_MSG_RETRY_COUNT)
    if (retryCount > maxRetries) {
      return
    }

    if (!this.config.getMessage) {
      return
    }

    const isGroup = from.endsWith('@g.us')
    const meId = this.auth?.creds.me?.id
    const meLid = this.auth?.creds.me?.lid
    const normalizedMe = meId ? normalizeUserJid(meId) : ''
    const normalizedMeLid = meLid ? (this.normalizeLidUserJid(meLid) ?? normalizeUserJid(meLid)) : ''
    const fromUser = normalizeUserJid(from)
    const isOwnUser = Boolean(
      (normalizedMe && fromUser === normalizedMe) || (normalizedMeLid && fromUser === normalizedMeLid)
    )
    const remoteJid = !isGroup && isOwnUser && recipient ? recipient : from

    const key: WAMessageKey = {
      remoteJid,
      id: msgId,
      fromMe: true,
      ...(participant ? { participant } : {}),
    }

    const originalMessage = await this.config.getMessage(key)
    if (!originalMessage) {
      return
    }

    const keysNode = BinaryProtocol.getChildNode(node, 'keys')
    const regNode =
      BinaryProtocol.getChildNode(node, 'registration') ??
      (keysNode ? BinaryProtocol.getChildNode(keysNode, 'registration') : undefined)
    const retryBundle = keysNode
      ? (this.parsePreKeyBundleNodes(keysNode, regNode) ?? undefined)
      : undefined

    const targetDeviceJid = isGroup
      ? normalizeDeviceJid(participant || from)
      : normalizeDeviceJid(from)

    // Se `<keys>` estiver presente, remove a sessão antiga (e seu equivalente PN/LID)
    // para forçar novo handshake X3DH (`pkmsg`) com as chaves recebidas.
    if (keysNode) {
      await this.purgeSignalSession(targetDeviceJid)
    }

    const { stanzaType, mediaTypeAttr } = this.inferMessageStanzaAttrs(originalMessage)
    const preloadedBundles = retryBundle ? { [targetDeviceJid]: retryBundle } : {}
    const messageChildren: BinaryNode[] = []
    let shouldIncludeDeviceIdentity = false
    const messageTimestamp = Math.floor(Date.now() / 1000)

    if (isGroup) {
      const senderJid = this.getOwnGroupSenderJid()
      const { distributionBytes } = await this.getOrCreateGroupSenderKey(from, senderJid)

      const skdmPayload = padRandomMax16(
        encodeWAMessage({
          senderKeyDistributionMessage: {
            groupId: from,
            axolotlSenderKeyDistributionMessage: distributionBytes,
          },
        })
      )

      const { toNodes, hasPkmsg } = await this.encryptForDevices(
        [{ jid: targetDeviceJid, payload: skdmPayload }],
        preloadedBundles
      )

      if (hasPkmsg) {
        shouldIncludeDeviceIdentity = true
      }
      if (toNodes.length > 0) {
        messageChildren.push(BinaryProtocol.createNode('participants', {}, toNodes))
      }

      const paddedPlaintext = padRandomMax16(encodeWAMessage(originalMessage))
      const skmsgCiphertext = await this.signal.encryptSenderKeyMessage(
        from,
        senderJid,
        paddedPlaintext
      )

      messageChildren.push(
        BinaryProtocol.createNode(
          'enc',
          {
            v: '2',
            type: 'skmsg',
            ...(mediaTypeAttr ? { mediatype: mediaTypeAttr } : {}),
          },
          skmsgCiphertext
        )
      )

      if (shouldIncludeDeviceIdentity && this.auth?.creds.account) {
        const encodedIdentity = encodeSignedDeviceIdentity(this.auth.creds.account, true)
        if (encodedIdentity.length > 0) {
          messageChildren.push(BinaryProtocol.createNode('device-identity', {}, encodedIdentity))
        }
      }

      this.socket.sendNode(
        BinaryProtocol.createNode(
          'message',
          {
            id: msgId,
            to: from,
            type: stanzaType,
            t: String(messageTimestamp),
          },
          messageChildren
        )
      )
      return
    }

    const isSelfOtherDevice = Boolean(isOwnUser && recipient)
    const payloadProto: WAMessageContent = isSelfOtherDevice
      ? {
          deviceSentMessage: {
            destinationJid: recipient,
            message: originalMessage,
          },
        }
      : originalMessage

    const paddedPlaintext = padRandomMax16(encodeWAMessage(payloadProto))
    const { toNodes, hasPkmsg } = await this.encryptForDevices(
      [{ jid: targetDeviceJid, payload: paddedPlaintext, mediatype: mediaTypeAttr }],
      preloadedBundles
    )
    if (toNodes.length === 0) {
      return
    }

    messageChildren.push(BinaryProtocol.createNode('participants', {}, toNodes))
    if (hasPkmsg && this.auth?.creds.account) {
      const encodedIdentity = encodeSignedDeviceIdentity(this.auth.creds.account, true)
      if (encodedIdentity.length > 0) {
        messageChildren.push(BinaryProtocol.createNode('device-identity', {}, encodedIdentity))
      }
    }

    this.socket.sendNode(
      BinaryProtocol.createNode(
        'message',
        {
          id: msgId,
          to: remoteJid,
          type: stanzaType,
          t: String(messageTimestamp),
        },
        messageChildren
      )
    )
  }

  /**
   * Infere `type` e `mediatype` da stanza `<message>` a partir de um `WAMessageContent`.
   *
   * @internal
   */
  private inferMessageStanzaAttrs(content: WAMessageContent): {
    stanzaType: 'text' | 'media' | 'reaction'
    mediaTypeAttr?: string
  } {
    if (content.reactionMessage) return { stanzaType: 'reaction' }
    if (content.imageMessage) return { stanzaType: 'media', mediaTypeAttr: 'image' }
    if (content.videoMessage) {
      return {
        stanzaType: 'media',
        mediaTypeAttr: content.videoMessage.gifPlayback ? 'gif' : 'video',
      }
    }
    if (content.ptvMessage) return { stanzaType: 'media', mediaTypeAttr: 'video' }
    if (content.audioMessage) {
      return {
        stanzaType: 'media',
        mediaTypeAttr: content.audioMessage.ptt ? 'ptt' : 'audio',
      }
    }
    if (content.stickerMessage || content.audioStickerMessage) {
      return { stanzaType: 'media', mediaTypeAttr: 'sticker' }
    }
    if (content.documentMessage) return { stanzaType: 'media', mediaTypeAttr: 'document' }
    return { stanzaType: 'text' }
  }

  /**
   * Recupera ou cria a SenderKey de grupo e retorna a `SenderKeyDistributionMessage` serializada.
   *
   * @internal
   */
  private async getOrCreateGroupSenderKey(
    groupId: string,
    senderJid: string
  ): Promise<{ distributionBytes: Uint8Array; isNew: boolean }> {
    const existing = await this.signal!.getGroupSenderKey(groupId, senderJid)
    if (!existing) {
      const created = await this.signal!.createSenderKeyDistribution(groupId, senderJid)
      return { distributionBytes: created.distributionMessage, isNew: true }
    }

    return {
      distributionBytes: encodeSenderKeyDistributionMessage({
        id: existing.keyId,
        iteration: existing.iteration,
        chainKey: existing.chainKey,
        signingKey: existing.signingPublicKey,
      }),
      isNew: false,
    }
  }

  /**
   * Processa stanzas `<notification>` emitindo eventos de grupos, contatos, conversas e exclusões.
   *
   * @internal
   */
  private async handleIncomingNotification(node: BinaryNode): Promise<void> {
    try {
      const notifType = String(node.attrs.type ?? '')

      if (notifType === 'encrypt') {
        if (!this.auth) {
          return
        }
        const countNode = BinaryProtocol.getChildNode(node, 'count')
        const rawValue = countNode?.attrs.value
        const count =
          rawValue !== undefined ? Number.parseInt(String(rawValue), 10) : Number.NaN
        if (Number.isFinite(count)) {
          if (count < 10) {
            await this.uploadPreKeys(30)
          }
        } else {
          await this.uploadPreKeysToServerIfRequired()
        }
        return
      }

      if (notifType === 'server_sync') {
        const collectionNodes = Array.isArray(node.content)
          ? node.content.filter((child): child is BinaryNode => child.tag === 'collection')
          : []
        const validPatchNames = new Set<string>(ALL_WA_PATCH_NAMES)
        const requestedCollections = collectionNodes
          .map((col) => String(col.attrs.name ?? ''))
          .filter((name): name is WAPatchName => validPatchNames.has(name))
        const targetCollections: readonly WAPatchName[] =
          requestedCollections.length > 0 ? requestedCollections : ALL_WA_PATCH_NAMES
        try {
          await this.resyncAppState(targetCollections)
        } catch (err) {
          this.emit('error', err instanceof Error ? err : new Error(String(err)))
        }
        return
      }

      if (notifType === 'devices') {
        const candidates = [node.attrs.from, node.attrs.participant, node.attrs.lid].filter(
          (v): v is string => typeof v === 'string' && v.length > 0
        )
        const affectedUsers = new Set<string>()
        for (const raw of candidates) {
          const base = normalizeUserJid(raw)
          affectedUsers.add(base)
          this.userDevicesCache.delete(base)
          if (this.signal) {
            if (base.endsWith('@s.whatsapp.net')) {
              const lid = await this.signal.lidMapping.getLIDForPN(base)
              if (lid) {
                const normalizedLid = normalizeUserJid(lid)
                affectedUsers.add(normalizedLid)
                this.userDevicesCache.delete(normalizedLid)
              }
            } else if (base.endsWith('@lid')) {
              const pn = await this.signal.lidMapping.getPNForLID(base)
              if (pn) {
                const normalizedPn = normalizeUserJid(pn)
                affectedUsers.add(normalizedPn)
                this.userDevicesCache.delete(normalizedPn)
              }
            }
          }
        }
        if (this.auth && affectedUsers.size > 0) {
          const knownGroups = new Set<string>([
            ...this.knownSenderKeyMemoryGroups,
            ...this.groupMetadataCache.keys(),
          ])
          if (knownGroups.size > 0) {
            const groupIds = Array.from(knownGroups)
            const memRecords = await this.auth.keys.get<Record<string, boolean>>(
              'sender-key-memory',
              groupIds
            )
            const updates: Record<string, Record<string, boolean>> = {}
            for (const groupId of groupIds) {
              const existing = memRecords[groupId]
              if (!existing || typeof existing !== 'object') {
                continue
              }
              let changed = false
              const updated: Record<string, boolean> = {}
              for (const [devJid, sent] of Object.entries(existing)) {
                if (affectedUsers.has(normalizeUserJid(devJid))) {
                  changed = true
                } else {
                  updated[devJid] = sent
                }
              }
              if (changed) {
                updates[groupId] = updated
              }
            }
            if (Object.keys(updates).length > 0) {
              await this.auth.keys.set({ 'sender-key-memory': updates })
            }
          }
        }
        return
      }

      if (notifType === 'w:gp2') {
        const parsed = parseGroupNotificationNode(node)

        if (this.signal && parsed.lidMappings.length > 0) {
          const stored = await this.signal.storeLIDPNMappings(parsed.lidMappings)
          for (const mapping of stored) {
            this.emit('lid-mapping.update', mapping)
          }
        }

        if (parsed.groupsUpsert.length > 0) {
          const expiresAt = Date.now() + GROUP_METADATA_CACHE_TTL_MS
          for (const meta of parsed.groupsUpsert) {
            this.groupMetadataCache.set(meta.id, { metadata: meta, expiresAt })
          }
          this.emit('groups.upsert', parsed.groupsUpsert)
        }
        if (parsed.groupsUpdate.length > 0) {
          this.emit('groups.update', parsed.groupsUpdate)
        }
        for (const pEvent of parsed.participantsUpdates) {
          this.groupMetadataCache.delete(pEvent.id)
          if (pEvent.action === 'remove' && this.auth && this.signal) {
            const candidateJids = new Set<string>([this.getOwnGroupSenderJid()])
            const meId = this.auth.creds.me?.id
            const meLid = this.auth.creds.me?.lid
            if (meId) {
              candidateJids.add(meId)
              candidateJids.add(normalizeUserJid(meId))
            }
            if (meLid) {
              candidateJids.add(meLid)
              candidateJids.add(this.normalizeLidUserJid(meLid) ?? normalizeUserJid(meLid))
            }
            const senderKeyUpdates: Record<string, null> = {}
            for (const candidate of candidateJids) {
              const senderAddr = this.signal.jidToSignalAddress(candidate)
              senderKeyUpdates[`${pEvent.id}::${senderAddr}`] = null
            }
            this.knownSenderKeyMemoryGroups.delete(pEvent.id)
            await this.auth.keys.set({
              'sender-key': senderKeyUpdates,
              'sender-key-memory': { [pEvent.id]: null },
            })
          }
          this.emit('group-participants.update', pEvent)
        }
        if (parsed.chatsUpsert.length > 0) {
          this.emit('chats.upsert', parsed.chatsUpsert)
        }
        if (parsed.chatsUpdate.length > 0) {
          this.emit('chats.update', parsed.chatsUpdate)
        }
        return
      }

      const parsed = parseContactAndChatNotificationNode(node)

      if (this.signal && parsed.lidMappings.length > 0) {
        const stored = await this.signal.storeLIDPNMappings(parsed.lidMappings)
        for (const mapping of stored) {
          this.emit('lid-mapping.update', mapping)
        }
      }

      if (parsed.contactsUpsert.length > 0) {
        this.emit('contacts.upsert', parsed.contactsUpsert)
      }
      if (parsed.contactsUpdate.length > 0) {
        this.emit('contacts.update', parsed.contactsUpdate)
      }
      if (parsed.chatsUpsert.length > 0) {
        this.emit('chats.upsert', parsed.chatsUpsert)
      }
      if (parsed.chatsUpdate.length > 0) {
        this.emit('chats.update', parsed.chatsUpdate)
      }
      if (parsed.chatsDelete.length > 0) {
        this.emit('chats.delete', parsed.chatsDelete)
      }
      for (const delEvent of parsed.messagesDelete) {
        this.emit('messages.delete', delEvent)
      }
    } catch (err) {
      this.emit('error', err instanceof Error ? err : new Error(String(err)))
    }
  }

  /**
   * Processa uma notificação `HistorySyncNotification` de forma serializada (em fila FIFO),
   * respeitando `syncFullHistory` e `shouldSyncHistoryMessage`, baixando/descomprimindo o payload
   * Protobuf `HistorySync`, registrando mapeamentos `LID <-> PN` e emitindo `'messaging-history.set'`.
   *
   * A serialização garante que chunks iniciais com `phoneNumberToLidMappings` (ex: `INITIAL_BOOTSTRAP` /
   * `NON_BLOCKING_DATA`) sejam concluídos e persistidos no `LIDMappingStore` antes da emissão de chunks
   * subsequentes (`RECENT` / `FULL`).
   */
  async processHistorySyncNotification(
    notification: WAHistorySyncNotification,
    downloadOptions?: DownloadMediaOptions
  ): Promise<MessagingHistorySetEvent | null> {
    return this.enqueueHistorySyncNotification(notification, downloadOptions)
  }

  private enqueueHistorySyncNotification(
    notification: WAHistorySyncNotification,
    downloadOptions?: DownloadMediaOptions,
    onProcessed?: () => void
  ): Promise<MessagingHistorySetEvent | null> {
    this.pendingHistorySyncCount++
    this.scheduleHistorySyncIdleTimer()

    const execute = async (): Promise<MessagingHistorySetEvent | null> => {
      let emittedEvent: MessagingHistorySetEvent | null = null
      try {
        const shouldSync = this.config.shouldSyncHistoryMessage
          ? this.config.shouldSyncHistoryMessage({
              syncType: notification.syncType,
              chunkOrder: notification.chunkOrder,
              progress: notification.progress,
            })
          : this.config.syncFullHistory === true || notification.syncType !== HistorySyncType.FULL

        if (!shouldSync) {
          onProcessed?.()
          return null
        }

        let rawHistoryBytes: Uint8Array | undefined
        if (
          notification.initialHistBootstrapInlinePayload &&
          notification.initialHistBootstrapInlinePayload.length > 0
        ) {
          rawHistoryBytes = notification.initialHistBootstrapInlinePayload
        } else if (notification.mediaKey && notification.directPath) {
          const effectiveDownloadOptions: DownloadMediaOptions = {
            ...downloadOptions,
            maxRetries: downloadOptions?.maxRetries ?? 3,
            retryDelayMs: downloadOptions?.retryDelayMs ?? 500,
            refreshMediaConn:
              downloadOptions?.refreshMediaConn ??
              (async (forceGet = false) => this.refreshMediaConn(forceGet)),
          }
          const stream = await downloadContentFromMessage(
            {
              mediaKey: notification.mediaKey,
              directPath: notification.directPath,
              fileSha256: notification.fileSha256,
              fileEncSha256: notification.fileEncSha256,
            },
            'md-msg-hist',
            effectiveDownloadOptions
          )
          const chunks: Buffer[] = []
          for await (const chunk of stream) {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
          }
          rawHistoryBytes = new Uint8Array(Buffer.concat(chunks))
        }

        if (!rawHistoryBytes || rawHistoryBytes.length === 0) {
          onProcessed?.()
          return null
        }

        const decodedHistory = decodeHistorySync(rawHistoryBytes)
        const knownLidMappings = await this.resolveHistorySyncLidMappings(decodedHistory)

        const { event, lidMappings } = buildHistorySyncEvent(
          decodedHistory,
          notification,
          knownLidMappings,
          { syncFullHistory: this.config.syncFullHistory === true }
        )

        if (lidMappings.length > 0) {
          if (this.signal) {
            try {
              const stored = await this.signal.storeLIDPNMappings(lidMappings)
              for (const mapping of stored) {
                this.emit('lid-mapping.update', mapping)
              }
            } catch {
              // Não bloqueia a emissão do histórico caso o store de LID falhe
            }
          } else {
            for (const mapping of lidMappings) {
              const baseLid = this.normalizeLidUserJid(mapping.lid)
              const digits = extractPhoneDigitsFromJid(mapping.pn)
              if (baseLid && digits && this.resolvedPhoneCache.get(baseLid) === digits) {
                continue
              }
              this.updateResolvedPhoneCacheFromPair(mapping)
              this.emit('lid-mapping.update', mapping)
            }
          }
        }

        onProcessed?.()
        this.emit('messaging-history.set', event)
        emittedEvent = event
        return event
      } finally {
        this.pendingHistorySyncCount = Math.max(0, this.pendingHistorySyncCount - 1)
        if (emittedEvent) {
          this.historySyncState.chunksProcessed += 1
          this.historySyncState.totalChats += emittedEvent.chats.length
          this.historySyncState.totalContacts += emittedEvent.contacts.length
          this.historySyncState.totalMessages += emittedEvent.messages.length
          if (emittedEvent.syncType !== undefined) {
            this.historySyncState.lastSyncType = emittedEvent.syncType
          }
          if (emittedEvent.syncType === HistorySyncType.FULL) {
            this.historySyncState.sawFull = true
          }

          if (emittedEvent.isLatest === true && this.pendingHistorySyncCount === 0) {
            this.completeHistorySync('completed')
          } else {
            this.scheduleHistorySyncIdleTimer()
          }
        } else if (!this.historySyncState.completed && this.historySyncState.chunksProcessed > 0) {
          this.scheduleHistorySyncIdleTimer()
        }
      }
    }

    const resultPromise = this.historySyncChain.then(execute, execute)
    this.historySyncChain = resultPromise.then(
      () => undefined,
      () => undefined
    )
    return resultPromise
  }

  /**
   * Resolve mapeamentos `LID <-> PN` conhecidos localmente (`creds.me`, `resolvedPhoneCache`,
   * `signal.lidMapping`) e consulta via USync eventuais `@lid`s pendentes que não vieram com
   * `pnJid` nem em `phoneNumberToLidMappings`, com cache/deduplicação e timeout seguro.
   *
   * @internal
   */
  private async resolveHistorySyncLidMappings(
    decodedHistory: WAHistorySync
  ): Promise<LIDPNPair[] | undefined> {
    const isNonUser = (jid: string): boolean =>
      jid.endsWith('@g.us') || jid.endsWith('@broadcast') || jid.endsWith('@newsletter')

    const lidsToLookup = new Set<string>()
    const pnsToLookup = new Set<string>()
    const chunkMappedLids = new Set<string>()

    const markChunkMappedLid = (rawLid?: string, rawPn?: string): void => {
      if (!rawLid || !rawPn) return
      const baseLid = this.normalizeLidUserJid(rawLid)
      if (!baseLid) return
      if (extractPhoneDigitsFromJid(rawPn)) {
        chunkMappedLids.add(baseLid)
      }
    }

    for (const mapping of decodedHistory.phoneNumberToLidMappings) {
      markChunkMappedLid(mapping.lidJid, mapping.pnJid)
    }

    const addJid = (jid?: string): void => {
      if (!jid || isNonUser(jid)) return
      if (jid.endsWith('@lid')) {
        const baseLid = this.normalizeLidUserJid(jid)
        if (baseLid) lidsToLookup.add(baseLid)
      } else if (extractPhoneDigitsFromJid(jid)) {
        pnsToLookup.add(normalizeUserJid(jid))
      }
    }

    for (const conv of decodedHistory.conversations) {
      addJid(conv.id)
      const convIsLid = conv.id.endsWith('@lid')
      const convIsNonUser = isNonUser(conv.id)
      if (conv.lidJid && conv.pnJid) {
        markChunkMappedLid(conv.lidJid, conv.pnJid)
      } else if (convIsLid && conv.pnJid) {
        markChunkMappedLid(conv.id, conv.pnJid)
      } else if (!convIsLid && !convIsNonUser && conv.lidJid) {
        markChunkMappedLid(conv.lidJid, conv.id)
      }

      for (const msg of conv.messages) {
        const rjid = msg.key.remoteJid || conv.id
        addJid(rjid)
        if (rjid && !isNonUser(rjid)) {
          if (msg.key.remoteJidAlt) {
            if (rjid.endsWith('@lid') && !msg.key.remoteJidAlt.endsWith('@lid')) {
              markChunkMappedLid(rjid, msg.key.remoteJidAlt)
            } else if (!rjid.endsWith('@lid') && msg.key.remoteJidAlt.endsWith('@lid')) {
              markChunkMappedLid(msg.key.remoteJidAlt, rjid)
            }
          }
          if (!convIsNonUser) {
            if (!convIsLid && rjid.endsWith('@lid')) {
              markChunkMappedLid(rjid, conv.id)
            } else if (convIsLid && !rjid.endsWith('@lid')) {
              markChunkMappedLid(conv.id, rjid)
            }
          }
        }

        const participant = msg.key.participant
        addJid(participant)
        if (participant && msg.key.participantAlt && !isNonUser(participant)) {
          if (participant.endsWith('@lid') && !msg.key.participantAlt.endsWith('@lid')) {
            markChunkMappedLid(participant, msg.key.participantAlt)
          } else if (!participant.endsWith('@lid') && msg.key.participantAlt.endsWith('@lid')) {
            markChunkMappedLid(msg.key.participantAlt, participant)
          }
        }
      }
    }

    const resolved: LIDPNPair[] = []
    const resolvedLidSet = new Set<string>()

    const recordResolved = (lid: string, pn: string): void => {
      const baseLid = this.normalizeLidUserJid(lid)
      if (!baseLid) return
      resolvedLidSet.add(baseLid)
      resolved.push({ lid: baseLid, pn: normalizeUserJid(pn) })
    }

    const meLidRaw = this.auth?.creds?.me?.lid
    const meId = this.auth?.creds?.me?.id
    const meBaseLid = meLidRaw ? this.normalizeLidUserJid(meLidRaw) : null
    const mePnDigits = meId ? extractPhoneDigitsFromJid(meId) : null

    for (const lid of lidsToLookup) {
      if (meBaseLid && mePnDigits && lid === meBaseLid) {
        recordResolved(lid, `${mePnDigits}@s.whatsapp.net`)
        continue
      }
      const cachedDigits = this.resolvedPhoneCache.get(lid)
      if (cachedDigits) {
        recordResolved(lid, `${cachedDigits}@s.whatsapp.net`)
        continue
      }
      if (this.signal) {
        try {
          const pn = await this.signal.lidMapping.getPNForLID(lid)
          if (pn) {
            recordResolved(lid, pn)
          }
        } catch {
          // Segue para próximos fallbacks
        }
      }
    }

    if (this.signal) {
      for (const pn of pnsToLookup) {
        try {
          const lid = await this.signal.lidMapping.getLIDForPN(pn)
          if (lid) {
            recordResolved(lid, pn)
          }
        } catch {
          // Segue sem bloquear o sync
        }
      }
    }

    const now = Date.now()
    const unresolvedLids: string[] = []
    for (const lid of lidsToLookup) {
      if (chunkMappedLids.has(lid) || resolvedLidSet.has(lid)) {
        continue
      }
      const cachedUntil = this.historySyncLidLookupCache.get(lid)
      if (cachedUntil !== undefined && cachedUntil > now) {
        continue
      }
      unresolvedLids.push(lid)
    }

    if (unresolvedLids.length > 0 && this.isTransportReady()) {
      const usyncTimeoutMs = Math.min(this.config.defaultQueryTimeoutMs ?? 15000, 10000)
      const expiresAt = now + HISTORY_SYNC_LID_USYNC_TTL_MS
      for (const lid of unresolvedLids) {
        this.historySyncLidLookupCache.set(lid, expiresAt)
      }

      const usyncPairs: LIDPNPair[] = []
      for (let i = 0; i < unresolvedLids.length; i += HISTORY_SYNC_LID_USYNC_BATCH_SIZE) {
        const batch = unresolvedLids.slice(i, i + HISTORY_SYNC_LID_USYNC_BATCH_SIZE)
        try {
          const queryNode = createOnWhatsAppQueryNode(batch)
          const response = await this.socket.query(queryNode, usyncTimeoutMs)
          for (const baseLid of batch) {
            const resolvedPnJid = extractPnFromLidUsyncResponse(response, baseLid)
            if (resolvedPnJid && extractPhoneDigitsFromJid(resolvedPnJid)) {
              const normalizedPn = normalizeUserJid(resolvedPnJid)
              recordResolved(baseLid, normalizedPn)
              usyncPairs.push({ lid: baseLid, pn: normalizedPn })
            }
          }
        } catch {
          // Falha ou timeout na consulta USync nunca deve interromper o HistorySync
        }
      }

      if (usyncPairs.length > 0) {
        if (this.signal) {
          try {
            const stored = await this.signal.storeLIDPNMappings(usyncPairs)
            for (const mapping of stored) {
              this.emit('lid-mapping.update', mapping)
            }
          } catch {
            // Não impede o enriquecimento do evento em memória
          }
        } else {
          for (const mapping of usyncPairs) {
            this.updateResolvedPhoneCacheFromPair(mapping)
            this.emit('lid-mapping.update', mapping)
          }
        }
      }
    }

    return resolved.length > 0 ? resolved : undefined
  }

  /**
   * Sincroniza coleções de App State (`w:sync:app:state` / Syncd) de forma serializada,
   * baixando snapshots/patches (incluindo `externalMutations` via CDN `md-app-state`),
   * descriptografando mutações com as `app-state-sync-key` armazenadas e emitindo eventos
   * (`contacts.upsert`, `contacts.update`, `chats.update`, `chats.delete`, `lid-mapping.update`).
   *
   * @param collections - Coleções a sincronizar (padrão: `ALL_WA_PATCH_NAMES`).
   */
  public async resyncAppState(
    collections: readonly WAPatchName[] = ALL_WA_PATCH_NAMES
  ): Promise<void> {
    const execute = async (): Promise<void> => {
      if (!this.auth) {
        throw new Error('Not authenticated: auth state is required for resyncAppState')
      }

      const targetCollections = Array.from(new Set(collections))
      if (targetCollections.length === 0) {
        return
      }

      const versionMap = await this.auth.keys.get<AppStateSyncVersionState>(
        'app-state-sync-version',
        targetCollections
      )
      const currentVersions: Record<string, AppStateSyncVersionState> = { ...versionMap }
      const keyCache = new Map<string, AppStateSyncKeyRecord>()

      const getKey = async (keyIdBase64: string): Promise<AppStateSyncKeyRecord | undefined> => {
        const cached = keyCache.get(keyIdBase64)
        if (cached) return cached
        if (!this.auth) return undefined
        const loaded = await this.auth.keys.get<AppStateSyncKeyRecord>('app-state-sync-key', [
          keyIdBase64,
        ])
        const record = loaded[keyIdBase64]
        if (record) {
          keyCache.set(keyIdBase64, record)
        }
        return record
      }

      const downloadAppStateBlob = async (
        media: Parameters<typeof downloadContentFromMessage>[0]
      ): Promise<Uint8Array> => {
        const stream = await downloadContentFromMessage(media, 'md-app-state', {
          maxRetries: 3,
          retryDelayMs: 500,
          refreshMediaConn: async (forceGet = false) => this.refreshMediaConn(forceGet),
        })
        const chunks: Buffer[] = []
        for await (const chunk of stream) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
        }
        return new Uint8Array(Buffer.concat(chunks))
      }

      let pendingCollections: WAPatchName[] = [...targetCollections]

      while (pendingCollections.length > 0) {
        const queryNode = createAppStateSyncQueryNode(
          pendingCollections.map((name) => {
            const ver = currentVersions[name]?.version ?? 0
            return {
              name,
              version: ver,
              returnSnapshot: ver === 0,
            }
          })
        )

        const response = await this.socket.query(queryNode)
        const parsedCollections = parseAppStateSyncResponse(response)
        if (parsedCollections.length === 0) {
          break
        }

        const nextPending: WAPatchName[] = []
        const versionUpdates: Record<string, AppStateSyncVersionState> = {}
        const allMutations: SyncdMutationResult[] = []

        for (const col of parsedCollections) {
          let latestVersion = col.version

          let snapshotBytes = col.snapshotBytes
          if (!snapshotBytes && col.snapshotExternalBlob) {
            snapshotBytes = await downloadAppStateBlob(col.snapshotExternalBlob)
          }

          if (snapshotBytes && snapshotBytes.length > 0) {
            try {
              const snapshot = decodeSyncdSnapshot(snapshotBytes)
              if (snapshot.version?.version !== undefined && snapshot.version.version > latestVersion) {
                latestVersion = snapshot.version.version
              }
              for (const record of snapshot.records) {
                try {
                  const decrypted = await decryptSyncdMutation({ operation: 'set', record }, getKey)
                  if (decrypted) {
                    allMutations.push(decrypted)
                  }
                } catch {
                  // Ignora registro corrompido, com MAC inválido, chave ausente ou JSON inválido
                }
              }
            } catch {
              // Ignora snapshot Protobuf corrompido sem abortar as demais coleções/patches
            }
          }

          for (const patchBytes of col.patches) {
            try {
              const patch = decodeSyncdPatch(patchBytes)
              if (patch.version?.version !== undefined && patch.version.version > latestVersion) {
                latestVersion = patch.version.version
              }
              const mutations = [...patch.mutations]
              if (patch.externalMutations) {
                try {
                  const extBytes = await downloadAppStateBlob(patch.externalMutations)
                  const extDecoded = decodeSyncdMutations(extBytes)
                  mutations.push(...extDecoded.mutations)
                } catch {
                  // Ignora externalMutations Protobuf corrompidas
                }
              }
              for (const mut of mutations) {
                try {
                  const decrypted = await decryptSyncdMutation(mut, getKey)
                  if (decrypted) {
                    allMutations.push(decrypted)
                  }
                } catch {
                  // Ignora mutação corrompida, com MAC inválido, chave ausente ou JSON inválido
                }
              }
            } catch {
              // Ignora patch Protobuf corrompido sem abortar os demais patches/coleções
            }
          }

          const nextVersionState: AppStateSyncVersionState = { version: latestVersion }
          currentVersions[col.name] = nextVersionState
          versionUpdates[col.name] = nextVersionState

          if (col.hasMorePatches) {
            nextPending.push(col.name)
          }
        }

        if (Object.keys(versionUpdates).length > 0) {
          await this.auth.keys.set({ 'app-state-sync-version': versionUpdates })
        }

        if (allMutations.length > 0) {
          const dispatched = processSyncdMutationsToEvents(allMutations)

          if (dispatched.lidMappings.length > 0) {
            if (this.signal) {
              const stored = await this.signal.storeLIDPNMappings(dispatched.lidMappings)
              for (const mapping of stored) {
                this.emit('lid-mapping.update', mapping)
              }
            } else {
              for (const mapping of dispatched.lidMappings) {
                this.emit('lid-mapping.update', mapping)
              }
            }
          }

          if (dispatched.contactsUpsert.length > 0) {
            this.emit('contacts.upsert', dispatched.contactsUpsert)
          }
          if (dispatched.contactsUpdate.length > 0) {
            this.emit('contacts.update', dispatched.contactsUpdate)
          }
          if (dispatched.chatsUpdate.length > 0) {
            this.emit('chats.update', dispatched.chatsUpdate)
          }
          if (dispatched.chatsDelete.length > 0) {
            this.emit('chats.delete', dispatched.chatsDelete)
          }
          if (dispatched.messagesUpdate.length > 0) {
            this.emit('messages.update', dispatched.messagesUpdate)
          }
          if (dispatched.newMeName && this.auth.creds.me) {
            await this.updateCreds({
              me: {
                ...this.auth.creds.me,
                name: dispatched.newMeName,
              },
            })
          }
        }

        pendingCollections = nextPending
      }
    }

    const resultPromise = this.appStateSyncChain.then(execute, execute)
    this.appStateSyncChain = resultPromise.then(
      () => undefined,
      () => undefined
    )
    return resultPromise
  }

  /**
   * Envia uma modificação de conversa/mensagem via App State Sync (`star`, `mute`, `pin`, `archive`, `markRead`).
   *
   * @param mod - Modificação a aplicar (ex.: `{ mute: Date.now() + 3600_000 }`, `{ pin: true }`, `{ archive: true }`, `{ markRead: true }`, `{ star: ... }`).
   * @param jid - JID da conversa alvo.
   */
  public async chatModify(mod: ChatModification, jid: string): Promise<void> {
    const execute = async (): Promise<void> => {
      if (!this.auth) {
        throw new Error('Not authenticated: auth state is required for chatModify')
      }
      if (!jid) {
        throw new Error('Target jid is required for chatModify')
      }
      if (mod.star !== undefined && (!Array.isArray(mod.star.messages) || mod.star.messages.length === 0)) {
        throw new Error('chatModify requires at least one message in star.messages')
      }
      if (mod.mute !== undefined && mod.mute !== null && (!Number.isFinite(mod.mute) || mod.mute < 0)) {
        throw new Error('chatModify mute must be a non-negative timestamp in ms or null')
      }

      const targetCollections: WAPatchName[] = []
      if (mod.star !== undefined || mod.mute !== undefined) {
        targetCollections.push('regular_high')
      }
      if (mod.pin !== undefined || mod.archive !== undefined || mod.markRead !== undefined) {
        targetCollections.push('regular_low')
      }
      if (targetCollections.length === 0) {
        throw new Error('chatModify requires at least one modification (star, mute, pin, archive, or markRead)')
      }

      const keyIdBase64 = this.auth.creds.myAppStateKeyId
      if (!keyIdBase64) {
        throw new Error('Missing myAppStateKeyId in auth.creds for chatModify')
      }

      const loadedKeys = await this.auth.keys.get<AppStateSyncKeyRecord>('app-state-sync-key', [
        keyIdBase64,
      ])
      const keyRecord = loadedKeys[keyIdBase64]
      if (!keyRecord) {
        throw new Error(`App state sync key not found for keyId=${keyIdBase64}`)
      }

      const versionMap = await this.auth.keys.get<AppStateSyncVersionState>(
        'app-state-sync-version',
        targetCollections
      )

      const keyId = new Uint8Array(Buffer.from(keyIdBase64, 'base64'))
      const result = createChatModifySyncdPatches({
        jid,
        mod,
        keyId,
        keyData: keyRecord.keyData,
        versions: versionMap,
      })

      const queryNode = createAppStateSyncQueryNode(
        result.patches.map((p) => ({
          name: p.name,
          version: p.currentVersion,
          returnSnapshot: false,
          patchBytes: p.built.patchBytes,
        }))
      )

      const response = await this.socket.query(queryNode)
      const parsedCollections = parseAppStateSyncResponse(response)

      const versionUpdates: Record<string, AppStateSyncVersionState> = {}
      for (const p of result.patches) {
        const returnedCol = parsedCollections.find((col) => col.name === p.name)
        const finalVersion =
          returnedCol && returnedCol.version >= p.built.nextVersion
            ? returnedCol.version
            : p.built.nextVersion
        versionUpdates[p.name] = {
          version: finalVersion,
          hash: p.built.nextHash,
        }
      }

      await this.auth.keys.set({
        'app-state-sync-version': versionUpdates,
      })

      if (result.messagesUpdate.length > 0) {
        this.emit('messages.update', result.messagesUpdate)
      }
      if (result.chatUpdate) {
        this.emit('chats.update', [result.chatUpdate])
      }
    }

    const resultPromise = this.appStateSyncChain.then(execute, execute)
    this.appStateSyncChain = resultPromise.then(
      () => undefined,
      () => undefined
    )
    return resultPromise
  }

  /**
   * Marca ou desmarca uma mensagem com estrela (`starAction` em `regular_high`).
   *
   * @param jid - JID da conversa.
   * @param message - Identificação da mensagem (`id`, `fromMe`, `participant`).
   * @param star - `true` para marcar com estrela, `false` para remover a estrela.
   */
  public async starMessage(
    jid: string,
    message: StarMessageItem,
    star: boolean
  ): Promise<void> {
    return this.chatModify({ star: { messages: [message], star } }, jid)
  }

  /**
   * Decripta e decodifica uma stanza `<message>` recebida, despachando eventos derivados de
   * `ProtocolMessage` (`messages.delete`, `messages.update`, `messaging-history.set`) e emitindo
   * `'messages.upsert'` no formato estruturado `{ messages, type: 'notify' | 'append' }`.
   *
   * @param node - Stanza `<message>` recebida via WABinary.
   * @internal
   */
  private async handleIncomingMessage(node: BinaryNode): Promise<void> {
    try {
      const isPeerCategory = node.attrs.category === 'peer'
      const dedupKey = this.getMessageDedupKey(node)
      if (dedupKey) {
        const alreadyProcessed = this.processedMessageIds.get(dedupKey)
        if (alreadyProcessed) {
          if (isPeerCategory) {
            this.sendMessageAck(node)
          }
          if (!alreadyProcessed.ignored) {
            this.sendDeliveryReceipt(node, alreadyProcessed.fromMe)
          }
          return
        }
      }

      const { message, type, lidMappings } = await decodeIncomingMessageNode(node, {
        signal: this.signal,
        creds: this.auth?.creds,
      })

      for (const mapping of lidMappings) {
        this.emit('lid-mapping.update', mapping)
      }

      const isIgnored = Boolean(this.config.shouldIgnoreJid?.(message.key.remoteJid))
      const isDecryptionFailure = message.messageStubType === MessageStubType.CIPHERTEXT
      const unwrapped = !isIgnored ? normalizeMessageContent(message.message) : undefined
      const protocolMsg = unwrapped?.protocolMessage
      const isHistorySyncNotification = Boolean(
        !isDecryptionFailure &&
          !isIgnored &&
          protocolMsg?.type === ProtocolMessageType.HISTORY_SYNC_NOTIFICATION &&
          protocolMsg.historySyncNotification
      )

      if (isPeerCategory && (isIgnored || isDecryptionFailure || !isHistorySyncNotification)) {
        this.sendMessageAck(node)
      }

      if (!isDecryptionFailure) {
        const msgId =
          typeof node.attrs.id === 'string' && node.attrs.id.length > 0
            ? node.attrs.id
            : typeof node.attrs.id === 'number' && Number.isFinite(node.attrs.id)
              ? String(node.attrs.id)
              : undefined
        if (msgId) {
          this.msgRetryCounterMap.delete(msgId)
        }
        // Para HISTORY_SYNC_NOTIFICATION, o <receipt type="peer_msg"> e o registro de deduplicação
        // só são enviados após a conclusão do download/processamento do blob na CDN.
        if (!isHistorySyncNotification) {
          if (dedupKey) {
            this.rememberProcessedMessage(dedupKey, message.key.fromMe, isIgnored)
          }
          if (!isIgnored) {
            this.sendDeliveryReceipt(node, message.key.fromMe)
          }
        }
      } else if (!isIgnored) {
        await this.sendRetryRequest(node, message.messageStubParameters ?? [])
      }

      if (isIgnored) {
        return
      }

      // 1. Revogação ("Apagar para todos") -> `messages.delete`
      if (protocolMsg?.type === ProtocolMessageType.REVOKE && protocolMsg.key?.id) {
        const revokedKey: WAMessageKey = {
          remoteJid: protocolMsg.key.remoteJid || message.key.remoteJid,
          fromMe:
            protocolMsg.key.fromMe !== undefined ? protocolMsg.key.fromMe : message.key.fromMe,
          id: protocolMsg.key.id,
          ...(protocolMsg.key.participant || message.key.participant
            ? { participant: protocolMsg.key.participant || message.key.participant }
            : {}),
        }
        this.emit('messages.delete', { keys: [revokedKey] } satisfies MessageDeleteEvent)
        return
      }

      // 2. Edição de mensagem -> `messages.update`
      if (
        protocolMsg?.type === ProtocolMessageType.MESSAGE_EDIT &&
        protocolMsg.key?.id &&
        protocolMsg.editedMessage
      ) {
        const editedKey: WAMessageKey = {
          remoteJid: protocolMsg.key.remoteJid || message.key.remoteJid,
          fromMe:
            protocolMsg.key.fromMe !== undefined ? protocolMsg.key.fromMe : message.key.fromMe,
          id: protocolMsg.key.id,
          ...(protocolMsg.key.participant || message.key.participant
            ? { participant: protocolMsg.key.participant || message.key.participant }
            : {}),
        }
        this.emit('messages.update', [
          {
            key: editedKey,
            update: {
              message: protocolMsg.editedMessage,
              messageTimestamp: protocolMsg.timestampMs
                ? Math.floor(protocolMsg.timestampMs / 1000)
                : message.messageTimestamp,
              ...(message.pushName ? { pushName: message.pushName } : {}),
            },
          },
        ] satisfies MessageUpdateEvent)
        return
      }

      // 3. Notificação de sincronização de histórico -> `messaging-history.set`
      // Enfileirado na fila dedicada `historySyncChain` (fora da fila de decriptação Signal)
      // para preservar a ordem dos chunks sem bloquear mensagens em tempo real durante downloads da CDN.
      // O `<receipt type="peer_msg">` e a marcação como processado só ocorrem após conclusão bem-sucedida
      // (ou descarte intencional via `shouldSync === false`), nunca em falha definitiva de download.
      if (isHistorySyncNotification && protocolMsg?.historySyncNotification) {
        void this.enqueueHistorySyncNotification(
          protocolMsg.historySyncNotification,
          undefined,
          () => {
            if (isPeerCategory) {
              this.sendMessageAck(node)
            }
            if (dedupKey) {
              this.rememberProcessedMessage(dedupKey, message.key.fromMe, false)
            }
            this.sendDeliveryReceipt(node, message.key.fromMe)
          }
        ).catch((err) => {
          this.emit('error', err instanceof Error ? err : new Error(String(err)))
        })
        return
      }

      // 3.5. Compartilhamento de chaves de App State (`APP_STATE_SYNC_KEY_SHARE`)
      if (
        protocolMsg?.type === ProtocolMessageType.APP_STATE_SYNC_KEY_SHARE &&
        protocolMsg.appStateSyncKeyShare
      ) {
        const keyUpdates: Record<string, AppStateSyncKeyRecord> = {}
        let lastKeyId: string | undefined

        for (const item of protocolMsg.appStateSyncKeyShare.keys ?? []) {
          const rawKeyId = item.keyId?.keyId
          const rawKeyData = item.keyData?.keyData
          if (!rawKeyId || rawKeyId.length === 0 || !rawKeyData || rawKeyData.length === 0) {
            continue
          }
          const keyIdBase64 = Buffer.from(rawKeyId).toString('base64')
          keyUpdates[keyIdBase64] = {
            keyData: new Uint8Array(rawKeyData),
            ...(item.keyData?.fingerprint ? { fingerprint: item.keyData.fingerprint } : {}),
            ...(item.keyData?.timestamp !== undefined ? { timestamp: item.keyData.timestamp } : {}),
          }
          lastKeyId = keyIdBase64
        }

        if (this.auth && Object.keys(keyUpdates).length > 0) {
          await this.auth.keys.set({ 'app-state-sync-key': keyUpdates })
        }
        if (lastKeyId) {
          await this.updateCreds({ myAppStateKeyId: lastKeyId })
        }
        return
      }

      // 4. Mensagem comum (ou stub CIPHERTEXT / <unavailable>) -> `messages.upsert` + `contacts.update` / `chats.update`
      if (
        Boolean(BinaryProtocol.getChildNode(node, 'unavailable')) &&
        this.signal &&
        this.auth?.creds.me?.id
      ) {
        void this.requestPlaceholderResend(message.key).catch(() => {})
      }

      const event: MessagesUpsertEvent = {
        messages: [message],
        type,
      }

      this.emit('messages.upsert', event)

      const contactId = message.key.remoteJid.endsWith('@g.us')
        ? message.key.participant
        : message.key.remoteJid
      if (contactId && (message.pushName || message.verifiedBizName)) {
        this.emit('contacts.update', [
          {
            id: contactId,
            ...(message.pushName ? { notify: message.pushName } : {}),
            ...(message.verifiedBizName ? { verifiedName: message.verifiedBizName } : {}),
          },
        ])
      }

      if (message.key.remoteJid) {
        this.emit('chats.update', [
          {
            id: message.key.remoteJid,
            conversationTimestamp: message.messageTimestamp,
          },
        ])
      }
    } catch (err) {
      this.emit('error', err instanceof Error ? err : new Error(String(err)))
    }
  }

  /**
   * Processa a stanza `<success>` enviada pelo servidor do WhatsApp após validação do `ClientPayload`.
   *
   * Atualiza o `lid` próprio se presente, garante PreKeys disponíveis no servidor, envia o IQ
   * `passive` -> `active` para tirar a sessão do modo passivo e somente então emite
   * `{ connection: 'open', isNewLogin: false }`.
   *
   * @internal
   */
  private async handleSuccess(node: BinaryNode): Promise<void> {
    if (this.hasOpenedSession) {
      return
    }
    this.hasOpenedSession = true
    this.clearQrTimer()

    if (this.auth) {
      const lid =
        typeof node.attrs.lid === 'string' && node.attrs.lid.length > 0
          ? node.attrs.lid
          : undefined

      if (lid && this.auth.creds.me && this.auth.creds.me.lid !== lid) {
        try {
          await this.updateCreds({
            me: {
              ...this.auth.creds.me,
              lid,
            },
          })
        } catch {
          // Não bloqueia abertura da sessão
        }
      }

      if (this.signal && lid && this.auth.creds.me?.id) {
        try {
          const stored = await this.signal.storeLIDPNMappings([
            { lid, pn: this.auth.creds.me.id },
          ])
          for (const mapping of stored) {
            this.emit('lid-mapping.update', mapping)
          }
        } catch {
          // Não bloqueia abertura da sessão
        }
      }
    }

    const initTimeoutMs = Math.min(this.config.defaultQueryTimeoutMs ?? 60000, 15000)

    if (this.auth) {
      try {
        await this.uploadPreKeysToServerIfRequired(5, 30, initTimeoutMs)
      } catch {
        // Permite prosseguir com a abertura mesmo se a verificação inicial de prekeys falhar
      }
    }

    await this.sendPassiveActiveWithRetry(initTimeoutMs)
    if (!this.hasOpenedSession || this.isManualDisconnect || this.isLoggingOut) {
      return
    }

    if (this.socket.connectionState === 'connecting' && !this.socket.isTransportReady()) {
      await this.socket.waitForTransportReady()
    }

    this.emitConnectionOpen({ connection: 'open', isNewLogin: false })
  }

  private async sendPassiveActiveWithRetry(
    initTimeoutMs: number,
    maxAttempts = 3,
    baseBackoffMs = 200
  ): Promise<boolean> {
    let socketClosed = false
    const onClose = (update: ConnectionUpdate) => {
      if (update.connection === 'close') {
        socketClosed = true
      }
    }
    this.socket.on('connection.update', onClose)

    const isAborted = () =>
      socketClosed || this.isManualDisconnect || this.isLoggingOut || !this.hasOpenedSession

    let lastError: Error | null = null
    try {
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        if (isAborted()) {
          return false
        }

        try {
          await this.sendPassiveIq('active', initTimeoutMs)
          this.isPassiveActive = true
          if (attempt > 1) {
            this.emit(
              'debug',
              `[passive] sendPassiveIq('active') succeeded on attempt ${attempt}/${maxAttempts}`
            )
          }
          return true
        } catch (err) {
          lastError = err instanceof Error ? err : new Error(String(err))
          this.emit(
            'debug',
            `[passive] sendPassiveIq('active') attempt ${attempt}/${maxAttempts} failed: ${lastError.message}`
          )

          if (attempt < maxAttempts && !isAborted()) {
            const delayMs = baseBackoffMs * attempt
            await new Promise<void>((resolve) => {
              const onCloseDuringWait = (update: ConnectionUpdate) => {
                if (update.connection === 'close') {
                  clearTimeout(timer)
                  this.socket.off('connection.update', onCloseDuringWait)
                  resolve()
                }
              }
              const timer = setTimeout(() => {
                this.socket.off('connection.update', onCloseDuringWait)
                resolve()
              }, delayMs)
              timer.unref?.()
              this.socket.on('connection.update', onCloseDuringWait)
            })
          }
        }
      }

      if (!isAborted() && lastError) {
        this.emit(
          'debug',
          `[passive] All ${maxAttempts} initial sendPassiveIq('active') attempts failed: ${lastError.message}`
        )
        if (this.listenerCount('error') > 0) {
          this.emit('error', lastError)
        }

        if (this.socket.connectionState !== 'close' || this.socket.isTransportReady()) {
          this.schedulePassiveActiveRetry(initTimeoutMs)
        }
      }

      return false
    } finally {
      this.socket.off('connection.update', onClose)
    }
  }

  private schedulePassiveActiveRetry(
    initTimeoutMs: number,
    backgroundAttempt = 1,
    delayMs = 5000,
    maxBackgroundAttempts = 5
  ): void {
    this.clearPassiveIqRetryTimer()
    if (
      this.isManualDisconnect ||
      this.isLoggingOut ||
      !this.hasOpenedSession ||
      this.isPassiveActive ||
      (this.socket.connectionState === 'close' && !this.socket.isTransportReady())
    ) {
      return
    }

    this.emit(
      'debug',
      `[passive] Scheduling background sendPassiveIq('active') retry ${backgroundAttempt}/${maxBackgroundAttempts} in ${delayMs}ms`
    )

    this.passiveIqRetryTimer = setTimeout(() => {
      this.passiveIqRetryTimer = null
      if (
        this.isManualDisconnect ||
        this.isLoggingOut ||
        !this.hasOpenedSession ||
        this.isPassiveActive ||
        (this.socket.connectionState === 'close' && !this.socket.isTransportReady())
      ) {
        return
      }

      void this.sendPassiveIq('active', initTimeoutMs)
        .then(() => {
          this.isPassiveActive = true
          this.emit(
            'debug',
            `[passive] Background sendPassiveIq('active') retry ${backgroundAttempt}/${maxBackgroundAttempts} succeeded`
          )
        })
        .catch((err) => {
          const error = err instanceof Error ? err : new Error(String(err))
          this.emit(
            'debug',
            `[passive] Background sendPassiveIq('active') retry ${backgroundAttempt}/${maxBackgroundAttempts} failed: ${error.message}`
          )
          if (this.listenerCount('error') > 0) {
            this.emit('error', error)
          }
          if (backgroundAttempt < maxBackgroundAttempts) {
            this.schedulePassiveActiveRetry(
              initTimeoutMs,
              backgroundAttempt + 1,
              delayMs,
              maxBackgroundAttempts
            )
          }
        })
    }, delayMs)
    this.passiveIqRetryTimer.unref?.()
  }

  /**
   * Envia o IQ de estado `passive` / `active` (`<iq to="s.whatsapp.net" type="set" xmlns="passive">`)
   * para sinalizar ao servidor do WhatsApp que a sessão Multi-Device está ativa e pronta para receber/responder consultas.
   */
  async sendPassiveIq(tag: 'passive' | 'active', timeoutMs?: number): Promise<void> {
    const iqNode = BinaryProtocol.createNode(
      'iq',
      {
        to: 's.whatsapp.net',
        xmlns: 'passive',
        type: 'set',
        id: `passive-${Date.now()}-${Math.floor(Math.random() * 10000)}`,
      },
      [BinaryProtocol.createNode(tag)]
    )
    await this.socket.query(iqNode, timeoutMs)
  }

  /**
   * Extrai os metadados da conta retornados na stanza `pair-success`, persiste `creds.me` e `creds.registered`,
   * envia a confirmação assinada `<pair-device-sign>` quando `<device-identity>` estiver presente,
   * emite `'creds.update'` e sinaliza a conclusão do pareamento.
   *
   * @param iqNode - Stanza IQ raiz recebida.
   * @param pairSuccessNode - Nó `pair-success` contendo `<device>`, `<device-identity>`, `<biz>` e `<platform>`.
   * @internal
   */
  private async handlePairSuccess(iqNode: BinaryNode, pairSuccessNode: BinaryNode): Promise<void> {
    this.clearQrTimer()
    let pairSignReply: BinaryNode | null = null

    if (this.auth) {
      const deviceNode = BinaryProtocol.getChildNode(pairSuccessNode, 'device')
      const deviceIdentityNode = BinaryProtocol.getChildNode(pairSuccessNode, 'device-identity')
      const bizNode = BinaryProtocol.getChildNode(pairSuccessNode, 'biz')
      const platformNode = BinaryProtocol.getChildNode(pairSuccessNode, 'platform')

      const asNonEmptyString = (val: unknown): string | undefined =>
        typeof val === 'string' && val.length > 0 ? val : undefined

      const fromFallback = asNonEmptyString(iqNode.attrs.from)
      const jid =
        asNonEmptyString(deviceNode?.attrs.jid) ??
        asNonEmptyString(pairSuccessNode.attrs.jid) ??
        asNonEmptyString(iqNode.attrs.jid) ??
        (fromFallback && fromFallback !== 's.whatsapp.net' ? fromFallback : undefined)

      const lid =
        asNonEmptyString(deviceNode?.attrs.lid) ?? asNonEmptyString(pairSuccessNode.attrs.lid)

      const name =
        asNonEmptyString(bizNode?.attrs.name) ??
        asNonEmptyString(deviceNode?.attrs.name) ??
        asNonEmptyString(pairSuccessNode.attrs.name) ??
        asNonEmptyString(iqNode.attrs.name)

      const platform =
        asNonEmptyString(platformNode?.attrs.name) ??
        asNonEmptyString(pairSuccessNode.attrs.platform) ??
        asNonEmptyString(iqNode.attrs.platform)

      const credsUpdate: Partial<AuthenticationCreds> = {
        registered: true,
        ...(this.auth.creds.pairingCode !== undefined ? { pairingCode: undefined } : {}),
      }

      if (jid) {
        credsUpdate.me = {
          id: jid,
          ...(name ? { name } : {}),
          ...(lid ? { lid } : {}),
        }
      } else if (this.auth.creds.me && (name || lid)) {
        credsUpdate.me = {
          ...this.auth.creds.me,
          ...(name ? { name } : {}),
          ...(lid ? { lid } : {}),
        }
      }

      if (platform) {
        credsUpdate.platform = platform
      }

      if (deviceIdentityNode?.content instanceof Uint8Array && deviceIdentityNode.content.length > 0) {
        try {
          const signed = signPairDeviceIdentity(deviceIdentityNode.content, this.auth.creds)
          credsUpdate.account = signed.account
          pairSignReply = BinaryProtocol.createNode(
            'iq',
            {
              to: 's.whatsapp.net',
              type: 'result',
              id: String(iqNode.attrs.id ?? ''),
            },
            [
              BinaryProtocol.createNode('pair-device-sign', {}, [
                BinaryProtocol.createNode(
                  'device-identity',
                  { 'key-index': String(signed.keyIndex) },
                  signed.encodedAccount
                ),
              ]),
            ]
          )
        } catch (err) {
          this.emit('error', err instanceof Error ? err : new Error(String(err)))
          this.socket.disconnect(err instanceof Error ? err : new Error(String(err)))
          return
        }
      }

      try {
        await this.updateCreds(credsUpdate)
      } catch (err) {
        this.emit('error', err instanceof Error ? err : new Error(String(err)))
        this.emit('creds.update', credsUpdate)
      }

      if (this.signal && jid && lid) {
        try {
          const stored = await this.signal.storeLIDPNMappings([{ lid, pn: jid }])
          for (const mapping of stored) {
            this.emit('lid-mapping.update', mapping)
          }
        } catch {
          // Não bloqueia abertura de conexão caso o store de mapeamento falhe
        }
      }
    }

    if (pairSignReply) {
      // No protocolo real, após enviar pair-device-sign o servidor envia stream:error 515 (restartRequired)
      // para reconectar já autenticado e então receber <success> -> connection: 'open'.
      this.emit('connection.update', { isNewLogin: true, qr: undefined })
      try {
        this.socket.sendNode(pairSignReply)
      } catch {
        // Ignora quando disparado em testes unitários sem socket ativo
      }
      return
    }

    if (this.socket.connectionState === 'connecting' && !this.socket.isTransportReady()) {
      await this.socket.waitForTransportReady()
    }

    this.emitConnectionOpen({ connection: 'open', isNewLogin: true })
  }

  /**
   * Inicia o fluxo de conexão com o WhatsApp Web e realiza o handshake criptográfico Noise.
   *
   * @throws {Error} Se o estado de autenticação (`auth`) não tiver sido definido antes de conectar.
   * @example
   * ```ts
   * await client.connect()
   * ```
   */
  async connect(): Promise<void> {
    if (!this.auth) {
      throw new Error('AuthenticationState must be provided before calling connect()')
    }
    this.isManualDisconnect = false
    this.clearReconnectTimer()
    this.clearStableSessionTimer()
    this.clearPassiveIqRetryTimer()
    this.isPassiveActive = false
    this.hasOpenedSession = false

    if (this.config.autoResolveVersion && !this.config.version) {
      const resolved = await resolveWaWebVersion()
      this.socket.setWaVersion(resolved.version)
    }

    await this.socket.connect(this.auth.creds.noiseKey)
  }

  /**
   * Envia uma atualização de presença para um contato ou grupo.
   *
   * @param jid - O identificador JID de destino (ex: `5511999999999@s.whatsapp.net` ou `123456@g.us`).
   * @param type - O tipo de presença: `'composing'` (digitando), `'recording'` (gravando áudio), `'available'` (online), `'unavailable'` (offline) ou `'paused'`.
   * @example
   * ```ts
   * await client.sendPresenceUpdate('5511999999999@s.whatsapp.net', 'composing')
   * ```
   */
  async sendPresenceUpdate(jid: string, type: PresenceType): Promise<void> {
    const node = this.presence.createPresenceNode(jid, type)
    this.socket.sendNode(node)
  }

  /**
   * Marca mensagens como lidas enviando o recibo de leitura (double blue check / visualizado).
   *
   * @param keys - Lista de identificadores de mensagem a marcar como lidas (`remoteJid`, `id` e opcionalmente `participant` em grupos).
   * @example
   * ```ts
   * await client.readMessages([{ remoteJid: '5511999999999@s.whatsapp.net', id: '3EB012345' }])
   * ```
   */
  async readMessages(keys: Array<{ remoteJid: string; id: string; participant?: string }>): Promise<void> {
    for (const key of keys) {
      const node = this.presence.createReadReceiptNode(key.remoteJid, key.id, key.participant)
      this.socket.sendNode(node)
    }
  }

  /**
   * Obtém ou renova o token e os hosts da CDN de mídia da Meta (`media_conn`).
   *
   * @param forceGet - Quando `true`, ignora o cache em memória e consulta o servidor novamente.
   */
  async refreshMediaConn(forceGet = false): Promise<MediaConnectionInfo> {
    if (!forceGet && this.mediaConnCache) {
      const elapsedMs = Date.now() - this.mediaConnCache.fetchDate.getTime()
      const ttlMs = Math.max(0, this.mediaConnCache.ttl * 1000 - 30000)
      if (elapsedMs < ttlMs) {
        return this.mediaConnCache
      }
    }

    const response = await this.socket.query(createMediaConnQueryNode())
    const info = parseMediaConnResponse(response)
    this.mediaConnCache = info
    return info
  }

  /**
   * Faz o upload de mídia criptografada (`EncryptedMediaResult`) para os servidores CDN da Meta,
   * retornando `url`, `directPath` e `mediaKeyTimestamp` para inclusão no Protobuf da mensagem.
   */
  async waUploadToServer(
    encrypted: EncryptedMediaResult,
    mediaType: MediaType
  ): Promise<MediaUploadResult> {
    const mediaConn = await this.refreshMediaConn(false)
    try {
      return await uploadEncryptedMediaToMeta({
        encrypted,
        mediaType,
        mediaConn,
      })
    } catch {
      const refreshed = await this.refreshMediaConn(true)
      return uploadEncryptedMediaToMeta({
        encrypted,
        mediaType,
        mediaConn: refreshed,
      })
    }
  }

  /**
   * Verifica se um ou mais números/JIDs possuem conta ativa no WhatsApp (consulta USync `contact` + `lid`)
   * e retorna o JID oficial resolvido pela Meta (ex.: com ou sem 9º dígito).
   *
   * Caso a resposta traga mapeamento `LID <-> PN`, persiste automaticamente em `signalRepository.lidMapping`
   * e emite `'lid-mapping.update'`.
   *
   * @param jidsOrPhones - Um ou mais telefones (ex.: `'5511999999999'`) ou JIDs (`@s.whatsapp.net`).
   * @returns Lista de objetos `{ exists, jid, lid? }`.
   */
  async onWhatsApp(...jidsOrPhones: string[]): Promise<OnWhatsAppResult[]> {
    const queryNode = createOnWhatsAppQueryNode(jidsOrPhones)
    const usyncNode = BinaryProtocol.getChildNode(queryNode, 'usync')
    const listNode = usyncNode ? BinaryProtocol.getChildNode(usyncNode, 'list') : undefined
    const users = listNode ? BinaryProtocol.getChildrenNodes(listNode, 'user') : []
    if (users.length === 0) {
      return []
    }

    const response = await this.socket.query(queryNode)
    const results = parseOnWhatsAppResponse(response)

    if (this.signal) {
      const pairs = results
        .filter((r) => r.exists && r.lid && r.jid && !r.jid.endsWith('@lid'))
        .map((r) => ({ lid: r.lid!, pn: r.jid }))
      if (pairs.length > 0) {
        try {
          const stored = await this.signal.storeLIDPNMappings(pairs)
          for (const mapping of stored) {
            this.emit('lid-mapping.update', mapping)
          }
        } catch {
          // Não impede o retorno da consulta onWhatsApp
        }
      }
    }

    return results
  }

  /**
   * Obtém a URL pública temporária da foto de perfil de um contato ou grupo (`w:profile:picture`).
   *
   * Retorna `undefined` caso o contato/grupo não possua foto ou restrinja a visualização por privacidade (401/404).
   *
   * @param jid - JID do contato (`@s.whatsapp.net` / `@lid`) ou grupo (`@g.us`).
   * @param type - Resolução desejada: `'preview'` (miniatura) ou `'image'` (alta resolução). Padrão: `'preview'`.
   * @param timeoutMs - Timeout opcional da consulta IQ em milissegundos.
   */
  async profilePictureUrl(
    jid: string,
    type: 'preview' | 'image' = 'preview',
    timeoutMs?: number
  ): Promise<string | undefined> {
    if (!jid || typeof jid !== 'string') {
      return undefined
    }

    const queryNode = createProfilePictureQueryNode(jid, type)
    try {
      const response = await this.socket.query(queryNode, timeoutMs)
      return parseProfilePictureResponse(response)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (msg.includes('(401)') || msg.includes('(404)') || msg.includes('item-not-found')) {
        return undefined
      }
      throw err
    }
  }

  /**
   * Consulta os metadados completos e a lista de participantes de um grupo do WhatsApp (`w:g2`).
   *
   * @param jid - JID do grupo (ex.: `120363042000000000@g.us`).
   * @param timeoutMs - Timeout opcional da consulta IQ em milissegundos.
   */
  async groupMetadata(jid: string, timeoutMs?: number): Promise<GroupMetadata> {
    const cleanJid = jid?.trim() ?? ''
    if (!cleanJid.endsWith('@g.us')) {
      throw new Error(`Invalid group JID: "${jid}" (expected "@g.us")`)
    }

    const response = await this.socket.query(createGroupMetadataQueryNode(cleanJid), timeoutMs)
    const groupNode = BinaryProtocol.getChildNode(response, 'group')
    if (!groupNode) {
      throw new Error(`Invalid groupMetadata response for ${cleanJid}: missing <group> node`)
    }

    const metadata = extractGroupMetadata(groupNode)
    this.groupMetadataCache.set(cleanJid, {
      metadata,
      expiresAt: Date.now() + GROUP_METADATA_CACHE_TTL_MS,
    })
    await this.storeGroupParticipantLidMappings(metadata)
    return metadata
  }

  /**
   * Obtém metadados do grupo a partir do cache (TTL de 5 min) ou consulta `groupMetadata(jid)`.
   *
   * @internal
   */
  private async getCachedGroupMetadata(groupJid: string): Promise<GroupMetadata> {
    const cached = this.groupMetadataCache.get(groupJid)
    if (cached && cached.expiresAt > Date.now()) {
      return cached.metadata
    }
    return this.groupMetadata(groupJid)
  }

  /**
   * Lista todos os grupos em que a conta conectada participa (`w:g2` `participating`),
   * retornando um dicionário indexado pelo JID de cada grupo.
   *
   * @param timeoutMs - Timeout opcional da consulta IQ em milissegundos (Padrão: `config.defaultQueryTimeoutMs ?? 60000ms`).
   */
  async groupFetchAllParticipating(timeoutMs?: number): Promise<Record<string, GroupMetadata>> {
    const response = await this.socket.query(
      createGroupFetchAllParticipatingQueryNode(),
      timeoutMs
    )
    const groupsContainer = BinaryProtocol.getChildNode(response, 'groups')
    const groupNodes = groupsContainer
      ? BinaryProtocol.getChildrenNodes(groupsContainer, 'group')
      : BinaryProtocol.getChildrenNodes(response, 'group')

    const result: Record<string, GroupMetadata> = {}
    const expiresAt = Date.now() + GROUP_METADATA_CACHE_TTL_MS
    for (const groupNode of groupNodes) {
      const metadata = extractGroupMetadata(groupNode)
      result[metadata.id] = metadata
      this.groupMetadataCache.set(metadata.id, { metadata, expiresAt })
      await this.storeGroupParticipantLidMappings(metadata)
    }

    return result
  }

  /**
   * Sai de um grupo do WhatsApp (`w:g2` `leave`).
   *
   * @param jid - JID do grupo a abandonar (ex.: `120363042000000000@g.us`).
   */
  async groupLeave(jid: string): Promise<void> {
    const cleanJid = jid?.trim() ?? ''
    if (!cleanJid.endsWith('@g.us')) {
      throw new Error(`Invalid group JID: "${jid}" (expected "@g.us")`)
    }

    await this.socket.query(createGroupLeaveQueryNode(cleanJid))
  }

  /**
   * Solicita ao dispositivo principal (celular) histórico adicional de mensagens antigas sob demanda
   * via `ProtocolMessage` (`PEER_DATA_OPERATION_REQUEST_MESSAGE` / `HISTORY_SYNC_ON_DEMAND`).
   *
   * As mensagens retornadas pelo celular chegam de forma assíncrona nos eventos de sincronização/histórico.
   *
   * @param count - Quantidade de mensagens antigas solicitadas (limitado a `1..50`, padrão WhatsApp).
   * @param oldestMsgKey - Chave da mensagem mais antiga já conhecida na conversa (`remoteJid`, `id`, `fromMe`).
   * @param oldestMsgTimestamp - Timestamp Unix da mensagem mais antiga (aceita segundos ou milissegundos).
   * @returns Identificador único (`requestId` / `messageId`) da solicitação enviada ao aparelho principal.
   */
  async fetchMessageHistory(
    count: number,
    oldestMsgKey?: Partial<WAMessageKey>,
    oldestMsgTimestamp?: number
  ): Promise<string> {
    if (!this.auth?.creds.me?.id) {
      throw new Error('Not authenticated: creds.me.id is required to call fetchMessageHistory()')
    }
    if (!oldestMsgKey?.remoteJid || !oldestMsgKey?.id) {
      throw new Error(
        'oldestMsgKey with valid remoteJid and id is required to call fetchMessageHistory()'
      )
    }
    if (!this.signal) {
      throw new Error(
        'Signal engine is not initialized: cannot encrypt peer message in fetchMessageHistory()'
      )
    }

    const safeCount = Math.min(50, Math.max(1, Math.trunc(count) || 50))
    const rawTs = oldestMsgTimestamp ?? Math.floor(Date.now() / 1000)
    const oldestMsgTimestampMs = rawTs < 1_000_000_000_000 ? rawTs * 1000 : rawTs

    const protoMessage = {
      protocolMessage: {
        type: 16, // PEER_DATA_OPERATION_REQUEST_MESSAGE
        peerDataOperationRequestMessage: {
          peerDataOperationRequestType: 1, // HISTORY_SYNC_ON_DEMAND
          historySyncOnDemandRequest: {
            chatJid: oldestMsgKey.remoteJid,
            oldestMsgId: oldestMsgKey.id,
            oldestMsgFromMe: Boolean(oldestMsgKey.fromMe),
            onDemandMsgCount: safeCount,
            oldestMsgTimestampMs,
          },
        },
      },
    }

    return this.sendPeerDataOperationRequest(protoMessage)
  }

  /**
   * Solicita ao aparelho principal o reenvio de uma mensagem recebida como placeholder (`<unavailable>`).
   *
   * @param messageKey - Chave da mensagem indisponível (`remoteJid`, `id`, `fromMe`, opcionalmente `participant`).
   * @returns Identificador único (`requestId` / `messageId`) da solicitação enviada ao aparelho principal.
   */
  async requestPlaceholderResend(messageKey: WAMessageKey): Promise<string> {
    if (!this.auth?.creds.me?.id) {
      throw new Error(
        'Not authenticated: creds.me.id is required to call requestPlaceholderResend()'
      )
    }
    if (!messageKey?.remoteJid || !messageKey?.id) {
      throw new Error(
        'messageKey with valid remoteJid and id is required to call requestPlaceholderResend()'
      )
    }
    if (!this.signal) {
      throw new Error(
        'Signal engine is not initialized: cannot encrypt peer message in requestPlaceholderResend()'
      )
    }

    const protoMessage: WAMessageContent = {
      protocolMessage: {
        type: 16, // PEER_DATA_OPERATION_REQUEST_MESSAGE
        peerDataOperationRequestMessage: {
          peerDataOperationRequestType: 0, // PLACEHOLDER_MESSAGE_RESEND
          placeholderMessageResendRequest: [{ messageKey }],
        },
      },
    }

    return this.sendPeerDataOperationRequest(protoMessage)
  }

  private async sendPeerDataOperationRequest(protoMessage: WAMessageContent): Promise<string> {
    if (!this.auth?.creds.me?.id) {
      throw new Error('Not authenticated: creds.me.id is required to send peer data operation')
    }
    if (!this.signal) {
      throw new Error('Signal engine is not initialized: cannot encrypt peer message')
    }

    const messageId = MessageBuilder.generateMessageId()
    const timestamp = Math.floor(Date.now() / 1000)
    const meJid = normalizeUserJid(this.auth.creds.me.id)
    const meLid = this.normalizeLidUserJid(this.auth.creds.me.lid)
    const padded = padRandomMax16(encodeWAMessage(protoMessage))

    let sessionJid: string | undefined
    if (meLid) {
      const lidSession = await this.signal.getSession(this.signal.jidToSignalAddress(meLid))
      if (lidSession) {
        sessionJid = meLid
      }
    }
    if (!sessionJid) {
      const pnSession = await this.signal.getSession(this.signal.jidToSignalAddress(meJid))
      if (pnSession) {
        sessionJid = meJid
      }
    }

    let encrypted: { type: 'pkmsg' | 'msg'; ciphertext: Uint8Array }
    if (sessionJid) {
      encrypted = await this.signal.encryptMessage(sessionJid, padded, undefined, this.auth.creds)
    } else {
      const targetJid = meLid ?? meJid
      const bundles = await this.fetchPreKeyBundles([targetJid])
      const bundle = bundles[targetJid] ?? bundles[meJid]
      if (!bundle) {
        throw new Error(
          `Failed to establish Signal session for primary device (${targetJid}): missing PreKeyBundle`
        )
      }
      encrypted = await this.signal.encryptMessage(targetJid, padded, bundle, this.auth.creds)
    }

    const childNode = BinaryProtocol.createNode(
      'enc',
      { v: '2', type: encrypted.type },
      encrypted.ciphertext
    )

    const peerNode = BinaryProtocol.createNode(
      'message',
      {
        id: messageId,
        to: meJid,
        type: 'text',
        category: 'peer',
        push_priority: 'high_force',
        t: timestamp,
      },
      [childNode]
    )

    this.socket.sendNode(peerNode)
    return messageId
  }

  /**
   * Persiste pares `LID <-> PN` eventualmente presentes na lista de participantes de um grupo.
   *
   * @internal
   */
  private async storeGroupParticipantLidMappings(metadata: GroupMetadata): Promise<void> {
    if (!this.signal) return
    const pairs: LIDPNPair[] = []
    for (const participant of metadata.participants) {
      if (participant.id.endsWith('@lid') && participant.phoneNumber) {
        pairs.push({ lid: participant.id, pn: participant.phoneNumber })
      } else if (!participant.id.endsWith('@lid') && participant.lid) {
        pairs.push({ lid: participant.lid, pn: participant.id })
      }
    }
    if (metadata.owner?.endsWith('@lid') && metadata.ownerPn) {
      pairs.push({ lid: metadata.owner, pn: metadata.ownerPn })
    }
    if (pairs.length > 0) {
      try {
        const stored = await this.signal.storeLIDPNMappings(pairs)
        for (const mapping of stored) {
          this.emit('lid-mapping.update', mapping)
        }
      } catch {
        // Não interrompe a consulta de metadados do grupo
      }
    }
  }

  /**
   * Consulta no servidor do WhatsApp quantas one-time PreKeys ainda estão disponíveis para esta conta.
   */
  async getAvailablePreKeysOnServer(timeoutMs?: number): Promise<number> {
    const queryNode = BinaryProtocol.createNode(
      'iq',
      {
        to: 's.whatsapp.net',
        type: 'get',
        xmlns: 'encrypt',
        id: `prekey-count-${Date.now()}-${Math.floor(Math.random() * 10000)}`,
      },
      [BinaryProtocol.createNode('count')]
    )

    const response = await this.socket.query(queryNode, timeoutMs)
    const countNode = BinaryProtocol.getChildNode(response, 'count')
    const parsed = Number(countNode?.attrs.value ?? 0)
    return Number.isFinite(parsed) ? parsed : 0
  }

  /**
   * Gera, persiste localmente no `SignalKeyStore` e envia um novo lote de one-time PreKeys
   * aos servidores do WhatsApp (`<iq type="set" xmlns="encrypt">`), atualizando `nextPreKeyId`
   * e `firstUnuploadedPreKeyId` em `auth.creds` (emitindo `'creds.update'`).
   *
   * Chamadas concorrentes são serializadas automaticamente para impedir colisão de IDs de PreKeys.
   *
   * @param count - Quantidade de novas PreKeys a gerar e sincronizar (Padrão: 30).
   * @param timeoutMs - Timeout opcional da consulta IQ em milissegundos.
   */
  async uploadPreKeys(count = 30, timeoutMs?: number): Promise<UploadPreKeysResult> {
    if (!this.auth) {
      throw new Error('AuthenticationState must be provided before calling uploadPreKeys()')
    }
    if (!Number.isInteger(count) || count <= 0) {
      throw new Error('PreKey upload count must be a positive integer')
    }

    const execute = async (): Promise<UploadPreKeysResult> => {
      const auth = this.auth!
      const creds = auth.creds
      const startPreKeyId = Math.max(1, creds.nextPreKeyId || 1)

      // 1. Gera todas as novas one-time PreKeys Curve25519
      const preKeyRecord: Record<string, { public: Uint8Array; private: Uint8Array }> = {}
      const keyNodes: BinaryNode[] = []

      for (let i = 0; i < count; i++) {
        const keyId = startPreKeyId + i
        const pair = CryptoEngine.generateKeyPair()
        preKeyRecord[String(keyId)] = pair
        keyNodes.push(
          BinaryProtocol.createNode('key', {}, [
            BinaryProtocol.createNode('id', {}, encodeBigEndian(keyId, 3)),
            BinaryProtocol.createNode('value', {}, pair.public),
          ])
        )
      }

      // 2. Persiste as PreKeys localmente ANTES de publicar no servidor (previne Invalid PreKey ID)
      await auth.keys.set({
        'pre-key': preKeyRecord,
      })

      // 3. Envia stanza IQ oficial `<iq type="set" xmlns="encrypt">` e aguarda confirmação do servidor
      const iqNode = BinaryProtocol.createNode(
        'iq',
        {
          to: 's.whatsapp.net',
          type: 'set',
          xmlns: 'encrypt',
          id: `prekeys-upload-${Date.now()}-${Math.floor(Math.random() * 10000)}`,
        },
        [
          BinaryProtocol.createNode('registration', {}, encodeBigEndian(creds.registrationId, 4)),
          BinaryProtocol.createNode('type', {}, new Uint8Array([DJB_KEY_PREFIX])),
          BinaryProtocol.createNode('identity', {}, creds.signedIdentityKey.public),
          BinaryProtocol.createNode('list', {}, keyNodes),
          BinaryProtocol.createNode('skey', {}, [
            BinaryProtocol.createNode('id', {}, encodeBigEndian(creds.signedPreKey.keyId, 3)),
            BinaryProtocol.createNode('value', {}, creds.signedPreKey.public),
            BinaryProtocol.createNode('signature', {}, creds.signedPreKey.signature),
          ]),
        ]
      )

      await this.socket.query(iqNode, timeoutMs)

      // 4. Avança e persiste os contadores de PreKeys em `creds`
      const nextPreKeyId = startPreKeyId + count
      await this.updateCreds({
        nextPreKeyId,
        firstUnuploadedPreKeyId: nextPreKeyId,
      })

      return {
        count,
        startPreKeyId,
        nextPreKeyId,
      }
    }

    const resultPromise = this.preKeyUploadChain.then(execute, execute)
    this.preKeyUploadChain = resultPromise.then(
      () => undefined,
      () => undefined
    )
    return resultPromise
  }

  /**
   * Verifica quantas PreKeys restam no servidor e envia um novo lote automaticamente
   * caso a quantidade esteja abaixo de `minCount`.
   */
  async uploadPreKeysToServerIfRequired(
    minCount = 5,
    uploadCount = 30,
    timeoutMs?: number
  ): Promise<UploadPreKeysResult | null> {
    const serverCount = await this.getAvailablePreKeysOnServer(timeoutMs)
    if (serverCount < minCount) {
      return this.uploadPreKeys(uploadCount, timeoutMs)
    }
    return null
  }

  /**
   * Remove a sessão Signal associada ao `jid` (incluindo mapeamento alternativo PN <-> LID
   * quando presente em `lidMapping`), forçando renegociação X3DH limpa nas próximas mensagens.
   */
  public async purgeSignalSession(jid: string): Promise<void> {
    if (!jid || typeof jid !== 'string') return
    const trimmed = jid.trim()
    if (!trimmed) return

    const signalRepo = this.signalRepository
    const targets = new Set<string>()

    if (trimmed.includes('@')) {
      const targetDeviceJid = normalizeDeviceJid(trimmed)
      targets.add(targetDeviceJid)

      if (signalRepo) {
        const baseUser = normalizeUserJid(targetDeviceJid)
        try {
          if (baseUser.endsWith('@s.whatsapp.net')) {
            const lid = await signalRepo.lidMapping.getLIDForPN(targetDeviceJid)
            if (lid) {
              targets.add(normalizeDeviceJid(lid))
            }
          } else if (baseUser.endsWith('@lid')) {
            const pn = await signalRepo.lidMapping.getPNForLID(targetDeviceJid)
            if (pn) {
              targets.add(normalizeDeviceJid(pn))
            }
          }
        } catch {
          // Ignora falha de lookup no lidMapping ao purgar sessão
        }
      }
    } else {
      targets.add(trimmed)
    }

    const targetList = Array.from(targets)
    if (targetList.length === 0) return

    if (signalRepo) {
      await signalRepo.deleteSession(targetList)
      return
    }

    if (this.auth) {
      const deletions: Record<string, null> = {}
      for (const item of targetList) {
        const addr = item.includes('@') ? jidToSignalAddress(item) : item
        if (addr) {
          deletions[addr] = null
        }
      }
      if (Object.keys(deletions).length > 0) {
        await this.auth.keys.set({ session: deletions })
      }
    }
  }

  /**
   * Verifica quantas one-time PreKeys válidas existem localmente até `creds.nextPreKeyId`
   * e aciona `uploadPreKeysToServerIfRequired()` quando estiver abaixo de `minPreKeys`.
   */
  public async verifyLocalPreKeyHealth(
    minPreKeys = 5
  ): Promise<{ availableCount: number; replenished: boolean }> {
    const auth = this.auth
    if (!auth) {
      return { availableCount: 0, replenished: false }
    }

    const threshold = Math.max(1, Math.floor(minPreKeys))
    const nextPreKeyId = Math.max(1, auth.creds.nextPreKeyId || 1)
    const maxExistingId = nextPreKeyId - 1

    let availableCount = 0
    if (maxExistingId >= 1) {
      const scanWindow = Math.max(LOCAL_PREKEY_HEALTH_SCAN_WINDOW, threshold * 4)
      const startId = Math.max(1, maxExistingId - scanWindow + 1)
      const idsToCheck: string[] = []
      for (let id = startId; id <= maxExistingId; id++) {
        idsToCheck.push(String(id))
      }

      const stored = await auth.keys.get<KeyPair>('pre-key', idsToCheck)
      for (const id of idsToCheck) {
        const pair = stored[id]
        if (pair && pair.public instanceof Uint8Array && pair.private instanceof Uint8Array) {
          availableCount++
        }
      }
    }

    let replenished = false
    if (availableCount < threshold) {
      try {
        const uploadResult = await this.uploadPreKeysToServerIfRequired(threshold)
        replenished = uploadResult !== null
      } catch {
        replenished = false
      }
    }

    return { availableCount, replenished }
  }

  /**
   * Resolve um JID (`@s.whatsapp.net`, `@c.us`, `@lid` ou telefone direto) para os dígitos
   * do número de telefone (ex.: `'5511999999999'`), consultando `creds.me`, cache em memória,
   * `signal.lidMapping`, metadados de grupos em cache e opcionalmente fallback via USync.
   */
  public async resolveJidToPhone(
    jid: string,
    options?: { fetchUSync?: boolean }
  ): Promise<string | null> {
    if (!jid || typeof jid !== 'string') return null
    const trimmed = jid.trim()
    if (!trimmed) return null

    if (
      trimmed.endsWith('@g.us') ||
      trimmed.endsWith('@broadcast') ||
      trimmed.endsWith('@newsletter')
    ) {
      return null
    }

    if (!trimmed.endsWith('@lid')) {
      return extractPhoneDigitsFromJid(trimmed)
    }

    const baseLid = this.normalizeLidUserJid(trimmed)
    if (!baseLid) return null

    // 1. Verifica creds.me
    const meLidRaw = this.auth?.creds?.me?.lid
    const meId = this.auth?.creds?.me?.id
    if (meLidRaw && meId && this.normalizeLidUserJid(meLidRaw) === baseLid) {
      const meDigits = extractPhoneDigitsFromJid(meId)
      if (meDigits) {
        this.resolvedPhoneCache.set(baseLid, meDigits)
        return meDigits
      }
    }

    // 2. Verifica cache unificado em memória e signal.lidMapping
    const cachedPhone = this.resolvedPhoneCache.get(baseLid)
    if (cachedPhone) {
      return cachedPhone
    }

    if (this.signal) {
      try {
        const mappedPn = await this.signal.lidMapping.getPNForLID(baseLid)
        if (mappedPn) {
          const digits = extractPhoneDigitsFromJid(mappedPn)
          if (digits) {
            this.resolvedPhoneCache.set(baseLid, digits)
            return digits
          }
        }
      } catch {
        // Segue para próximos fallbacks
      }
    }

    // 3. Verifica participantes/donos em metadados de grupos em cache
    const now = Date.now()
    for (const entry of this.groupMetadataCache.values()) {
      if (entry.expiresAt <= now) continue
      const meta = entry.metadata
      for (const participant of meta.participants) {
        if (
          this.normalizeLidUserJid(participant.id) === baseLid &&
          participant.phoneNumber
        ) {
          const digits = extractPhoneDigitsFromJid(participant.phoneNumber)
          if (digits) {
            this.resolvedPhoneCache.set(baseLid, digits)
            return digits
          }
        }
        if (
          participant.lid &&
          this.normalizeLidUserJid(participant.lid) === baseLid &&
          !participant.id.endsWith('@lid')
        ) {
          const digits = extractPhoneDigitsFromJid(participant.id)
          if (digits) {
            this.resolvedPhoneCache.set(baseLid, digits)
            return digits
          }
        }
      }

      if (meta.owner && this.normalizeLidUserJid(meta.owner) === baseLid && meta.ownerPn) {
        const digits = extractPhoneDigitsFromJid(meta.ownerPn)
        if (digits) {
          this.resolvedPhoneCache.set(baseLid, digits)
          return digits
        }
      }
    }

    // 4. Fallback via query USync quando habilitado e transporte pronto
    if (options?.fetchUSync !== false && this.isTransportReady()) {
      try {
        const queryNode = createOnWhatsAppQueryNode([baseLid])
        const response = await this.socket.query(queryNode)
        const resolvedPnJid = extractPnFromLidUsyncResponse(response, baseLid)
        if (resolvedPnJid) {
          const digits = extractPhoneDigitsFromJid(resolvedPnJid)
          if (digits) {
            this.resolvedPhoneCache.set(baseLid, digits)
            if (this.signal) {
              try {
                const stored = await this.signal.storeLIDPNMappings([
                  { lid: baseLid, pn: resolvedPnJid },
                ])
                for (const mapping of stored) {
                  this.emit('lid-mapping.update', mapping)
                }
              } catch {
                // Não impede retorno do telefone resolvido
              }
            }
            return digits
          }
        }
      } catch {
        // Retorna null em caso de falha/timeout da consulta USync
      }
    }

    return null
  }

  /**
   * Consulta via IQ USync (`<devices version="2"/>`) todos os dispositivos vinculados
   * (celular principal + aparelhos Web/Desktop) para uma lista de JIDs de usuários,
   * com cache em memória de 5 minutos.
   *
   * @param jids - Lista de JIDs de usuários (com ou sem sufixo `:device`).
   * @param useCache - Quando `true` (padrão), reaproveita o cache em memória ainda válido.
   * @param timeoutMs - Timeout opcional da consulta IQ em milissegundos.
   * @returns Lista deduplicada de JIDs de dispositivos normalizados (ex.: `5511...@s.whatsapp.net`, `5511...:12@s.whatsapp.net`).
   */
  async getUSyncDevices(
    jids: string[],
    useCache = true,
    timeoutMs?: number
  ): Promise<string[]> {
    const uniqueUsers = Array.from(
      new Set(
        jids
          .filter((j) => typeof j === 'string' && j.trim().length > 0)
          .map((j) => normalizeUserJid(j))
          .filter((j) => !j.endsWith('@g.us') && !j.endsWith('@broadcast') && !j.endsWith('@newsletter'))
      )
    )
    if (uniqueUsers.length === 0) {
      return []
    }

    const now = Date.now()
    const deviceResults: string[] = []
    const toFetch: string[] = []

    for (const userJid of uniqueUsers) {
      const cached = useCache ? this.userDevicesCache.get(userJid) : undefined
      if (cached && cached.expiresAt > now) {
        for (const dev of cached.devices) {
          if (!deviceResults.includes(dev)) {
            deviceResults.push(dev)
          }
        }
      } else {
        toFetch.push(userJid)
      }
    }

    if (toFetch.length > 0) {
      const queryNode = createUSyncDevicesQueryNode(toFetch)
      const response = await this.socket.query(queryNode, timeoutMs)
      const parsedMap = parseUSyncDevicesResponse(response)
      const expiresAt = Date.now() + USER_DEVICES_CACHE_TTL_MS

      for (const userJid of toFetch) {
        const fetchedDevices = parsedMap[userJid] ?? [userJid]
        this.userDevicesCache.set(userJid, { devices: fetchedDevices, expiresAt })
        for (const dev of fetchedDevices) {
          if (!deviceResults.includes(dev)) {
            deviceResults.push(dev)
          }
        }
      }
    }

    return deviceResults
  }

  /**
   * Extrai um `RemotePreKeyBundle` a partir de um nó `<user>` retornado por `<iq xmlns="encrypt">`.
   *
   * @internal
   */
  private parsePreKeyBundleUserNode(userNode: BinaryNode): RemotePreKeyBundle | null {
    if (BinaryProtocol.getChildNode(userNode, 'error')) {
      return null
    }
    return this.parsePreKeyBundleNodes(userNode)
  }

  /**
   * Extrai um `RemotePreKeyBundle` a partir de um nó contendo `<identity>`, `<skey>`, `<key>`
   * e opcionalmente `<registration>` (ou `regNodeOverride`).
   *
   * @internal
   */
  private parsePreKeyBundleNodes(
    bundleNode: BinaryNode,
    regNodeOverride?: BinaryNode
  ): RemotePreKeyBundle | null {
    const regNode = regNodeOverride ?? BinaryProtocol.getChildNode(bundleNode, 'registration')
    const identityNode = BinaryProtocol.getChildNode(bundleNode, 'identity')
    const skeyNode = BinaryProtocol.getChildNode(bundleNode, 'skey')
    const keyNode = BinaryProtocol.getChildNode(bundleNode, 'key')

    const readBigEndianUint = (bytes: Uint8Array | undefined): number => {
      if (!bytes || bytes.length === 0) return 0
      let val = 0
      for (let i = 0; i < bytes.length; i++) {
        val = (val << 8) | (bytes[i]! & 0xff)
      }
      return val >>> 0
    }

    const identityKey = identityNode?.content instanceof Uint8Array ? identityNode.content : undefined
    const skeyIdNode = skeyNode ? BinaryProtocol.getChildNode(skeyNode, 'id') : undefined
    const skeyValNode = skeyNode ? BinaryProtocol.getChildNode(skeyNode, 'value') : undefined
    const signedPreKeyPublic =
      skeyValNode?.content instanceof Uint8Array ? skeyValNode.content : undefined

    if (!identityKey || !signedPreKeyPublic) {
      return null
    }

    const preKeyIdNode = keyNode ? BinaryProtocol.getChildNode(keyNode, 'id') : undefined
    const preKeyValNode = keyNode ? BinaryProtocol.getChildNode(keyNode, 'value') : undefined
    const oneTimePreKey =
      preKeyValNode?.content instanceof Uint8Array
        ? {
            keyId: readBigEndianUint(
              preKeyIdNode?.content instanceof Uint8Array ? preKeyIdNode.content : undefined
            ),
            public: preKeyValNode.content,
          }
        : undefined

    return {
      registrationId: readBigEndianUint(
        regNode?.content instanceof Uint8Array ? regNode.content : undefined
      ),
      identityKey,
      signedPreKey: {
        keyId: readBigEndianUint(
          skeyIdNode?.content instanceof Uint8Array ? skeyIdNode.content : undefined
        ),
        public: signedPreKeyPublic,
      },
      ...(oneTimePreKey ? { preKey: oneTimePreKey } : {}),
    }
  }

  /**
   * Traduz um JID de dispositivo `@s.whatsapp.net` para seu equivalente `@lid` (preservando `:device`),
   * usando `creds.me.lid` para dispositivos próprios ou `signal.lidMapping.getLIDForPN(...)` para terceiros.
   *
   * @internal
   */
  private async translateDeviceJidToLid(deviceJid: string): Promise<string> {
    const canonical = normalizeDeviceJid(deviceJid)
    if (!canonical.endsWith('@s.whatsapp.net')) {
      return canonical
    }

    const basePn = normalizeUserJid(canonical)
    const [userPart = ''] = canonical.split('@')
    const [, deviceStr] = userPart.split(':')
    const deviceNum = deviceStr ? Number.parseInt(deviceStr, 10) : 0
    const hasDevice = Number.isFinite(deviceNum) && deviceNum > 0

    const meId = this.auth?.creds.me?.id
    const meBaseJid = meId ? normalizeUserJid(meId) : undefined
    const meLidBaseJid = this.normalizeLidUserJid(this.auth?.creds.me?.lid)
    if (meBaseJid && meLidBaseJid && basePn === meBaseJid) {
      const [lidUser] = meLidBaseJid.split('@')
      return hasDevice ? `${lidUser}:${deviceNum}@lid` : `${lidUser}@lid`
    }

    if (this.signal) {
      const mappedLid = await this.signal.lidMapping.getLIDForPN(canonical)
      if (mappedLid) {
        return normalizeDeviceJid(mappedLid)
      }
    }

    return canonical
  }

  /**
   * Verifica se um erro de consulta IQ corresponde a HTTP/XMPP 400 (`bad-request`).
   *
   * @internal
   */
  private isIqBadRequestError(err: unknown): boolean {
    const msg = err instanceof Error ? err.message : String(err)
    return msg.includes('(400)') || msg.toLowerCase().includes('bad-request')
  }

  /**
   * Consulta os bundles públicos X3DH (`PreKeyBundle`) de múltiplos dispositivos em uma única
   * stanza IQ `<iq type="get" xmlns="encrypt"><key><user jid="..."/>...</key></iq>`.
   *
   * Traduz JIDs `@s.whatsapp.net` para `@lid` (preservando `:device`) usando `creds.me.lid` ou `lidMapping`,
   * indexando o retorno tanto pelo JID `@lid` quanto pelo JID original solicitado.
   * Caso o lote com múltiplos dispositivos retorne IQ 400, faz fallback individual por dispositivo.
   *
   * @param jids - Lista de JIDs de dispositivos cujos PreKeyBundles serão consultados.
   * @param timeoutMs - Timeout opcional da consulta IQ em milissegundos.
   * @returns Dicionário indexado por JID normalizado de dispositivo (`@lid` e JID original solicitado).
   */
  async fetchPreKeyBundles(
    jids: string[],
    timeoutMs?: number
  ): Promise<Record<string, RemotePreKeyBundle>> {
    const queryJids: string[] = []
    const queryToOriginals = new Map<string, Set<string>>()

    for (const rawInput of jids) {
      if (typeof rawInput !== 'string' || rawInput.trim().length === 0) continue
      const trimmed = rawInput.trim()
      const canonicalOriginal = normalizeDeviceJid(trimmed)
      const translated = await this.translateDeviceJidToLid(canonicalOriginal)

      let aliases = queryToOriginals.get(translated)
      if (!aliases) {
        aliases = new Set<string>()
        queryToOriginals.set(translated, aliases)
        queryJids.push(translated)
      }
      aliases.add(canonicalOriginal)
      if (trimmed !== canonicalOriginal) {
        aliases.add(trimmed)
      }
    }

    if (queryJids.length === 0) {
      return {}
    }

    const executeBatch = async (
      targetJids: string[]
    ): Promise<Record<string, RemotePreKeyBundle>> => {
      const queryNode = BinaryProtocol.createNode(
        'iq',
        {
          to: 's.whatsapp.net',
          type: 'get',
          xmlns: 'encrypt',
          id: `prekey-${Date.now()}-${Math.floor(Math.random() * 10000)}`,
        },
        [
          BinaryProtocol.createNode(
            'key',
            {},
            targetJids.map((jid) => BinaryProtocol.createNode('user', { jid }))
          ),
        ]
      )

      const response = await this.socket.query(queryNode, timeoutMs)
      const listNode = BinaryProtocol.getChildNode(response, 'list')
      const userNodes = listNode ? BinaryProtocol.getChildrenNodes(listNode, 'user') : []

      const batchBundles: Record<string, RemotePreKeyBundle> = {}
      for (const userNode of userNodes) {
        const rawJid = typeof userNode.attrs.jid === 'string' ? userNode.attrs.jid : ''
        if (!rawJid) continue
        const bundle = this.parsePreKeyBundleUserNode(userNode)
        if (!bundle) continue
        const normalized = normalizeDeviceJid(rawJid)
        batchBundles[normalized] = bundle
        if (rawJid !== normalized) {
          batchBundles[rawJid] = bundle
        }
        const originals = queryToOriginals.get(normalized)
        if (originals) {
          for (const origJid of originals) {
            batchBundles[origJid] = bundle
          }
        }
      }

      return batchBundles
    }

    try {
      return await executeBatch(queryJids)
    } catch (err) {
      if (queryJids.length > 1 && this.isIqBadRequestError(err)) {
        const bundles: Record<string, RemotePreKeyBundle> = {}
        for (const singleJid of queryJids) {
          try {
            const singleBundles = await executeBatch([singleJid])
            Object.assign(bundles, singleBundles)
          } catch {
            // Ignora dispositivo inválido/expirado para não derrubar o envio aos demais dispositivos
          }
        }
        return bundles
      }
      throw err
    }
  }

  /**
   * Consulta o bundle público X3DH (`PreKeyBundle`) de um destinatário nos servidores do WhatsApp
   * para estabelecer uma nova sessão Signal 1:1 (`pkmsg`).
   */
  async fetchPreKeyBundle(jid: string): Promise<RemotePreKeyBundle> {
    const queryNode = BinaryProtocol.createNode(
      'iq',
      {
        to: 's.whatsapp.net',
        type: 'get',
        xmlns: 'encrypt',
        id: `prekey-${Date.now()}-${Math.floor(Math.random() * 10000)}`,
      },
      [BinaryProtocol.createNode('key', {}, [BinaryProtocol.createNode('user', { jid })])]
    )

    const response = await this.socket.query(queryNode)
    const listNode = BinaryProtocol.getChildNode(response, 'list')
    const userNode = listNode ? BinaryProtocol.getChildNode(listNode, 'user') : undefined
    if (!userNode) {
      throw new Error(`Failed to fetch PreKey bundle for ${jid}: missing <user> node`)
    }

    const bundle = this.parsePreKeyBundleUserNode(userNode)
    if (!bundle) {
      throw new Error(`Invalid PreKey bundle for ${jid}: missing identity or signedPreKey`)
    }
    return bundle
  }

  /**
   * Normaliza um identificador LID para o formato base de usuário `<lid>@lid` (sem sufixo `:device`).
   *
   * @internal
   */
  private normalizeLidUserJid(raw?: string): string | undefined {
    if (!raw || typeof raw !== 'string') return undefined
    const trimmed = raw.trim()
    if (!trimmed) return undefined
    if (trimmed.includes('@')) {
      const [userPart = '', server = ''] = trimmed.split('@')
      if (server !== 'lid') return undefined
      const [user = ''] = userPart.split(':')
      return user ? `${user}@lid` : undefined
    }
    const [user = ''] = trimmed.split(':')
    return user ? `${user}@lid` : undefined
  }

  /**
   * Resolve um JID de usuário PN (`@s.whatsapp.net`) para seu JID LID (`@lid`) consultando
   * primeiro `this.signal.lidMapping.getLIDForPN(...)` e, opcionalmente, `onWhatsApp(...)`
   * quando o mapeamento não estiver em cache.
   *
   * Caso não haja LID disponível, retorna o JID normalizado original como fallback.
   *
   * @internal
   */
  private async resolveUserJidToLid(
    userJid: string,
    allowOnWhatsAppLookup = false
  ): Promise<string> {
    const baseJid = normalizeUserJid(userJid)
    if (!baseJid.endsWith('@s.whatsapp.net') || !this.signal) {
      return baseJid
    }

    const cachedLid = await this.signal.lidMapping.getLIDForPN(baseJid)
    if (cachedLid) {
      const normalized = this.normalizeLidUserJid(cachedLid)
      if (normalized) return normalized
    }

    if (!allowOnWhatsAppLookup) {
      return baseJid
    }

    try {
      const results = await this.onWhatsApp(baseJid)
      const matched = results.find((r) => r.exists && r.lid)
      if (matched?.lid) {
        const normalizedLid = this.normalizeLidUserJid(matched.lid)
        if (normalizedLid) {
          if (matched.jid && normalizeUserJid(matched.jid) !== baseJid) {
            try {
              const stored = await this.signal.storeLIDPNMappings([
                { lid: normalizedLid, pn: baseJid },
              ])
              for (const mapping of stored) {
                this.emit('lid-mapping.update', mapping)
              }
            } catch {
              // Não bloqueia resolução do LID
            }
          }
          return normalizedLid
        }
      }
    } catch {
      // Fallback para o PN original se onWhatsApp falhar ou exceder timeout
    }

    const refreshedLid = await this.signal.lidMapping.getLIDForPN(baseJid)
    if (refreshedLid) {
      const normalized = this.normalizeLidUserJid(refreshedLid)
      if (normalized) return normalized
    }

    return baseJid
  }

  /**
   * Retorna o JID consistente do próprio dispositivo para `SenderKey` de grupos,
   * priorizando `creds.me.lid` (preservando `:device` de `creds.me.id` quando ausente em `me.lid`)
   * com fallback para `creds.me.id ?? 'self@s.whatsapp.net'`.
   *
   * @internal
   */
  private getOwnGroupSenderJid(): string {
    const meId = this.auth?.creds.me?.id
    const meLid = this.auth?.creds.me?.lid
    if (meLid) {
      const meLidHasDevice = meLid.split('@')[0]?.includes(':') ?? false
      if (meLidHasDevice) {
        return normalizeDeviceJid(meLid)
      }
      const meIdDeviceStr = meId?.split('@')[0]?.split(':')[1]
      const meIdDeviceNum = meIdDeviceStr ? Number.parseInt(meIdDeviceStr, 10) : 0
      if (Number.isFinite(meIdDeviceNum) && meIdDeviceNum > 0) {
        const meLidBase = this.normalizeLidUserJid(meLid)
        if (meLidBase) {
          const [lidUser] = meLidBase.split('@')
          return `${lidUser}:${meIdDeviceNum}@lid`
        }
      }
      return normalizeDeviceJid(meLid)
    }
    return meId ?? 'self@s.whatsapp.net'
  }

  /**
   * Verifica se um JID de dispositivo corresponde exatamente ao dispositivo local conectado (`creds.me.id` ou `creds.me.lid`).
   *
   * @internal
   */
  private isOwnCurrentDevice(deviceJid: string): boolean {
    const normalized = normalizeDeviceJid(deviceJid)
    const meId = this.auth?.creds.me?.id
    if (meId && normalizeDeviceJid(meId) === normalized) {
      return true
    }
    const meLid = this.auth?.creds.me?.lid
    if (meLid) {
      const normalizedMeLid = normalizeDeviceJid(meLid)
      const meLidHasDevice = meLid.split('@')[0]?.includes(':') ?? false
      const meIdDeviceStr = meId?.split('@')[0]?.split(':')[1]
      const meIdDeviceNum = meIdDeviceStr ? Number.parseInt(meIdDeviceStr, 10) : 0

      if (normalizedMeLid === normalized) {
        if (meLidHasDevice || !Number.isFinite(meIdDeviceNum) || meIdDeviceNum <= 0) {
          return true
        }
      } else if (!meLidHasDevice && Number.isFinite(meIdDeviceNum) && meIdDeviceNum > 0) {
        const meLidBase = this.normalizeLidUserJid(meLid)
        if (meLidBase) {
          const [lidUser] = meLidBase.split('@')
          if (`${lidUser}:${meIdDeviceNum}@lid` === normalized) {
            return true
          }
        }
      }
    }
    return false
  }

  /**
   * Cifra payloads individuais para uma lista de dispositivos alvo (buscando PreKeyBundles em lote
   * para os dispositivos que ainda não possuem sessão Signal ativa), retornando os nós `<to jid="..."><enc .../></to>`.
   *
   * @internal
   */
  private async encryptForDevices(
    entries: Array<{ jid: string; payload: Uint8Array; mediatype?: string }>,
    preloadedBundles: Record<string, RemotePreKeyBundle> = {}
  ): Promise<{ toNodes: BinaryNode[]; hasPkmsg: boolean; encryptedJids: string[] }> {
    if (!this.signal || entries.length === 0) {
      return { toNodes: [], hasPkmsg: false, encryptedJids: [] }
    }

    const missingSessionJids: string[] = []
    for (const entry of entries) {
      const canonical = normalizeDeviceJid(entry.jid)
      const addr = this.signal.jidToSignalAddress(canonical)
      const existing = await this.signal.getSession(addr)
      if (!existing && !preloadedBundles[canonical] && !preloadedBundles[entry.jid]) {
        if (!missingSessionJids.includes(canonical)) {
          missingSessionJids.push(canonical)
        }
      }
    }

    const fetchedBundles =
      missingSessionJids.length > 0 ? await this.fetchPreKeyBundles(missingSessionJids) : {}

    const toNodes: BinaryNode[] = []
    const encryptedJids: string[] = []
    let hasPkmsg = false

    for (const entry of entries) {
      const canonical = normalizeDeviceJid(entry.jid)
      const addr = this.signal.jidToSignalAddress(canonical)
      const existing = await this.signal.getSession(addr)
      const bundle = existing
        ? undefined
        : (preloadedBundles[canonical] ??
          preloadedBundles[entry.jid] ??
          fetchedBundles[canonical] ??
          fetchedBundles[entry.jid])

      if (!existing && !bundle) {
        continue
      }

      const encrypted = await this.signal.encryptMessage(
        canonical,
        entry.payload,
        bundle,
        this.auth?.creds
      )
      if (encrypted.type === 'pkmsg') {
        hasPkmsg = true
      }

      const encAttrs: Record<string, string | number | undefined> = {
        v: '2',
        type: encrypted.type,
        ...(entry.mediatype ? { mediatype: entry.mediatype } : {}),
      }

      toNodes.push(
        BinaryProtocol.createNode('to', { jid: canonical }, [
          BinaryProtocol.createNode('enc', encAttrs, encrypted.ciphertext),
        ])
      )
      encryptedJids.push(canonical)
    }

    return { toNodes, hasPkmsg, encryptedJids }
  }

  /**
   * Envia qualquer tipo de mensagem com criptografia ponta-a-ponta Signal E2EE, upload de mídia na CDN da Meta,
   * recursos anti-ban, simulação humana e fila inteligente de rate limiting.
   *
   * Suporta texto (com `linkPreview`), imagem, vídeo/GIF/PTV, áudio/PTT (com `seconds`), figurinha (`sticker`),
   * figurinha com áudio (`audioSticker`), documentos, localização, contatos e reações.
   *
   * @param jid - O identificador JID de destino (ex: `5511999999999@s.whatsapp.net` ou `123456-789@g.us`).
   * @param content - Conteúdo da mensagem: texto simples em string ou objeto estruturado (`{ text }`, `{ image }`, `{ audio }`, `{ sticker }`, etc).
   * @param options - Opções adicionais de envio (`quoted`, `timestamp`, `remoteBundle`, `uploadMedia`).
   * @returns Objeto `SendMessageResult` contendo `key` (`{ id, remoteJid, fromMe }`), `messageTimestamp`, `messageId` e `message`.
   * @example
   * ```ts
   * const result = await client.sendMessage('5511999999999@s.whatsapp.net', {
   *   text: 'Confira a documentação: https://cdwa.cdteambr.com/',
   *   linkPreview: {
   *     title: 'CDWA Docs',
   *     canonicalUrl: 'https://cdwa.cdteambr.com/'
   *   }
   * })
   * console.log(result.key.id, result.messageTimestamp)
   * ```
   */
  async sendMessage(
    jid: string,
    content: AnyMessageContent | string,
    options: MessageOptions = {}
  ): Promise<SendMessageResult> {
    const shouldRateLimit = this.config.safety?.rateLimit ?? true

    if (shouldRateLimit) {
      return this.safeQueue.enqueue(async () => {
        return this.internalSendMessage(jid, content, options)
      })
    }

    return this.internalSendMessage(jid, content, options)
  }

  /**
   * Faz o upload criptografado da mídia (quando aplicável) uma única vez na CDN da Meta e retorna
   * um novo `AnyMessageContent` já preenchido com `uploadedMedia` para reutilização em múltiplos envios.
   */
  public async prepareMediaUpload(
    content: AnyMessageContent,
    uploadMedia?: MediaUploadFn
  ): Promise<AnyMessageContent> {
    const uploader: MediaUploadFn =
      uploadMedia ??
      ((encrypted: EncryptedMediaResult, mediaType: MediaType) =>
        this.waUploadToServer(encrypted, mediaType))
    return MessageBuilder.prepareMediaUpload(content, uploader)
  }

  /**
   * Envia o mesmo conteúdo para múltiplos JIDs realizando o upload da mídia apenas uma vez na CDN da Meta.
   */
  public async sendMessageBatch(
    jids: string[],
    content: AnyMessageContent,
    options?: MessageOptions & { delayMs?: number }
  ): Promise<Array<{ jid: string; result?: SendMessageResult; error?: Error }>> {
    if (jids.length === 0) {
      return []
    }

    const { delayMs, ...messageOptions } = options ?? {}
    const preparedContent = await this.prepareMediaUpload(content, messageOptions.uploadMedia)
    const results: Array<{ jid: string; result?: SendMessageResult; error?: Error }> = []

    for (let i = 0; i < jids.length; i++) {
      const jid = jids[i]!
      if (i > 0 && delayMs !== undefined && delayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, delayMs))
      }

      try {
        const result = await this.sendMessage(jid, preparedContent, messageOptions)
        results.push({ jid, result })
      } catch (err) {
        results.push({
          jid,
          error: err instanceof Error ? err : new Error(String(err)),
        })
      }
    }

    return results
  }

  /**
   * Envia uma figurinha com áudio (Sound Sticker / `audioStickerMessage`, campo Protobuf `134`).
   *
   * Faz o upload criptografado na CDN da Meta tanto da figurinha WebP quanto da faixa de áudio
   * Ogg/Opus, injeta automaticamente o chunk EXIF com `sound-sha256` no WebP (quando aplicável)
   * e cifra o envelope completo via Signal E2EE (1:1 ou grupos).
   *
   * @param jid - O identificador JID de destino (ex: `5511999999999@s.whatsapp.net` ou `123456-789@g.us`).
   * @param payload - Dados da figurinha WebP + áudio Ogg/Opus e metadados opcionais (`seconds`, `emojis`, `packName`, etc.).
   * @param options - Opções adicionais de envio (`quoted`, `timestamp`, `remoteBundle`, `uploadMedia`).
   * @returns Objeto `SendMessageResult` contendo `key`, `messageTimestamp`, `messageId` e `message`.
   * @example
   * ```ts
   * const result = await client.sendAudioSticker('5511999999999@s.whatsapp.net', {
   *   sticker: webpBuffer,
   *   audio: opusBuffer,
   *   seconds: 4,
   *   emojis: ['🔊', '😂'],
   *   packName: 'Meus Sons',
   *   packPublisher: 'CDWA',
   * })
   * ```
   */
  async sendAudioSticker(
    jid: string,
    payload: AudioStickerPayload,
    options: MessageOptions = {}
  ): Promise<SendMessageResult> {
    return this.sendMessage(jid, { audioSticker: payload }, options)
  }

  /**
   * Apaga uma mensagem para todos os participantes do chat (`ProtocolMessage` com `type: ProtocolMessageType.REVOKE`).
   *
   * @param jid - JID do chat de destino (1:1 `@s.whatsapp.net`, `@lid` ou grupo `@g.us`).
   * @param key - Chave da mensagem a ser apagada (`id`, `remoteJid`, `fromMe`, `participant`).
   * @param options - Opções adicionais de envio (`timestamp`, `remoteBundle`, etc.).
   * @returns Objeto `SendMessageResult` da mensagem de protocolo enviada.
   * @example
   * ```ts
   * await sock.deleteMessage('5511999999999@s.whatsapp.net', {
   *   remoteJid: '5511999999999@s.whatsapp.net',
   *   id: '3EB0...',
   *   fromMe: true,
   * })
   * ```
   */
  public async deleteMessage(
    jid: string,
    key: MessageKeyInput,
    options?: MessageOptions
  ): Promise<SendMessageResult> {
    return this.sendMessage(
      jid,
      {
        delete: {
          ...key,
          remoteJid: key.remoteJid ?? jid,
        },
      },
      options
    )
  }

  /**
   * Edita o texto de uma mensagem enviada anteriormente (`ProtocolMessage` com `type: ProtocolMessageType.MESSAGE_EDIT`).
   *
   * @param jid - JID do chat de destino (1:1 `@s.whatsapp.net`, `@lid` ou grupo `@g.us`).
   * @param key - Chave da mensagem original a ser editada (`id`, `remoteJid`, `fromMe`, `participant`).
   * @param newText - Novo texto da mensagem.
   * @param options - Opções adicionais de envio (`autoLinkPreview`, `timestamp`, `remoteBundle`, etc.).
   * @returns Objeto `SendMessageResult` da mensagem de protocolo enviada.
   * @example
   * ```ts
   * await sock.editMessage(
   *   '5511999999999@s.whatsapp.net',
   *   { remoteJid: '5511999999999@s.whatsapp.net', id: '3EB0...', fromMe: true },
   *   'Texto corrigido'
   * )
   * ```
   */
  public async editMessage(
    jid: string,
    key: MessageKeyInput,
    newText: string,
    options?: MessageOptions
  ): Promise<SendMessageResult> {
    return this.sendMessage(
      jid,
      {
        edit: {
          ...key,
          remoteJid: key.remoteJid ?? jid,
        },
        text: newText,
      },
      options
    )
  }

  /**
   * Executa internamente o envio E2EE da mensagem após passar pela fila de rate limiting:
   * 1. Simula presença humana (`composing` / `recording`) quando habilitado.
   * 2. Monta o Protobuf `WAProto.Message` (fazendo upload de mídias criptografadas na CDN da Meta).
   * 3. Aplica padding WhatsApp + encriptação Signal (`pkmsg`/`msg` 1:1 ou `skmsg` em grupos).
   * 4. Transmite a stanza `<message><enc v="2" .../></message>` via WebSocket.
   *
   * @internal
   */
  private async internalSendMessage(
    jid: string,
    content: AnyMessageContent | string,
    options: MessageOptions = {}
  ): Promise<SendMessageResult> {
    if (!this.signal) {
      throw new Error('AuthenticationState must be provided before calling sendMessage()')
    }

    const normalizedContent: AnyMessageContent =
      typeof content === 'string' ? { text: content } : content

    const simulateBehavior = this.config.safety?.simulateHumanBehavior ?? true

    // 1. Simulação de presença antes do envio para evitar detecção anti-spam
    if (simulateBehavior) {
      if ('text' in normalizedContent) {
        const text = normalizedContent.text
        await this.sendPresenceUpdate(jid, 'composing')
        const duration = this.presence.calculateTypingDuration(text.length)
        await this.presence.sleep(duration)
      } else if ('audio' in normalizedContent) {
        await this.sendPresenceUpdate(jid, 'recording')
        await this.presence.sleep(1500)
      }
    }

    const messageId = options.messageId || MessageBuilder.generateMessageId()
    const messageTimestamp = options.timestamp || Math.floor(Date.now() / 1000)

    // 2. Constrói Protobuf + upload criptografado na CDN da Meta para mídias
    const uploadMedia =
      options.uploadMedia ??
      ((encrypted: EncryptedMediaResult, mediaType: MediaType) =>
        this.waUploadToServer(encrypted, mediaType))

    const { protoMessage, stanzaType, mediaTypeAttr, editAttr } =
      await MessageBuilder.buildProtoMessage(
        normalizedContent,
        {
          ...options,
          autoLinkPreview: options.autoLinkPreview ?? this.config.autoLinkPreview,
          uploadMedia,
        },
        jid
      )

    // 3. Serializa Protobuf + aplica padding WhatsApp + fan-out Multi-Device Signal E2EE
    const protoBytes = encodeWAMessage(protoMessage)
    const paddedPlaintext = padRandomMax16(protoBytes)

    const messageChildren: BinaryNode[] = []
    let shouldIncludeDeviceIdentity = false

    if (jid.endsWith('@g.us')) {
      const senderJid = this.getOwnGroupSenderJid()
      const { distributionBytes, isNew } = await this.getOrCreateGroupSenderKey(jid, senderJid)
      let senderKeyMemory: Record<string, boolean>

      if (isNew) {
        senderKeyMemory = {}
      } else {
        const memRecord = this.auth
          ? await this.auth.keys.get<Record<string, boolean>>('sender-key-memory', [jid])
          : {}
        this.knownSenderKeyMemoryGroups.add(jid)
        senderKeyMemory = { ...(memRecord[jid] ?? {}) }
      }

      const skmsgCiphertext = await this.signal.encryptSenderKeyMessage(
        jid,
        senderJid,
        paddedPlaintext
      )

      // Descobre participantes do grupo e seus dispositivos Multi-Device para distribuir a SenderKey pendente
      const metadata = await this.getCachedGroupMetadata(jid)
      const meId = this.auth?.creds.me?.id
      const meLid = this.auth?.creds.me?.lid
      const meBaseJid = meId ? normalizeUserJid(meId) : undefined
      const meLidBaseJid = this.normalizeLidUserJid(meLid)
      const ownQueryJid = meLidBaseJid ?? meBaseJid

      const participantUserJids: string[] = []
      for (const p of metadata.participants) {
        let resolvedJid = p.lid ? this.normalizeLidUserJid(p.lid) : undefined
        if (!resolvedJid) {
          const baseId = normalizeUserJid(p.id)
          if (baseId.endsWith('@lid')) {
            resolvedJid = baseId
          } else if (meBaseJid && meLidBaseJid && baseId === meBaseJid) {
            resolvedJid = meLidBaseJid
          } else {
            resolvedJid = await this.resolveUserJidToLid(baseId, false)
          }
        }
        if (resolvedJid && !participantUserJids.includes(resolvedJid)) {
          participantUserJids.push(resolvedJid)
        }
      }
      if (ownQueryJid && !participantUserJids.includes(ownQueryJid)) {
        participantUserJids.push(ownQueryJid)
      }

      const allGroupDevices = (await this.getUSyncDevices(participantUserJids)).filter(
        (devJid) => !this.isOwnCurrentDevice(devJid)
      )
      const devicesNeedingSenderKey = allGroupDevices.filter((devJid) => !senderKeyMemory[devJid])

      if (devicesNeedingSenderKey.length > 0) {
        const skdmPayload = padRandomMax16(
          encodeWAMessage({
            senderKeyDistributionMessage: {
              groupId: jid,
              axolotlSenderKeyDistributionMessage: distributionBytes,
            },
          })
        )

        const { toNodes, hasPkmsg, encryptedJids } = await this.encryptForDevices(
          devicesNeedingSenderKey.map((devJid) => ({
            jid: devJid,
            payload: skdmPayload,
          }))
        )

        if (hasPkmsg) {
          shouldIncludeDeviceIdentity = true
        }
        if (toNodes.length > 0) {
          messageChildren.push(BinaryProtocol.createNode('participants', {}, toNodes))
        }
        if (encryptedJids.length > 0 && this.auth) {
          for (const encJid of encryptedJids) {
            senderKeyMemory[encJid] = true
          }
          this.knownSenderKeyMemoryGroups.add(jid)
          await this.auth.keys.set({
            'sender-key-memory': {
              [jid]: senderKeyMemory,
            },
          })
        }
      }

      const skEncAttrs: Record<string, string | number | undefined> = {
        v: '2',
        type: 'skmsg',
        ...(mediaTypeAttr ? { mediatype: mediaTypeAttr } : {}),
      }
      messageChildren.push(BinaryProtocol.createNode('enc', skEncAttrs, skmsgCiphertext))
    } else {
      const destBaseJid = normalizeUserJid(jid)
      const destCanonicalJid = normalizeDeviceJid(jid)
      const meId = this.auth?.creds.me?.id
      const meLid = this.auth?.creds.me?.lid
      const meBaseJid = meId ? normalizeUserJid(meId) : undefined
      const meLidBaseJid = this.normalizeLidUserJid(meLid)
      const ownQueryJid = meLidBaseJid ?? meBaseJid
      const isSelfChat = Boolean(
        (meBaseJid && destBaseJid === meBaseJid) || (meLidBaseJid && destBaseJid === meLidBaseJid)
      )

      const recipientDevices: string[] = []
      const ownOtherDevices: string[] = []
      const preloadedBundles: Record<string, RemotePreKeyBundle> = {}

      if (options.remoteBundle) {
        preloadedBundles[destCanonicalJid] = options.remoteBundle
        if (isSelfChat) {
          if (!this.isOwnCurrentDevice(destCanonicalJid)) {
            ownOtherDevices.push(destCanonicalJid)
          }
        } else {
          recipientDevices.push(destCanonicalJid)
        }
      } else {
        let destQueryJid = destBaseJid
        if (isSelfChat) {
          destQueryJid = ownQueryJid ?? destBaseJid
        } else if (destBaseJid.endsWith('@s.whatsapp.net')) {
          destQueryJid = await this.resolveUserJidToLid(destBaseJid, true)
        }

        const queryJids = isSelfChat
          ? [destQueryJid]
          : [destQueryJid, ...(ownQueryJid && ownQueryJid !== destQueryJid ? [ownQueryJid] : [])]
        const discoveredDevices = await this.getUSyncDevices(queryJids)

        for (const rawDev of discoveredDevices) {
          const dev = normalizeDeviceJid(rawDev)
          if (this.isOwnCurrentDevice(dev)) {
            continue
          }
          const devBase = normalizeUserJid(dev)
          if (isSelfChat) {
            if (!ownOtherDevices.includes(dev)) {
              ownOtherDevices.push(dev)
            }
          } else if (devBase === destQueryJid || devBase === destBaseJid) {
            if (!recipientDevices.includes(dev)) {
              recipientDevices.push(dev)
            }
          } else if (
            (meBaseJid && devBase === meBaseJid) ||
            (meLidBaseJid && devBase === meLidBaseJid)
          ) {
            if (!ownOtherDevices.includes(dev)) {
              ownOtherDevices.push(dev)
            }
          }
        }

        if (!isSelfChat && recipientDevices.length === 0) {
          recipientDevices.push(destQueryJid !== destBaseJid ? destQueryJid : destCanonicalJid)
        }
      }

      const devicePayloads: Array<{ jid: string; payload: Uint8Array; mediatype?: string }> = []
      for (const devJid of recipientDevices) {
        devicePayloads.push({
          jid: devJid,
          payload: paddedPlaintext,
          mediatype: mediaTypeAttr,
        })
      }

      if (ownOtherDevices.length > 0) {
        const paddedDeviceSent = padRandomMax16(
          encodeWAMessage({
            deviceSentMessage: {
              destinationJid: jid,
              message: protoMessage,
            },
          })
        )
        for (const ownDevJid of ownOtherDevices) {
          devicePayloads.push({
            jid: ownDevJid,
            payload: paddedDeviceSent,
            mediatype: mediaTypeAttr,
          })
        }
      }

      const { toNodes, hasPkmsg } = await this.encryptForDevices(devicePayloads, preloadedBundles)
      if (toNodes.length === 0) {
        throw new Error(`Failed to encrypt message for ${jid}: no valid target device sessions or PreKeyBundles`)
      }

      shouldIncludeDeviceIdentity = hasPkmsg
      messageChildren.push(BinaryProtocol.createNode('participants', {}, toNodes))
    }

    // 4. Anexa `<device-identity>` sempre que houver qualquer `<enc type="pkmsg">` (nova sessão X3DH)
    if (shouldIncludeDeviceIdentity && this.auth?.creds.account) {
      const encodedIdentity = encodeSignedDeviceIdentity(this.auth.creds.account, true)
      if (encodedIdentity.length > 0) {
        messageChildren.push(BinaryProtocol.createNode('device-identity', {}, encodedIdentity))
      }
    }

    const messageNode = BinaryProtocol.createNode(
      'message',
      {
        id: messageId,
        to: jid,
        type: stanzaType,
        t: String(messageTimestamp),
        ...(editAttr ? { edit: editAttr } : {}),
      },
      messageChildren
    )

    this.socket.sendNode(messageNode)

    // 5. Finaliza estado de presença
    if (simulateBehavior && ('text' in normalizedContent || 'audio' in normalizedContent)) {
      await this.sendPresenceUpdate(jid, 'paused')
    }

    return {
      messageId,
      key: {
        id: messageId,
        remoteJid: jid,
        fromMe: true,
      },
      messageTimestamp,
      message: protoMessage,
    }
  }

  /**
   * Desvincula o dispositivo conectado diretamente nos servidores do WhatsApp (`remove-companion-device`),
   * limpa o estado de registro das credenciais locais e encerra o socket WebSocket com `DisconnectReason.loggedOut` (401).
   *
   * Diferente de `disconnect()`, que apenas fecha o WebSocket localmente preservando o pareamento,
   * `logout()` notifica o WhatsApp para remover este aparelho da lista de "Aparelhos Conectados" no celular.
   *
   * @param msg - Mensagem opcional de motivo do logout associada ao `DisconnectError` emitido em `connection.update`.
   * @param options - Opções adicionais como `timeoutMs` para aguardar a confirmação do servidor antes de fechar o socket.
   * @example
   * ```ts
   * await sock.logout('Desconectado pelo usuário')
   * ```
   */
  async logout(msg?: string, options: LogoutOptions = {}): Promise<void> {
    const jid = this.auth?.creds.me?.id
    const timeoutMs = options.timeoutMs ?? 3000

    this.isManualDisconnect = true
    this.clearReconnectTimers()
    this.clearHistorySyncTimer()
    this.clearPassiveIqRetryTimer()
    this.isPassiveActive = false
    this.reconnectAttempts = 0
    this.isLoggingOut = true
    try {
      if (jid) {
        const iqId = `logout-${Date.now()}-${Math.floor(Math.random() * 10000)}`
        const logoutNode = BinaryProtocol.createNode(
          'iq',
          {
            to: 's.whatsapp.net',
            type: 'set',
            id: iqId,
            xmlns: 'md',
          },
          [
            BinaryProtocol.createNode('remove-companion-device', {
              jid,
              reason: 'user_initiated',
            }),
          ]
        )

        let sent = false
        try {
          this.socket.sendNode(logoutNode)
          sent = true
        } catch {
          // Socket já fechado ou handshake incompleto — segue para limpeza local e encerramento
        }

        if (sent) {
          await this.waitForLogoutAck(iqId, timeoutMs)
        }
      }
    } finally {
      if (this.auth) {
        const credsUpdate: Partial<AuthenticationCreds> = {
          registered: false,
          me: undefined,
          pairingCode: undefined,
        }
        try {
          await this.updateCreds(credsUpdate)
        } catch (err) {
          this.emit('error', err instanceof Error ? err : new Error(String(err)))
          this.emit('creds.update', credsUpdate)
        }
      }

      this.isLoggingOut = false
      this.processedMessageIds.clear()
      this.msgRetryCounterMap.clear()
      this.sessionPurgeCooldownMap.clear()
      this.preKeyHealthCooldownUntil = 0
      this.resolvedPhoneCache.clear()
      this.historySyncLidLookupCache.clear()
      this.userDevicesCache.clear()
      this.groupMetadataCache.clear()
      this.knownSenderKeyMemoryGroups.clear()
      const logoutError = new DisconnectError(
        DisconnectReason.loggedOut,
        msg || 'Intentional Logout',
        'user_initiated'
      )
      this.socket.disconnect(logoutError)
    }
  }

  /**
   * Aguarda a confirmação de desvinculação (`<iq id="...">`), fechamento do socket pelo servidor
   * ou expiração do timeout configurado.
   *
   * @param iqId - Identificador único da stanza IQ de logout enviada.
   * @param timeoutMs - Limite máximo de espera em milissegundos.
   * @internal
   */
  private waitForLogoutAck(iqId: string, timeoutMs: number): Promise<void> {
    if (timeoutMs <= 0) {
      return Promise.resolve()
    }

    return new Promise((resolve) => {
      let settled = false

      const finish = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this.socket.off('node', onNode)
        this.socket.off('connection.update', onConnectionUpdate)
        resolve()
      }

      const onNode = (node: BinaryNode) => {
        if (node.tag === 'iq' && node.attrs.id === iqId) {
          finish()
        }
      }

      const onConnectionUpdate = (update: ConnectionUpdate) => {
        if (update.connection === 'close') {
          finish()
        }
      }

      const timer = setTimeout(finish, timeoutMs)
      this.socket.on('node', onNode)
      this.socket.on('connection.update', onConnectionUpdate)
    })
  }

  /**
   * Encerra a conexão com o servidor WebSocket do WhatsApp e limpa todos os timers e ouvintes ativos.
   *
   * @param error - Erro de desconexão opcional a ser propagado em `lastDisconnect.error`.
   * @example
   * ```ts
   * client.disconnect()
   * ```
   */
  disconnect(error?: DisconnectError | Error): void {
    this.isManualDisconnect = true
    this.clearReconnectTimers()
    this.clearHistorySyncTimer()
    this.clearPassiveIqRetryTimer()
    this.isPassiveActive = false
    this.reconnectAttempts = 0
    this.clearQrTimer()
    this.socket.disconnect(error)
  }
}

/**
 * Factory function para inicialização ergonômica estilo Baileys: `makeWASocket`.
 *
 * @param config - Configurações opcionais do cliente WhatsApp (auth, timeouts, safety, etc).
 * @returns Instância configurada do cliente `WhatsAppClient`.
 * @example
 * ```ts
 * import makeWASocket, { useSecureAuthState } from 'cdwa'
 *
 * const auth = await useSecureAuthState('./auth_info')
 * const sock = makeWASocket({
 *   auth,
 *   safety: {
 *     rateLimit: true,
 *     simulateHumanBehavior: true
 *   }
 * })
 * ```
 */
export function makeWASocket(config: SocketConfig = {}): WhatsAppClient {
  return new WhatsAppClient(config)
}

export {
  buildAckNode,
  buildDeliveryReceiptNode,
  buildHistorySyncEvent,
  buildRetryReceiptNode,
  encodeBigEndian,
  parsePresenceNode,
  parseReceiptNode,
  parseGroupNotificationNode,
  parseContactAndChatNotificationNode,
  type BuildRetryReceiptOptions,
  type MessageUpdateItem,
  type MessageUpdateEvent,
  type MessageDeleteEvent,
  type PresenceData,
  type PresenceUpdateEvent,
  type Contact,
  type Chat,
  type GroupParticipantsAction,
  type GroupParticipantsUpdateEvent,
  type GroupUpdate,
  type MessagingHistoryCompleteEvent,
  type MessagingHistorySetEvent,
  type RetryReceiptKeysBundle,
} from './events.js'
export {
  normalizeUserJid,
  normalizeDeviceJid,
  createOnWhatsAppQueryNode,
  parseOnWhatsAppResponse,
  createUSyncDevicesQueryNode,
  parseUSyncDevicesResponse,
  createProfilePictureQueryNode,
  parseProfilePictureResponse,
  extractGroupMetadata,
  createGroupMetadataQueryNode,
  createGroupFetchAllParticipatingQueryNode,
  createGroupLeaveQueryNode,
  type OnWhatsAppResult,
  type GroupParticipant,
  type GroupMetadata,
} from './queries.js'
export {
  BufferJSON,
  initAuthCreds,
  useSecureAuthState,
  makeCacheableSignalKeyStore,
  type SerializedBufferJSON,
  type CacheStore,
  type CacheableKeyStoreOptions,
} from '../auth/index.js'
export {
  DisconnectReason,
  type DisconnectReasonType,
  DisconnectError,
  shouldReconnect,
  isLoggedOut,
  getDisconnectStatusCode,
  DEFAULT_WA_VERSION,
  DEFAULT_WA_BROWSER,
  WA_WEB_SW_URL,
  fetchLatestWaWebVersion,
  formatWAVersion,
  getCompanionPlatformId,
  buildClientPayload,
  type WAVersionFetchResult,
} from '../socket/index.js'
export * from './appState.js'
