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
}

export interface WAHistorySyncOnDemandRequest {
  chatJid?: string
  oldestMsgId?: string
  oldestMsgFromMe?: boolean
  onDemandMsgCount?: number
  oldestMsgTimestampMs?: number
}

export interface WAPeerDataOperationRequestMessage {
  peerDataOperationRequestType?: number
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

export interface WAProtocolMessage {
  key?: Partial<WAMessageKey>
  type?: number
  historySyncNotification?: WAHistorySyncNotification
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
  stickerMessage?: WAStickerMessage
  deviceSentMessage?: WADeviceSentMessage
  ephemeralMessage?: WAFutureProofMessage
  reactionMessage?: WAReactionMessage
  documentWithCaptionMessage?: WAFutureProofMessage
  viewOnceMessage?: WAFutureProofMessage
  viewOnceMessageV2?: WAFutureProofMessage
  viewOnceMessageV2Extension?: WAFutureProofMessage
  ptvMessage?: WAVideoMessage
  editedMessage?: WAFutureProofMessage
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

      case 3: {
        const sub = protobuf.Reader.create(reader.bytes())
        const img: WAImageMessage = {}
        while (sub.pos < sub.len) {
          const st = sub.uint32()
          const sf = st >>> 3
          const sw = st & 7
          if (sf === 1 && sw === 2) img.url = sub.string()
          else if (sf === 2 && sw === 2) img.mimetype = sub.string()
          else if (sf === 3 && sw === 2) img.caption = sub.string()
          else if (sf === 4 && sw === 2) img.fileSha256 = new Uint8Array(sub.bytes())
          else if (sf === 5 && sw === 0) img.fileLength = readUint64AsNumber(sub)
          else if (sf === 6 && sw === 0) img.height = sub.uint32()
          else if (sf === 7 && sw === 0) img.width = sub.uint32()
          else if (sf === 8 && sw === 2) img.mediaKey = new Uint8Array(sub.bytes())
          else if (sf === 9 && sw === 2) img.fileEncSha256 = new Uint8Array(sub.bytes())
          else if (sf === 11 && sw === 2) img.directPath = sub.string()
          else if (sf === 12 && sw === 0) img.mediaKeyTimestamp = readInt64AsNumber(sub)
          else if (sf === 16 && sw === 2) img.jpegThumbnail = new Uint8Array(sub.bytes())
          else if (sf === 17 && sw === 2) img.contextInfo = decodeContextInfo(sub.bytes())
          else if (sf === 25 && sw === 0) img.viewOnce = sub.bool()
          else sub.skipType(sw)
        }
        msg.imageMessage = img
        break
      }

      case 4:
        msg.contactMessage = decodeContactMessage(reader.bytes())
        break

      case 5: {
        const sub = protobuf.Reader.create(reader.bytes())
        const loc: WALocationMessage = {}
        while (sub.pos < sub.len) {
          const st = sub.uint32()
          const sf = st >>> 3
          const sw = st & 7
          if (sf === 1 && sw === 1) loc.degreesLatitude = sub.double()
          else if (sf === 2 && sw === 1) loc.degreesLongitude = sub.double()
          else if (sf === 3 && sw === 2) loc.name = sub.string()
          else if (sf === 4 && sw === 2) loc.address = sub.string()
          else if (sf === 5 && sw === 2) loc.url = sub.string()
          else if (sf === 16 && sw === 2) loc.jpegThumbnail = new Uint8Array(sub.bytes())
          else if (sf === 17 && sw === 2) loc.contextInfo = decodeContextInfo(sub.bytes())
          else sub.skipType(sw)
        }
        msg.locationMessage = loc
        break
      }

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

      case 7: {
        const sub = protobuf.Reader.create(reader.bytes())
        const doc: WADocumentMessage = {}
        while (sub.pos < sub.len) {
          const st = sub.uint32()
          const sf = st >>> 3
          const sw = st & 7
          if (sf === 1 && sw === 2) doc.url = sub.string()
          else if (sf === 2 && sw === 2) doc.mimetype = sub.string()
          else if (sf === 3 && sw === 2) doc.title = sub.string()
          else if (sf === 4 && sw === 2) doc.fileSha256 = new Uint8Array(sub.bytes())
          else if (sf === 5 && sw === 0) doc.fileLength = readUint64AsNumber(sub)
          else if (sf === 6 && sw === 0) doc.pageCount = sub.uint32()
          else if (sf === 7 && sw === 2) doc.mediaKey = new Uint8Array(sub.bytes())
          else if (sf === 8 && sw === 2) doc.fileName = sub.string()
          else if (sf === 9 && sw === 2) doc.fileEncSha256 = new Uint8Array(sub.bytes())
          else if (sf === 10 && sw === 2) doc.directPath = sub.string()
          else if (sf === 11 && sw === 0) doc.mediaKeyTimestamp = readInt64AsNumber(sub)
          else if (sf === 16 && sw === 2) doc.jpegThumbnail = new Uint8Array(sub.bytes())
          else if (sf === 17 && sw === 2) doc.contextInfo = decodeContextInfo(sub.bytes())
          else if (sf === 20 && sw === 2) doc.caption = sub.string()
          else sub.skipType(sw)
        }
        msg.documentMessage = doc
        break
      }

      case 8: {
        const sub = protobuf.Reader.create(reader.bytes())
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
        msg.audioMessage = aud
        break
      }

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
          else sub.skipType(sw)
        }
        msg.stickerMessage = sticker
        break
      }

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

      case 37:
        msg.viewOnceMessage = decodeFutureProofMessage(reader.bytes())
        break

      case 40:
        msg.ephemeralMessage = decodeFutureProofMessage(reader.bytes())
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

      case 66:
        msg.ptvMessage = decodeVideoMessage(reader.bytes())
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
    const img = msg.imageMessage
    const sub = protobuf.Writer.create()
    if (img.url !== undefined) sub.uint32(10).string(img.url)
    if (img.mimetype !== undefined) sub.uint32(18).string(img.mimetype)
    if (img.caption !== undefined) sub.uint32(26).string(img.caption)
    if (img.fileSha256 !== undefined) sub.uint32(34).bytes(img.fileSha256)
    if (img.fileLength !== undefined) sub.uint32(40).uint64(img.fileLength)
    if (img.height !== undefined) sub.uint32(48).uint32(img.height)
    if (img.width !== undefined) sub.uint32(56).uint32(img.width)
    if (img.mediaKey !== undefined) sub.uint32(66).bytes(img.mediaKey)
    if (img.fileEncSha256 !== undefined) sub.uint32(74).bytes(img.fileEncSha256)
    if (img.directPath !== undefined) sub.uint32(90).string(img.directPath)
    if (img.mediaKeyTimestamp !== undefined) sub.uint32(96).int64(img.mediaKeyTimestamp)
    if (img.jpegThumbnail !== undefined) sub.uint32(130).bytes(img.jpegThumbnail)
    if (img.contextInfo !== undefined) sub.uint32(138).bytes(encodeContextInfo(img.contextInfo))
    if (img.viewOnce !== undefined) sub.uint32(200).bool(img.viewOnce)
    writer.uint32(26).bytes(sub.finish())
  }

  if (msg.contactMessage) {
    writer.uint32(34).bytes(encodeContactMessage(msg.contactMessage))
  }

  if (msg.locationMessage) {
    const loc = msg.locationMessage
    const sub = protobuf.Writer.create()
    if (loc.degreesLatitude !== undefined) sub.uint32(9).double(loc.degreesLatitude)
    if (loc.degreesLongitude !== undefined) sub.uint32(17).double(loc.degreesLongitude)
    if (loc.name !== undefined) sub.uint32(26).string(loc.name)
    if (loc.address !== undefined) sub.uint32(34).string(loc.address)
    if (loc.url !== undefined) sub.uint32(42).string(loc.url)
    if (loc.jpegThumbnail !== undefined) sub.uint32(130).bytes(loc.jpegThumbnail)
    if (loc.contextInfo !== undefined) sub.uint32(138).bytes(encodeContextInfo(loc.contextInfo))
    writer.uint32(42).bytes(sub.finish())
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
    const doc = msg.documentMessage
    const sub = protobuf.Writer.create()
    if (doc.url !== undefined) sub.uint32(10).string(doc.url)
    if (doc.mimetype !== undefined) sub.uint32(18).string(doc.mimetype)
    if (doc.title !== undefined) sub.uint32(26).string(doc.title)
    if (doc.fileSha256 !== undefined) sub.uint32(34).bytes(doc.fileSha256)
    if (doc.fileLength !== undefined) sub.uint32(40).uint64(doc.fileLength)
    if (doc.pageCount !== undefined) sub.uint32(48).uint32(doc.pageCount)
    if (doc.mediaKey !== undefined) sub.uint32(58).bytes(doc.mediaKey)
    if (doc.fileName !== undefined) sub.uint32(66).string(doc.fileName)
    if (doc.fileEncSha256 !== undefined) sub.uint32(74).bytes(doc.fileEncSha256)
    if (doc.directPath !== undefined) sub.uint32(82).string(doc.directPath)
    if (doc.mediaKeyTimestamp !== undefined) sub.uint32(88).int64(doc.mediaKeyTimestamp)
    if (doc.jpegThumbnail !== undefined) sub.uint32(130).bytes(doc.jpegThumbnail)
    if (doc.contextInfo !== undefined) sub.uint32(138).bytes(encodeContextInfo(doc.contextInfo))
    if (doc.caption !== undefined) sub.uint32(162).string(doc.caption)
    writer.uint32(58).bytes(sub.finish())
  }

  if (msg.audioMessage) {
    const aud = msg.audioMessage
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
    writer.uint32(66).bytes(sub.finish())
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
    if (p.editedMessage !== undefined) sub.uint32(114).bytes(encodeWAMessage(p.editedMessage))
    if (p.timestampMs !== undefined) sub.uint32(120).int64(p.timestampMs)
    if (p.peerDataOperationRequestMessage) {
      const pdo = p.peerDataOperationRequestMessage
      const reqWriter = protobuf.Writer.create()
      if (pdo.peerDataOperationRequestType !== undefined) {
        reqWriter.uint32(8).int32(pdo.peerDataOperationRequestType)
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
    writer.uint32(210).bytes(sub.finish())
  }

  if (msg.deviceSentMessage) {
    const dsm = msg.deviceSentMessage
    const sub = protobuf.Writer.create()
    if (dsm.destinationJid !== undefined) sub.uint32(10).string(dsm.destinationJid)
    if (dsm.message !== undefined) sub.uint32(18).bytes(encodeWAMessage(dsm.message))
    writer.uint32(250).bytes(sub.finish())
  }

  if (msg.viewOnceMessage) {
    writer.uint32(298).bytes(encodeFutureProofMessage(msg.viewOnceMessage))
  }

  if (msg.ephemeralMessage) {
    writer.uint32(322).bytes(encodeFutureProofMessage(msg.ephemeralMessage))
  }

  if (msg.reactionMessage) {
    const r = msg.reactionMessage
    const sub = protobuf.Writer.create()
    if (r.key !== undefined) sub.uint32(10).bytes(encodeMessageKey(r.key))
    if (r.text !== undefined) sub.uint32(18).string(r.text)
    if (r.senderTimestampMs !== undefined) sub.uint32(32).int64(r.senderTimestampMs)
    writer.uint32(370).bytes(sub.finish())
  }

  if (msg.documentWithCaptionMessage) {
    writer.uint32(426).bytes(encodeFutureProofMessage(msg.documentWithCaptionMessage))
  }

  if (msg.viewOnceMessageV2) {
    writer.uint32(442).bytes(encodeFutureProofMessage(msg.viewOnceMessageV2))
  }

  if (msg.viewOnceMessageV2Extension) {
    writer.uint32(474).bytes(encodeFutureProofMessage(msg.viewOnceMessageV2Extension))
  }

  if (msg.ptvMessage) {
    writer.uint32(530).bytes(encodeVideoMessage(msg.ptvMessage))
  }

  if (msg.editedMessage) {
    writer.uint32(466).bytes(encodeFutureProofMessage(msg.editedMessage))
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
      current.deviceSentMessage?.message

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

function maybeInflateHistoryPayload(raw: Uint8Array): Uint8Array {
  if (raw.length >= 2) {
    // Gzip magic bytes: 0x1f 0x8b
    if (raw[0] === 0x1f && raw[1] === 0x8b) {
      try {
        return new Uint8Array(gunzipSync(raw))
      } catch {
        return raw
      }
    }
    // Zlib header (CM=8, CINFO<=7, (CMF*256+FLG)%31===0)
    if ((raw[0]! & 0x0f) === 8 && (raw[0]! >> 4) <= 7 && ((raw[0]! << 8) | raw[1]!) % 31 === 0) {
      try {
        return new Uint8Array(inflateSync(raw))
      } catch {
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

  return out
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
