import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from 'crypto'
import protobuf from 'protobufjs'
import { BinaryProtocol } from '../binary/index.js'
import { CryptoEngine } from '../crypto/index.js'
import type { WAAppStateSyncKeyFingerprint } from '../messages/proto.js'
import type { LIDPNPair } from '../signal/index.js'
import type { BinaryNode } from '../types/index.js'
import type { Chat, Contact } from './events.js'

export const ALL_WA_PATCH_NAMES = [
  'critical_block',
  'critical_unblock_low',
  'regular_high',
  'regular_low',
  'regular',
] as const

export type WAPatchName = (typeof ALL_WA_PATCH_NAMES)[number]

export interface AppStateSyncVersionState {
  version: number
  hash?: Uint8Array
}

export interface AppStateSyncKeyRecord {
  keyData: Uint8Array
  fingerprint?: WAAppStateSyncKeyFingerprint
  timestamp?: number
}

export interface ExpandedAppStateKeys {
  indexKey: Uint8Array
  valueEncryptionKey: Uint8Array
  valueMacKey: Uint8Array
  snapshotMacKey: Uint8Array
  patchMacKey: Uint8Array
}

export interface SyncdVersion {
  version?: number
}

export interface SyncdKeyId {
  id?: Uint8Array
}

export interface SyncdIndex {
  blob?: Uint8Array
}

export interface SyncdValue {
  blob?: Uint8Array
}

export interface SyncdRecord {
  index?: SyncdIndex
  value?: SyncdValue
  keyId?: SyncdKeyId
}

export interface SyncdMutation {
  operation: 'set' | 'remove'
  record?: SyncdRecord
}

export interface SyncdMutations {
  mutations: SyncdMutation[]
}

export interface ExternalBlobReference {
  mediaKey?: Uint8Array
  directPath?: string
  handle?: string
  fileSizeBytes?: number
  fileSha256?: Uint8Array
  fileEncSha256?: Uint8Array
}

export interface SyncdSnapshot {
  version?: SyncdVersion
  records: SyncdRecord[]
  mac?: Uint8Array
  keyId?: SyncdKeyId
}

export interface SyncdPatch {
  version?: SyncdVersion
  mutations: SyncdMutation[]
  externalMutations?: ExternalBlobReference
  snapshotMac?: Uint8Array
  patchMac?: Uint8Array
  keyId?: SyncdKeyId
}

export interface SyncdContactAction {
  fullName?: string
  firstName?: string
  lidJid?: string
  pnJid?: string
}

export interface SyncdMuteAction {
  muted?: boolean
  muteEndTimestamp?: number
}

export interface SyncdPinAction {
  pinned?: boolean
}

export interface SyncdPushNameSetting {
  name?: string
}

export interface SyncdArchiveChatAction {
  archived?: boolean
}

export interface SyncdMarkChatAsReadAction {
  read?: boolean
}

export interface SyncActionMessageRange {
  lastMessageTimestamp?: number
  lastSystemMessageTimestamp?: number
}

export interface SyncdDeleteChatAction {
  messageRange?: SyncActionMessageRange
}

export interface SyncActionValue {
  timestamp?: number
  contactAction?: SyncdContactAction
  muteAction?: SyncdMuteAction
  pinAction?: SyncdPinAction
  pushNameSetting?: SyncdPushNameSetting
  archiveChatAction?: SyncdArchiveChatAction
  markChatAsReadAction?: SyncdMarkChatAsReadAction
  deleteChatAction?: SyncdDeleteChatAction
}

export interface SyncActionData {
  index?: Uint8Array
  value?: SyncActionValue
  padding?: Uint8Array
  version?: number
}

export interface SyncdMutationResult {
  operation: 'set' | 'remove'
  index: string[]
  value?: SyncActionValue
  version?: number
}

export interface AppStateSyncDispatchResult {
  contactsUpsert: Contact[]
  contactsUpdate: Contact[]
  chatsUpdate: Array<Partial<Chat> & { id: string }>
  chatsDelete: string[]
  lidMappings: LIDPNPair[]
  newMeName?: string
}

export interface ParsedAppStateCollectionResponse {
  name: WAPatchName
  version: number
  type?: string
  hasMorePatches: boolean
  snapshotBytes?: Uint8Array
  snapshotExternalBlob?: ExternalBlobReference
  patches: Uint8Array[]
}

function readUint64AsNumber(reader: protobuf.Reader): number {
  const val = reader.uint64()
  return typeof val === 'number' ? val : protobuf.util.LongBits.from(val).toNumber(true)
}

function readInt64AsNumber(reader: protobuf.Reader): number {
  const val = reader.int64()
  return typeof val === 'number' ? val : protobuf.util.LongBits.from(val).toNumber(false)
}

function getChildNodes(node: BinaryNode, childTag: string): BinaryNode[] {
  if (!Array.isArray(node.content)) return []
  return node.content.filter((child): child is BinaryNode => child.tag === childTag)
}

/**
 * Deriva as 5 subchaves de 32 bytes (160 bytes no total) a partir da `keyData` de uma `app-state-sync-key`
 * usando HKDF-SHA256 com `info = 'WhatsApp Mutation Keys'`.
 */
export function expandAppStateKeys(keyData: Uint8Array): ExpandedAppStateKeys {
  const expanded = CryptoEngine.deriveKey(keyData, 'WhatsApp Mutation Keys', undefined, 160)
  return {
    indexKey: expanded.subarray(0, 32),
    valueEncryptionKey: expanded.subarray(32, 64),
    valueMacKey: expanded.subarray(64, 96),
    snapshotMacKey: expanded.subarray(96, 128),
    patchMacKey: expanded.subarray(128, 160),
  }
}

function decodeSyncdVersion(bytes: Uint8Array): SyncdVersion {
  const reader = protobuf.Reader.create(bytes)
  const out: SyncdVersion = {}
  while (reader.pos < reader.len) {
    const tag = reader.uint32()
    const field = tag >>> 3
    const wire = tag & 7
    if (field === 1 && wire === 0) out.version = readUint64AsNumber(reader)
    else reader.skipType(wire)
  }
  return out
}

function encodeSyncdVersion(version: SyncdVersion): Uint8Array {
  const writer = protobuf.Writer.create()
  if (version.version !== undefined) writer.uint32(8).uint64(version.version)
  return writer.finish()
}

function decodeSyncdKeyId(bytes: Uint8Array): SyncdKeyId {
  const reader = protobuf.Reader.create(bytes)
  const out: SyncdKeyId = {}
  while (reader.pos < reader.len) {
    const tag = reader.uint32()
    const field = tag >>> 3
    const wire = tag & 7
    if (field === 1 && wire === 2) out.id = new Uint8Array(reader.bytes())
    else reader.skipType(wire)
  }
  return out
}

function encodeSyncdKeyId(keyId: SyncdKeyId): Uint8Array {
  const writer = protobuf.Writer.create()
  if (keyId.id !== undefined) writer.uint32(10).bytes(keyId.id)
  return writer.finish()
}

function decodeSyncdRecord(bytes: Uint8Array): SyncdRecord {
  const reader = protobuf.Reader.create(bytes)
  const out: SyncdRecord = {}
  while (reader.pos < reader.len) {
    const tag = reader.uint32()
    const field = tag >>> 3
    const wire = tag & 7
    if (field === 1 && wire === 2) {
      const sub = protobuf.Reader.create(reader.bytes())
      const indexObj: SyncdIndex = {}
      while (sub.pos < sub.len) {
        const st = sub.uint32()
        if ((st >>> 3) === 1 && (st & 7) === 2) indexObj.blob = new Uint8Array(sub.bytes())
        else sub.skipType(st & 7)
      }
      out.index = indexObj
    } else if (field === 2 && wire === 2) {
      const sub = protobuf.Reader.create(reader.bytes())
      const valueObj: SyncdValue = {}
      while (sub.pos < sub.len) {
        const st = sub.uint32()
        if ((st >>> 3) === 1 && (st & 7) === 2) valueObj.blob = new Uint8Array(sub.bytes())
        else sub.skipType(st & 7)
      }
      out.value = valueObj
    } else if (field === 3 && wire === 2) {
      out.keyId = decodeSyncdKeyId(reader.bytes())
    } else {
      reader.skipType(wire)
    }
  }
  return out
}

function encodeSyncdRecord(record: SyncdRecord): Uint8Array {
  const writer = protobuf.Writer.create()
  if (record.index) {
    const sub = protobuf.Writer.create()
    if (record.index.blob !== undefined) sub.uint32(10).bytes(record.index.blob)
    writer.uint32(10).bytes(sub.finish())
  }
  if (record.value) {
    const sub = protobuf.Writer.create()
    if (record.value.blob !== undefined) sub.uint32(10).bytes(record.value.blob)
    writer.uint32(18).bytes(sub.finish())
  }
  if (record.keyId) {
    writer.uint32(26).bytes(encodeSyncdKeyId(record.keyId))
  }
  return writer.finish()
}

function decodeSyncdMutation(bytes: Uint8Array): SyncdMutation {
  const reader = protobuf.Reader.create(bytes)
  let operation: 'set' | 'remove' = 'set'
  let record: SyncdRecord | undefined
  while (reader.pos < reader.len) {
    const tag = reader.uint32()
    const field = tag >>> 3
    const wire = tag & 7
    if (field === 1 && wire === 0) {
      operation = reader.int32() === 1 ? 'remove' : 'set'
    } else if (field === 2 && wire === 2) {
      record = decodeSyncdRecord(reader.bytes())
    } else {
      reader.skipType(wire)
    }
  }
  return { operation, record }
}

function encodeSyncdMutation(mutation: SyncdMutation): Uint8Array {
  const writer = protobuf.Writer.create()
  writer.uint32(8).int32(mutation.operation === 'remove' ? 1 : 0)
  if (mutation.record) {
    writer.uint32(18).bytes(encodeSyncdRecord(mutation.record))
  }
  return writer.finish()
}

export function decodeExternalBlobReference(bytes: Uint8Array): ExternalBlobReference {
  const reader = protobuf.Reader.create(bytes)
  const out: ExternalBlobReference = {}
  while (reader.pos < reader.len) {
    const tag = reader.uint32()
    const field = tag >>> 3
    const wire = tag & 7
    if (field === 1 && wire === 2) out.mediaKey = new Uint8Array(reader.bytes())
    else if (field === 2 && wire === 2) out.directPath = reader.string()
    else if (field === 3 && wire === 2) out.handle = reader.string()
    else if (field === 4 && wire === 0) out.fileSizeBytes = readUint64AsNumber(reader)
    else if (field === 5 && wire === 2) out.fileSha256 = new Uint8Array(reader.bytes())
    else if (field === 6 && wire === 2) out.fileEncSha256 = new Uint8Array(reader.bytes())
    else reader.skipType(wire)
  }
  return out
}

export function encodeExternalBlobReference(ref: ExternalBlobReference): Uint8Array {
  const writer = protobuf.Writer.create()
  if (ref.mediaKey !== undefined) writer.uint32(10).bytes(ref.mediaKey)
  if (ref.directPath !== undefined) writer.uint32(18).string(ref.directPath)
  if (ref.handle !== undefined) writer.uint32(26).string(ref.handle)
  if (ref.fileSizeBytes !== undefined) writer.uint32(32).uint64(ref.fileSizeBytes)
  if (ref.fileSha256 !== undefined) writer.uint32(42).bytes(ref.fileSha256)
  if (ref.fileEncSha256 !== undefined) writer.uint32(50).bytes(ref.fileEncSha256)
  return writer.finish()
}

export function decodeSyncdSnapshot(bytes: Uint8Array): SyncdSnapshot {
  const reader = protobuf.Reader.create(bytes)
  const out: SyncdSnapshot = { records: [] }
  while (reader.pos < reader.len) {
    const tag = reader.uint32()
    const field = tag >>> 3
    const wire = tag & 7
    if (field === 1 && wire === 2) out.version = decodeSyncdVersion(reader.bytes())
    else if (field === 2 && wire === 2) out.records.push(decodeSyncdRecord(reader.bytes()))
    else if (field === 3 && wire === 2) out.mac = new Uint8Array(reader.bytes())
    else if (field === 4 && wire === 2) out.keyId = decodeSyncdKeyId(reader.bytes())
    else reader.skipType(wire)
  }
  return out
}

export function encodeSyncdSnapshot(snapshot: SyncdSnapshot): Uint8Array {
  const writer = protobuf.Writer.create()
  if (snapshot.version) writer.uint32(10).bytes(encodeSyncdVersion(snapshot.version))
  for (const rec of snapshot.records) {
    writer.uint32(18).bytes(encodeSyncdRecord(rec))
  }
  if (snapshot.mac !== undefined) writer.uint32(26).bytes(snapshot.mac)
  if (snapshot.keyId) writer.uint32(34).bytes(encodeSyncdKeyId(snapshot.keyId))
  return writer.finish()
}

export function decodeSyncdPatch(bytes: Uint8Array): SyncdPatch {
  const reader = protobuf.Reader.create(bytes)
  const out: SyncdPatch = { mutations: [] }
  while (reader.pos < reader.len) {
    const tag = reader.uint32()
    const field = tag >>> 3
    const wire = tag & 7
    if (field === 1 && wire === 2) out.version = decodeSyncdVersion(reader.bytes())
    else if (field === 2 && wire === 2) out.mutations.push(decodeSyncdMutation(reader.bytes()))
    else if (field === 3 && wire === 2) out.externalMutations = decodeExternalBlobReference(reader.bytes())
    else if (field === 4 && wire === 2) out.snapshotMac = new Uint8Array(reader.bytes())
    else if (field === 5 && wire === 2) out.patchMac = new Uint8Array(reader.bytes())
    else if (field === 6 && wire === 2) out.keyId = decodeSyncdKeyId(reader.bytes())
    else reader.skipType(wire)
  }
  return out
}

export function encodeSyncdPatch(patch: SyncdPatch): Uint8Array {
  const writer = protobuf.Writer.create()
  if (patch.version) writer.uint32(10).bytes(encodeSyncdVersion(patch.version))
  for (const mut of patch.mutations) {
    writer.uint32(18).bytes(encodeSyncdMutation(mut))
  }
  if (patch.externalMutations) {
    writer.uint32(26).bytes(encodeExternalBlobReference(patch.externalMutations))
  }
  if (patch.snapshotMac !== undefined) writer.uint32(34).bytes(patch.snapshotMac)
  if (patch.patchMac !== undefined) writer.uint32(42).bytes(patch.patchMac)
  if (patch.keyId) writer.uint32(50).bytes(encodeSyncdKeyId(patch.keyId))
  return writer.finish()
}

export function decodeSyncdMutations(bytes: Uint8Array): SyncdMutations {
  const reader = protobuf.Reader.create(bytes)
  const out: SyncdMutations = { mutations: [] }
  while (reader.pos < reader.len) {
    const tag = reader.uint32()
    const field = tag >>> 3
    const wire = tag & 7
    if (field === 1 && wire === 2) out.mutations.push(decodeSyncdMutation(reader.bytes()))
    else reader.skipType(wire)
  }
  return out
}

export function encodeSyncdMutations(mutations: SyncdMutations): Uint8Array {
  const writer = protobuf.Writer.create()
  for (const mut of mutations.mutations) {
    writer.uint32(10).bytes(encodeSyncdMutation(mut))
  }
  return writer.finish()
}

function decodeSyncActionValue(bytes: Uint8Array): SyncActionValue {
  const reader = protobuf.Reader.create(bytes)
  const out: SyncActionValue = {}
  while (reader.pos < reader.len) {
    const tag = reader.uint32()
    const field = tag >>> 3
    const wire = tag & 7
    if (field === 1 && wire === 0) {
      out.timestamp = readInt64AsNumber(reader)
    } else if (field === 3 && wire === 2) {
      const sub = protobuf.Reader.create(reader.bytes())
      const contact: SyncdContactAction = {}
      while (sub.pos < sub.len) {
        const st = sub.uint32()
        const sf = st >>> 3
        const sw = st & 7
        if (sf === 1 && sw === 2) contact.fullName = sub.string()
        else if (sf === 2 && sw === 2) contact.firstName = sub.string()
        else if (sf === 3 && sw === 2) contact.lidJid = sub.string()
        else if (sf === 5 && sw === 2) contact.pnJid = sub.string()
        else sub.skipType(sw)
      }
      out.contactAction = contact
    } else if (field === 4 && wire === 2) {
      const sub = protobuf.Reader.create(reader.bytes())
      const mute: SyncdMuteAction = {}
      while (sub.pos < sub.len) {
        const st = sub.uint32()
        const sf = st >>> 3
        const sw = st & 7
        if (sf === 1 && sw === 0) mute.muted = sub.bool()
        else if (sf === 2 && sw === 0) mute.muteEndTimestamp = readInt64AsNumber(sub)
        else sub.skipType(sw)
      }
      out.muteAction = mute
    } else if (field === 5 && wire === 2) {
      const sub = protobuf.Reader.create(reader.bytes())
      const pin: SyncdPinAction = {}
      while (sub.pos < sub.len) {
        const st = sub.uint32()
        if ((st >>> 3) === 1 && (st & 7) === 0) pin.pinned = sub.bool()
        else sub.skipType(st & 7)
      }
      out.pinAction = pin
    } else if (field === 7 && wire === 2) {
      const sub = protobuf.Reader.create(reader.bytes())
      const pushName: SyncdPushNameSetting = {}
      while (sub.pos < sub.len) {
        const st = sub.uint32()
        if ((st >>> 3) === 1 && (st & 7) === 2) pushName.name = sub.string()
        else sub.skipType(st & 7)
      }
      out.pushNameSetting = pushName
    } else if (field === 17 && wire === 2) {
      const sub = protobuf.Reader.create(reader.bytes())
      const archive: SyncdArchiveChatAction = {}
      while (sub.pos < sub.len) {
        const st = sub.uint32()
        if ((st >>> 3) === 1 && (st & 7) === 0) archive.archived = sub.bool()
        else sub.skipType(st & 7)
      }
      out.archiveChatAction = archive
    } else if (field === 20 && wire === 2) {
      const sub = protobuf.Reader.create(reader.bytes())
      const markRead: SyncdMarkChatAsReadAction = {}
      while (sub.pos < sub.len) {
        const st = sub.uint32()
        if ((st >>> 3) === 1 && (st & 7) === 0) markRead.read = sub.bool()
        else sub.skipType(st & 7)
      }
      out.markChatAsReadAction = markRead
    } else if (field === 22 && wire === 2) {
      const sub = protobuf.Reader.create(reader.bytes())
      const del: SyncdDeleteChatAction = {}
      while (sub.pos < sub.len) {
        const st = sub.uint32()
        const sf = st >>> 3
        const sw = st & 7
        if (sf === 1 && sw === 2) {
          const mrReader = protobuf.Reader.create(sub.bytes())
          const mr: SyncActionMessageRange = {}
          while (mrReader.pos < mrReader.len) {
            const mt = mrReader.uint32()
            const mf = mt >>> 3
            const mw = mt & 7
            if (mf === 1 && mw === 0) mr.lastMessageTimestamp = readInt64AsNumber(mrReader)
            else if (mf === 2 && mw === 0) mr.lastSystemMessageTimestamp = readInt64AsNumber(mrReader)
            else mrReader.skipType(mw)
          }
          del.messageRange = mr
        } else {
          sub.skipType(sw)
        }
      }
      out.deleteChatAction = del
    } else {
      reader.skipType(wire)
    }
  }
  return out
}

function encodeSyncActionValue(value: SyncActionValue): Uint8Array {
  const writer = protobuf.Writer.create()
  if (value.timestamp !== undefined) writer.uint32(8).int64(value.timestamp)
  if (value.contactAction) {
    const c = value.contactAction
    const sub = protobuf.Writer.create()
    if (c.fullName !== undefined) sub.uint32(10).string(c.fullName)
    if (c.firstName !== undefined) sub.uint32(18).string(c.firstName)
    if (c.lidJid !== undefined) sub.uint32(26).string(c.lidJid)
    if (c.pnJid !== undefined) sub.uint32(42).string(c.pnJid)
    writer.uint32(26).bytes(sub.finish())
  }
  if (value.muteAction) {
    const m = value.muteAction
    const sub = protobuf.Writer.create()
    if (m.muted !== undefined) sub.uint32(8).bool(m.muted)
    if (m.muteEndTimestamp !== undefined) sub.uint32(16).int64(m.muteEndTimestamp)
    writer.uint32(34).bytes(sub.finish())
  }
  if (value.pinAction) {
    const sub = protobuf.Writer.create()
    if (value.pinAction.pinned !== undefined) sub.uint32(8).bool(value.pinAction.pinned)
    writer.uint32(42).bytes(sub.finish())
  }
  if (value.pushNameSetting) {
    const sub = protobuf.Writer.create()
    if (value.pushNameSetting.name !== undefined) sub.uint32(10).string(value.pushNameSetting.name)
    writer.uint32(58).bytes(sub.finish())
  }
  if (value.archiveChatAction) {
    const sub = protobuf.Writer.create()
    if (value.archiveChatAction.archived !== undefined) {
      sub.uint32(8).bool(value.archiveChatAction.archived)
    }
    writer.uint32(138).bytes(sub.finish())
  }
  if (value.markChatAsReadAction) {
    const sub = protobuf.Writer.create()
    if (value.markChatAsReadAction.read !== undefined) {
      sub.uint32(8).bool(value.markChatAsReadAction.read)
    }
    writer.uint32(162).bytes(sub.finish())
  }
  if (value.deleteChatAction) {
    const sub = protobuf.Writer.create()
    if (value.deleteChatAction.messageRange) {
      const mr = value.deleteChatAction.messageRange
      const mrWriter = protobuf.Writer.create()
      if (mr.lastMessageTimestamp !== undefined) mrWriter.uint32(8).int64(mr.lastMessageTimestamp)
      if (mr.lastSystemMessageTimestamp !== undefined) {
        mrWriter.uint32(16).int64(mr.lastSystemMessageTimestamp)
      }
      sub.uint32(10).bytes(mrWriter.finish())
    }
    writer.uint32(178).bytes(sub.finish())
  }
  return writer.finish()
}

export function decodeSyncActionData(bytes: Uint8Array): SyncActionData {
  const reader = protobuf.Reader.create(bytes)
  const out: SyncActionData = {}
  while (reader.pos < reader.len) {
    const tag = reader.uint32()
    const field = tag >>> 3
    const wire = tag & 7
    if (field === 1 && wire === 2) out.index = new Uint8Array(reader.bytes())
    else if (field === 2 && wire === 2) out.value = decodeSyncActionValue(reader.bytes())
    else if (field === 3 && wire === 2) out.padding = new Uint8Array(reader.bytes())
    else if (field === 4 && wire === 0) out.version = reader.int32()
    else reader.skipType(wire)
  }
  return out
}

export function encodeSyncActionData(data: SyncActionData): Uint8Array {
  const writer = protobuf.Writer.create()
  if (data.index !== undefined) writer.uint32(10).bytes(data.index)
  if (data.value !== undefined) writer.uint32(18).bytes(encodeSyncActionValue(data.value))
  if (data.padding !== undefined) writer.uint32(26).bytes(data.padding)
  if (data.version !== undefined) writer.uint32(32).int32(data.version)
  return writer.finish()
}

/**
 * Criptografa uma mutação Syncd (`SyncActionData`) usando `AES-256-CBC` e `HMAC-SHA256`
 * derivados via `expandAppStateKeys(keyData)`.
 */
export function encryptSyncdMutation(params: {
  index: string[]
  value?: SyncActionValue
  keyId: Uint8Array
  keyData: Uint8Array
  operation?: 'set' | 'remove'
  version?: number
}): SyncdMutation {
  const keys = expandAppStateKeys(params.keyData)
  const indexBytes = new TextEncoder().encode(JSON.stringify(params.index))
  const indexBlob = new Uint8Array(createHmac('sha256', keys.indexKey).update(indexBytes).digest())
  const actionDataBytes = encodeSyncActionData({
    index: indexBytes,
    value: params.value,
    version: params.version ?? 1,
  })

  const iv = new Uint8Array(randomBytes(16))
  const cipher = createCipheriv('aes-256-cbc', keys.valueEncryptionKey, iv)
  const ciphertext = new Uint8Array(
    Buffer.concat([cipher.update(actionDataBytes), cipher.final()])
  )
  const ivAndCipher = new Uint8Array(iv.length + ciphertext.length)
  ivAndCipher.set(iv, 0)
  ivAndCipher.set(ciphertext, iv.length)

  const valueMac = new Uint8Array(
    createHmac('sha256', keys.valueMacKey).update(ivAndCipher).digest()
  )
  const valueBlob = new Uint8Array(ivAndCipher.length + valueMac.length)
  valueBlob.set(ivAndCipher, 0)
  valueBlob.set(valueMac, ivAndCipher.length)

  return {
    operation: params.operation ?? 'set',
    record: {
      index: { blob: indexBlob },
      value: { blob: valueBlob },
      keyId: { id: new Uint8Array(params.keyId) },
    },
  }
}

/**
 * Descriptografa e valida o MAC de uma `SyncdMutation` utilizando a `app-state-sync-key` correspondente.
 */
export async function decryptSyncdMutation(
  mutation: SyncdMutation,
  getKey: (
    keyIdBase64: string
  ) => Promise<AppStateSyncKeyRecord | Uint8Array | undefined> | AppStateSyncKeyRecord | Uint8Array | undefined
): Promise<SyncdMutationResult | null> {
  const record = mutation.record
  if (!record) return null

  const keyIdBytes = record.keyId?.id
  if (!keyIdBytes || keyIdBytes.length === 0) {
    throw new Error('Missing keyId in SyncdRecord')
  }

  const keyIdBase64 = Buffer.from(keyIdBytes).toString('base64')
  const keyRecord = await getKey(keyIdBase64)
  if (!keyRecord) {
    throw new Error(`App state sync key not found for keyId=${keyIdBase64}`)
  }

  const keyData = keyRecord instanceof Uint8Array ? keyRecord : keyRecord.keyData
  const keys = expandAppStateKeys(keyData)

  const valueBlob = record.value?.blob
  if (!valueBlob || valueBlob.length === 0) {
    if (mutation.operation === 'remove') {
      return null
    }
    throw new Error('Missing value blob in SyncdRecord')
  }

  if (valueBlob.length < 48) {
    throw new Error(`Invalid SyncdRecord value blob length: ${valueBlob.length}`)
  }

  const ivAndCipher = valueBlob.subarray(0, valueBlob.length - 32)
  const valueMac = valueBlob.subarray(valueBlob.length - 32)
  const expectedMac = createHmac('sha256', keys.valueMacKey).update(ivAndCipher).digest()

  if (expectedMac.length !== valueMac.length || !timingSafeEqual(expectedMac, valueMac)) {
    throw new Error('Invalid SyncdRecord value MAC')
  }

  const iv = ivAndCipher.subarray(0, 16)
  const ciphertext = ivAndCipher.subarray(16)
  const decipher = createDecipheriv('aes-256-cbc', keys.valueEncryptionKey, iv)
  const plaintext = new Uint8Array(Buffer.concat([decipher.update(ciphertext), decipher.final()]))

  const actionData = decodeSyncActionData(plaintext)
  const parsedIndex: unknown = actionData.index
    ? JSON.parse(new TextDecoder().decode(actionData.index))
    : []
  const index = Array.isArray(parsedIndex) ? parsedIndex.map((item) => String(item)) : []

  return {
    operation: mutation.operation,
    index,
    value: actionData.value,
    version: actionData.version,
  }
}

/**
 * Monta a stanza `<iq type="set" xmlns="w:sync:app:state">` para requisitar snapshots/patches de App State.
 */
export function createAppStateSyncQueryNode(
  collections: Array<{ name: WAPatchName; version: number; returnSnapshot: boolean }>
): BinaryNode {
  return {
    tag: 'iq',
    attrs: {
      to: 's.whatsapp.net',
      type: 'set',
      xmlns: 'w:sync:app:state',
    },
    content: [
      {
        tag: 'sync',
        attrs: {},
        content: collections.map((col) => ({
          tag: 'collection',
          attrs: {
            name: col.name,
            version: String(col.version),
            return_snapshot: col.returnSnapshot ? 'true' : 'false',
          },
        })),
      },
    ],
  }
}

function parseExternalBlobNode(node: BinaryNode): ExternalBlobReference | undefined {
  if (node.content instanceof Uint8Array && node.content.length > 0 && node.content.length !== 32) {
    try {
      const decoded = decodeExternalBlobReference(new Uint8Array(node.content))
      if (decoded.mediaKey || decoded.directPath || decoded.handle) {
        return decoded
      }
    } catch {
      // Fallback para atributos quando o conteúdo binário não é um Protobuf ExternalBlobReference válido
    }
  }
  const mediaKeyAttr = node.attrs.media_key
  const directPathAttr = node.attrs.direct_path
  const handleAttr = node.attrs.handle
  const fileSizeAttr = node.attrs.file_size_bytes
  const fileShaAttr = node.attrs.file_sha256
  const fileEncShaAttr = node.attrs.file_enc_sha256

  if (!mediaKeyAttr && !directPathAttr && !handleAttr) {
    return undefined
  }

  return {
    ...(typeof mediaKeyAttr === 'string'
      ? { mediaKey: new Uint8Array(Buffer.from(mediaKeyAttr, 'base64')) }
      : {}),
    ...(typeof directPathAttr === 'string' ? { directPath: directPathAttr } : {}),
    ...(typeof handleAttr === 'string' ? { handle: handleAttr } : {}),
    ...(fileSizeAttr !== undefined ? { fileSizeBytes: Number(fileSizeAttr) } : {}),
    ...(typeof fileShaAttr === 'string'
      ? { fileSha256: new Uint8Array(Buffer.from(fileShaAttr, 'base64')) }
      : {}),
    ...(typeof fileEncShaAttr === 'string'
      ? { fileEncSha256: new Uint8Array(Buffer.from(fileEncShaAttr, 'base64')) }
      : {}),
  }
}

/**
 * Extrai coleções, snapshots e patches da resposta `<iq>` de `w:sync:app:state`.
 */
export function parseAppStateSyncResponse(iqNode: BinaryNode): ParsedAppStateCollectionResponse[] {
  const syncNode =
    iqNode.tag === 'sync' ? iqNode : BinaryProtocol.getChildNode(iqNode, 'sync')
  if (!syncNode) {
    return []
  }

  const collectionNodes = getChildNodes(syncNode, 'collection')
  const results: ParsedAppStateCollectionResponse[] = []

  for (const col of collectionNodes) {
    const name = String(col.attrs.name ?? '') as WAPatchName
    const version = Number.parseInt(String(col.attrs.version ?? '0'), 10) || 0
    const type = typeof col.attrs.type === 'string' ? col.attrs.type : undefined
    const hasMorePatches = col.attrs.has_more_patches === 'true'

    let snapshotBytes: Uint8Array | undefined
    let snapshotExternalBlob: ExternalBlobReference | undefined

    const snapshotNode = BinaryProtocol.getChildNode(col, 'snapshot')
    if (snapshotNode) {
      if (snapshotNode.content instanceof Uint8Array) {
        snapshotBytes = new Uint8Array(snapshotNode.content)
      } else {
        const extNode =
          BinaryProtocol.getChildNode(snapshotNode, 'external_blob') ??
          BinaryProtocol.getChildNode(snapshotNode, 'reference')
        if (extNode) {
          snapshotExternalBlob = parseExternalBlobNode(extNode)
        }
      }
    }

    const patches: Uint8Array[] = []
    const patchesNode = BinaryProtocol.getChildNode(col, 'patches')
    if (patchesNode) {
      for (const patchNode of getChildNodes(patchesNode, 'patch')) {
        if (patchNode.content instanceof Uint8Array) {
          patches.push(new Uint8Array(patchNode.content))
        }
      }
    }

    results.push({
      name,
      version,
      ...(type !== undefined ? { type } : {}),
      hasMorePatches,
      ...(snapshotBytes ? { snapshotBytes } : {}),
      ...(snapshotExternalBlob ? { snapshotExternalBlob } : {}),
      patches,
    })
  }

  return results
}

/**
 * Converte mutações descriptografadas do App State em eventos estruturados do `WhatsAppClient`.
 */
export function processSyncdMutationsToEvents(
  mutations: SyncdMutationResult[]
): AppStateSyncDispatchResult {
  const contactsUpsert: Contact[] = []
  const contactsUpdate: Contact[] = []
  const chatsUpdate: Array<Partial<Chat> & { id: string }> = []
  const chatsDelete: string[] = []
  const lidMappings: LIDPNPair[] = []
  let newMeName: string | undefined

  for (const mut of mutations) {
    const val = mut.value
    if (!val) continue

    const jid = mut.index[1]

    if (val.contactAction && mut.operation === 'set') {
      const ca = val.contactAction
      const contactId = jid || ca.pnJid || ca.lidJid
      if (contactId) {
        const contactName = ca.fullName || ca.firstName
        contactsUpsert.push({
          id: contactId,
          ...(contactName ? { name: contactName } : {}),
          ...(ca.lidJid ? { lid: ca.lidJid } : {}),
          ...(ca.pnJid ? { phoneNumber: ca.pnJid } : {}),
        })
      }
      if (ca.lidJid && ca.pnJid) {
        lidMappings.push({ lid: ca.lidJid, pn: ca.pnJid })
      }
    }

    if (val.pinAction && jid && mut.operation === 'set') {
      const ts = val.timestamp ?? 0
      chatsUpdate.push({
        id: jid,
        pinned: val.pinAction.pinned ? Math.floor(ts / 1000) : 0,
      })
    }

    if (val.muteAction && jid && mut.operation === 'set') {
      const muteEndTimestamp = val.muteAction.muteEndTimestamp ?? 0
      chatsUpdate.push({
        id: jid,
        muteEndTime: val.muteAction.muted ? Math.floor(muteEndTimestamp / 1000) : 0,
      })
    }

    if (val.archiveChatAction && jid && mut.operation === 'set') {
      chatsUpdate.push({
        id: jid,
        archived: Boolean(val.archiveChatAction.archived),
      })
    }

    if (val.markChatAsReadAction && jid && mut.operation === 'set') {
      chatsUpdate.push({
        id: jid,
        unreadCount: val.markChatAsReadAction.read ? 0 : -1,
      })
    }

    if (val.deleteChatAction && jid && mut.operation === 'set') {
      chatsDelete.push(jid)
    }

    if (val.pushNameSetting?.name && mut.operation === 'set') {
      newMeName = val.pushNameSetting.name
    }
  }

  return {
    contactsUpsert,
    contactsUpdate,
    chatsUpdate,
    chatsDelete,
    lidMappings,
    ...(newMeName !== undefined ? { newMeName } : {}),
  }
}
