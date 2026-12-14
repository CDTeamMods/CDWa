import { BinaryProtocol } from '../binary/index.js'
import {
  HistorySyncType,
  WAMessageStatus,
  type HistorySyncTypeValue,
  type WAHistorySync,
  type WAHistorySyncNotification,
  type WAMessage,
  type WAMessageKey,
  type WAMessageStatusValue,
} from '../messages/index.js'
import type { PresenceType } from '../safety/index.js'
import { DJB_KEY_PREFIX, type LIDPNPair } from '../signal/index.js'
import type { BinaryNode, BinaryNodeAttributes } from '../types/index.js'
import { extractGroupMetadata, normalizeUserJid, type GroupMetadata } from './queries.js'

/**
 * Atualização individual de uma mensagem emitida em `'messages.update'`
 * (edição de conteúdo, recibo de entrega/leitura/reprodução ou recuperação após erro).
 */
export interface MessageUpdateItem {
  key: WAMessageKey
  update: Partial<WAMessage> & {
    status?: WAMessageStatusValue
    starred?: boolean
  }
}

export type MessageUpdateEvent = MessageUpdateItem[]

/**
 * Payload emitido em `'messages.delete'` quando mensagens individuais são revogadas
 * ou quando uma conversa inteira é limpa.
 */
export type MessageDeleteEvent =
  | { keys: WAMessageKey[] }
  | { jid: string; all: true }

/**
 * Estado de presença de um contato (`available`, `unavailable`, `composing`, `recording`, `paused`).
 */
export interface PresenceData {
  lastKnownPresence: PresenceType
  lastSeen?: number
}

/**
 * Payload emitido em `'presence.update'`.
 */
export interface PresenceUpdateEvent {
  id: string
  presences: Record<string, PresenceData>
}

/**
 * Contato sincronizado emitido em `'contacts.upsert'`, `'contacts.update'` e `'messaging-history.set'`.
 */
export interface Contact {
  id: string
  lid?: string
  phoneNumber?: string
  name?: string
  notify?: string
  verifiedName?: string
  imgUrl?: string | null
  status?: string
}

/**
 * Conversa sincronizada emitida em `'chats.upsert'`, `'chats.update'` e `'messaging-history.set'`.
 */
export interface Chat {
  id: string
  name?: string
  pnJid?: string
  lidJid?: string
  conversationTimestamp?: number
  unreadCount?: number
  archived?: boolean
  pinned?: number
  muteEndTime?: number
  messages?: WAMessage[]
}

export type GroupParticipantsAction = 'add' | 'remove' | 'promote' | 'demote'

/**
 * Payload emitido em `'group-participants.update'`.
 */
export interface GroupParticipantsUpdateEvent {
  id: string
  author?: string
  participants: string[]
  action: GroupParticipantsAction
}

/**
 * Payload parcial emitido em `'groups.update'`.
 */
export type GroupUpdate = Partial<GroupMetadata> & { id: string }

/**
 * Payload emitido em `'messaging-history.set'` durante sincronização inicial, recente ou sob demanda.
 */
export interface MessagingHistorySetEvent {
  chats: Chat[]
  contacts: Contact[]
  messages: WAMessage[]
  isLatest?: boolean
  progress?: number
  syncType?: HistorySyncTypeValue | number
  peerDataRequestSessionId?: string
}

/**
 * Payload emitido em `'messaging-history.complete'` quando o ciclo de sincronização de histórico
 * é concluído (`isLatest === true`) ou atinge o tempo limite de inatividade (`historySyncIdleTimeoutMs`).
 */
export interface MessagingHistoryCompleteEvent {
  reason: 'completed' | 'idle_timeout' | 'idle_timeout_without_full'
  chunksProcessed: number
  totalChats: number
  totalContacts: number
  totalMessages: number
  lastSyncType?: number
}

function asNonEmptyString(val: unknown): string | undefined {
  return typeof val === 'string' && val.length > 0 ? val : undefined
}

function readText(node: BinaryNode | undefined): string | undefined {
  if (!node || node.content === undefined) return undefined
  if (typeof node.content === 'string') return node.content
  if (node.content instanceof Uint8Array) return new TextDecoder().decode(node.content)
  return undefined
}

/**
 * Converte stanzas `<presence>` e `<chatstate>` recebidas em `PresenceUpdateEvent`.
 */
export function parsePresenceNode(node: BinaryNode): PresenceUpdateEvent | null {
  const from = asNonEmptyString(node.attrs.from)
  if (!from) return null

  if (node.tag === 'presence') {
    const rawType = asNonEmptyString(node.attrs.type)
    const lastKnownPresence: PresenceType =
      rawType === 'unavailable' ? 'unavailable' : 'available'
    const rawLast = node.attrs.last
    const lastSeen =
      rawLast !== undefined && rawLast !== 'deny' && Number.isFinite(Number(rawLast))
        ? Number(rawLast)
        : undefined

    return {
      id: from,
      presences: {
        [from]: {
          lastKnownPresence,
          ...(lastSeen !== undefined ? { lastSeen } : {}),
        },
      },
    }
  }

  if (node.tag === 'chatstate') {
    const participant = asNonEmptyString(node.attrs.participant) ?? from
    const composingNode = BinaryProtocol.getChildNode(node, 'composing')
    const pausedNode = BinaryProtocol.getChildNode(node, 'paused')

    let lastKnownPresence: PresenceType | null = null
    if (composingNode) {
      lastKnownPresence = composingNode.attrs.media === 'audio' ? 'recording' : 'composing'
    } else if (pausedNode) {
      lastKnownPresence = 'paused'
    }

    if (!lastKnownPresence) return null

    return {
      id: from,
      presences: {
        [participant]: {
          lastKnownPresence,
        },
      },
    }
  }

  return null
}

/**
 * Converte uma stanza `<receipt>` (entrega, leitura, reprodução de áudio ou retry) em `MessageUpdateEvent`.
 */
export function parseReceiptNode(node: BinaryNode, meId?: string): MessageUpdateEvent {
  const from = asNonEmptyString(node.attrs.from)
  if (!from) return []

  const participant = asNonEmptyString(node.attrs.participant)
  const recipient = asNonEmptyString(node.attrs.recipient)
  const rawType = asNonEmptyString(node.attrs.type)

  let status: WAMessageStatusValue | undefined
  if (!rawType) {
    status = WAMessageStatus.DELIVERY_ACK
  } else if (rawType === 'read' || rawType === 'read-self') {
    status = WAMessageStatus.READ
  } else if (rawType === 'played') {
    status = WAMessageStatus.PLAYED
  } else if (rawType === 'sender') {
    status = WAMessageStatus.SERVER_ACK
  } else if (rawType === 'retry') {
    status = WAMessageStatus.ERROR
  } else {
    return []
  }

  const ids: string[] = []
  const primaryId = asNonEmptyString(node.attrs.id)
  if (primaryId) ids.push(primaryId)

  const listNode = BinaryProtocol.getChildNode(node, 'list')
  if (listNode) {
    for (const item of BinaryProtocol.getChildrenNodes(listNode, 'item')) {
      const itemId = asNonEmptyString(item.attrs.id)
      if (itemId && !ids.includes(itemId)) {
        ids.push(itemId)
      }
    }
  }

  if (ids.length === 0) return []

  const isGroup = from.endsWith('@g.us')
  const normalizedMe = meId ? normalizeUserJid(meId) : ''
  const isFromMeSender = Boolean(normalizedMe && normalizeUserJid(from) === normalizedMe)
  const remoteJid = !isGroup && isFromMeSender && recipient ? recipient : from
  const fromMe = rawType !== 'read-self'

  return ids.map((id) => ({
    key: {
      remoteJid,
      id,
      fromMe,
      ...(participant ? { participant } : {}),
    },
    update: {
      status,
    },
  }))
}

export interface ParsedGroupNotification {
  groupsUpsert: GroupMetadata[]
  groupsUpdate: GroupUpdate[]
  participantsUpdates: GroupParticipantsUpdateEvent[]
  chatsUpsert: Chat[]
  chatsUpdate: Array<Partial<Chat> & { id: string }>
  lidMappings: LIDPNPair[]
}

/**
 * Converte uma stanza `<notification type="w:gp2">` em eventos estruturados de grupo
 * (`groups.upsert`, `groups.update`, `group-participants.update`, `chats.upsert`, `chats.update`).
 */
export function parseGroupNotificationNode(node: BinaryNode): ParsedGroupNotification {
  const result: ParsedGroupNotification = {
    groupsUpsert: [],
    groupsUpdate: [],
    participantsUpdates: [],
    chatsUpsert: [],
    chatsUpdate: [],
    lidMappings: [],
  }

  const groupJid = asNonEmptyString(node.attrs.from)
  if (!groupJid || !groupJid.endsWith('@g.us')) return result

  const author = asNonEmptyString(node.attrs.participant)
  const timestamp = Number(node.attrs.t) || Math.floor(Date.now() / 1000)
  const children = Array.isArray(node.content) ? node.content : []

  for (const child of children) {
    if (child.tag === 'create') {
      const groupNode = BinaryProtocol.getChildNode(child, 'group')
      if (groupNode) {
        const meta = extractGroupMetadata(groupNode)
        result.groupsUpsert.push(meta)
        result.chatsUpsert.push({
          id: meta.id,
          name: meta.subject,
          conversationTimestamp: meta.creation ?? timestamp,
        })
      }
    } else if (child.tag === 'subject') {
      const subject = asNonEmptyString(child.attrs.subject)
      if (subject !== undefined) {
        const subjectOwner = asNonEmptyString(child.attrs.s_o) ?? author
        const subjectTime = Number(child.attrs.s_t) || timestamp
        result.groupsUpdate.push({
          id: groupJid,
          subject,
          ...(subjectOwner ? { subjectOwner } : {}),
          subjectTime,
        })
        result.chatsUpdate.push({
          id: groupJid,
          name: subject,
          conversationTimestamp: subjectTime,
        })
      }
    } else if (child.tag === 'description') {
      const bodyNode = BinaryProtocol.getChildNode(child, 'body')
      const desc = readText(bodyNode) ?? ''
      const descId = asNonEmptyString(child.attrs.id)
      const descOwner = asNonEmptyString(child.attrs.participant) ?? author
      result.groupsUpdate.push({
        id: groupJid,
        desc,
        ...(descId ? { descId } : {}),
        ...(descOwner ? { descOwner } : {}),
      })
    } else if (child.tag === 'locked' || child.tag === 'unlocked') {
      result.groupsUpdate.push({
        id: groupJid,
        restrict: child.tag === 'locked',
      })
    } else if (child.tag === 'announcement' || child.tag === 'not_announcement') {
      result.groupsUpdate.push({
        id: groupJid,
        announce: child.tag === 'announcement',
      })
    } else if (child.tag === 'ephemeral' || child.tag === 'not_ephemeral') {
      result.groupsUpdate.push({
        id: groupJid,
        ephemeralDuration: child.tag === 'ephemeral' ? Number(child.attrs.expiration) || 0 : 0,
      })
    } else if (
      child.tag === 'add' ||
      child.tag === 'remove' ||
      child.tag === 'promote' ||
      child.tag === 'demote'
    ) {
      const participantNodes = BinaryProtocol.getChildrenNodes(child, 'participant')
      const participants: string[] = []
      for (const p of participantNodes) {
        const jid = asNonEmptyString(p.attrs.jid)
        if (!jid) continue
        participants.push(jid)
        const pn = asNonEmptyString(p.attrs.phone_number)
        const lid = asNonEmptyString(p.attrs.lid)
        if (jid.endsWith('@lid') && pn) {
          result.lidMappings.push({ lid: jid, pn })
        } else if (!jid.endsWith('@lid') && lid) {
          result.lidMappings.push({ lid, pn: jid })
        }
      }

      if (participants.length > 0) {
        result.participantsUpdates.push({
          id: groupJid,
          ...(author ? { author } : {}),
          participants,
          action: child.tag,
        })
      }
    }
  }

  return result
}

export interface ParsedContactOrChatNotification {
  contactsUpsert: Contact[]
  contactsUpdate: Array<Partial<Contact> & { id: string }>
  chatsUpsert: Chat[]
  chatsUpdate: Array<Partial<Chat> & { id: string }>
  chatsDelete: string[]
  messagesDelete: MessageDeleteEvent[]
  lidMappings: LIDPNPair[]
}

/**
 * Converte stanzas `<notification type="contacts" | "picture" | "chat">` em eventos de contatos/conversas.
 */
export function parseContactAndChatNotificationNode(
  node: BinaryNode
): ParsedContactOrChatNotification {
  const result: ParsedContactOrChatNotification = {
    contactsUpsert: [],
    contactsUpdate: [],
    chatsUpsert: [],
    chatsUpdate: [],
    chatsDelete: [],
    messagesDelete: [],
    lidMappings: [],
  }

  const notifType = asNonEmptyString(node.attrs.type)
  const from = asNonEmptyString(node.attrs.from)
  const children = Array.isArray(node.content) ? node.content : []

  if (notifType === 'picture' && from) {
    const hasSet = Boolean(BinaryProtocol.getChildNode(node, 'set'))
    const hasDelete = Boolean(BinaryProtocol.getChildNode(node, 'delete'))
    if (hasSet || hasDelete) {
      result.contactsUpdate.push({
        id: from,
        imgUrl: hasSet ? 'changed' : null,
      })
    }
    return result
  }

  if (notifType === 'contacts') {
    for (const child of children) {
      const items = [
        ...BinaryProtocol.getChildrenNodes(child, 'contact'),
        ...BinaryProtocol.getChildrenNodes(child, 'user'),
      ]
      const nodesToParse = items.length > 0 ? items : [child]

      for (const item of nodesToParse) {
        const jid = asNonEmptyString(item.attrs.jid) ?? asNonEmptyString(item.attrs.id)
        if (!jid) continue

        const name = asNonEmptyString(item.attrs.name) ?? asNonEmptyString(item.attrs.full_name)
        const notify = asNonEmptyString(item.attrs.notify) ?? asNonEmptyString(item.attrs.pushname)
        const verifiedName = asNonEmptyString(item.attrs.verified_name)
        const phoneNumber = asNonEmptyString(item.attrs.phone_number)
        const lid = asNonEmptyString(item.attrs.lid)

        if (jid.endsWith('@lid') && phoneNumber) {
          result.lidMappings.push({ lid: jid, pn: phoneNumber })
        } else if (!jid.endsWith('@lid') && lid) {
          result.lidMappings.push({ lid, pn: jid })
        }

        const contactObj: Contact = {
          id: jid,
          ...(lid ? { lid } : {}),
          ...(phoneNumber ? { phoneNumber } : {}),
          ...(name ? { name } : {}),
          ...(notify ? { notify } : {}),
          ...(verifiedName ? { verifiedName } : {}),
        }

        if (child.tag === 'add' || child.tag === 'upsert') {
          result.contactsUpsert.push(contactObj)
        } else {
          result.contactsUpdate.push(contactObj)
        }
      }
    }
    return result
  }

  if (notifType === 'chat') {
    for (const child of children) {
      const chatJid = asNonEmptyString(child.attrs.jid) ?? asNonEmptyString(child.attrs.id) ?? from
      if (!chatJid) continue

      if (child.tag === 'delete') {
        result.chatsDelete.push(chatJid)
      } else if (child.tag === 'clear') {
        result.messagesDelete.push({ jid: chatJid, all: true })
      } else if (child.tag === 'upsert' || child.tag === 'add') {
        result.chatsUpsert.push({
          id: chatJid,
          ...(asNonEmptyString(child.attrs.name) ? { name: String(child.attrs.name) } : {}),
          ...(child.attrs.t !== undefined ? { conversationTimestamp: Number(child.attrs.t) } : {}),
          ...(child.attrs.unread !== undefined ? { unreadCount: Number(child.attrs.unread) } : {}),
        })
      } else if (
        child.tag === 'update' ||
        child.tag === 'archive' ||
        child.tag === 'pin' ||
        child.tag === 'mute'
      ) {
        const update: Partial<Chat> & { id: string } = { id: chatJid }
        if (asNonEmptyString(child.attrs.name)) update.name = String(child.attrs.name)
        if (child.attrs.t !== undefined) update.conversationTimestamp = Number(child.attrs.t)
        if (child.attrs.unread !== undefined) update.unreadCount = Number(child.attrs.unread)
        if (child.tag === 'archive' || child.attrs.archived !== undefined) {
          update.archived = child.attrs.archived !== 'false' && child.attrs.value !== 'false'
        }
        if (child.tag === 'pin' || child.attrs.pinned !== undefined) {
          update.pinned = Number(child.attrs.pinned ?? child.attrs.t ?? 1)
        }
        if (child.tag === 'mute' || child.attrs.mute !== undefined) {
          update.muteEndTime = Number(child.attrs.mute ?? child.attrs.expiration ?? 0)
        }
        result.chatsUpdate.push(update)
      }
    }
  }

  return result
}

function isNonUserJid(jid: string): boolean {
  return jid.endsWith('@g.us') || jid.endsWith('@broadcast') || jid.endsWith('@newsletter')
}

function normalizePnJid(raw?: string): string | undefined {
  if (!raw) return undefined
  const trimmed = raw.trim()
  if (!trimmed || isNonUserJid(trimmed) || trimmed.endsWith('@lid')) return undefined
  const normalized = normalizeUserJid(trimmed)
  return normalized.endsWith('@s.whatsapp.net') ? normalized : undefined
}

function normalizeLidJid(raw?: string): string | undefined {
  if (!raw) return undefined
  const trimmed = raw.trim()
  if (!trimmed || isNonUserJid(trimmed)) return undefined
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
 * Converte um payload `WAHistorySync` decodificado em `MessagingHistorySetEvent` + pares `LID <-> PN`.
 */
export function buildHistorySyncEvent(
  history: WAHistorySync,
  notification?: WAHistorySyncNotification,
  knownLidMappings?: LIDPNPair[],
  options?: { syncFullHistory?: boolean }
): { event: MessagingHistorySetEvent; lidMappings: LIDPNPair[] } {
  const chats: Chat[] = []
  const messages: WAMessage[] = []
  const contactsMap = new Map<string, Contact>()
  const lidMappings: LIDPNPair[] = []
  const seenMappings = new Set<string>()
  const lidToPn = new Map<string, string>()
  const pnToLid = new Map<string, string>()

  if (knownLidMappings) {
    for (const pair of knownLidMappings) {
      const lid = normalizeLidJid(pair.lid)
      const pn = normalizePnJid(pair.pn)
      if (!lid || !pn) continue
      lidToPn.set(lid, pn)
      pnToLid.set(pn, lid)
    }
  }

  const registerMapping = (rawLid?: string, rawPn?: string): void => {
    const lid = normalizeLidJid(rawLid)
    const pn = normalizePnJid(rawPn)
    if (!lid || !pn) return
    lidToPn.set(lid, pn)
    pnToLid.set(pn, lid)
    const pairKey = `${lid}|${pn}`
    if (!seenMappings.has(pairKey)) {
      seenMappings.add(pairKey)
      lidMappings.push({ lid, pn })
    }
  }

  for (const mapping of history.phoneNumberToLidMappings) {
    if (mapping.lidJid && mapping.pnJid) {
      registerMapping(mapping.lidJid, mapping.pnJid)
    }
  }

  for (const conv of history.conversations) {
    const convIsNonUser = isNonUserJid(conv.id)
    const convIsLid = conv.id.endsWith('@lid')

    if (conv.lidJid && conv.pnJid) {
      registerMapping(conv.lidJid, conv.pnJid)
    } else if (convIsLid && conv.pnJid) {
      registerMapping(conv.id, conv.pnJid)
    } else if (!convIsLid && !convIsNonUser && conv.lidJid) {
      registerMapping(conv.lidJid, conv.id)
    }
  }

  const registerInferredMapping = (rawLid?: string, rawPn?: string): void => {
    const lid = normalizeLidJid(rawLid)
    const pn = normalizePnJid(rawPn)
    if (!lid || !pn) return
    if (lidToPn.has(lid) || pnToLid.has(pn)) return
    registerMapping(lid, pn)
  }

  for (const conv of history.conversations) {
    const convIsNonUser = isNonUserJid(conv.id)
    const convIsLid = conv.id.endsWith('@lid')
    const convLidKey = convIsLid ? normalizeLidJid(conv.id) : undefined
    const convPnKey = !convIsNonUser && !convIsLid ? normalizePnJid(conv.id) : undefined

    for (const msg of conv.messages) {
      const rjid = msg.key.remoteJid || conv.id
      const rjidAlt = msg.key.remoteJidAlt
      if (rjid && !isNonUserJid(rjid)) {
        if (rjidAlt) {
          if (rjid.endsWith('@lid') && !rjidAlt.endsWith('@lid')) {
            registerInferredMapping(rjid, rjidAlt)
          } else if (!rjid.endsWith('@lid') && rjidAlt.endsWith('@lid')) {
            registerInferredMapping(rjidAlt, rjid)
          }
        }
        if (!convIsNonUser) {
          if (convPnKey && rjid.endsWith('@lid')) {
            registerInferredMapping(rjid, convPnKey)
          } else if (convLidKey && !rjid.endsWith('@lid')) {
            registerInferredMapping(convLidKey, rjid)
          }
        }
      }

      const part = msg.key.participant
      const partAlt = msg.key.participantAlt
      if (part && partAlt && !isNonUserJid(part)) {
        if (part.endsWith('@lid') && !partAlt.endsWith('@lid')) {
          registerInferredMapping(part, partAlt)
        } else if (!part.endsWith('@lid') && partAlt.endsWith('@lid')) {
          registerInferredMapping(partAlt, part)
        }
      }
    }
  }

  for (const pn of history.pushnames) {
    if (!pn.id) continue
    const existing = contactsMap.get(pn.id) ?? { id: pn.id }
    if (pn.pushname) {
      existing.notify = pn.pushname
    }
    contactsMap.set(pn.id, existing)
  }

  for (const conv of history.conversations) {
    const convIsNonUser = isNonUserJid(conv.id)
    const convIsLid = conv.id.endsWith('@lid')
    const explicitPnJid = conv.pnJid ? (normalizePnJid(conv.pnJid) ?? conv.pnJid) : undefined
    const explicitLidJid = conv.lidJid ? (normalizeLidJid(conv.lidJid) ?? conv.lidJid) : undefined

    const convLidKey = convIsLid ? normalizeLidJid(conv.id) : undefined
    const convPnKey = !convIsNonUser && !convIsLid ? normalizePnJid(conv.id) : undefined

    const chatPnJid = convIsLid
      ? (explicitPnJid ?? (convLidKey ? lidToPn.get(convLidKey) : undefined))
      : explicitPnJid
    const chatLidJid = convIsLid
      ? (explicitLidJid ?? convLidKey)
      : !convIsNonUser
        ? (explicitLidJid ?? (convPnKey ? pnToLid.get(convPnKey) : undefined))
        : explicitLidJid

    const convPnForMessages = chatPnJid ?? convPnKey
    const convLidForMessages = chatLidJid ?? convLidKey

    const enrichedMessages: WAMessage[] = conv.messages.map((msg) => {
      const remoteJid = msg.key.remoteJid || conv.id
      let remoteJidAlt = msg.key.remoteJidAlt

      if (!remoteJidAlt && remoteJid && !isNonUserJid(remoteJid)) {
        if (remoteJid.endsWith('@lid')) {
          const msgLidKey = normalizeLidJid(remoteJid)
          const resolvedPn = (msgLidKey ? lidToPn.get(msgLidKey) : undefined) ?? convPnForMessages
          if (resolvedPn) {
            remoteJidAlt = resolvedPn
            registerMapping(remoteJid, resolvedPn)
          }
        } else {
          const msgPnKey = normalizePnJid(remoteJid)
          const resolvedLid = (msgPnKey ? pnToLid.get(msgPnKey) : undefined) ?? convLidForMessages
          if (resolvedLid) {
            remoteJidAlt = resolvedLid
            registerMapping(resolvedLid, remoteJid)
          }
        }
      }

      const participant = msg.key.participant
      let participantAlt = msg.key.participantAlt

      if (participant && !isNonUserJid(participant)) {
        if (!participantAlt) {
          if (participant.endsWith('@lid')) {
            const partLidKey = normalizeLidJid(participant)
            const resolvedPn =
              (partLidKey ? lidToPn.get(partLidKey) : undefined) ??
              (!convIsNonUser && partLidKey && partLidKey === convLidForMessages
                ? convPnForMessages
                : undefined)
            if (resolvedPn) {
              participantAlt = resolvedPn
              registerMapping(participant, resolvedPn)
            }
          } else {
            const partPnKey = normalizePnJid(participant)
            const resolvedLid =
              (partPnKey ? pnToLid.get(partPnKey) : undefined) ??
              (!convIsNonUser && partPnKey && partPnKey === convPnForMessages
                ? convLidForMessages
                : undefined)
            if (resolvedLid) {
              participantAlt = resolvedLid
              registerMapping(resolvedLid, participant)
            }
          }
        } else if (participant.endsWith('@lid') && !participantAlt.endsWith('@lid')) {
          registerMapping(participant, participantAlt)
        } else if (!participant.endsWith('@lid') && participantAlt.endsWith('@lid')) {
          registerMapping(participantAlt, participant)
        }
      }

      if (
        remoteJid === msg.key.remoteJid &&
        remoteJidAlt === msg.key.remoteJidAlt &&
        participantAlt === msg.key.participantAlt
      ) {
        return msg
      }

      return {
        ...msg,
        key: {
          ...msg.key,
          remoteJid,
          ...(remoteJidAlt ? { remoteJidAlt } : {}),
          ...(participantAlt ? { participantAlt } : {}),
        },
      }
    })

    chats.push({
      id: conv.id,
      ...(conv.name ? { name: conv.name } : {}),
      ...(chatPnJid ? { pnJid: chatPnJid } : {}),
      ...(chatLidJid ? { lidJid: chatLidJid } : {}),
      ...(conv.conversationTimestamp !== undefined
        ? { conversationTimestamp: conv.conversationTimestamp }
        : {}),
      ...(conv.unreadCount !== undefined ? { unreadCount: conv.unreadCount } : {}),
      ...(conv.archived !== undefined ? { archived: conv.archived } : {}),
    })

    if (!convIsNonUser && (conv.name || chatPnJid || chatLidJid)) {
      const existing = contactsMap.get(conv.id) ?? { id: conv.id }
      if (conv.name) existing.name = conv.name
      if (chatPnJid) existing.phoneNumber = chatPnJid
      if (chatLidJid) existing.lid = chatLidJid
      contactsMap.set(conv.id, existing)
    }

    for (const msg of enrichedMessages) {
      messages.push(msg)
    }
  }

  const progress = history.progress ?? notification?.progress
  const syncType = history.syncType ?? notification?.syncType
  const finalSyncType = options?.syncFullHistory ? HistorySyncType.FULL : HistorySyncType.RECENT
  const isLatest = progress === 100 && syncType === finalSyncType
  const event: MessagingHistorySetEvent = {
    chats,
    contacts: Array.from(contactsMap.values()),
    messages,
    syncType,
    ...(progress !== undefined ? { progress } : {}),
    ...(isLatest ? { isLatest: true } : {}),
    ...(notification?.peerDataOperationRequestId
      ? { peerDataRequestSessionId: notification.peerDataOperationRequestId }
      : {}),
  }

  return { event, lidMappings }
}

function asNonEmptyAttr(val: unknown): string | undefined {
  if (typeof val === 'string' && val.length > 0) return val
  if (typeof val === 'number' && Number.isFinite(val)) return String(val)
  return undefined
}

/**
 * Constrói a stanza `<ack>` oficial do WhatsApp Web Multi-Device em resposta a uma stanza
 * recebida (`<message>`, `<notification>`, `<receipt>`, `<call>`, `<status>`).
 *
 * Retorna `null` caso a stanza de origem não possua os atributos obrigatórios `id` ou `from`.
 */
export function buildAckNode(
  node: BinaryNode,
  options: {
    errorCode?: number
    meId?: string
  } = {}
): BinaryNode | null {
  const id = asNonEmptyAttr(node.attrs.id)
  const to = asNonEmptyString(node.attrs.from)
  if (!id || !to) {
    return null
  }

  const attrs: BinaryNodeAttributes = {
    id,
    to,
    class: node.tag,
  }

  const errorCode = options.errorCode
  const hasError = errorCode !== undefined && errorCode !== 0
  if (hasError) {
    attrs.error = String(errorCode)
  }

  const participant = asNonEmptyString(node.attrs.participant)
  if (participant) {
    attrs.participant = participant
  }

  const recipient = asNonEmptyString(node.attrs.recipient)
  if (recipient) {
    attrs.recipient = recipient
  }

  const isUnavailableMessage =
    node.tag === 'message' && Boolean(BinaryProtocol.getChildNode(node, 'unavailable'))

  const type = asNonEmptyString(node.attrs.type)
  if (type && (node.tag !== 'message' || isUnavailableMessage || hasError)) {
    attrs.type = type
  }

  if (isUnavailableMessage && options.meId) {
    attrs.from = options.meId
  }

  return BinaryProtocol.createNode('ack', attrs)
}

/**
 * Constrói a stanza `<receipt>` de entrega oficial do WhatsApp Web Multi-Device em resposta
 * a uma `<message>` recebida e decifrada com sucesso.
 *
 * - Mensagens `category="peer"` (ex.: `HISTORY_SYNC_NOTIFICATION`) usam `type="peer_msg"`.
 * - Mensagens `fromMe` sincronizadas de outro aparelho vinculado usam `type="sender"`.
 * - Mensagens comuns (DM, grupo ou broadcast) não definem `type` (delivery receipt padrão).
 * - Newsletters (`@newsletter`) e stanzas sem `id`/`from` retornam `null`.
 */
export function buildDeliveryReceiptNode(
  node: BinaryNode,
  options: {
    fromMe?: boolean
  } = {}
): BinaryNode | null {
  const id = asNonEmptyAttr(node.attrs.id)
  const to = asNonEmptyString(node.attrs.from)
  if (!id || !to || to.endsWith('@newsletter')) {
    return null
  }

  const attrs: BinaryNodeAttributes = {
    id,
    to,
  }

  const recipient = asNonEmptyString(node.attrs.recipient)
  if (recipient) {
    attrs.recipient = recipient
  }

  const participant = asNonEmptyString(node.attrs.participant)
  if (participant) {
    attrs.participant = participant
  }

  if (node.attrs.category === 'peer') {
    attrs.type = 'peer_msg'
  } else if (options.fromMe) {
    attrs.type = 'sender'
  }

  return BinaryProtocol.createNode('receipt', attrs)
}

/**
 * Codifica um inteiro sem sinal em formato big-endian com o tamanho fixo de bytes especificado
 * (ex.: 4 bytes para `registrationId`, 3 bytes para `preKeyId` e `signedPreKeyId`).
 */
export function encodeBigEndian(value: number, byteLength: number): Uint8Array {
  const out = new Uint8Array(byteLength)
  let v = value >>> 0
  for (let i = byteLength - 1; i >= 0; i--) {
    out[i] = v & 0xff
    v >>>= 8
  }
  return out
}

/**
 * Conjunto de chaves públicas X3DH anexado no filho `<keys>` de um `<receipt type="retry">`.
 */
export interface RetryReceiptKeysBundle {
  /** Chave pública de identidade Signal (32 bytes) */
  identityKey: Uint8Array
  /** Nova one-time PreKey gerada e persistida antes do envio do retry */
  preKey: {
    keyId: number
    public: Uint8Array
  }
  /** SignedPreKey ativa da sessão */
  signedPreKey: {
    keyId: number
    public: Uint8Array
    signature: Uint8Array
  }
  /** ADVSignedDeviceIdentity codificado em Protobuf (opcional, usado em `<device-identity>`) */
  deviceIdentity?: Uint8Array
}

/**
 * Opções para construção da stanza `<receipt type="retry">`.
 */
export interface BuildRetryReceiptOptions {
  /** Número sequencial da tentativa de retry (`1..maxMsgRetryCount`) */
  retryCount: number
  /** `registrationId` local da sessão Signal */
  registrationId: number
  /** Bloco `<keys>` opcional para forçar o remetente a recriar a sessão X3DH */
  keys?: RetryReceiptKeysBundle
}

/**
 * Constrói a stanza `<receipt type="retry">` oficial do WhatsApp Web Multi-Device
 * solicitando ao remetente o reenvio de uma mensagem que falhou na decriptação Signal (`CIPHERTEXT`).
 *
 * Inclui os filhos obrigatórios `<retry>` e `<registration>`, além de `<keys>` (com nova one-time PreKey,
 * `identity` e `skey`) quando fornecido em `options.keys`.
 *
 * Retorna `null` para newsletters (`@newsletter`) ou stanzas sem `id`/`from`.
 */
export function buildRetryReceiptNode(
  node: BinaryNode,
  options: BuildRetryReceiptOptions
): BinaryNode | null {
  const id = asNonEmptyAttr(node.attrs.id)
  const to = asNonEmptyString(node.attrs.from)
  if (!id || !to || to.endsWith('@newsletter')) {
    return null
  }

  const attrs: BinaryNodeAttributes = {
    to,
    id,
    type: 'retry',
  }

  const participant = asNonEmptyString(node.attrs.participant)
  if (participant) {
    attrs.participant = participant
  }

  const recipient = asNonEmptyString(node.attrs.recipient)
  if (recipient) {
    attrs.recipient = recipient
  }

  const retryTimestamp = asNonEmptyAttr(node.attrs.t) ?? String(Math.floor(Date.now() / 1000))

  const children: BinaryNode[] = [
    BinaryProtocol.createNode('retry', {
      v: '1',
      id,
      t: retryTimestamp,
      count: String(options.retryCount),
    }),
    BinaryProtocol.createNode('registration', {}, encodeBigEndian(options.registrationId, 4)),
  ]

  if (options.keys) {
    const keyChildren: BinaryNode[] = [
      BinaryProtocol.createNode('type', {}, new Uint8Array([DJB_KEY_PREFIX])),
      BinaryProtocol.createNode('identity', {}, options.keys.identityKey),
      BinaryProtocol.createNode('key', {}, [
        BinaryProtocol.createNode('id', {}, encodeBigEndian(options.keys.preKey.keyId, 3)),
        BinaryProtocol.createNode('value', {}, options.keys.preKey.public),
      ]),
      BinaryProtocol.createNode('skey', {}, [
        BinaryProtocol.createNode('id', {}, encodeBigEndian(options.keys.signedPreKey.keyId, 3)),
        BinaryProtocol.createNode('value', {}, options.keys.signedPreKey.public),
        BinaryProtocol.createNode('signature', {}, options.keys.signedPreKey.signature),
      ]),
    ]

    if (options.keys.deviceIdentity && options.keys.deviceIdentity.length > 0) {
      keyChildren.push(
        BinaryProtocol.createNode('device-identity', {}, options.keys.deviceIdentity)
      )
    }

    children.push(BinaryProtocol.createNode('keys', {}, keyChildren))
  }

  return BinaryProtocol.createNode('receipt', attrs, children)
}
