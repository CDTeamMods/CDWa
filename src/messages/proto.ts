import protobuf from 'protobufjs'
import { gunzipSync, inflateSync } from 'zlib'
import type { BinaryNode } from '../types/index.js'

/**
 * Códigos de status de entrega/leitura de mensagens no WhatsApp Web.
 */
export const WAMessageStatus = {
  ERROR: 0,
  PENDING: 1,
  SERVER_ACK: 2,
  DELIVERY_ACK: 3,
  READ: 4,
  PLAYED: 5,
} as const

export type WAMessageStatusValue = (typeof WAMessageStatus)[keyof typeof WAMessageStatus]

/**
 * Tipos de `ProtocolMessage` do WhatsApp Web Multi-Device.
 */
export const ProtocolMessageType = {
  REVOKE: 0,
  EPHEMERAL_SETTING: 3,
  HISTORY_SYNC_NOTIFICATION: 5,
  APP_STATE_SYNC_KEY_SHARE: 6,
  MESSAGE_EDIT: 14,
  PEER_DATA_OPERATION_REQUEST_MESSAGE: 16,
} as const

export type ProtocolMessageTypeValue =
  (typeof ProtocolMessageType)[keyof typeof ProtocolMessageType]

/**
 * Tipos de lotes de sincronização de histórico (`HistorySync.HistorySyncType`).
 */
export const HistorySyncType = {
  INITIAL_BOOTSTRAP: 0,
  INITIAL_STATUS_V3: 1,
  FULL: 2,
  RECENT: 3,
  PUSH_NAME: 4,
  NON_BLOCKING_DATA: 5,
  ON_DEMAND: 6,
} as const

export type HistorySyncTypeValue = (typeof HistorySyncType)[keyof typeof HistorySyncType]

/**
 * Códigos de stub emitidos em `WAMessage.messageStubType` (compatíveis com o protocolo WhatsApp Web / Baileys).
 */
export const MessageStubType = {
  UNKNOWN: 0,
  REVOKE: 1,
  /** Falha na decriptação Signal E2EE (Bad MAC, Invalid PreKey ID, No matching sessions, etc.) */
  CIPHERTEXT: 2,
  FUTUREPROOF: 3,
} as const

export type MessageStubTypeValue = (typeof MessageStubType)[keyof typeof MessageStubType]

/**
 * Chave identificadora única de uma mensagem no WhatsApp Web.
 */
export interface WAMessageKey {
  remoteJid: string
  fromMe: boolean
  id: string
  participant?: string
  remoteJidAlt?: string
  participantAlt?: string
}

/**
 * Metadados contextuais de resposta/citação e menções presentes nas mensagens do WhatsApp.
 */
export interface WAContextInfo {
  stanzaId?: string
  participant?: string
  quotedMessage?: WAMessageContent
  remoteJid?: string
  mentionedJid?: string[]
  forwardingScore?: number
  isForwarded?: boolean
}

export interface WASenderKeyDistributionMessage {
  groupId?: string
  axolotlSenderKeyDistributionMessage?: Uint8Array
}

export interface WAExtendedTextMessage {
  text?: string
  matchedText?: string
  canonicalUrl?: string
  description?: string
  title?: string
  jpegThumbnail?: Uint8Array
  contextInfo?: WAContextInfo
}

export interface WAImageMessage {
  url?: string
  mimetype?: string
  caption?: string
  fileSha256?: Uint8Array
  fileLength?: number
  height?: number
  width?: number
  mediaKey?: Uint8Array
  fileEncSha256?: Uint8Array
  directPath?: string
  mediaKeyTimestamp?: number
  jpegThumbnail?: Uint8Array
  contextInfo?: WAContextInfo
  viewOnce?: boolean
}

export interface WAVideoMessage {
  url?: string
  mimetype?: string
  fileSha256?: Uint8Array
  fileLength?: number
  seconds?: number
  mediaKey?: Uint8Array
  caption?: string
  gifPlayback?: boolean
  height?: number
  width?: number
  fileEncSha256?: Uint8Array
  directPath?: string
  mediaKeyTimestamp?: number
  jpegThumbnail?: Uint8Array
  contextInfo?: WAContextInfo
  viewOnce?: boolean
}

export interface WAAudioMessage {
  url?: string
  mimetype?: string
  fileSha256?: Uint8Array
  fileLength?: number
  seconds?: number
  ptt?: boolean
  mediaKey?: Uint8Array
  fileEncSha256?: Uint8Array
  directPath?: string
  mediaKeyTimestamp?: number
  contextInfo?: WAContextInfo
  waveform?: Uint8Array
}

export interface WADocumentMessage {
  url?: string
  mimetype?: string
  title?: string
  fileSha256?: Uint8Array
  fileLength?: number
  pageCount?: number
  mediaKey?: Uint8Array
  fileName?: string
  fileEncSha256?: Uint8Array
  directPath?: string
  mediaKeyTimestamp?: number
  jpegThumbnail?: Uint8Array
  contextInfo?: WAContextInfo
  caption?: string
}

export interface WALocationMessage {
  degreesLatitude?: number
  degreesLongitude?: number
  name?: string
  address?: string
  url?: string
  jpegThumbnail?: Uint8Array
  contextInfo?: WAContextInfo
}

export interface WAContactMessage {
  displayName?: string
  vcard?: string
  contextInfo?: WAContextInfo
}

export interface WAContactsArrayMessage {
  displayName?: string
  contacts?: WAContactMessage[]
  contextInfo?: WAContextInfo
}

export interface WAReactionMessage {
  key?: Partial<WAMessageKey>
  text?: string
  senderTimestampMs?: number
}

export interface WAStickerMessage {
  url?: string
  fileSha256?: Uint8Array
  fileEncSha256?: Uint8Array
  mediaKey?: Uint8Array
  mimetype?: string
  height?: number
  width?: number
  directPath?: string
  fileLength?: number
  mediaKeyTimestamp?: number
  isAnimated?: boolean
  contextInfo?: WAContextInfo
  /** Emojis associados à figurinha (campo Protobuf 25) */
  emojis?: string
  /** Áudio embutido para figurinhas com som (campo Protobuf 26) */
  audioMessage?: WAAudioMessage
}

export interface WAHistorySyncOnDemandRequest {
  chatJid?: string
  oldestMsgId?: string
  oldestMsgFromMe?: boolean
  onDemandMsgCount?: number
  oldestMsgTimestampMs?: number
}

export interface WAPlaceholderMessageResendRequest {
  messageKey?: Partial<WAMessageKey>
}

export interface WAPeerDataOperationRequestMessage {
  peerDataOperationRequestType?: number
  placeholderMessageResendRequest?: WAPlaceholderMessageResendRequest[]
  historySyncOnDemandRequest?: WAHistorySyncOnDemandRequest
}

export interface WAHistorySyncNotification {
  fileSha256?: Uint8Array
  fileLength?: number
  mediaKey?: Uint8Array
  fileEncSha256?: Uint8Array
  directPath?: string
  syncType?: HistorySyncTypeValue | number
  chunkOrder?: number
  originalMessageId?: string
  progress?: number
  oldestMsgInChunkTimestampSec?: number
  initialHistBootstrapInlinePayload?: Uint8Array
  peerDataOperationRequestId?: string
}

export interface WAHistorySyncConversation {
  id: string
  name?: string
  unreadCount?: number
  conversationTimestamp?: number
  archived?: boolean
  pnJid?: string
  lidJid?: string
  messages: WAMessage[]
}

export interface WAHistorySync {
  syncType: HistorySyncTypeValue | number
  conversations: WAHistorySyncConversation[]
  pushnames: Array<{ id: string; pushname?: string }>
  phoneNumberToLidMappings: Array<{ lidJid: string; pnJid: string }>
  progress?: number
}

export interface WAAppStateSyncKeyId {
  keyId?: Uint8Array
}

export interface WAAppStateSyncKeyFingerprint {
  rawId?: number
  currentIndex?: number
  deviceIndexes?: number[]
}

export interface WAAppStateSyncKeyData {
  keyData?: Uint8Array
  fingerprint?: WAAppStateSyncKeyFingerprint
  timestamp?: number
}

export interface WAAppStateSyncKey {
  keyId?: WAAppStateSyncKeyId
  keyData?: WAAppStateSyncKeyData
}

export interface WAAppStateSyncKeyShare {
  keys?: WAAppStateSyncKey[]
}

export interface WAProtocolMessage {
  key?: Partial<WAMessageKey>
  type?: number
  historySyncNotification?: WAHistorySyncNotification
  appStateSyncKeyShare?: WAAppStateSyncKeyShare
  editedMessage?: WAMessageContent
  timestampMs?: number
  peerDataOperationRequestMessage?: WAPeerDataOperationRequestMessage
}

export interface WADeviceSentMessage {
  destinationJid?: string
  message?: WAMessageContent
}

export interface WAFutureProofMessage {
  message?: WAMessageContent
}

export interface WALiveLocationMessage {
  degreesLatitude?: number
  degreesLongitude?: number
  accuracyInMeters?: number
  speedInMps?: number
  degreesClockwiseFromMagneticNorth?: number
  caption?: string
  sequenceNumber?: number
  timeOffset?: number
  jpegThumbnail?: Uint8Array
  contextInfo?: WAContextInfo
}

export interface WAHydratedQuickReplyButton {
  displayText?: string
  id?: string
}

export interface WAHydratedURLButton {
  displayText?: string
  url?: string
}

export interface WAHydratedCallButton {
  displayText?: string
  phoneNumber?: string
}

export interface WAHydratedTemplateButton {
  quickReplyButton?: WAHydratedQuickReplyButton
  urlButton?: WAHydratedURLButton
  callButton?: WAHydratedCallButton
  index?: number
}

export interface WAFourRowTemplate {
  documentMessage?: WADocumentMessage
  imageMessage?: WAImageMessage
  videoMessage?: WAVideoMessage
  locationMessage?: WALocationMessage
}

export interface WAHydratedFourRowTemplate {
  documentMessage?: WADocumentMessage
  hydratedTitleText?: string
  imageMessage?: WAImageMessage
  videoMessage?: WAVideoMessage
  locationMessage?: WALocationMessage
  hydratedContentText?: string
  hydratedFooterText?: string
  hydratedButtons?: WAHydratedTemplateButton[]
  templateId?: string
}

export interface WATemplateMessage {
  fourRowTemplate?: WAFourRowTemplate
  hydratedFourRowTemplate?: WAHydratedFourRowTemplate
  contextInfo?: WAContextInfo
  hydratedTemplate?: WAHydratedFourRowTemplate
  interactiveMessageTemplate?: WAInteractiveMessage
  templateId?: string
}

export interface WAGroupInviteMessage {
  groupJid?: string
  inviteCode?: string
  inviteExpiration?: number
  groupName?: string
  jpegThumbnail?: Uint8Array
  caption?: string
  contextInfo?: WAContextInfo
  groupType?: number
}

export interface WATemplateButtonReplyMessage {
  selectedId?: string
  selectedDisplayText?: string
  contextInfo?: WAContextInfo
  selectedIndex?: number
}

export interface WAProductSnapshot {
  productImage?: WAImageMessage
  productId?: string
  title?: string
  description?: string
  currencyCode?: string
  priceAmount1000?: number
  retailerId?: string
  url?: string
  productImageCount?: number
  firstImageId?: string
  salePriceAmount1000?: number
}

export interface WACatalogSnapshot {
  catalogImage?: WAImageMessage
  title?: string
  description?: string
}

export interface WAProductMessage {
  product?: WAProductSnapshot
  businessOwnerJid?: string
  catalog?: WACatalogSnapshot
  body?: string
  footer?: string
  contextInfo?: WAContextInfo
}

export interface WAListRow {
  title?: string
  description?: string
  rowId?: string
}

export interface WAListSection {
  title?: string
  rows?: WAListRow[]
}

export interface WAListMessage {
  title?: string
  description?: string
  buttonText?: string
  listType?: number
  sections?: WAListSection[]
  footerText?: string
  contextInfo?: WAContextInfo
}

export interface WAOrderMessage {
  orderId?: string
  thumbnail?: Uint8Array
  itemCount?: number
  status?: number
  surface?: number
  message?: string
  orderTitle?: string
  sellerJid?: string
  token?: string
  totalAmount1000?: number
  totalCurrencyCode?: string
  contextInfo?: WAContextInfo
}

export interface WAListSingleSelectReply {
  selectedRowId?: string
}

export interface WAListResponseMessage {
  title?: string
  listType?: number
  singleSelectReply?: WAListSingleSelectReply
  contextInfo?: WAContextInfo
  description?: string
}

export interface WAButtonText {
  displayText?: string
}

export interface WAButtonNativeFlowInfo {
  name?: string
  paramsJson?: string
}

export interface WAButton {
  buttonId?: string
  buttonText?: WAButtonText
  type?: number
  nativeFlowInfo?: WAButtonNativeFlowInfo
}

export interface WAButtonsMessage {
  documentMessage?: WADocumentMessage
  text?: string
  imageMessage?: WAImageMessage
  videoMessage?: WAVideoMessage
  locationMessage?: WALocationMessage
  contentText?: string
  footerText?: string
  contextInfo?: WAContextInfo
  buttons?: WAButton[]
  headerType?: number
}

export interface WAButtonsResponseMessage {
  selectedButtonId?: string
  selectedDisplayText?: string
  contextInfo?: WAContextInfo
  type?: number
}

export interface WAInteractiveMessageHeader {
  title?: string
  subtitle?: string
  documentMessage?: WADocumentMessage
  imageMessage?: WAImageMessage
  hasMediaAttachment?: boolean
  jpegThumbnail?: Uint8Array
  videoMessage?: WAVideoMessage
  locationMessage?: WALocationMessage
  productMessage?: WAProductMessage
}

export interface WAInteractiveMessageBody {
  text?: string
}

export interface WAInteractiveMessageFooter {
  text?: string
}

export interface WANativeFlowButton {
  name?: string
  buttonParamsJson?: string
}

export interface WANativeFlowMessage {
  buttons?: WANativeFlowButton[]
  messageParamsJson?: string
  messageVersion?: number
}

export interface WACarouselMessage {
  cards?: WAInteractiveMessage[]
  messageVersion?: number
}

export interface WAInteractiveMessage {
  header?: WAInteractiveMessageHeader
  body?: WAInteractiveMessageBody
  footer?: WAInteractiveMessageFooter
  nativeFlowMessage?: WANativeFlowMessage
  carouselMessage?: WACarouselMessage
  contextInfo?: WAContextInfo
}

export interface WAInteractiveResponseBody {
  text?: string
  format?: number
}

export interface WANativeFlowResponseMessage {
  name?: string
  paramsJson?: string
  version?: number
}

export interface WAInteractiveResponseMessage {
  body?: WAInteractiveResponseBody
  nativeFlowResponseMessage?: WANativeFlowResponseMessage
  contextInfo?: WAContextInfo
}

export interface WAPollOption {
  optionName?: string
}

export interface WAPollCreationMessage {
  encKey?: Uint8Array
  name?: string
  options?: WAPollOption[]
  selectableOptionsCount?: number
  contextInfo?: WAContextInfo
}

export interface WAPollEncValue {
  encPayload?: Uint8Array
  encIv?: Uint8Array
}

export interface WAPollUpdateMessage {
  pollCreationMessageKey?: Partial<WAMessageKey>
  vote?: WAPollEncValue
  senderTimestampMs?: number
}

export interface WAAlbumMessage {
  expectedImageCount?: number
  expectedVideoCount?: number
  contextInfo?: WAContextInfo
}

/**
 * Representação estruturada do Protobuf `WAProto.Message` decodificado após a decriptação E2EE.
 */
export interface WAMessageContent {
  conversation?: string
  senderKeyDistributionMessage?: WASenderKeyDistributionMessage
  imageMessage?: WAImageMessage
  contactMessage?: WAContactMessage
  locationMessage?: WALocationMessage
  extendedTextMessage?: WAExtendedTextMessage
  documentMessage?: WADocumentMessage
  audioMessage?: WAAudioMessage
  videoMessage?: WAVideoMessage
  protocolMessage?: WAProtocolMessage
  contactsArrayMessage?: WAContactsArrayMessage
  liveLocationMessage?: WALiveLocationMessage
  templateMessage?: WATemplateMessage
  stickerMessage?: WAStickerMessage
  groupInviteMessage?: WAGroupInviteMessage
  templateButtonReplyMessage?: WATemplateButtonReplyMessage
  productMessage?: WAProductMessage
  deviceSentMessage?: WADeviceSentMessage
  listMessage?: WAListMessage
  viewOnceMessage?: WAFutureProofMessage
  orderMessage?: WAOrderMessage
  listResponseMessage?: WAListResponseMessage
  ephemeralMessage?: WAFutureProofMessage
  buttonsMessage?: WAButtonsMessage
  buttonsResponseMessage?: WAButtonsResponseMessage
  interactiveMessage?: WAInteractiveMessage
  reactionMessage?: WAReactionMessage
  interactiveResponseMessage?: WAInteractiveResponseMessage
  pollCreationMessage?: WAPollCreationMessage
  pollUpdateMessage?: WAPollUpdateMessage
  documentWithCaptionMessage?: WAFutureProofMessage
  viewOnceMessageV2?: WAFutureProofMessage
  editedMessage?: WAFutureProofMessage
  viewOnceMessageV2Extension?: WAFutureProofMessage
  pollCreationMessageV2?: WAPollCreationMessage
  pollCreationMessageV3?: WAPollCreationMessage
  ptvMessage?: WAVideoMessage
  albumMessage?: WAAlbumMessage
  /** Envelope FutureProof para figurinhas com áudio (campo Protobuf 134) */
  audioStickerMessage?: WAFutureProofMessage
}

/**
 * Mensagem estruturada emitida no evento `'messages.upsert'` (compatível com o padrão WhatsApp Web / Baileys).
 */
export interface WAMessage {
  key: WAMessageKey
  message?: WAMessageContent
  messageTimestamp: number
  pushName?: string
  verifiedBizName?: string
  broadcast?: boolean
  messageStubType?: MessageStubTypeValue
  messageStubParameters?: string[]
  /** Stanza WABinary original recebida do servidor (útil para inspeção avançada) */
  rawNode?: BinaryNode
}

/**
 * Tipo de evento de entrega em `'messages.upsert'`:
 * - `'notify'`: mensagem nova em tempo real
 * - `'append'`: mensagem offline, sincronização de histórico ou sincronização entre dispositivos (peer)
 */
export type MessageUpsertType = 'notify' | 'append'

/**
 * Payload estruturado emitido pelo cliente CDWA no evento `'messages.upsert'`.
 */
export interface MessagesUpsertEvent {
  messages: WAMessage[]
  type: MessageUpsertType
  requestId?: string
}

function readUint64AsNumber(reader: protobuf.Reader): number {
  const value = reader.uint64()
  return typeof value === 'number' ? value : protobuf.util.LongBits.from(value).toNumber(true)
}

function readInt64AsNumber(reader: protobuf.Reader): number {
  const value = reader.int64()
  return typeof value === 'number' ? value : protobuf.util.LongBits.from(value).toNumber(false)
}

function decodeMessageKey(bytes: Uint8Array): Partial<WAMessageKey> {
  const reader = protobuf.Reader.create(bytes)
  const key: Partial<WAMessageKey> = {}
  while (reader.pos < reader.len) {
    const tag = reader.uint32()
    const field = tag >>> 3
    const wire = tag & 7
    if (field === 1 && wire === 2) key.remoteJid = reader.string()
    else if (field === 2 && wire === 0) key.fromMe = reader.bool()
    else if (field === 3 && wire === 2) key.id = reader.string()
    else if (field === 4 && wire === 2) key.participant = reader.string()
    else reader.skipType(wire)
  }
  return key
}

function encodeMessageKey(key: Partial<WAMessageKey>): Uint8Array {
  const writer = protobuf.Writer.create()
  if (key.remoteJid !== undefined) writer.uint32(10).string(key.remoteJid)
  if (key.fromMe !== undefined) writer.uint32(16).bool(key.fromMe)
  if (key.id !== undefined) writer.uint32(26).string(key.id)
  if (key.participant !== undefined) writer.uint32(34).string(key.participant)
  return writer.finish()
}

function decodeContextInfo(bytes: Uint8Array): WAContextInfo {
  const reader = protobuf.Reader.create(bytes)
  const ctx: WAContextInfo = {}
  while (reader.pos < reader.len) {
    const tag = reader.uint32()
    const field = tag >>> 3
    const wire = tag & 7
    if (field === 1 && wire === 2) ctx.stanzaId = reader.string()
    else if (field === 2 && wire === 2) ctx.participant = reader.string()
    else if (field === 3 && wire === 2) ctx.quotedMessage = decodeWAMessage(reader.bytes())
    else if (field === 4 && wire === 2) ctx.remoteJid = reader.string()
    else if (field === 15 && wire === 2) {
      if (!ctx.mentionedJid) ctx.mentionedJid = []
      ctx.mentionedJid.push(reader.string())
    } else if (field === 21 && wire === 0) {
      ctx.forwardingScore = reader.uint32()
    } else if (field === 22 && wire === 0) {
      ctx.isForwarded = reader.bool()
    } else {
      reader.skipType(wire)
    }
  }
  return ctx
}

function encodeContextInfo(ctx: WAContextInfo): Uint8Array {
  const writer = protobuf.Writer.create()
  if (ctx.stanzaId !== undefined) writer.uint32(10).string(ctx.stanzaId)
  if (ctx.participant !== undefined) writer.uint32(18).string(ctx.participant)
  if (ctx.quotedMessage !== undefined) writer.uint32(26).bytes(encodeWAMessage(ctx.quotedMessage))
  if (ctx.remoteJid !== undefined) writer.uint32(34).string(ctx.remoteJid)
  if (ctx.mentionedJid) {
    for (const jid of ctx.mentionedJid) {
      writer.uint32(122).string(jid)
    }
  }
  if (ctx.forwardingScore !== undefined) writer.uint32(168).uint32(ctx.forwardingScore)
  if (ctx.isForwarded !== undefined) writer.uint32(176).bool(ctx.isForwarded)
  return writer.finish()
}

function decodeFutureProofMessage(bytes: Uint8Array): WAFutureProofMessage {
  const reader = protobuf.Reader.create(bytes)
  const out: WAFutureProofMessage = {}
  while (reader.pos < reader.len) {
    const tag = reader.uint32()
    const wire = tag & 7
    if (tag >>> 3 === 1 && wire === 2) {
      out.message = decodeWAMessage(reader.bytes())
    } else {
      reader.skipType(wire)
    }
  }
  return out
}

function encodeFutureProofMessage(fp: WAFutureProofMessage): Uint8Array {
  const writer = protobuf.Writer.create()
  if (fp.message !== undefined) {
    writer.uint32(10).bytes(encodeWAMessage(fp.message))
  }
  return writer.finish()
}

function decodeContactMessage(bytes: Uint8Array): WAContactMessage {
  const reader = protobuf.Reader.create(bytes)
  const msg: WAContactMessage = {}
  while (reader.pos < reader.len) {
    const tag = reader.uint32()
    const field = tag >>> 3
    const wire = tag & 7
    if (field === 1 && wire === 2) msg.displayName = reader.string()
    else if (field === 16 && wire === 2) msg.vcard = reader.string()
    else if (field === 17 && wire === 2) msg.contextInfo = decodeContextInfo(reader.bytes())
    else reader.skipType(wire)
  }
  return msg
}

function encodeContactMessage(msg: WAContactMessage): Uint8Array {
  const writer = protobuf.Writer.create()
  if (msg.displayName !== undefined) writer.uint32(10).string(msg.displayName)
  if (msg.vcard !== undefined) writer.uint32(130).string(msg.vcard)
  if (msg.contextInfo !== undefined) writer.uint32(138).bytes(encodeContextInfo(msg.contextInfo))
  return writer.finish()
}

function decodeAudioMessage(bytes: Uint8Array): WAAudioMessage {
  const sub = protobuf.Reader.create(bytes)
  const aud: WAAudioMessage = {}
  while (sub.pos < sub.len) {
    const st = sub.uint32()
    const sf = st >>> 3
    const sw = st & 7
    if (sf === 1 && sw === 2) aud.url = sub.string()
    else if (sf === 2 && sw === 2) aud.mimetype = sub.string()
    else if (sf === 3 && sw === 2) aud.fileSha256 = new Uint8Array(sub.bytes())
    else if (sf === 4 && sw === 0) aud.fileLength = readUint64AsNumber(sub)
    else if (sf === 5 && sw === 0) aud.seconds = sub.uint32()
    else if (sf === 6 && sw === 0) aud.ptt = sub.bool()
    else if (sf === 7 && sw === 2) aud.mediaKey = new Uint8Array(sub.bytes())
    else if (sf === 8 && sw === 2) aud.fileEncSha256 = new Uint8Array(sub.bytes())
    else if (sf === 9 && sw === 2) aud.directPath = sub.string()
    else if (sf === 10 && sw === 0) aud.mediaKeyTimestamp = readInt64AsNumber(sub)
    else if (sf === 17 && sw === 2) aud.contextInfo = decodeContextInfo(sub.bytes())
    else if (sf === 19 && sw === 2) aud.waveform = new Uint8Array(sub.bytes())
    else sub.skipType(sw)
  }
  return aud
}

function encodeAudioMessage(aud: WAAudioMessage): Uint8Array {
  const sub = protobuf.Writer.create()
  if (aud.url !== undefined) sub.uint32(10).string(aud.url)
  if (aud.mimetype !== undefined) sub.uint32(18).string(aud.mimetype)
  if (aud.fileSha256 !== undefined) sub.uint32(26).bytes(aud.fileSha256)
  if (aud.fileLength !== undefined) sub.uint32(32).uint64(aud.fileLength)
  if (aud.seconds !== undefined) sub.uint32(40).uint32(aud.seconds)
  if (aud.ptt !== undefined) sub.uint32(48).bool(aud.ptt)
  if (aud.mediaKey !== undefined) sub.uint32(58).bytes(aud.mediaKey)
  if (aud.fileEncSha256 !== undefined) sub.uint32(66).bytes(aud.fileEncSha256)
  if (aud.directPath !== undefined) sub.uint32(74).string(aud.directPath)
  if (aud.mediaKeyTimestamp !== undefined) sub.uint32(80).int64(aud.mediaKeyTimestamp)
  if (aud.contextInfo !== undefined) sub.uint32(138).bytes(encodeContextInfo(aud.contextInfo))
  if (aud.waveform !== undefined) sub.uint32(154).bytes(aud.waveform)
  return sub.finish()
}

function decodeVideoMessage(bytes: Uint8Array): WAVideoMessage {
  const reader = protobuf.Reader.create(bytes)
  const msg: WAVideoMessage = {}
  while (reader.pos < reader.len) {
    const tag = reader.uint32()
    const field = tag >>> 3
    const wire = tag & 7
    if (field === 1 && wire === 2) msg.url = reader.string()
    else if (field === 2 && wire === 2) msg.mimetype = reader.string()
    else if (field === 3 && wire === 2) msg.fileSha256 = new Uint8Array(reader.bytes())
    else if (field === 4 && wire === 0) msg.fileLength = readUint64AsNumber(reader)
    else if (field === 5 && wire === 0) msg.seconds = reader.uint32()
    else if (field === 6 && wire === 2) msg.mediaKey = new Uint8Array(reader.bytes())
    else if (field === 7 && wire === 2) msg.caption = reader.string()
    else if (field === 8 && wire === 0) msg.gifPlayback = reader.bool()
    else if (field === 9 && wire === 0) msg.height = reader.uint32()
    else if (field === 10 && wire === 0) msg.width = reader.uint32()
    else if (field === 11 && wire === 2) msg.fileEncSha256 = new Uint8Array(reader.bytes())
    else if (field === 13 && wire === 2) msg.directPath = reader.string()
    else if (field === 14 && wire === 0) msg.mediaKeyTimestamp = readInt64AsNumber(reader)
    else if (field === 16 && wire === 2) msg.jpegThumbnail = new Uint8Array(reader.bytes())
    else if (field === 17 && wire === 2) msg.contextInfo = decodeContextInfo(reader.bytes())
    else if (field === 20 && wire === 0) msg.viewOnce = reader.bool()
    else reader.skipType(wire)
  }
  return msg
}

function encodeVideoMessage(msg: WAVideoMessage): Uint8Array {
  const writer = protobuf.Writer.create()
  if (msg.url !== undefined) writer.uint32(10).string(msg.url)
  if (msg.mimetype !== undefined) writer.uint32(18).string(msg.mimetype)
  if (msg.fileSha256 !== undefined) writer.uint32(26).bytes(msg.fileSha256)
  if (msg.fileLength !== undefined) writer.uint32(32).uint64(msg.fileLength)
  if (msg.seconds !== undefined) writer.uint32(40).uint32(msg.seconds)
  if (msg.mediaKey !== undefined) writer.uint32(50).bytes(msg.mediaKey)
  if (msg.caption !== undefined) writer.uint32(58).string(msg.caption)
  if (msg.gifPlayback !== undefined) writer.uint32(64).bool(msg.gifPlayback)
  if (msg.height !== undefined) writer.uint32(72).uint32(msg.height)
  if (msg.width !== undefined) writer.uint32(80).uint32(msg.width)
  if (msg.fileEncSha256 !== undefined) writer.uint32(90).bytes(msg.fileEncSha256)
  if (msg.directPath !== undefined) writer.uint32(106).string(msg.directPath)
  if (msg.mediaKeyTimestamp !== undefined) writer.uint32(112).int64(msg.mediaKeyTimestamp)
  if (msg.jpegThumbnail !== undefined) writer.uint32(130).bytes(msg.jpegThumbnail)
  if (msg.contextInfo !== undefined) writer.uint32(138).bytes(encodeContextInfo(msg.contextInfo))
  if (msg.viewOnce !== undefined) writer.uint32(160).bool(msg.viewOnce)
  return writer.finish()
}

function decodeImageMessage(bytes: Uint8Array): WAImageMessage {
  const reader = protobuf.Reader.create(bytes)
  const img: WAImageMessage = {}
  while (reader.pos < reader.len) {
    const tag = reader.uint32()
    const field = tag >>> 3
    const wire = tag & 7
    if (field === 1 && wire === 2) img.url = reader.string()
    else if (field === 2 && wire === 2) img.mimetype = reader.string()
    else if (field === 3 && wire === 2) img.caption = reader.string()
    else if (field === 4 && wire === 2) img.fileSha256 = new Uint8Array(reader.bytes())
    else if (field === 5 && wire === 0) img.fileLength = readUint64AsNumber(reader)
    else if (field === 6 && wire === 0) img.height = reader.uint32()
    else if (field === 7 && wire === 0) img.width = reader.uint32()
    else if (field === 8 && wire === 2) img.mediaKey = new Uint8Array(reader.bytes())
    else if (field === 9 && wire === 2) img.fileEncSha256 = new Uint8Array(reader.bytes())
    else if (field === 11 && wire === 2) img.directPath = reader.string()
    else if (field === 12 && wire === 0) img.mediaKeyTimestamp = readInt64AsNumber(reader)
    else if (field === 16 && wire === 2) img.jpegThumbnail = new Uint8Array(reader.bytes())
    else if (field === 17 && wire === 2) img.contextInfo = decodeContextInfo(reader.bytes())
    else if (field === 25 && wire === 0) img.viewOnce = reader.bool()
    else reader.skipType(wire)
  }
  return img
}

function encodeImageMessage(img: WAImageMessage): Uint8Array {
  const writer = protobuf.Writer.create()
  if (img.url !== undefined) writer.uint32(10).string(img.url)
  if (img.mimetype !== undefined) writer.uint32(18).string(img.mimetype)
  if (img.caption !== undefined) writer.uint32(26).string(img.caption)
  if (img.fileSha256 !== undefined) writer.uint32(34).bytes(img.fileSha256)
  if (img.fileLength !== undefined) writer.uint32(40).uint64(img.fileLength)
  if (img.height !== undefined) writer.uint32(48).uint32(img.height)
  if (img.width !== undefined) writer.uint32(56).uint32(img.width)
  if (img.mediaKey !== undefined) writer.uint32(66).bytes(img.mediaKey)
  if (img.fileEncSha256 !== undefined) writer.uint32(74).bytes(img.fileEncSha256)
  if (img.directPath !== undefined) writer.uint32(90).string(img.directPath)
  if (img.mediaKeyTimestamp !== undefined) writer.uint32(96).int64(img.mediaKeyTimestamp)
  if (img.jpegThumbnail !== undefined) writer.uint32(130).bytes(img.jpegThumbnail)
  if (img.contextInfo !== undefined) writer.uint32(138).bytes(encodeContextInfo(img.contextInfo))
  if (img.viewOnce !== undefined) writer.uint32(200).bool(img.viewOnce)
  return writer.finish()
}

function decodeLocationMessage(bytes: Uint8Array): WALocationMessage {
  const reader = protobuf.Reader.create(bytes)
  const loc: WALocationMessage = {}
  while (reader.pos < reader.len) {
    const tag = reader.uint32()
    const field = tag >>> 3
    const wire = tag & 7
    if (field === 1 && wire === 1) loc.degreesLatitude = reader.double()
    else if (field === 2 && wire === 1) loc.degreesLongitude = reader.double()
    else if (field === 3 && wire === 2) loc.name = reader.string()
    else if (field === 4 && wire === 2) loc.address = reader.string()
    else if (field === 5 && wire === 2) loc.url = reader.string()
    else if (field === 16 && wire === 2) loc.jpegThumbnail = new Uint8Array(reader.bytes())
    else if (field === 17 && wire === 2) loc.contextInfo = decodeContextInfo(reader.bytes())
    else reader.skipType(wire)
  }
  return loc
}

function encodeLocationMessage(loc: WALocationMessage): Uint8Array {
  const writer = protobuf.Writer.create()
  if (loc.degreesLatitude !== undefined) writer.uint32(9).double(loc.degreesLatitude)
  if (loc.degreesLongitude !== undefined) writer.uint32(17).double(loc.degreesLongitude)
  if (loc.name !== undefined) writer.uint32(26).string(loc.name)
  if (loc.address !== undefined) writer.uint32(34).string(loc.address)
  if (loc.url !== undefined) writer.uint32(42).string(loc.url)
  if (loc.jpegThumbnail !== undefined) writer.uint32(130).bytes(loc.jpegThumbnail)
  if (loc.contextInfo !== undefined) writer.uint32(138).bytes(encodeContextInfo(loc.contextInfo))
  return writer.finish()
}

function decodeDocumentMessage(bytes: Uint8Array): WADocumentMessage {
  const reader = protobuf.Reader.create(bytes)
  const doc: WADocumentMessage = {}
  while (reader.pos < reader.len) {
    const tag = reader.uint32()
    const field = tag >>> 3
    const wire = tag & 7
    if (field === 1 && wire === 2) doc.url = reader.string()
    else if (field === 2 && wire === 2) doc.mimetype = reader.string()
    else if (field === 3 && wire === 2) doc.title = reader.string()
    else if (field === 4 && wire === 2) doc.fileSha256 = new Uint8Array(reader.bytes())
    else if (field === 5 && wire === 0) doc.fileLength = readUint64AsNumber(reader)
    else if (field === 6 && wire === 0) doc.pageCount = reader.uint32()
    else if (field === 7 && wire === 2) doc.mediaKey = new Uint8Array(reader.bytes())
    else if (field === 8 && wire === 2) doc.fileName = reader.string()
    else if (field === 9 && wire === 2) doc.fileEncSha256 = new Uint8Array(reader.bytes())
    else if (field === 10 && wire === 2) doc.directPath = reader.string()
    else if (field === 11 && wire === 0) doc.mediaKeyTimestamp = readInt64AsNumber(reader)
    else if (field === 16 && wire === 2) doc.jpegThumbnail = new Uint8Array(reader.bytes())
    else if (field === 17 && wire === 2) doc.contextInfo = decodeContextInfo(reader.bytes())
    else if (field === 20 && wire === 2) doc.caption = reader.string()
    else reader.skipType(wire)
  }
  return doc
}

function encodeDocumentMessage(doc: WADocumentMessage): Uint8Array {
  const writer = protobuf.Writer.create()
  if (doc.url !== undefined) writer.uint32(10).string(doc.url)
  if (doc.mimetype !== undefined) writer.uint32(18).string(doc.mimetype)
  if (doc.title !== undefined) writer.uint32(26).string(doc.title)
  if (doc.fileSha256 !== undefined) writer.uint32(34).bytes(doc.fileSha256)
  if (doc.fileLength !== undefined) writer.uint32(40).uint64(doc.fileLength)
  if (doc.pageCount !== undefined) writer.uint32(48).uint32(doc.pageCount)
  if (doc.mediaKey !== undefined) writer.uint32(58).bytes(doc.mediaKey)
  if (doc.fileName !== undefined) writer.uint32(66).string(doc.fileName)
  if (doc.fileEncSha256 !== undefined) writer.uint32(74).bytes(doc.fileEncSha256)
  if (doc.directPath !== undefined) writer.uint32(82).string(doc.directPath)
  if (doc.mediaKeyTimestamp !== undefined) writer.uint32(88).int64(doc.mediaKeyTimestamp)
  if (doc.jpegThumbnail !== undefined) writer.uint32(130).bytes(doc.jpegThumbnail)
  if (doc.contextInfo !== undefined) writer.uint32(138).bytes(encodeContextInfo(doc.contextInfo))
  if (doc.caption !== undefined) writer.uint32(162).string(doc.caption)
  return writer.finish()
}

function decodeLiveLocationMessage(bytes: Uint8Array): WALiveLocationMessage {
  const reader = protobuf.Reader.create(bytes)
  const msg: WALiveLocationMessage = {}
  while (reader.pos < reader.len) {
    const tag = reader.uint32()
    const field = tag >>> 3
    const wire = tag & 7
    if (field === 1 && wire === 1) msg.degreesLatitude = reader.double()
    else if (field === 2 && wire === 1) msg.degreesLongitude = reader.double()
    else if (field === 3 && wire === 0) msg.accuracyInMeters = reader.uint32()
    else if (field === 4 && wire === 5) msg.speedInMps = reader.float()
    else if (field === 5 && wire === 0) msg.degreesClockwiseFromMagneticNorth = reader.uint32()
    else if (field === 6 && wire === 2) msg.caption = reader.string()
    else if (field === 7 && wire === 0) msg.sequenceNumber = readInt64AsNumber(reader)
    else if (field === 8 && wire === 0) msg.timeOffset = reader.uint32()
    else if (field === 16 && wire === 2) msg.jpegThumbnail = new Uint8Array(reader.bytes())
    else if (field === 17 && wire === 2) msg.contextInfo = decodeContextInfo(reader.bytes())
    else reader.skipType(wire)
  }
  return msg
}

function encodeLiveLocationMessage(msg: WALiveLocationMessage): Uint8Array {
  const writer = protobuf.Writer.create()
  if (msg.degreesLatitude !== undefined) writer.uint32(9).double(msg.degreesLatitude)
  if (msg.degreesLongitude !== undefined) writer.uint32(17).double(msg.degreesLongitude)
  if (msg.accuracyInMeters !== undefined) writer.uint32(24).uint32(msg.accuracyInMeters)
  if (msg.speedInMps !== undefined) writer.uint32(37).float(msg.speedInMps)
  if (msg.degreesClockwiseFromMagneticNorth !== undefined) {
    writer.uint32(40).uint32(msg.degreesClockwiseFromMagneticNorth)
  }
  if (msg.caption !== undefined) writer.uint32(50).string(msg.caption)
  if (msg.sequenceNumber !== undefined) writer.uint32(56).int64(msg.sequenceNumber)
  if (msg.timeOffset !== undefined) writer.uint32(64).uint32(msg.timeOffset)
  if (msg.jpegThumbnail !== undefined) writer.uint32(130).bytes(msg.jpegThumbnail)
  if (msg.contextInfo !== undefined) writer.uint32(138).bytes(encodeContextInfo(msg.contextInfo))
  return writer.finish()
}

function decodeHydratedTemplateButton(bytes: Uint8Array): WAHydratedTemplateButton {
  const reader = protobuf.Reader.create(bytes)
  const btn: WAHydratedTemplateButton = {}
  while (reader.pos < reader.len) {
    const tag = reader.uint32()
    const field = tag >>> 3
    const wire = tag & 7
    if (field === 1 && wire === 2) {
      const sub = protobuf.Reader.create(reader.bytes())
      const qr: WAHydratedQuickReplyButton = {}
      while (sub.pos < sub.len) {
        const st = sub.uint32()
        const sf = st >>> 3
        const sw = st & 7
        if (sf === 1 && sw === 2) qr.displayText = sub.string()
        else if (sf === 2 && sw === 2) qr.id = sub.string()
        else sub.skipType(sw)
      }
      btn.quickReplyButton = qr
    } else if (field === 2 && wire === 2) {
      const sub = protobuf.Reader.create(reader.bytes())
      const ub: WAHydratedURLButton = {}
      while (sub.pos < sub.len) {
        const st = sub.uint32()
        const sf = st >>> 3
        const sw = st & 7
        if (sf === 1 && sw === 2) ub.displayText = sub.string()
        else if (sf === 2 && sw === 2) ub.url = sub.string()
        else sub.skipType(sw)
      }
      btn.urlButton = ub
    } else if (field === 3 && wire === 2) {
      const sub = protobuf.Reader.create(reader.bytes())
      const cb: WAHydratedCallButton = {}
      while (sub.pos < sub.len) {
        const st = sub.uint32()
        const sf = st >>> 3
        const sw = st & 7
        if (sf === 1 && sw === 2) cb.displayText = sub.string()
        else if (sf === 2 && sw === 2) cb.phoneNumber = sub.string()
        else sub.skipType(sw)
      }
      btn.callButton = cb
    } else if (field === 4 && wire === 0) {
      btn.index = reader.uint32()
    } else {
      reader.skipType(wire)
    }
  }
  return btn
}

function encodeHydratedTemplateButton(btn: WAHydratedTemplateButton): Uint8Array {
  const writer = protobuf.Writer.create()
  if (btn.quickReplyButton) {
    const sub = protobuf.Writer.create()
    if (btn.quickReplyButton.displayText !== undefined) {
      sub.uint32(10).string(btn.quickReplyButton.displayText)
    }
    if (btn.quickReplyButton.id !== undefined) sub.uint32(18).string(btn.quickReplyButton.id)
    writer.uint32(10).bytes(sub.finish())
  }
  if (btn.urlButton) {
    const sub = protobuf.Writer.create()
    if (btn.urlButton.displayText !== undefined) sub.uint32(10).string(btn.urlButton.displayText)
    if (btn.urlButton.url !== undefined) sub.uint32(18).string(btn.urlButton.url)
    writer.uint32(18).bytes(sub.finish())
  }
  if (btn.callButton) {
    const sub = protobuf.Writer.create()
    if (btn.callButton.displayText !== undefined) sub.uint32(10).string(btn.callButton.displayText)
    if (btn.callButton.phoneNumber !== undefined) sub.uint32(18).string(btn.callButton.phoneNumber)
    writer.uint32(26).bytes(sub.finish())
  }
  if (btn.index !== undefined) writer.uint32(32).uint32(btn.index)
  return writer.finish()
}

function decodeFourRowTemplate(bytes: Uint8Array): WAFourRowTemplate {
  const reader = protobuf.Reader.create(bytes)
  const tpl: WAFourRowTemplate = {}
  while (reader.pos < reader.len) {
    const tag = reader.uint32()
    const field = tag >>> 3
    const wire = tag & 7
    if (field === 1 && wire === 2) tpl.documentMessage = decodeDocumentMessage(reader.bytes())
    else if (field === 3 && wire === 2) tpl.imageMessage = decodeImageMessage(reader.bytes())
    else if (field === 4 && wire === 2) tpl.videoMessage = decodeVideoMessage(reader.bytes())
    else if (field === 5 && wire === 2) tpl.locationMessage = decodeLocationMessage(reader.bytes())
    else reader.skipType(wire)
  }
  return tpl
}

function encodeFourRowTemplate(tpl: WAFourRowTemplate): Uint8Array {
  const writer = protobuf.Writer.create()
  if (tpl.documentMessage) writer.uint32(10).bytes(encodeDocumentMessage(tpl.documentMessage))
  if (tpl.imageMessage) writer.uint32(26).bytes(encodeImageMessage(tpl.imageMessage))
  if (tpl.videoMessage) writer.uint32(34).bytes(encodeVideoMessage(tpl.videoMessage))
  if (tpl.locationMessage) writer.uint32(42).bytes(encodeLocationMessage(tpl.locationMessage))
  return writer.finish()
}

function decodeHydratedFourRowTemplate(bytes: Uint8Array): WAHydratedFourRowTemplate {
  const reader = protobuf.Reader.create(bytes)
  const tpl: WAHydratedFourRowTemplate = {}
  while (reader.pos < reader.len) {
    const tag = reader.uint32()
    const field = tag >>> 3
    const wire = tag & 7
    if (field === 1 && wire === 2) tpl.documentMessage = decodeDocumentMessage(reader.bytes())
    else if (field === 2 && wire === 2) tpl.hydratedTitleText = reader.string()
    else if (field === 3 && wire === 2) tpl.imageMessage = decodeImageMessage(reader.bytes())
    else if (field === 4 && wire === 2) tpl.videoMessage = decodeVideoMessage(reader.bytes())
    else if (field === 5 && wire === 2) tpl.locationMessage = decodeLocationMessage(reader.bytes())
    else if (field === 6 && wire === 2) tpl.hydratedContentText = reader.string()
    else if (field === 7 && wire === 2) tpl.hydratedFooterText = reader.string()
    else if (field === 8 && wire === 2) {
      if (!tpl.hydratedButtons) tpl.hydratedButtons = []
      tpl.hydratedButtons.push(decodeHydratedTemplateButton(reader.bytes()))
    } else if (field === 9 && wire === 2) {
      tpl.templateId = reader.string()
    } else {
      reader.skipType(wire)
    }
  }
  return tpl
}

function encodeHydratedFourRowTemplate(tpl: WAHydratedFourRowTemplate): Uint8Array {
  const writer = protobuf.Writer.create()
  if (tpl.documentMessage) writer.uint32(10).bytes(encodeDocumentMessage(tpl.documentMessage))
  if (tpl.hydratedTitleText !== undefined) writer.uint32(18).string(tpl.hydratedTitleText)
  if (tpl.imageMessage) writer.uint32(26).bytes(encodeImageMessage(tpl.imageMessage))
  if (tpl.videoMessage) writer.uint32(34).bytes(encodeVideoMessage(tpl.videoMessage))
  if (tpl.locationMessage) writer.uint32(42).bytes(encodeLocationMessage(tpl.locationMessage))
  if (tpl.hydratedContentText !== undefined) writer.uint32(50).string(tpl.hydratedContentText)
  if (tpl.hydratedFooterText !== undefined) writer.uint32(58).string(tpl.hydratedFooterText)
  if (tpl.hydratedButtons) {
    for (const btn of tpl.hydratedButtons) {
      writer.uint32(66).bytes(encodeHydratedTemplateButton(btn))
    }
  }
  if (tpl.templateId !== undefined) writer.uint32(74).string(tpl.templateId)
  return writer.finish()
}

function decodeTemplateMessage(bytes: Uint8Array): WATemplateMessage {
  const reader = protobuf.Reader.create(bytes)
  const msg: WATemplateMessage = {}
  while (reader.pos < reader.len) {
    const tag = reader.uint32()
    const field = tag >>> 3
    const wire = tag & 7
    if (field === 1 && wire === 2) msg.fourRowTemplate = decodeFourRowTemplate(reader.bytes())
    else if (field === 2 && wire === 2) {
      msg.hydratedFourRowTemplate = decodeHydratedFourRowTemplate(reader.bytes())
    } else if (field === 3 && wire === 2) {
      msg.contextInfo = decodeContextInfo(reader.bytes())
    } else if (field === 4 && wire === 2) {
      msg.hydratedTemplate = decodeHydratedFourRowTemplate(reader.bytes())
    } else if (field === 5 && wire === 2) {
      msg.interactiveMessageTemplate = decodeInteractiveMessage(reader.bytes())
    } else if (field === 9 && wire === 2) {
      msg.templateId = reader.string()
    } else {
      reader.skipType(wire)
    }
  }
  return msg
}

function encodeTemplateMessage(msg: WATemplateMessage): Uint8Array {
  const writer = protobuf.Writer.create()
  if (msg.fourRowTemplate) writer.uint32(10).bytes(encodeFourRowTemplate(msg.fourRowTemplate))
  if (msg.hydratedFourRowTemplate) {
    writer.uint32(18).bytes(encodeHydratedFourRowTemplate(msg.hydratedFourRowTemplate))
  }
  if (msg.contextInfo) writer.uint32(26).bytes(encodeContextInfo(msg.contextInfo))
  if (msg.hydratedTemplate) {
    writer.uint32(34).bytes(encodeHydratedFourRowTemplate(msg.hydratedTemplate))
  }
  if (msg.interactiveMessageTemplate) {
    writer.uint32(42).bytes(encodeInteractiveMessage(msg.interactiveMessageTemplate))
  }
  if (msg.templateId !== undefined) writer.uint32(74).string(msg.templateId)
  return writer.finish()
}

function decodeGroupInviteMessage(bytes: Uint8Array): WAGroupInviteMessage {
  const reader = protobuf.Reader.create(bytes)
  const msg: WAGroupInviteMessage = {}
  while (reader.pos < reader.len) {
    const tag = reader.uint32()
    const field = tag >>> 3
    const wire = tag & 7
    if (field === 1 && wire === 2) msg.groupJid = reader.string()
    else if (field === 2 && wire === 2) msg.inviteCode = reader.string()
    else if (field === 3 && wire === 0) msg.inviteExpiration = readInt64AsNumber(reader)
    else if (field === 4 && wire === 2) msg.groupName = reader.string()
    else if (field === 5 && wire === 2) msg.jpegThumbnail = new Uint8Array(reader.bytes())
    else if (field === 6 && wire === 2) msg.caption = reader.string()
    else if (field === 7 && wire === 2) msg.contextInfo = decodeContextInfo(reader.bytes())
    else if (field === 8 && wire === 0) msg.groupType = reader.uint32()
    else reader.skipType(wire)
  }
  return msg
}

function encodeGroupInviteMessage(msg: WAGroupInviteMessage): Uint8Array {
  const writer = protobuf.Writer.create()
  if (msg.groupJid !== undefined) writer.uint32(10).string(msg.groupJid)
  if (msg.inviteCode !== undefined) writer.uint32(18).string(msg.inviteCode)
  if (msg.inviteExpiration !== undefined) writer.uint32(24).int64(msg.inviteExpiration)
  if (msg.groupName !== undefined) writer.uint32(34).string(msg.groupName)
  if (msg.jpegThumbnail !== undefined) writer.uint32(42).bytes(msg.jpegThumbnail)
  if (msg.caption !== undefined) writer.uint32(50).string(msg.caption)
  if (msg.contextInfo !== undefined) writer.uint32(58).bytes(encodeContextInfo(msg.contextInfo))
  if (msg.groupType !== undefined) writer.uint32(64).uint32(msg.groupType)
  return writer.finish()
}

function decodeTemplateButtonReplyMessage(bytes: Uint8Array): WATemplateButtonReplyMessage {
  const reader = protobuf.Reader.create(bytes)
  const msg: WATemplateButtonReplyMessage = {}
  while (reader.pos < reader.len) {
    const tag = reader.uint32()
    const field = tag >>> 3
    const wire = tag & 7
    if (field === 1 && wire === 2) msg.selectedId = reader.string()
    else if (field === 2 && wire === 2) msg.selectedDisplayText = reader.string()
    else if (field === 3 && wire === 2) msg.contextInfo = decodeContextInfo(reader.bytes())
    else if (field === 4 && wire === 0) msg.selectedIndex = reader.uint32()
    else reader.skipType(wire)
  }
  return msg
}

function encodeTemplateButtonReplyMessage(msg: WATemplateButtonReplyMessage): Uint8Array {
  const writer = protobuf.Writer.create()
  if (msg.selectedId !== undefined) writer.uint32(10).string(msg.selectedId)
  if (msg.selectedDisplayText !== undefined) writer.uint32(18).string(msg.selectedDisplayText)
  if (msg.contextInfo !== undefined) writer.uint32(26).bytes(encodeContextInfo(msg.contextInfo))
  if (msg.selectedIndex !== undefined) writer.uint32(32).uint32(msg.selectedIndex)
  return writer.finish()
}

function decodeProductMessage(bytes: Uint8Array): WAProductMessage {
  const reader = protobuf.Reader.create(bytes)
  const msg: WAProductMessage = {}
  while (reader.pos < reader.len) {
    const tag = reader.uint32()
    const field = tag >>> 3
    const wire = tag & 7
    if (field === 1 && wire === 2) {
      const sub = protobuf.Reader.create(reader.bytes())
      const prod: WAProductSnapshot = {}
      while (sub.pos < sub.len) {
        const st = sub.uint32()
        const sf = st >>> 3
        const sw = st & 7
        if (sf === 1 && sw === 2) prod.productImage = decodeImageMessage(sub.bytes())
        else if (sf === 2 && sw === 2) prod.productId = sub.string()
        else if (sf === 3 && sw === 2) prod.title = sub.string()
        else if (sf === 4 && sw === 2) prod.description = sub.string()
        else if (sf === 5 && sw === 2) prod.currencyCode = sub.string()
        else if (sf === 6 && sw === 0) prod.priceAmount1000 = readInt64AsNumber(sub)
        else if (sf === 7 && sw === 2) prod.retailerId = sub.string()
        else if (sf === 8 && sw === 2) prod.url = sub.string()
        else if (sf === 9 && sw === 0) prod.productImageCount = sub.uint32()
        else if (sf === 11 && sw === 2) prod.firstImageId = sub.string()
        else if (sf === 12 && sw === 0) prod.salePriceAmount1000 = readInt64AsNumber(sub)
        else sub.skipType(sw)
      }
      msg.product = prod
    } else if (field === 2 && wire === 2) {
      msg.businessOwnerJid = reader.string()
    } else if (field === 4 && wire === 2) {
      const sub = protobuf.Reader.create(reader.bytes())
      const cat: WACatalogSnapshot = {}
      while (sub.pos < sub.len) {
        const st = sub.uint32()
        const sf = st >>> 3
        const sw = st & 7
        if (sf === 1 && sw === 2) cat.catalogImage = decodeImageMessage(sub.bytes())
        else if (sf === 2 && sw === 2) cat.title = sub.string()
        else if (sf === 3 && sw === 2) cat.description = sub.string()
        else sub.skipType(sw)
      }
      msg.catalog = cat
    } else if (field === 5 && wire === 2) {
      msg.body = reader.string()
    } else if (field === 6 && wire === 2) {
      msg.footer = reader.string()
    } else if (field === 17 && wire === 2) {
      msg.contextInfo = decodeContextInfo(reader.bytes())
    } else {
      reader.skipType(wire)
    }
  }
  return msg
}

function encodeProductMessage(msg: WAProductMessage): Uint8Array {
  const writer = protobuf.Writer.create()
  if (msg.product) {
    const p = msg.product
    const sub = protobuf.Writer.create()
    if (p.productImage) sub.uint32(10).bytes(encodeImageMessage(p.productImage))
    if (p.productId !== undefined) sub.uint32(18).string(p.productId)
    if (p.title !== undefined) sub.uint32(26).string(p.title)
    if (p.description !== undefined) sub.uint32(34).string(p.description)
    if (p.currencyCode !== undefined) sub.uint32(42).string(p.currencyCode)
    if (p.priceAmount1000 !== undefined) sub.uint32(48).int64(p.priceAmount1000)
    if (p.retailerId !== undefined) sub.uint32(58).string(p.retailerId)
    if (p.url !== undefined) sub.uint32(66).string(p.url)
    if (p.productImageCount !== undefined) sub.uint32(72).uint32(p.productImageCount)
    if (p.firstImageId !== undefined) sub.uint32(90).string(p.firstImageId)
    if (p.salePriceAmount1000 !== undefined) sub.uint32(96).int64(p.salePriceAmount1000)
    writer.uint32(10).bytes(sub.finish())
  }
  if (msg.businessOwnerJid !== undefined) writer.uint32(18).string(msg.businessOwnerJid)
  if (msg.catalog) {
    const c = msg.catalog
    const sub = protobuf.Writer.create()
    if (c.catalogImage) sub.uint32(10).bytes(encodeImageMessage(c.catalogImage))
    if (c.title !== undefined) sub.uint32(18).string(c.title)
    if (c.description !== undefined) sub.uint32(26).string(c.description)
    writer.uint32(34).bytes(sub.finish())
  }
  if (msg.body !== undefined) writer.uint32(42).string(msg.body)
  if (msg.footer !== undefined) writer.uint32(50).string(msg.footer)
  if (msg.contextInfo !== undefined) writer.uint32(138).bytes(encodeContextInfo(msg.contextInfo))
  return writer.finish()
}

function decodeListMessage(bytes: Uint8Array): WAListMessage {
  const reader = protobuf.Reader.create(bytes)
  const msg: WAListMessage = {}
  while (reader.pos < reader.len) {
    const tag = reader.uint32()
    const field = tag >>> 3
    const wire = tag & 7
    if (field === 1 && wire === 2) msg.title = reader.string()
    else if (field === 2 && wire === 2) msg.description = reader.string()
    else if (field === 3 && wire === 2) msg.buttonText = reader.string()
    else if (field === 4 && wire === 0) msg.listType = reader.uint32()
    else if (field === 5 && wire === 2) {
      const secReader = protobuf.Reader.create(reader.bytes())
      const section: WAListSection = {}
      while (secReader.pos < secReader.len) {
        const st = secReader.uint32()
        const sf = st >>> 3
        const sw = st & 7
        if (sf === 1 && sw === 2) {
          section.title = secReader.string()
        } else if (sf === 2 && sw === 2) {
          const rowReader = protobuf.Reader.create(secReader.bytes())
          const row: WAListRow = {}
          while (rowReader.pos < rowReader.len) {
            const rt = rowReader.uint32()
            const rf = rt >>> 3
            const rw = rt & 7
            if (rf === 1 && rw === 2) row.title = rowReader.string()
            else if (rf === 2 && rw === 2) row.description = rowReader.string()
            else if (rf === 3 && rw === 2) row.rowId = rowReader.string()
            else rowReader.skipType(rw)
          }
          if (!section.rows) section.rows = []
          section.rows.push(row)
        } else {
          secReader.skipType(sw)
        }
      }
      if (!msg.sections) msg.sections = []
      msg.sections.push(section)
    } else if (field === 7 && wire === 2) {
      msg.footerText = reader.string()
    } else if (field === 8 && wire === 2) {
      msg.contextInfo = decodeContextInfo(reader.bytes())
    } else {
      reader.skipType(wire)
    }
  }
  return msg
}

function encodeListMessage(msg: WAListMessage): Uint8Array {
  const writer = protobuf.Writer.create()
  if (msg.title !== undefined) writer.uint32(10).string(msg.title)
  if (msg.description !== undefined) writer.uint32(18).string(msg.description)
  if (msg.buttonText !== undefined) writer.uint32(26).string(msg.buttonText)
  if (msg.listType !== undefined) writer.uint32(32).uint32(msg.listType)
  if (msg.sections) {
    for (const sec of msg.sections) {
      const secWriter = protobuf.Writer.create()
      if (sec.title !== undefined) secWriter.uint32(10).string(sec.title)
      if (sec.rows) {
        for (const row of sec.rows) {
          const rowWriter = protobuf.Writer.create()
          if (row.title !== undefined) rowWriter.uint32(10).string(row.title)
          if (row.description !== undefined) rowWriter.uint32(18).string(row.description)
          if (row.rowId !== undefined) rowWriter.uint32(26).string(row.rowId)
          secWriter.uint32(18).bytes(rowWriter.finish())
        }
      }
      writer.uint32(42).bytes(secWriter.finish())
    }
  }
  if (msg.footerText !== undefined) writer.uint32(58).string(msg.footerText)
  if (msg.contextInfo !== undefined) writer.uint32(66).bytes(encodeContextInfo(msg.contextInfo))
  return writer.finish()
}

function decodeOrderMessage(bytes: Uint8Array): WAOrderMessage {
  const reader = protobuf.Reader.create(bytes)
  const msg: WAOrderMessage = {}
  while (reader.pos < reader.len) {
    const tag = reader.uint32()
    const field = tag >>> 3
    const wire = tag & 7
    if (field === 1 && wire === 2) msg.orderId = reader.string()
    else if (field === 2 && wire === 2) msg.thumbnail = new Uint8Array(reader.bytes())
    else if (field === 3 && wire === 0) msg.itemCount = reader.int32()
    else if (field === 4 && wire === 0) msg.status = reader.uint32()
    else if (field === 5 && wire === 0) msg.surface = reader.uint32()
    else if (field === 6 && wire === 2) msg.message = reader.string()
    else if (field === 7 && wire === 2) msg.orderTitle = reader.string()
    else if (field === 8 && wire === 2) msg.sellerJid = reader.string()
    else if (field === 9 && wire === 2) msg.token = reader.string()
    else if (field === 10 && wire === 0) msg.totalAmount1000 = readInt64AsNumber(reader)
    else if (field === 11 && wire === 2) msg.totalCurrencyCode = reader.string()
    else if (field === 17 && wire === 2) msg.contextInfo = decodeContextInfo(reader.bytes())
    else reader.skipType(wire)
  }
  return msg
}

function encodeOrderMessage(msg: WAOrderMessage): Uint8Array {
  const writer = protobuf.Writer.create()
  if (msg.orderId !== undefined) writer.uint32(10).string(msg.orderId)
  if (msg.thumbnail !== undefined) writer.uint32(18).bytes(msg.thumbnail)
  if (msg.itemCount !== undefined) writer.uint32(24).int32(msg.itemCount)
  if (msg.status !== undefined) writer.uint32(32).uint32(msg.status)
  if (msg.surface !== undefined) writer.uint32(40).uint32(msg.surface)
  if (msg.message !== undefined) writer.uint32(50).string(msg.message)
  if (msg.orderTitle !== undefined) writer.uint32(58).string(msg.orderTitle)
  if (msg.sellerJid !== undefined) writer.uint32(66).string(msg.sellerJid)
  if (msg.token !== undefined) writer.uint32(74).string(msg.token)
  if (msg.totalAmount1000 !== undefined) writer.uint32(80).int64(msg.totalAmount1000)
  if (msg.totalCurrencyCode !== undefined) writer.uint32(90).string(msg.totalCurrencyCode)
  if (msg.contextInfo !== undefined) writer.uint32(138).bytes(encodeContextInfo(msg.contextInfo))
  return writer.finish()
}

function decodeListResponseMessage(bytes: Uint8Array): WAListResponseMessage {
  const reader = protobuf.Reader.create(bytes)
  const msg: WAListResponseMessage = {}
  while (reader.pos < reader.len) {
    const tag = reader.uint32()
    const field = tag >>> 3
    const wire = tag & 7
    if (field === 1 && wire === 2) msg.title = reader.string()
    else if (field === 2 && wire === 0) msg.listType = reader.uint32()
    else if (field === 3 && wire === 2) {
      const sub = protobuf.Reader.create(reader.bytes())
      const reply: WAListSingleSelectReply = {}
      while (sub.pos < sub.len) {
        const st = sub.uint32()
        const sf = st >>> 3
        const sw = st & 7
        if (sf === 1 && sw === 2) reply.selectedRowId = sub.string()
        else sub.skipType(sw)
      }
      msg.singleSelectReply = reply
    } else if (field === 4 && wire === 2) {
      msg.contextInfo = decodeContextInfo(reader.bytes())
    } else if (field === 5 && wire === 2) {
      msg.description = reader.string()
    } else {
      reader.skipType(wire)
    }
  }
  return msg
}

function encodeListResponseMessage(msg: WAListResponseMessage): Uint8Array {
  const writer = protobuf.Writer.create()
  if (msg.title !== undefined) writer.uint32(10).string(msg.title)
  if (msg.listType !== undefined) writer.uint32(16).uint32(msg.listType)
  if (msg.singleSelectReply) {
    const sub = protobuf.Writer.create()
    if (msg.singleSelectReply.selectedRowId !== undefined) {
      sub.uint32(10).string(msg.singleSelectReply.selectedRowId)
    }
    writer.uint32(26).bytes(sub.finish())
  }
  if (msg.contextInfo !== undefined) writer.uint32(34).bytes(encodeContextInfo(msg.contextInfo))
  if (msg.description !== undefined) writer.uint32(42).string(msg.description)
  return writer.finish()
}

function decodeButtonsMessage(bytes: Uint8Array): WAButtonsMessage {
  const reader = protobuf.Reader.create(bytes)
  const msg: WAButtonsMessage = {}
  while (reader.pos < reader.len) {
    const tag = reader.uint32()
    const field = tag >>> 3
    const wire = tag & 7
    if (field === 1 && wire === 2) msg.documentMessage = decodeDocumentMessage(reader.bytes())
    else if (field === 2 && wire === 2) msg.text = reader.string()
    else if (field === 3 && wire === 2) msg.imageMessage = decodeImageMessage(reader.bytes())
    else if (field === 4 && wire === 2) msg.videoMessage = decodeVideoMessage(reader.bytes())
    else if (field === 5 && wire === 2) msg.locationMessage = decodeLocationMessage(reader.bytes())
    else if (field === 6 && wire === 2) msg.contentText = reader.string()
    else if (field === 7 && wire === 2) msg.footerText = reader.string()
    else if (field === 8 && wire === 2) msg.contextInfo = decodeContextInfo(reader.bytes())
    else if (field === 9 && wire === 2) {
      const btnReader = protobuf.Reader.create(reader.bytes())
      const btn: WAButton = {}
      while (btnReader.pos < btnReader.len) {
        const bt = btnReader.uint32()
        const bf = bt >>> 3
        const bw = bt & 7
        if (bf === 1 && bw === 2) {
          btn.buttonId = btnReader.string()
        } else if (bf === 2 && bw === 2) {
          const txtReader = protobuf.Reader.create(btnReader.bytes())
          const btxt: WAButtonText = {}
          while (txtReader.pos < txtReader.len) {
            const tt = txtReader.uint32()
            const tf = tt >>> 3
            const tw = tt & 7
            if (tf === 1 && tw === 2) btxt.displayText = txtReader.string()
            else txtReader.skipType(tw)
          }
          btn.buttonText = btxt
        } else if (bf === 3 && bw === 0) {
          btn.type = btnReader.uint32()
        } else if (bf === 4 && bw === 2) {
          const nfReader = protobuf.Reader.create(btnReader.bytes())
          const nf: WAButtonNativeFlowInfo = {}
          while (nfReader.pos < nfReader.len) {
            const nt = nfReader.uint32()
            const nff = nt >>> 3
            const nw = nt & 7
            if (nff === 1 && nw === 2) nf.name = nfReader.string()
            else if (nff === 2 && nw === 2) nf.paramsJson = nfReader.string()
            else nfReader.skipType(nw)
          }
          btn.nativeFlowInfo = nf
        } else {
          btnReader.skipType(bw)
        }
      }
      if (!msg.buttons) msg.buttons = []
      msg.buttons.push(btn)
    } else if (field === 10 && wire === 0) {
      msg.headerType = reader.uint32()
    } else {
      reader.skipType(wire)
    }
  }
  return msg
}

function encodeButtonsMessage(msg: WAButtonsMessage): Uint8Array {
  const writer = protobuf.Writer.create()
  if (msg.documentMessage) writer.uint32(10).bytes(encodeDocumentMessage(msg.documentMessage))
  if (msg.text !== undefined) writer.uint32(18).string(msg.text)
  if (msg.imageMessage) writer.uint32(26).bytes(encodeImageMessage(msg.imageMessage))
  if (msg.videoMessage) writer.uint32(34).bytes(encodeVideoMessage(msg.videoMessage))
  if (msg.locationMessage) writer.uint32(42).bytes(encodeLocationMessage(msg.locationMessage))
  if (msg.contentText !== undefined) writer.uint32(50).string(msg.contentText)
  if (msg.footerText !== undefined) writer.uint32(58).string(msg.footerText)
  if (msg.contextInfo !== undefined) writer.uint32(66).bytes(encodeContextInfo(msg.contextInfo))
  if (msg.buttons) {
    for (const btn of msg.buttons) {
      const btnWriter = protobuf.Writer.create()
      if (btn.buttonId !== undefined) btnWriter.uint32(10).string(btn.buttonId)
      if (btn.buttonText) {
        const txtWriter = protobuf.Writer.create()
        if (btn.buttonText.displayText !== undefined) {
          txtWriter.uint32(10).string(btn.buttonText.displayText)
        }
        btnWriter.uint32(18).bytes(txtWriter.finish())
      }
      if (btn.type !== undefined) btnWriter.uint32(24).uint32(btn.type)
      if (btn.nativeFlowInfo) {
        const nfWriter = protobuf.Writer.create()
        if (btn.nativeFlowInfo.name !== undefined) {
          nfWriter.uint32(10).string(btn.nativeFlowInfo.name)
        }
        if (btn.nativeFlowInfo.paramsJson !== undefined) {
          nfWriter.uint32(18).string(btn.nativeFlowInfo.paramsJson)
        }
        btnWriter.uint32(34).bytes(nfWriter.finish())
      }
      writer.uint32(74).bytes(btnWriter.finish())
    }
  }
  if (msg.headerType !== undefined) writer.uint32(80).uint32(msg.headerType)
  return writer.finish()
}

function decodeButtonsResponseMessage(bytes: Uint8Array): WAButtonsResponseMessage {
  const reader = protobuf.Reader.create(bytes)
  const msg: WAButtonsResponseMessage = {}
  while (reader.pos < reader.len) {
    const tag = reader.uint32()
    const field = tag >>> 3
    const wire = tag & 7
    if (field === 1 && wire === 2) msg.selectedButtonId = reader.string()
    else if (field === 2 && wire === 2) msg.selectedDisplayText = reader.string()
    else if (field === 3 && wire === 2) msg.contextInfo = decodeContextInfo(reader.bytes())
    else if (field === 4 && wire === 0) msg.type = reader.uint32()
    else reader.skipType(wire)
  }
  return msg
}

function encodeButtonsResponseMessage(msg: WAButtonsResponseMessage): Uint8Array {
  const writer = protobuf.Writer.create()
  if (msg.selectedButtonId !== undefined) writer.uint32(10).string(msg.selectedButtonId)
  if (msg.selectedDisplayText !== undefined) writer.uint32(18).string(msg.selectedDisplayText)
  if (msg.contextInfo !== undefined) writer.uint32(26).bytes(encodeContextInfo(msg.contextInfo))
  if (msg.type !== undefined) writer.uint32(32).uint32(msg.type)
  return writer.finish()
}

function decodeInteractiveMessage(bytes: Uint8Array): WAInteractiveMessage {
  const reader = protobuf.Reader.create(bytes)
  const msg: WAInteractiveMessage = {}
  while (reader.pos < reader.len) {
    const tag = reader.uint32()
    const field = tag >>> 3
    const wire = tag & 7
    if (field === 1 && wire === 2) {
      const sub = protobuf.Reader.create(reader.bytes())
      const header: WAInteractiveMessageHeader = {}
      while (sub.pos < sub.len) {
        const st = sub.uint32()
        const sf = st >>> 3
        const sw = st & 7
        if (sf === 1 && sw === 2) header.title = sub.string()
        else if (sf === 2 && sw === 2) header.subtitle = sub.string()
        else if (sf === 3 && sw === 2) header.documentMessage = decodeDocumentMessage(sub.bytes())
        else if (sf === 4 && sw === 2) header.imageMessage = decodeImageMessage(sub.bytes())
        else if (sf === 5 && sw === 0) header.hasMediaAttachment = sub.bool()
        else if (sf === 6 && sw === 2) header.jpegThumbnail = new Uint8Array(sub.bytes())
        else if (sf === 7 && sw === 2) header.videoMessage = decodeVideoMessage(sub.bytes())
        else if (sf === 8 && sw === 2) header.locationMessage = decodeLocationMessage(sub.bytes())
        else if (sf === 9 && sw === 2) header.productMessage = decodeProductMessage(sub.bytes())
        else sub.skipType(sw)
      }
      msg.header = header
    } else if (field === 2 && wire === 2) {
      const sub = protobuf.Reader.create(reader.bytes())
      const body: WAInteractiveMessageBody = {}
      while (sub.pos < sub.len) {
        const st = sub.uint32()
        const sf = st >>> 3
        const sw = st & 7
        if (sf === 1 && sw === 2) body.text = sub.string()
        else sub.skipType(sw)
      }
      msg.body = body
    } else if (field === 3 && wire === 2) {
      const sub = protobuf.Reader.create(reader.bytes())
      const footer: WAInteractiveMessageFooter = {}
      while (sub.pos < sub.len) {
        const st = sub.uint32()
        const sf = st >>> 3
        const sw = st & 7
        if (sf === 1 && sw === 2) footer.text = sub.string()
        else sub.skipType(sw)
      }
      msg.footer = footer
    } else if (field === 6 && wire === 2) {
      const sub = protobuf.Reader.create(reader.bytes())
      const nf: WANativeFlowMessage = {}
      while (sub.pos < sub.len) {
        const st = sub.uint32()
        const sf = st >>> 3
        const sw = st & 7
        if (sf === 1 && sw === 2) {
          const btnReader = protobuf.Reader.create(sub.bytes())
          const btn: WANativeFlowButton = {}
          while (btnReader.pos < btnReader.len) {
            const bt = btnReader.uint32()
            const bf = bt >>> 3
            const bw = bt & 7
            if (bf === 1 && bw === 2) btn.name = btnReader.string()
            else if (bf === 2 && bw === 2) btn.buttonParamsJson = btnReader.string()
            else btnReader.skipType(bw)
          }
          if (!nf.buttons) nf.buttons = []
          nf.buttons.push(btn)
        } else if (sf === 2 && sw === 2) {
          nf.messageParamsJson = sub.string()
        } else if (sf === 3 && sw === 0) {
          nf.messageVersion = sub.int32()
        } else {
          sub.skipType(sw)
        }
      }
      msg.nativeFlowMessage = nf
    } else if (field === 7 && wire === 2) {
      const sub = protobuf.Reader.create(reader.bytes())
      const carousel: WACarouselMessage = {}
      while (sub.pos < sub.len) {
        const st = sub.uint32()
        const sf = st >>> 3
        const sw = st & 7
        if (sf === 1 && sw === 2) {
          if (!carousel.cards) carousel.cards = []
          carousel.cards.push(decodeInteractiveMessage(sub.bytes()))
        } else if (sf === 2 && sw === 0) {
          carousel.messageVersion = sub.int32()
        } else {
          sub.skipType(sw)
        }
      }
      msg.carouselMessage = carousel
    } else if (field === 15 && wire === 2) {
      msg.contextInfo = decodeContextInfo(reader.bytes())
    } else {
      reader.skipType(wire)
    }
  }
  return msg
}

function encodeInteractiveMessage(msg: WAInteractiveMessage): Uint8Array {
  const writer = protobuf.Writer.create()
  if (msg.header) {
    const h = msg.header
    const sub = protobuf.Writer.create()
    if (h.title !== undefined) sub.uint32(10).string(h.title)
    if (h.subtitle !== undefined) sub.uint32(18).string(h.subtitle)
    if (h.documentMessage) sub.uint32(26).bytes(encodeDocumentMessage(h.documentMessage))
    if (h.imageMessage) sub.uint32(34).bytes(encodeImageMessage(h.imageMessage))
    if (h.hasMediaAttachment !== undefined) sub.uint32(40).bool(h.hasMediaAttachment)
    if (h.jpegThumbnail !== undefined) sub.uint32(50).bytes(h.jpegThumbnail)
    if (h.videoMessage) sub.uint32(58).bytes(encodeVideoMessage(h.videoMessage))
    if (h.locationMessage) sub.uint32(66).bytes(encodeLocationMessage(h.locationMessage))
    if (h.productMessage) sub.uint32(74).bytes(encodeProductMessage(h.productMessage))
    writer.uint32(10).bytes(sub.finish())
  }
  if (msg.body) {
    const sub = protobuf.Writer.create()
    if (msg.body.text !== undefined) sub.uint32(10).string(msg.body.text)
    writer.uint32(18).bytes(sub.finish())
  }
  if (msg.footer) {
    const sub = protobuf.Writer.create()
    if (msg.footer.text !== undefined) sub.uint32(10).string(msg.footer.text)
    writer.uint32(26).bytes(sub.finish())
  }
  if (msg.nativeFlowMessage) {
    const nf = msg.nativeFlowMessage
    const sub = protobuf.Writer.create()
    if (nf.buttons) {
      for (const btn of nf.buttons) {
        const btnWriter = protobuf.Writer.create()
        if (btn.name !== undefined) btnWriter.uint32(10).string(btn.name)
        if (btn.buttonParamsJson !== undefined) btnWriter.uint32(18).string(btn.buttonParamsJson)
        sub.uint32(10).bytes(btnWriter.finish())
      }
    }
    if (nf.messageParamsJson !== undefined) sub.uint32(18).string(nf.messageParamsJson)
    if (nf.messageVersion !== undefined) sub.uint32(24).int32(nf.messageVersion)
    writer.uint32(50).bytes(sub.finish())
  }
  if (msg.carouselMessage) {
    const c = msg.carouselMessage
    const sub = protobuf.Writer.create()
    if (c.cards) {
      for (const card of c.cards) {
        sub.uint32(10).bytes(encodeInteractiveMessage(card))
      }
    }
    if (c.messageVersion !== undefined) sub.uint32(16).int32(c.messageVersion)
    writer.uint32(58).bytes(sub.finish())
  }
  if (msg.contextInfo !== undefined) writer.uint32(122).bytes(encodeContextInfo(msg.contextInfo))
  return writer.finish()
}

function decodeInteractiveResponseMessage(bytes: Uint8Array): WAInteractiveResponseMessage {
  const reader = protobuf.Reader.create(bytes)
  const msg: WAInteractiveResponseMessage = {}
  while (reader.pos < reader.len) {
    const tag = reader.uint32()
    const field = tag >>> 3
    const wire = tag & 7
    if (field === 1 && wire === 2) {
      const sub = protobuf.Reader.create(reader.bytes())
      const body: WAInteractiveResponseBody = {}
      while (sub.pos < sub.len) {
        const st = sub.uint32()
        const sf = st >>> 3
        const sw = st & 7
        if (sf === 1 && sw === 2) body.text = sub.string()
        else if (sf === 2 && sw === 0) body.format = sub.uint32()
        else sub.skipType(sw)
      }
      msg.body = body
    } else if (field === 2 && wire === 2) {
      const sub = protobuf.Reader.create(reader.bytes())
      const nf: WANativeFlowResponseMessage = {}
      while (sub.pos < sub.len) {
        const st = sub.uint32()
        const sf = st >>> 3
        const sw = st & 7
        if (sf === 1 && sw === 2) nf.name = sub.string()
        else if (sf === 2 && sw === 2) nf.paramsJson = sub.string()
        else if (sf === 3 && sw === 0) nf.version = sub.int32()
        else sub.skipType(sw)
      }
      msg.nativeFlowResponseMessage = nf
    } else if (field === 15 && wire === 2) {
      msg.contextInfo = decodeContextInfo(reader.bytes())
    } else {
      reader.skipType(wire)
    }
  }
  return msg
}

function encodeInteractiveResponseMessage(msg: WAInteractiveResponseMessage): Uint8Array {
  const writer = protobuf.Writer.create()
  if (msg.body) {
    const sub = protobuf.Writer.create()
    if (msg.body.text !== undefined) sub.uint32(10).string(msg.body.text)
    if (msg.body.format !== undefined) sub.uint32(16).uint32(msg.body.format)
    writer.uint32(10).bytes(sub.finish())
  }
  if (msg.nativeFlowResponseMessage) {
    const nf = msg.nativeFlowResponseMessage
    const sub = protobuf.Writer.create()
    if (nf.name !== undefined) sub.uint32(10).string(nf.name)
    if (nf.paramsJson !== undefined) sub.uint32(18).string(nf.paramsJson)
    if (nf.version !== undefined) sub.uint32(24).int32(nf.version)
    writer.uint32(18).bytes(sub.finish())
  }
  if (msg.contextInfo !== undefined) writer.uint32(122).bytes(encodeContextInfo(msg.contextInfo))
  return writer.finish()
}

function decodePollCreationMessage(bytes: Uint8Array): WAPollCreationMessage {
  const reader = protobuf.Reader.create(bytes)
  const msg: WAPollCreationMessage = {}
  while (reader.pos < reader.len) {
    const tag = reader.uint32()
    const field = tag >>> 3
    const wire = tag & 7
    if (field === 1 && wire === 2) msg.encKey = new Uint8Array(reader.bytes())
    else if (field === 2 && wire === 2) msg.name = reader.string()
    else if (field === 3 && wire === 2) {
      const sub = protobuf.Reader.create(reader.bytes())
      const opt: WAPollOption = {}
      while (sub.pos < sub.len) {
        const st = sub.uint32()
        const sf = st >>> 3
        const sw = st & 7
        if (sf === 1 && sw === 2) opt.optionName = sub.string()
        else sub.skipType(sw)
      }
      if (!msg.options) msg.options = []
      msg.options.push(opt)
    } else if (field === 4 && wire === 0) {
      msg.selectableOptionsCount = reader.uint32()
    } else if (field === 5 && wire === 2) {
      msg.contextInfo = decodeContextInfo(reader.bytes())
    } else {
      reader.skipType(wire)
    }
  }
  return msg
}

function encodePollCreationMessage(msg: WAPollCreationMessage): Uint8Array {
  const writer = protobuf.Writer.create()
  if (msg.encKey !== undefined) writer.uint32(10).bytes(msg.encKey)
  if (msg.name !== undefined) writer.uint32(18).string(msg.name)
  if (msg.options) {
    for (const opt of msg.options) {
      const sub = protobuf.Writer.create()
      if (opt.optionName !== undefined) sub.uint32(10).string(opt.optionName)
      writer.uint32(26).bytes(sub.finish())
    }
  }
  if (msg.selectableOptionsCount !== undefined) writer.uint32(32).uint32(msg.selectableOptionsCount)
  if (msg.contextInfo !== undefined) writer.uint32(42).bytes(encodeContextInfo(msg.contextInfo))
  return writer.finish()
}

function decodePollUpdateMessage(bytes: Uint8Array): WAPollUpdateMessage {
  const reader = protobuf.Reader.create(bytes)
  const msg: WAPollUpdateMessage = {}
  while (reader.pos < reader.len) {
    const tag = reader.uint32()
    const field = tag >>> 3
    const wire = tag & 7
    if (field === 1 && wire === 2) msg.pollCreationMessageKey = decodeMessageKey(reader.bytes())
    else if (field === 2 && wire === 2) {
      const sub = protobuf.Reader.create(reader.bytes())
      const vote: WAPollEncValue = {}
      while (sub.pos < sub.len) {
        const st = sub.uint32()
        const sf = st >>> 3
        const sw = st & 7
        if (sf === 1 && sw === 2) vote.encPayload = new Uint8Array(sub.bytes())
        else if (sf === 2 && sw === 2) vote.encIv = new Uint8Array(sub.bytes())
        else sub.skipType(sw)
      }
      msg.vote = vote
    } else if (field === 4 && wire === 0) {
      msg.senderTimestampMs = readInt64AsNumber(reader)
    } else {
      reader.skipType(wire)
    }
  }
  return msg
}

function encodePollUpdateMessage(msg: WAPollUpdateMessage): Uint8Array {
  const writer = protobuf.Writer.create()
  if (msg.pollCreationMessageKey !== undefined) {
    writer.uint32(10).bytes(encodeMessageKey(msg.pollCreationMessageKey))
  }
  if (msg.vote) {
    const sub = protobuf.Writer.create()
    if (msg.vote.encPayload !== undefined) sub.uint32(10).bytes(msg.vote.encPayload)
    if (msg.vote.encIv !== undefined) sub.uint32(18).bytes(msg.vote.encIv)
    writer.uint32(18).bytes(sub.finish())
  }
  if (msg.senderTimestampMs !== undefined) writer.uint32(32).int64(msg.senderTimestampMs)
  return writer.finish()
}

function decodeAlbumMessage(bytes: Uint8Array): WAAlbumMessage {
  const reader = protobuf.Reader.create(bytes)
  const msg: WAAlbumMessage = {}
  while (reader.pos < reader.len) {
    const tag = reader.uint32()
    const field = tag >>> 3
    const wire = tag & 7
    if (field === 2 && wire === 0) msg.expectedImageCount = reader.uint32()
    else if (field === 3 && wire === 0) msg.expectedVideoCount = reader.uint32()
    else if (field === 17 && wire === 2) msg.contextInfo = decodeContextInfo(reader.bytes())
    else reader.skipType(wire)
  }
  return msg
}

function encodeAlbumMessage(msg: WAAlbumMessage): Uint8Array {
  const writer = protobuf.Writer.create()
  if (msg.expectedImageCount !== undefined) writer.uint32(16).uint32(msg.expectedImageCount)
  if (msg.expectedVideoCount !== undefined) writer.uint32(24).uint32(msg.expectedVideoCount)
  if (msg.contextInfo !== undefined) writer.uint32(138).bytes(encodeContextInfo(msg.contextInfo))
  return writer.finish()
}

/**
 * Decodifica um payload Protobuf `WAProto.Message` em um objeto estruturado `WAMessageContent`.
 */
export function decodeWAMessage(bytes: Uint8Array): WAMessageContent {
  const reader = protobuf.Reader.create(bytes)
  const msg: WAMessageContent = {}

  while (reader.pos < reader.len) {
    const tag = reader.uint32()
    const field = tag >>> 3
    const wire = tag & 7

    if (wire !== 2) {
      reader.skipType(wire)
      continue
    }

    switch (field) {
      case 1:
        msg.conversation = reader.string()
        break

      case 2: {
        const sub = protobuf.Reader.create(reader.bytes())
        const skdm: WASenderKeyDistributionMessage = {}
        while (sub.pos < sub.len) {
          const st = sub.uint32()
          const sf = st >>> 3
          const sw = st & 7
          if (sf === 1 && sw === 2) skdm.groupId = sub.string()
          else if (sf === 2 && sw === 2) skdm.axolotlSenderKeyDistributionMessage = new Uint8Array(sub.bytes())
          else sub.skipType(sw)
        }
        msg.senderKeyDistributionMessage = skdm
        break
      }

      case 3:
        msg.imageMessage = decodeImageMessage(reader.bytes())
        break

      case 4:
        msg.contactMessage = decodeContactMessage(reader.bytes())
        break

      case 5:
        msg.locationMessage = decodeLocationMessage(reader.bytes())
        break

      case 6: {
        const sub = protobuf.Reader.create(reader.bytes())
        const ext: WAExtendedTextMessage = {}
        while (sub.pos < sub.len) {
          const st = sub.uint32()
          const sf = st >>> 3
          const sw = st & 7
          if (sf === 1 && sw === 2) ext.text = sub.string()
          else if (sf === 2 && sw === 2) ext.matchedText = sub.string()
          else if (sf === 4 && sw === 2) ext.canonicalUrl = sub.string()
          else if (sf === 5 && sw === 2) ext.description = sub.string()
          else if (sf === 6 && sw === 2) ext.title = sub.string()
          else if (sf === 16 && sw === 2) ext.jpegThumbnail = new Uint8Array(sub.bytes())
          else if (sf === 17 && sw === 2) ext.contextInfo = decodeContextInfo(sub.bytes())
          else sub.skipType(sw)
        }
        msg.extendedTextMessage = ext
        break
      }

      case 7:
        msg.documentMessage = decodeDocumentMessage(reader.bytes())
        break

      case 8:
        msg.audioMessage = decodeAudioMessage(reader.bytes())
        break

      case 9:
        msg.videoMessage = decodeVideoMessage(reader.bytes())
        break

      case 12: {
        const sub = protobuf.Reader.create(reader.bytes())
        const protoMsg: WAProtocolMessage = {}
        while (sub.pos < sub.len) {
          const st = sub.uint32()
          const sf = st >>> 3
          const sw = st & 7
          if (sf === 1 && sw === 2) {
            protoMsg.key = decodeMessageKey(sub.bytes())
          } else if (sf === 2 && sw === 0) {
            protoMsg.type = sub.int32()
          } else if (sf === 6 && sw === 2) {
            const hsReader = protobuf.Reader.create(sub.bytes())
            const notif: WAHistorySyncNotification = {}
            while (hsReader.pos < hsReader.len) {
              const ht = hsReader.uint32()
              const hf = ht >>> 3
              const hw = ht & 7
              if (hf === 1 && hw === 2) notif.fileSha256 = new Uint8Array(hsReader.bytes())
              else if (hf === 2 && hw === 0) notif.fileLength = readUint64AsNumber(hsReader)
              else if (hf === 3 && hw === 2) notif.mediaKey = new Uint8Array(hsReader.bytes())
              else if (hf === 4 && hw === 2) notif.fileEncSha256 = new Uint8Array(hsReader.bytes())
              else if (hf === 5 && hw === 2) notif.directPath = hsReader.string()
              else if (hf === 6 && hw === 0) notif.syncType = hsReader.int32()
              else if (hf === 7 && hw === 0) notif.chunkOrder = hsReader.uint32()
              else if (hf === 8 && hw === 2) notif.originalMessageId = hsReader.string()
              else if (hf === 9 && hw === 0) notif.progress = hsReader.uint32()
              else if (hf === 10 && hw === 0) notif.oldestMsgInChunkTimestampSec = readInt64AsNumber(hsReader)
              else if (hf === 11 && hw === 2) notif.initialHistBootstrapInlinePayload = new Uint8Array(hsReader.bytes())
              else if (hf === 12 && hw === 2) notif.peerDataOperationRequestId = hsReader.string()
              else hsReader.skipType(hw)
            }
            protoMsg.historySyncNotification = notif
          } else if (sf === 7 && sw === 2) {
            const shareReader = protobuf.Reader.create(sub.bytes())
            const share: WAAppStateSyncKeyShare = { keys: [] }
            while (shareReader.pos < shareReader.len) {
              const sht = shareReader.uint32()
              const shf = sht >>> 3
              const shw = sht & 7
              if (shf === 1 && shw === 2) {
                const keyReader = protobuf.Reader.create(shareReader.bytes())
                const syncKey: WAAppStateSyncKey = {}
                while (keyReader.pos < keyReader.len) {
                  const kt = keyReader.uint32()
                  const kf = kt >>> 3
                  const kw = kt & 7
                  if (kf === 1 && kw === 2) {
                    const idReader = protobuf.Reader.create(keyReader.bytes())
                    const keyIdObj: WAAppStateSyncKeyId = {}
                    while (idReader.pos < idReader.len) {
                      const it = idReader.uint32()
                      if ((it >>> 3) === 1 && (it & 7) === 2) {
                        keyIdObj.keyId = new Uint8Array(idReader.bytes())
                      } else {
                        idReader.skipType(it & 7)
                      }
                    }
                    syncKey.keyId = keyIdObj
                  } else if (kf === 2 && kw === 2) {
                    const kdReader = protobuf.Reader.create(keyReader.bytes())
                    const keyDataObj: WAAppStateSyncKeyData = {}
                    while (kdReader.pos < kdReader.len) {
                      const dt = kdReader.uint32()
                      const df = dt >>> 3
                      const dw = dt & 7
                      if (df === 1 && dw === 2) {
                        keyDataObj.keyData = new Uint8Array(kdReader.bytes())
                      } else if (df === 2 && dw === 2) {
                        const fpReader = protobuf.Reader.create(kdReader.bytes())
                        const fp: WAAppStateSyncKeyFingerprint = {}
                        while (fpReader.pos < fpReader.len) {
                          const ft = fpReader.uint32()
                          const ff = ft >>> 3
                          const fw = ft & 7
                          if (ff === 1 && fw === 0) fp.rawId = fpReader.uint32()
                          else if (ff === 2 && fw === 0) fp.currentIndex = fpReader.uint32()
                          else if (ff === 3 && fw === 2) {
                            const packedEnd = fpReader.uint32() + fpReader.pos
                            if (!fp.deviceIndexes) fp.deviceIndexes = []
                            while (fpReader.pos < packedEnd) {
                              fp.deviceIndexes.push(fpReader.uint32())
                            }
                          } else if (ff === 3 && fw === 0) {
                            if (!fp.deviceIndexes) fp.deviceIndexes = []
                            fp.deviceIndexes.push(fpReader.uint32())
                          } else {
                            fpReader.skipType(fw)
                          }
                        }
                        keyDataObj.fingerprint = fp
                      } else if (df === 3 && dw === 0) {
                        keyDataObj.timestamp = readInt64AsNumber(kdReader)
                      } else {
                        kdReader.skipType(dw)
                      }
                    }
                    syncKey.keyData = keyDataObj
                  } else {
                    keyReader.skipType(kw)
                  }
                }
                share.keys!.push(syncKey)
              } else {
                shareReader.skipType(shw)
              }
            }
            protoMsg.appStateSyncKeyShare = share
          } else if (sf === 14 && sw === 2) {
            protoMsg.editedMessage = decodeWAMessage(sub.bytes())
          } else if (sf === 15 && sw === 0) {
            protoMsg.timestampMs = readInt64AsNumber(sub)
          } else if (sf === 16 && sw === 2) {
            const reqReader = protobuf.Reader.create(sub.bytes())
            const pdo: WAPeerDataOperationRequestMessage = {}
            while (reqReader.pos < reqReader.len) {
              const rt = reqReader.uint32()
              const rf = rt >>> 3
              const rw = rt & 7
              if (rf === 1 && rw === 0) {
                pdo.peerDataOperationRequestType = reqReader.int32()
              } else if (rf === 2 && rw === 2) {
                const pmReader = protobuf.Reader.create(reqReader.bytes())
                const pm: WAPlaceholderMessageResendRequest = {}
                while (pmReader.pos < pmReader.len) {
                  const pt = pmReader.uint32()
                  const pf = pt >>> 3
                  const pw = pt & 7
                  if (pf === 1 && pw === 2) {
                    pm.messageKey = decodeMessageKey(pmReader.bytes())
                  } else {
                    pmReader.skipType(pw)
                  }
                }
                if (!pdo.placeholderMessageResendRequest) {
                  pdo.placeholderMessageResendRequest = []
                }
                pdo.placeholderMessageResendRequest.push(pm)
              } else if (rf === 4 && rw === 2) {
                const hsReader = protobuf.Reader.create(reqReader.bytes())
                const hs: WAHistorySyncOnDemandRequest = {}
                while (hsReader.pos < hsReader.len) {
                  const ht = hsReader.uint32()
                  const hf = ht >>> 3
                  const hw = ht & 7
                  if (hf === 1 && hw === 2) hs.chatJid = hsReader.string()
                  else if (hf === 2 && hw === 2) hs.oldestMsgId = hsReader.string()
                  else if (hf === 3 && hw === 0) hs.oldestMsgFromMe = hsReader.bool()
                  else if (hf === 4 && hw === 0) hs.onDemandMsgCount = hsReader.int32()
                  else if (hf === 5 && hw === 0) hs.oldestMsgTimestampMs = readInt64AsNumber(hsReader)
                  else hsReader.skipType(hw)
                }
                pdo.historySyncOnDemandRequest = hs
              } else {
                reqReader.skipType(rw)
              }
            }
            protoMsg.peerDataOperationRequestMessage = pdo
          } else {
            sub.skipType(sw)
          }
        }
        msg.protocolMessage = protoMsg
        break
      }

      case 13: {
        const sub = protobuf.Reader.create(reader.bytes())
        const arr: WAContactsArrayMessage = { contacts: [] }
        while (sub.pos < sub.len) {
          const st = sub.uint32()
          const sf = st >>> 3
          const sw = st & 7
          if (sf === 1 && sw === 2) arr.displayName = sub.string()
          else if (sf === 2 && sw === 2) arr.contacts!.push(decodeContactMessage(sub.bytes()))
          else if (sf === 17 && sw === 2) arr.contextInfo = decodeContextInfo(sub.bytes())
          else sub.skipType(sw)
        }
        msg.contactsArrayMessage = arr
        break
      }

      case 18:
        msg.liveLocationMessage = decodeLiveLocationMessage(reader.bytes())
        break

      case 25:
        msg.templateMessage = decodeTemplateMessage(reader.bytes())
        break

      case 26: {
        const sub = protobuf.Reader.create(reader.bytes())
        const sticker: WAStickerMessage = {}
        while (sub.pos < sub.len) {
          const st = sub.uint32()
          const sf = st >>> 3
          const sw = st & 7
          if (sf === 1 && sw === 2) sticker.url = sub.string()
          else if (sf === 2 && sw === 2) sticker.fileSha256 = new Uint8Array(sub.bytes())
          else if (sf === 3 && sw === 2) sticker.fileEncSha256 = new Uint8Array(sub.bytes())
          else if (sf === 4 && sw === 2) sticker.mediaKey = new Uint8Array(sub.bytes())
          else if (sf === 5 && sw === 2) sticker.mimetype = sub.string()
          else if (sf === 6 && sw === 0) sticker.height = sub.uint32()
          else if (sf === 7 && sw === 0) sticker.width = sub.uint32()
          else if (sf === 8 && sw === 2) sticker.directPath = sub.string()
          else if (sf === 9 && sw === 0) sticker.fileLength = readUint64AsNumber(sub)
          else if (sf === 10 && sw === 0) sticker.mediaKeyTimestamp = readInt64AsNumber(sub)
          else if (sf === 13 && sw === 0) sticker.isAnimated = sub.bool()
          else if (sf === 17 && sw === 2) sticker.contextInfo = decodeContextInfo(sub.bytes())
          else if (sf === 25 && sw === 2) sticker.emojis = sub.string()
          else if (sf === 26 && sw === 2) sticker.audioMessage = decodeAudioMessage(sub.bytes())
          else sub.skipType(sw)
        }
        msg.stickerMessage = sticker
        break
      }

      case 28:
        msg.groupInviteMessage = decodeGroupInviteMessage(reader.bytes())
        break

      case 29:
        msg.templateButtonReplyMessage = decodeTemplateButtonReplyMessage(reader.bytes())
        break

      case 30:
        msg.productMessage = decodeProductMessage(reader.bytes())
        break

      case 31:
        msg.deviceSentMessage = (() => {
          const sub = protobuf.Reader.create(reader.bytes())
          const dsm: WADeviceSentMessage = {}
          while (sub.pos < sub.len) {
            const st = sub.uint32()
            const sf = st >>> 3
            const sw = st & 7
            if (sf === 1 && sw === 2) dsm.destinationJid = sub.string()
            else if (sf === 2 && sw === 2) dsm.message = decodeWAMessage(sub.bytes())
            else sub.skipType(sw)
          }
          return dsm
        })()
        break

      case 36:
        msg.listMessage = decodeListMessage(reader.bytes())
        break

      case 37:
        msg.viewOnceMessage = decodeFutureProofMessage(reader.bytes())
        break

      case 38:
        msg.orderMessage = decodeOrderMessage(reader.bytes())
        break

      case 39:
        msg.listResponseMessage = decodeListResponseMessage(reader.bytes())
        break

      case 40:
        msg.ephemeralMessage = decodeFutureProofMessage(reader.bytes())
        break

      case 42:
        msg.buttonsMessage = decodeButtonsMessage(reader.bytes())
        break

      case 43:
        msg.buttonsResponseMessage = decodeButtonsResponseMessage(reader.bytes())
        break

      case 45:
        msg.interactiveMessage = decodeInteractiveMessage(reader.bytes())
        break

      case 46: {
        const sub = protobuf.Reader.create(reader.bytes())
        const react: WAReactionMessage = {}
        while (sub.pos < sub.len) {
          const st = sub.uint32()
          const sf = st >>> 3
          const sw = st & 7
          if (sf === 1 && sw === 2) react.key = decodeMessageKey(sub.bytes())
          else if (sf === 2 && sw === 2) react.text = sub.string()
          else if (sf === 4 && sw === 0) react.senderTimestampMs = readInt64AsNumber(sub)
          else sub.skipType(sw)
        }
        msg.reactionMessage = react
        break
      }

      case 48:
        msg.interactiveResponseMessage = decodeInteractiveResponseMessage(reader.bytes())
        break

      case 49:
        msg.pollCreationMessage = decodePollCreationMessage(reader.bytes())
        break

      case 50:
        msg.pollUpdateMessage = decodePollUpdateMessage(reader.bytes())
        break

      case 53:
        msg.documentWithCaptionMessage = decodeFutureProofMessage(reader.bytes())
        break

      case 55:
        msg.viewOnceMessageV2 = decodeFutureProofMessage(reader.bytes())
        break

      case 58:
        msg.editedMessage = decodeFutureProofMessage(reader.bytes())
        break

      case 59:
        msg.viewOnceMessageV2Extension = decodeFutureProofMessage(reader.bytes())
        break

      case 60:
        msg.pollCreationMessageV2 = decodePollCreationMessage(reader.bytes())
        break

      case 64:
        msg.pollCreationMessageV3 = decodePollCreationMessage(reader.bytes())
        break

      case 66:
        msg.ptvMessage = decodeVideoMessage(reader.bytes())
        break

      case 83:
        msg.albumMessage = decodeAlbumMessage(reader.bytes())
        break

      case 134:
        msg.audioStickerMessage = decodeFutureProofMessage(reader.bytes())
        break

      default:
        reader.skipType(wire)
        break
    }
  }

  return msg
}

/**
 * Codifica um objeto `WAMessageContent` em bytes Protobuf `WAProto.Message`.
 */
export function encodeWAMessage(msg: WAMessageContent): Uint8Array {
  const writer = protobuf.Writer.create()

  if (msg.conversation !== undefined) {
    writer.uint32(10).string(msg.conversation)
  }

  if (msg.senderKeyDistributionMessage) {
    const sub = protobuf.Writer.create()
    if (msg.senderKeyDistributionMessage.groupId !== undefined) {
      sub.uint32(10).string(msg.senderKeyDistributionMessage.groupId)
    }
    if (msg.senderKeyDistributionMessage.axolotlSenderKeyDistributionMessage !== undefined) {
      sub.uint32(18).bytes(msg.senderKeyDistributionMessage.axolotlSenderKeyDistributionMessage)
    }
    writer.uint32(18).bytes(sub.finish())
  }

  if (msg.imageMessage) {
    writer.uint32(26).bytes(encodeImageMessage(msg.imageMessage))
  }

  if (msg.contactMessage) {
    writer.uint32(34).bytes(encodeContactMessage(msg.contactMessage))
  }

  if (msg.locationMessage) {
    writer.uint32(42).bytes(encodeLocationMessage(msg.locationMessage))
  }

  if (msg.extendedTextMessage) {
    const ext = msg.extendedTextMessage
    const sub = protobuf.Writer.create()
    if (ext.text !== undefined) sub.uint32(10).string(ext.text)
    if (ext.matchedText !== undefined) sub.uint32(18).string(ext.matchedText)
    if (ext.canonicalUrl !== undefined) sub.uint32(34).string(ext.canonicalUrl)
    if (ext.description !== undefined) sub.uint32(42).string(ext.description)
    if (ext.title !== undefined) sub.uint32(50).string(ext.title)
    if (ext.jpegThumbnail !== undefined) sub.uint32(130).bytes(ext.jpegThumbnail)
    if (ext.contextInfo !== undefined) sub.uint32(138).bytes(encodeContextInfo(ext.contextInfo))
    writer.uint32(50).bytes(sub.finish())
  }

  if (msg.documentMessage) {
    writer.uint32(58).bytes(encodeDocumentMessage(msg.documentMessage))
  }

  if (msg.audioMessage) {
    writer.uint32(66).bytes(encodeAudioMessage(msg.audioMessage))
  }

  if (msg.videoMessage) {
    writer.uint32(74).bytes(encodeVideoMessage(msg.videoMessage))
  }

  if (msg.protocolMessage) {
    const p = msg.protocolMessage
    const sub = protobuf.Writer.create()
    if (p.key !== undefined) sub.uint32(10).bytes(encodeMessageKey(p.key))
    if (p.type !== undefined) sub.uint32(16).int32(p.type)
    if (p.historySyncNotification) {
      const n = p.historySyncNotification
      const nWriter = protobuf.Writer.create()
      if (n.fileSha256 !== undefined) nWriter.uint32(10).bytes(n.fileSha256)
      if (n.fileLength !== undefined) nWriter.uint32(16).uint64(n.fileLength)
      if (n.mediaKey !== undefined) nWriter.uint32(26).bytes(n.mediaKey)
      if (n.fileEncSha256 !== undefined) nWriter.uint32(34).bytes(n.fileEncSha256)
      if (n.directPath !== undefined) nWriter.uint32(42).string(n.directPath)
      if (n.syncType !== undefined) nWriter.uint32(48).int32(n.syncType)
      if (n.chunkOrder !== undefined) nWriter.uint32(56).uint32(n.chunkOrder)
      if (n.originalMessageId !== undefined) nWriter.uint32(66).string(n.originalMessageId)
      if (n.progress !== undefined) nWriter.uint32(72).uint32(n.progress)
      if (n.oldestMsgInChunkTimestampSec !== undefined) {
        nWriter.uint32(80).int64(n.oldestMsgInChunkTimestampSec)
      }
      if (n.initialHistBootstrapInlinePayload !== undefined) {
        nWriter.uint32(90).bytes(n.initialHistBootstrapInlinePayload)
      }
      if (n.peerDataOperationRequestId !== undefined) {
        nWriter.uint32(98).string(n.peerDataOperationRequestId)
      }
      sub.uint32(50).bytes(nWriter.finish())
    }
    if (p.appStateSyncKeyShare) {
      const shareWriter = protobuf.Writer.create()
      for (const item of p.appStateSyncKeyShare.keys ?? []) {
        const keyWriter = protobuf.Writer.create()
        if (item.keyId) {
          const idWriter = protobuf.Writer.create()
          if (item.keyId.keyId !== undefined) idWriter.uint32(10).bytes(item.keyId.keyId)
          keyWriter.uint32(10).bytes(idWriter.finish())
        }
        if (item.keyData) {
          const kdWriter = protobuf.Writer.create()
          if (item.keyData.keyData !== undefined) kdWriter.uint32(10).bytes(item.keyData.keyData)
          if (item.keyData.fingerprint) {
            const fp = item.keyData.fingerprint
            const fpWriter = protobuf.Writer.create()
            if (fp.rawId !== undefined) fpWriter.uint32(8).uint32(fp.rawId)
            if (fp.currentIndex !== undefined) fpWriter.uint32(16).uint32(fp.currentIndex)
            if (fp.deviceIndexes && fp.deviceIndexes.length > 0) {
              const packed = protobuf.Writer.create()
              for (const idx of fp.deviceIndexes) {
                packed.uint32(idx)
              }
              fpWriter.uint32(26).bytes(packed.finish())
            }
            kdWriter.uint32(18).bytes(fpWriter.finish())
          }
          if (item.keyData.timestamp !== undefined) kdWriter.uint32(24).int64(item.keyData.timestamp)
          keyWriter.uint32(18).bytes(kdWriter.finish())
        }
        shareWriter.uint32(10).bytes(keyWriter.finish())
      }
      sub.uint32(58).bytes(shareWriter.finish())
    }
    if (p.editedMessage !== undefined) sub.uint32(114).bytes(encodeWAMessage(p.editedMessage))
    if (p.timestampMs !== undefined) sub.uint32(120).int64(p.timestampMs)
    if (p.peerDataOperationRequestMessage) {
      const pdo = p.peerDataOperationRequestMessage
      const reqWriter = protobuf.Writer.create()
      if (pdo.peerDataOperationRequestType !== undefined) {
        reqWriter.uint32(8).int32(pdo.peerDataOperationRequestType)
      }
      if (pdo.placeholderMessageResendRequest) {
        for (const pm of pdo.placeholderMessageResendRequest) {
          const pmWriter = protobuf.Writer.create()
          if (pm.messageKey !== undefined) {
            pmWriter.uint32(10).bytes(encodeMessageKey(pm.messageKey))
          }
          reqWriter.uint32(18).bytes(pmWriter.finish())
        }
      }
      if (pdo.historySyncOnDemandRequest) {
        const hs = pdo.historySyncOnDemandRequest
        const hsWriter = protobuf.Writer.create()
        if (hs.chatJid !== undefined) hsWriter.uint32(10).string(hs.chatJid)
        if (hs.oldestMsgId !== undefined) hsWriter.uint32(18).string(hs.oldestMsgId)
        if (hs.oldestMsgFromMe !== undefined) hsWriter.uint32(24).bool(hs.oldestMsgFromMe)
        if (hs.onDemandMsgCount !== undefined) hsWriter.uint32(32).int32(hs.onDemandMsgCount)
        if (hs.oldestMsgTimestampMs !== undefined) {
          hsWriter.uint32(40).int64(hs.oldestMsgTimestampMs)
        }
        reqWriter.uint32(34).bytes(hsWriter.finish())
      }
      sub.uint32(130).bytes(reqWriter.finish())
    }
    writer.uint32(98).bytes(sub.finish())
  }

  if (msg.contactsArrayMessage) {
    const arr = msg.contactsArrayMessage
    const sub = protobuf.Writer.create()
    if (arr.displayName !== undefined) sub.uint32(10).string(arr.displayName)
    if (arr.contacts) {
      for (const c of arr.contacts) {
        sub.uint32(18).bytes(encodeContactMessage(c))
      }
    }
    if (arr.contextInfo !== undefined) sub.uint32(138).bytes(encodeContextInfo(arr.contextInfo))
    writer.uint32(106).bytes(sub.finish())
  }

  if (msg.liveLocationMessage) {
    writer.uint32(146).bytes(encodeLiveLocationMessage(msg.liveLocationMessage))
  }

  if (msg.templateMessage) {
    writer.uint32(202).bytes(encodeTemplateMessage(msg.templateMessage))
  }

  if (msg.stickerMessage) {
    const s = msg.stickerMessage
    const sub = protobuf.Writer.create()
    if (s.url !== undefined) sub.uint32(10).string(s.url)
    if (s.fileSha256 !== undefined) sub.uint32(18).bytes(s.fileSha256)
    if (s.fileEncSha256 !== undefined) sub.uint32(26).bytes(s.fileEncSha256)
    if (s.mediaKey !== undefined) sub.uint32(34).bytes(s.mediaKey)
    if (s.mimetype !== undefined) sub.uint32(42).string(s.mimetype)
    if (s.height !== undefined) sub.uint32(48).uint32(s.height)
    if (s.width !== undefined) sub.uint32(56).uint32(s.width)
    if (s.directPath !== undefined) sub.uint32(66).string(s.directPath)
    if (s.fileLength !== undefined) sub.uint32(72).uint64(s.fileLength)
    if (s.mediaKeyTimestamp !== undefined) sub.uint32(80).int64(s.mediaKeyTimestamp)
    if (s.isAnimated !== undefined) sub.uint32(104).bool(s.isAnimated)
    if (s.contextInfo !== undefined) sub.uint32(138).bytes(encodeContextInfo(s.contextInfo))
    if (s.emojis !== undefined) sub.uint32(202).string(s.emojis)
    if (s.audioMessage !== undefined) sub.uint32(210).bytes(encodeAudioMessage(s.audioMessage))
    writer.uint32(210).bytes(sub.finish())
  }

  if (msg.groupInviteMessage) {
    writer.uint32(226).bytes(encodeGroupInviteMessage(msg.groupInviteMessage))
  }

  if (msg.templateButtonReplyMessage) {
    writer.uint32(234).bytes(encodeTemplateButtonReplyMessage(msg.templateButtonReplyMessage))
  }

  if (msg.productMessage) {
    writer.uint32(242).bytes(encodeProductMessage(msg.productMessage))
  }

  if (msg.deviceSentMessage) {
    const dsm = msg.deviceSentMessage
    const sub = protobuf.Writer.create()
    if (dsm.destinationJid !== undefined) sub.uint32(10).string(dsm.destinationJid)
    if (dsm.message !== undefined) sub.uint32(18).bytes(encodeWAMessage(dsm.message))
    writer.uint32(250).bytes(sub.finish())
  }

  if (msg.listMessage) {
    writer.uint32(290).bytes(encodeListMessage(msg.listMessage))
  }

  if (msg.viewOnceMessage) {
    writer.uint32(298).bytes(encodeFutureProofMessage(msg.viewOnceMessage))
  }

  if (msg.orderMessage) {
    writer.uint32(306).bytes(encodeOrderMessage(msg.orderMessage))
  }

  if (msg.listResponseMessage) {
    writer.uint32(314).bytes(encodeListResponseMessage(msg.listResponseMessage))
  }

  if (msg.ephemeralMessage) {
    writer.uint32(322).bytes(encodeFutureProofMessage(msg.ephemeralMessage))
  }

  if (msg.buttonsMessage) {
    writer.uint32(338).bytes(encodeButtonsMessage(msg.buttonsMessage))
  }

  if (msg.buttonsResponseMessage) {
    writer.uint32(346).bytes(encodeButtonsResponseMessage(msg.buttonsResponseMessage))
  }

  if (msg.interactiveMessage) {
    writer.uint32(362).bytes(encodeInteractiveMessage(msg.interactiveMessage))
  }

  if (msg.reactionMessage) {
    const r = msg.reactionMessage
    const sub = protobuf.Writer.create()
    if (r.key !== undefined) sub.uint32(10).bytes(encodeMessageKey(r.key))
    if (r.text !== undefined) sub.uint32(18).string(r.text)
    if (r.senderTimestampMs !== undefined) sub.uint32(32).int64(r.senderTimestampMs)
    writer.uint32(370).bytes(sub.finish())
  }

  if (msg.interactiveResponseMessage) {
    writer.uint32(386).bytes(encodeInteractiveResponseMessage(msg.interactiveResponseMessage))
  }

  if (msg.pollCreationMessage) {
    writer.uint32(394).bytes(encodePollCreationMessage(msg.pollCreationMessage))
  }

  if (msg.pollUpdateMessage) {
    writer.uint32(402).bytes(encodePollUpdateMessage(msg.pollUpdateMessage))
  }

  if (msg.documentWithCaptionMessage) {
    writer.uint32(426).bytes(encodeFutureProofMessage(msg.documentWithCaptionMessage))
  }

  if (msg.viewOnceMessageV2) {
    writer.uint32(442).bytes(encodeFutureProofMessage(msg.viewOnceMessageV2))
  }

  if (msg.editedMessage) {
    writer.uint32(466).bytes(encodeFutureProofMessage(msg.editedMessage))
  }

  if (msg.viewOnceMessageV2Extension) {
    writer.uint32(474).bytes(encodeFutureProofMessage(msg.viewOnceMessageV2Extension))
  }

  if (msg.pollCreationMessageV2) {
    writer.uint32(482).bytes(encodePollCreationMessage(msg.pollCreationMessageV2))
  }

  if (msg.pollCreationMessageV3) {
    writer.uint32(514).bytes(encodePollCreationMessage(msg.pollCreationMessageV3))
  }

  if (msg.ptvMessage) {
    writer.uint32(530).bytes(encodeVideoMessage(msg.ptvMessage))
  }

  if (msg.albumMessage) {
    writer.uint32(666).bytes(encodeAlbumMessage(msg.albumMessage))
  }

  if (msg.audioStickerMessage) {
    writer.uint32(1074).bytes(encodeFutureProofMessage(msg.audioStickerMessage))
  }

  return writer.finish()
}

/**
 * Desembrulha envelopes transparentes do WhatsApp (`ephemeralMessage`, `viewOnceMessage`,
 * `viewOnceMessageV2`, `viewOnceMessageV2Extension`, `documentWithCaptionMessage`, `editedMessage`,
 * `deviceSentMessage`) para acessar diretamente o conteúdo real da mensagem.
 */
export function normalizeMessageContent(
  content: WAMessageContent | undefined
): WAMessageContent | undefined {
  let current = content
  for (let depth = 0; depth < 6 && current; depth++) {
    const inner =
      current.ephemeralMessage?.message ??
      current.viewOnceMessage?.message ??
      current.viewOnceMessageV2?.message ??
      current.viewOnceMessageV2Extension?.message ??
      current.documentWithCaptionMessage?.message ??
      current.editedMessage?.message ??
      current.deviceSentMessage?.message ??
      current.audioStickerMessage?.message

    if (!inner) {
      break
    }
    current = inner
  }
  return current
}

function decodeWebMessageInfo(bytes: Uint8Array): WAMessage {
  const reader = protobuf.Reader.create(bytes)
  let key: Partial<WAMessageKey> = {}
  let message: WAMessageContent | undefined
  let messageTimestamp = 0
  let participant: string | undefined
  let pushName: string | undefined
  let messageStubType: MessageStubTypeValue | undefined
  const messageStubParameters: string[] = []

  while (reader.pos < reader.len) {
    const tag = reader.uint32()
    const field = tag >>> 3
    const wire = tag & 7
    if (field === 1 && wire === 2) key = decodeMessageKey(reader.bytes())
    else if (field === 2 && wire === 2) message = decodeWAMessage(reader.bytes())
    else if (field === 3 && wire === 0) messageTimestamp = readUint64AsNumber(reader)
    else if (field === 5 && wire === 2) participant = reader.string()
    else if (field === 19 && wire === 2) pushName = reader.string()
    else if (field === 24 && wire === 0) messageStubType = reader.int32() as MessageStubTypeValue
    else if (field === 26 && wire === 2) messageStubParameters.push(reader.string())
    else reader.skipType(wire)
  }

  return {
    key: {
      remoteJid: key.remoteJid ?? '',
      fromMe: Boolean(key.fromMe),
      id: key.id ?? '',
      ...(key.participant || participant ? { participant: key.participant ?? participant } : {}),
    },
    ...(message ? { message } : {}),
    messageTimestamp,
    ...(pushName ? { pushName } : {}),
    ...(messageStubType !== undefined ? { messageStubType } : {}),
    ...(messageStubParameters.length > 0 ? { messageStubParameters } : {}),
  }
}

function encodeWebMessageInfo(msg: WAMessage): Uint8Array {
  const writer = protobuf.Writer.create()
  writer.uint32(10).bytes(encodeMessageKey(msg.key))
  if (msg.message) writer.uint32(18).bytes(encodeWAMessage(msg.message))
  if (msg.messageTimestamp) writer.uint32(24).uint64(msg.messageTimestamp)
  if (msg.key.participant) writer.uint32(42).string(msg.key.participant)
  if (msg.pushName) writer.uint32(154).string(msg.pushName)
  if (msg.messageStubType !== undefined) writer.uint32(192).int32(msg.messageStubType)
  if (msg.messageStubParameters) {
    for (const p of msg.messageStubParameters) {
      writer.uint32(210).string(p)
    }
  }
  return writer.finish()
}

const MAX_HISTORY_INFLATE_BYTES = 64 * 1024 * 1024 // 64 MB

function maybeInflateHistoryPayload(raw: Uint8Array): Uint8Array {
  if (raw.length >= 2) {
    // Gzip magic bytes: 0x1f 0x8b
    if (raw[0] === 0x1f && raw[1] === 0x8b) {
      try {
        return new Uint8Array(gunzipSync(raw, { maxOutputLength: MAX_HISTORY_INFLATE_BYTES }))
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === 'ERR_BUFFER_TOO_LARGE') {
          throw new Error(
            `HistorySync gzip payload exceeds maxOutputLength (${MAX_HISTORY_INFLATE_BYTES} bytes)`
          )
        }
        return raw
      }
    }
    // Zlib header (CM=8, CINFO<=7, (CMF*256+FLG)%31===0)
    if ((raw[0]! & 0x0f) === 8 && (raw[0]! >> 4) <= 7 && ((raw[0]! << 8) | raw[1]!) % 31 === 0) {
      try {
        return new Uint8Array(inflateSync(raw, { maxOutputLength: MAX_HISTORY_INFLATE_BYTES }))
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === 'ERR_BUFFER_TOO_LARGE') {
          throw new Error(
            `HistorySync zlib payload exceeds maxOutputLength (${MAX_HISTORY_INFLATE_BYTES} bytes)`
          )
        }
        return raw
      }
    }
  }
  return raw
}

/**
 * Decodifica um payload Protobuf `HistorySync` (descomprimindo zlib/gzip automaticamente quando necessário).
 */
export function decodeHistorySync(rawBytes: Uint8Array): WAHistorySync {
  const bytes = maybeInflateHistoryPayload(rawBytes)
  const reader = protobuf.Reader.create(bytes)

  const out: WAHistorySync = {
    syncType: HistorySyncType.INITIAL_BOOTSTRAP,
    conversations: [],
    pushnames: [],
    phoneNumberToLidMappings: [],
  }

  while (reader.pos < reader.len) {
    const tag = reader.uint32()
    const field = tag >>> 3
    const wire = tag & 7

    if (field === 1 && wire === 0) {
      out.syncType = reader.int32()
    } else if (field === 2 && wire === 2) {
      const convReader = protobuf.Reader.create(reader.bytes())
      const conv: WAHistorySyncConversation = { id: '', messages: [] }
      let displayName: string | undefined
      while (convReader.pos < convReader.len) {
        const ct = convReader.uint32()
        const cf = ct >>> 3
        const cw = ct & 7
        if (cf === 1 && cw === 2) {
          conv.id = convReader.string()
        } else if (cf === 2 && cw === 2) {
          const histMsgReader = protobuf.Reader.create(convReader.bytes())
          while (histMsgReader.pos < histMsgReader.len) {
            const hmt = histMsgReader.uint32()
            const hmf = hmt >>> 3
            const hmw = hmt & 7
            if (hmf === 1 && hmw === 2) {
              const decodedMsg = decodeWebMessageInfo(histMsgReader.bytes())
              if (!decodedMsg.key.remoteJid && conv.id) {
                decodedMsg.key.remoteJid = conv.id
              }
              conv.messages.push(decodedMsg)
            } else {
              histMsgReader.skipType(hmw)
            }
          }
        } else if (cf === 6 && cw === 0) {
          conv.unreadCount = convReader.uint32()
        } else if (cf === 12 && cw === 0) {
          conv.conversationTimestamp = readUint64AsNumber(convReader)
        } else if (cf === 13 && cw === 2) {
          conv.name = convReader.string()
        } else if (cf === 16 && cw === 0) {
          conv.archived = convReader.bool()
        } else if (cf === 38 && cw === 2) {
          displayName = convReader.string()
        } else if (cf === 39 && cw === 2) {
          conv.pnJid = convReader.string()
        } else if (cf === 42 && cw === 2) {
          conv.lidJid = convReader.string()
        } else {
          convReader.skipType(cw)
        }
      }
      if (!conv.name && displayName) {
        conv.name = displayName
      }
      if (conv.id) {
        for (const msg of conv.messages) {
          if (!msg.key.remoteJid) {
            msg.key.remoteJid = conv.id
          }
        }
        out.conversations.push(conv)
      }
    } else if (field === 6 && wire === 0) {
      out.progress = reader.uint32()
    } else if (field === 7 && wire === 2) {
      const pnReader = protobuf.Reader.create(reader.bytes())
      let id = ''
      let pushname: string | undefined
      while (pnReader.pos < pnReader.len) {
        const pt = pnReader.uint32()
        const pf = pt >>> 3
        const pw = pt & 7
        if (pf === 1 && pw === 2) id = pnReader.string()
        else if (pf === 2 && pw === 2) pushname = pnReader.string()
        else pnReader.skipType(pw)
      }
      if (id) {
        out.pushnames.push({ id, ...(pushname ? { pushname } : {}) })
      }
    } else if (field === 15 && wire === 2) {
      const mapReader = protobuf.Reader.create(reader.bytes())
      let pnJid = ''
      let lidJid = ''
      while (mapReader.pos < mapReader.len) {
        const mt = mapReader.uint32()
        const mf = mt >>> 3
        const mw = mt & 7
        if (mf === 1 && mw === 2) pnJid = mapReader.string()
        else if (mf === 2 && mw === 2) lidJid = mapReader.string()
        else mapReader.skipType(mw)
      }
      if (lidJid && pnJid) {
        out.phoneNumberToLidMappings.push({ lidJid, pnJid })
      }
    } else {
      reader.skipType(wire)
    }
  }

  enrichDecodedHistorySyncConversations(out)
  return out
}

function isNonUserHistoryJid(jid: string): boolean {
  return jid.endsWith('@g.us') || jid.endsWith('@broadcast') || jid.endsWith('@newsletter')
}

function normalizeHistoryLidJid(raw?: string): string | undefined {
  if (!raw) return undefined
  const trimmed = raw.trim()
  if (!trimmed || isNonUserHistoryJid(trimmed)) return undefined
  if (trimmed.includes('@')) {
    const [userPart = '', server = ''] = trimmed.split('@')
    if (server !== 'lid') return undefined
    const [user = ''] = userPart.split(':')
    return user ? `${user}@lid` : undefined
  }
  const [user = ''] = trimmed.split(':')
  return user ? `${user}@lid` : undefined
}

function normalizeHistoryPnJid(raw?: string): string | undefined {
  if (!raw) return undefined
  const trimmed = raw.trim()
  if (!trimmed || isNonUserHistoryJid(trimmed) || trimmed.endsWith('@lid')) return undefined
  if (!trimmed.includes('@')) {
    const digits = trimmed.replace(/\D/g, '')
    return digits ? `${digits}@s.whatsapp.net` : undefined
  }
  const [userPart = '', rawServer = ''] = trimmed.split('@')
  const server = rawServer === 'c.us' ? 's.whatsapp.net' : rawServer
  if (server !== 's.whatsapp.net') return undefined
  const [user = ''] = userPart.split(':')
  return user ? `${user}@s.whatsapp.net` : undefined
}

function enrichDecodedHistorySyncConversations(out: WAHistorySync): void {
  const lidToPn = new Map<string, string>()
  const pnToLid = new Map<string, string>()

  const registerPair = (rawLid?: string, rawPn?: string): void => {
    const lid = normalizeHistoryLidJid(rawLid)
    const pn = normalizeHistoryPnJid(rawPn)
    if (!lid || !pn) return
    if (!lidToPn.has(lid)) lidToPn.set(lid, pn)
    if (!pnToLid.has(pn)) pnToLid.set(pn, lid)
  }

  for (const mapping of out.phoneNumberToLidMappings) {
    registerPair(mapping.lidJid, mapping.pnJid)
  }

  for (const conv of out.conversations) {
    const convIsNonUser = isNonUserHistoryJid(conv.id)
    const convIsLid = conv.id.endsWith('@lid')
    if (conv.lidJid && conv.pnJid) {
      registerPair(conv.lidJid, conv.pnJid)
    } else if (convIsLid && conv.pnJid) {
      registerPair(conv.id, conv.pnJid)
    } else if (!convIsLid && !convIsNonUser && conv.lidJid) {
      registerPair(conv.lidJid, conv.id)
    }
  }

  for (const conv of out.conversations) {
    const convIsNonUser = isNonUserHistoryJid(conv.id)
    const convIsLid = conv.id.endsWith('@lid')
    for (const msg of conv.messages) {
      const rjid = msg.key.remoteJid || conv.id
      const rjidAlt = msg.key.remoteJidAlt
      if (rjid && !isNonUserHistoryJid(rjid)) {
        if (rjidAlt) {
          if (rjid.endsWith('@lid') && !rjidAlt.endsWith('@lid')) {
            registerPair(rjid, rjidAlt)
          } else if (!rjid.endsWith('@lid') && rjidAlt.endsWith('@lid')) {
            registerPair(rjidAlt, rjid)
          }
        }
        if (!convIsNonUser) {
          if (!convIsLid && rjid.endsWith('@lid')) {
            registerPair(rjid, conv.id)
          } else if (convIsLid && !rjid.endsWith('@lid')) {
            registerPair(conv.id, rjid)
          }
        }
      }
      const part = msg.key.participant
      const partAlt = msg.key.participantAlt
      if (part && partAlt && !isNonUserHistoryJid(part)) {
        if (part.endsWith('@lid') && !partAlt.endsWith('@lid')) {
          registerPair(part, partAlt)
        } else if (!part.endsWith('@lid') && partAlt.endsWith('@lid')) {
          registerPair(partAlt, part)
        }
      }
    }
  }

  for (const conv of out.conversations) {
    if (isNonUserHistoryJid(conv.id)) continue
    if (conv.id.endsWith('@lid')) {
      const lidKey = normalizeHistoryLidJid(conv.id)
      if (!conv.lidJid) {
        conv.lidJid = lidKey ?? conv.id
      }
      if (!conv.pnJid && lidKey) {
        const mappedPn = lidToPn.get(lidKey)
        if (mappedPn) {
          conv.pnJid = mappedPn
        }
      }
    } else {
      const pnKey = normalizeHistoryPnJid(conv.id)
      if (!conv.lidJid && pnKey) {
        const mappedLid = pnToLid.get(pnKey)
        if (mappedLid) {
          conv.lidJid = mappedLid
        }
      }
    }
  }
}

/**
 * Codifica um objeto `WAHistorySync` em bytes Protobuf `HistorySync`.
 */
export function encodeHistorySync(history: WAHistorySync): Uint8Array {
  const writer = protobuf.Writer.create()
  writer.uint32(8).int32(history.syncType)

  for (const conv of history.conversations) {
    const cWriter = protobuf.Writer.create()
    cWriter.uint32(10).string(conv.id)
    for (const msg of conv.messages) {
      const hmWriter = protobuf.Writer.create()
      hmWriter.uint32(10).bytes(encodeWebMessageInfo(msg))
      cWriter.uint32(18).bytes(hmWriter.finish())
    }
    if (conv.unreadCount !== undefined) {
      cWriter.uint32(48).uint32(conv.unreadCount)
    }
    if (conv.conversationTimestamp !== undefined) {
      cWriter.uint32(96).uint64(conv.conversationTimestamp)
    }
    if (conv.name !== undefined) {
      cWriter.uint32(106).string(conv.name)
    }
    if (conv.archived !== undefined) {
      cWriter.uint32(128).bool(conv.archived)
    }
    if (conv.pnJid !== undefined) {
      cWriter.uint32(314).string(conv.pnJid)
    }
    if (conv.lidJid !== undefined) {
      cWriter.uint32(338).string(conv.lidJid)
    }
    writer.uint32(18).bytes(cWriter.finish())
  }

  if (history.progress !== undefined) {
    writer.uint32(48).uint32(history.progress)
  }

  for (const pn of history.pushnames) {
    const pWriter = protobuf.Writer.create()
    pWriter.uint32(10).string(pn.id)
    if (pn.pushname !== undefined) pWriter.uint32(18).string(pn.pushname)
    writer.uint32(58).bytes(pWriter.finish())
  }

  for (const mapping of history.phoneNumberToLidMappings) {
    const mWriter = protobuf.Writer.create()
    mWriter.uint32(10).string(mapping.pnJid)
    mWriter.uint32(18).string(mapping.lidJid)
    writer.uint32(122).bytes(mWriter.finish())
  }

  return writer.finish()
}
