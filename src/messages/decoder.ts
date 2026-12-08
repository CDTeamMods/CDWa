import { BinaryProtocol } from '../binary/index.js'
import { SignalEngine, unpadRandomMax16, type LIDPNPair } from '../signal/index.js'
import type { AuthenticationCreds, BinaryNode } from '../types/index.js'
import {
  MessageStubType,
  decodeWAMessage,
  type MessageUpsertType,
  type WAMessage,
  type WAMessageContent,
  type WAMessageKey,
} from './proto.js'

function stripDeviceSuffix(jid: string | undefined): string {
  if (!jid) return ''
  const [userPart = '', server = ''] = jid.split('@')
  const [user = ''] = userPart.split(':')
  return server ? `${user}@${server}` : user
}

function isSameUser(jid: string | undefined, meId?: string, meLid?: string): boolean {
  if (!jid) return false
  const normalized = stripDeviceSuffix(jid)
  if (meId && normalized === stripDeviceSuffix(meId)) {
    return true
  }
  if (meLid && normalized === stripDeviceSuffix(meLid)) {
    return true
  }
  return false
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value === 'string' && value.length > 0) {
    return value
  }
  return undefined
}

function unpadWhatsAppMessage(decrypted: Uint8Array, versionAttr: unknown): Uint8Array {
  const version = versionAttr !== undefined ? Number(versionAttr) : 2
  if (version === 1) {
    return decrypted
  }
  try {
    return unpadRandomMax16(decrypted)
  } catch {
    return decrypted
  }
}

/**
 * Decodifica e descriptografa uma stanza `<message>` recebida via WebSocket/WABinary.
 *
 * Suporta:
 * - Decriptação E2EE Signal 1:1 (`<enc type="pkmsg">` X3DH e `<enc type="msg">` Double Ratchet)
 * - Decriptação E2EE de grupos (`<enc type="skmsg">` Sender Keys), incluindo processamento automático
 *   de `senderKeyDistributionMessage` recebido na mesma stanza ou em stanzas anteriores
 * - Desempacotamento de `deviceSentMessage` e preservação de `remoteJidAlt` / `participantAlt` (LID ↔ PN)
 * - Fallback para `<plaintext>` ou conteúdo bruto sem `<enc>`
 * - Emissão estruturada de `MessageStubType.CIPHERTEXT` em caso de erro de decriptação Signal
 */
export async function decodeIncomingMessageNode(
  node: BinaryNode,
  options: {
    signal: SignalEngine | null
    creds?: AuthenticationCreds
  }
): Promise<{ message: WAMessage; type: MessageUpsertType; lidMappings: LIDPNPair[] }> {
  const from = String(node.attrs.from ?? '')
  const participantAttr = asNonEmptyString(node.attrs.participant)
  const recipientAttr = asNonEmptyString(node.attrs.recipient)
  const id = String(node.attrs.id ?? '')
  const pushName = asNonEmptyString(node.attrs.notify)
  const verifiedBizName = asNonEmptyString(node.attrs.verified_name)
  const parsedTimestamp = Number(node.attrs.t)
  const messageTimestamp =
    Number.isFinite(parsedTimestamp) && parsedTimestamp > 0
      ? parsedTimestamp
      : Math.floor(Date.now() / 1000)

  const meId = options.creds?.me?.id
  const meLid = options.creds?.me?.lid

  const isGroup = from.endsWith('@g.us')
  const isBroadcast = from.endsWith('@broadcast')
  const isNewsletter = from.endsWith('@newsletter')

  let remoteJid = from
  let participant = participantAttr
  let fromMe = false
  let decryptionAuthorJid = from

  if (isGroup || isBroadcast) {
    remoteJid = from
    participant = participantAttr
    fromMe = Boolean(participant && isSameUser(participant, meId, meLid))
    decryptionAuthorJid = participant ?? from
  } else if (isNewsletter) {
    remoteJid = from
    fromMe = false
    decryptionAuthorJid = from
  } else if (isSameUser(from, meId, meLid) && recipientAttr) {
    remoteJid = recipientAttr
    fromMe = true
    decryptionAuthorJid = from
  } else {
    remoteJid = from
    fromMe = isSameUser(from, meId, meLid)
    decryptionAuthorJid = from
  }

  const senderPnAttr = asNonEmptyString(node.attrs.sender_pn)
  const senderLidAttr = asNonEmptyString(node.attrs.sender_lid)
  const recipientPnAttr = asNonEmptyString(node.attrs.recipient_pn)
  const recipientLidAttr = asNonEmptyString(node.attrs.recipient_lid)

  const remoteJidAlt = isGroup
    ? undefined
    : fromMe
      ? (recipientPnAttr ?? recipientLidAttr ?? senderPnAttr ?? senderLidAttr)
      : (senderPnAttr ?? recipientPnAttr ?? senderLidAttr ?? recipientLidAttr)
  const participantAlt = isGroup
    ? (asNonEmptyString(node.attrs.participant_pn) ?? asNonEmptyString(node.attrs.participant_lid))
    : undefined

  const key: WAMessageKey = {
    remoteJid,
    fromMe,
    id,
    ...(participant ? { participant } : {}),
    ...(remoteJidAlt ? { remoteJidAlt } : {}),
    ...(participantAlt ? { participantAlt } : {}),
  }

  // Coleta e persiste automaticamente pares LID <-> PN anunciados nos atributos da stanza
  const collectPair = (target: LIDPNPair[], a?: string, b?: string) => {
    if (!a || !b) return
    const isNonUser = (jid: string) =>
      jid.endsWith('@g.us') || jid.endsWith('@broadcast') || jid.endsWith('@newsletter')
    if (isNonUser(a) || isNonUser(b)) return
    const aIsLid = a.endsWith('@lid')
    const bIsLid = b.endsWith('@lid')
    if (aIsLid && !bIsLid) {
      target.push({ lid: a, pn: b })
    } else if (bIsLid && !aIsLid) {
      target.push({ lid: b, pn: a })
    }
  }

  const candidateMappings: LIDPNPair[] = []
  if (fromMe) {
    // Em stanzas enviadas por mim, `from` pertence ao próprio remetente (`sender_*`)
    // e `recipient` (quando presente) pertence ao destinatário (`recipient_*`).
    collectPair(candidateMappings, from, senderPnAttr)
    collectPair(candidateMappings, from, senderLidAttr)
    if (recipientAttr) {
      collectPair(candidateMappings, recipientAttr, recipientPnAttr)
      collectPair(candidateMappings, recipientAttr, recipientLidAttr)
    }
  } else {
    collectPair(candidateMappings, remoteJid, remoteJidAlt)
  }
  collectPair(candidateMappings, senderLidAttr, senderPnAttr)
  collectPair(candidateMappings, recipientLidAttr, recipientPnAttr)
  collectPair(candidateMappings, participant, participantAlt)

  let lidMappings: LIDPNPair[] = []
  const persistMappings = async (pairs: LIDPNPair[]) => {
    if (!options.signal || pairs.length === 0) return
    try {
      const stored = await options.signal.storeLIDPNMappings(pairs)
      if (stored.length > 0) {
        lidMappings.push(...stored)
      }
    } catch {
      // Não bloqueia a decodificação caso o store de LID falhe
    }
  }
  await persistMappings(candidateMappings)

  const upsertType: MessageUpsertType =
    node.attrs.offline !== undefined || node.attrs.category === 'peer' ? 'append' : 'notify'

  const baseMessage: WAMessage = {
    key,
    messageTimestamp,
    ...(pushName ? { pushName } : {}),
    ...(verifiedBizName ? { verifiedBizName } : {}),
    ...(isBroadcast ? { broadcast: true } : {}),
    rawNode: node,
  }

  const encNodes = BinaryProtocol.getChildrenNodes(node, 'enc')

  // 1. Stanzas com payload criptografado Signal (`pkmsg`, `msg`, `skmsg`)
  if (encNodes.length > 0) {
    // Processa `pkmsg`/`msg` antes de `skmsg` para que uma `senderKeyDistributionMessage`
    // entregue na mesma stanza já libere a decriptação do `skmsg` irmão imediatamente.
    const orderedEncNodes = [...encNodes].sort((a, b) => {
      const aIsSk = a.attrs.type === 'skmsg' ? 1 : 0
      const bIsSk = b.attrs.type === 'skmsg' ? 1 : 0
      return aIsSk - bIsSk
    })

    let mergedContent: WAMessageContent | undefined
    const errors: string[] = []

    for (const encNode of orderedEncNodes) {
      const encType = String(encNode.attrs.type ?? 'msg')
      if (!(encNode.content instanceof Uint8Array)) {
        errors.push(`Invalid <enc type="${encType}"> binary content`)
        continue
      }

      if (!options.signal) {
        errors.push('SignalEngine is not initialized')
        continue
      }

      try {
        let decryptedBytes: Uint8Array
        if (encType === 'pkmsg') {
          decryptedBytes = await options.signal.decryptPreKeyWhisperMessage(
            decryptionAuthorJid,
            encNode.content,
            options.creds
          )
        } else if (encType === 'msg') {
          decryptedBytes = await options.signal.decryptWhisperMessage(
            decryptionAuthorJid,
            encNode.content
          )
        } else if (encType === 'skmsg') {
          decryptedBytes = await options.signal.decryptSenderKeyMessage(
            remoteJid,
            decryptionAuthorJid,
            encNode.content
          )
        } else {
          errors.push(`Unsupported encryption type: ${encType}`)
          continue
        }

        const unpadded = unpadWhatsAppMessage(decryptedBytes, encNode.attrs.v)
        const decodedProto = decodeWAMessage(unpadded)

        // Processa automaticamente a SenderKeyDistributionMessage recebida para futuros/irmãos `skmsg`
        const skdm = decodedProto.senderKeyDistributionMessage
        if (skdm?.groupId && skdm.axolotlSenderKeyDistributionMessage) {
          await options.signal.processSenderKeyDistributionMessage(
            skdm.groupId,
            decryptionAuthorJid,
            skdm.axolotlSenderKeyDistributionMessage
          )
        }

        // Desempacota `deviceSentMessage` (mensagens enviadas por outro aparelho vinculado da mesma conta)
        if (decodedProto.deviceSentMessage) {
          if (decodedProto.deviceSentMessage.destinationJid) {
            const destJid = decodedProto.deviceSentMessage.destinationJid
            baseMessage.key.remoteJid = destJid

            if (
              destJid.endsWith('@g.us') ||
              destJid.endsWith('@broadcast') ||
              destJid.endsWith('@newsletter')
            ) {
              delete baseMessage.key.remoteJidAlt
            } else if (destJid.endsWith('@lid')) {
              if (recipientPnAttr) {
                baseMessage.key.remoteJidAlt = recipientPnAttr
              } else if (!isSameUser(destJid, meId, meLid)) {
                delete baseMessage.key.remoteJidAlt
              }
            } else {
              if (recipientLidAttr) {
                baseMessage.key.remoteJidAlt = recipientLidAttr
              } else if (!isSameUser(destJid, meId, meLid)) {
                delete baseMessage.key.remoteJidAlt
              }
            }

            const postDecryptMappings: LIDPNPair[] = []
            collectPair(postDecryptMappings, destJid, recipientPnAttr)
            collectPair(postDecryptMappings, destJid, recipientLidAttr)
            collectPair(postDecryptMappings, destJid, baseMessage.key.remoteJidAlt)
            await persistMappings(postDecryptMappings)
          }
          baseMessage.key.fromMe = true
          if (decodedProto.deviceSentMessage.message) {
            mergedContent = {
              ...(mergedContent ?? {}),
              ...decodedProto.deviceSentMessage.message,
            }
            continue
          }
        }

        mergedContent = {
          ...(mergedContent ?? {}),
          ...decodedProto,
        }
      } catch (err) {
        errors.push(err instanceof Error ? err.message : String(err))
      }
    }

    const hasRealContent =
      mergedContent !== undefined &&
      Object.keys(mergedContent).some((k) => k !== 'senderKeyDistributionMessage')

    if (mergedContent && (hasRealContent || errors.length === 0)) {
      baseMessage.message = mergedContent
      return { message: baseMessage, type: upsertType, lidMappings }
    }

    // Se todas as tentativas de decriptação (ou o payload principal `skmsg`) falharam, emite stub CIPHERTEXT
    if (mergedContent && Object.keys(mergedContent).length > 0) {
      baseMessage.message = mergedContent
    }
    baseMessage.messageStubType = MessageStubType.CIPHERTEXT
    baseMessage.messageStubParameters = errors.length > 0 ? errors : ['Unable to decrypt message']
    return { message: baseMessage, type: upsertType, lidMappings }
  }

  // 2. Fallback para nó `<plaintext>` (ex.: canais/newsletters ou mensagens não cifradas)
  const plaintextNode = BinaryProtocol.getChildNode(node, 'plaintext')
  if (plaintextNode?.content instanceof Uint8Array) {
    try {
      baseMessage.message = decodeWAMessage(plaintextNode.content)
      return { message: baseMessage, type: upsertType, lidMappings }
    } catch (err) {
      baseMessage.messageStubType = MessageStubType.CIPHERTEXT
      baseMessage.messageStubParameters = [err instanceof Error ? err.message : String(err)]
      return { message: baseMessage, type: upsertType, lidMappings }
    }
  }

  // 3. Fallback para payload direto na raiz `<message>` (texto simples ou Protobuf bruto)
  if (typeof node.content === 'string' && node.content.length > 0) {
    baseMessage.message = { conversation: node.content }
  } else if (node.content instanceof Uint8Array && node.content.length > 0) {
    try {
      const decoded = decodeWAMessage(node.content)
      if (Object.keys(decoded).length > 0) {
        baseMessage.message = decoded
      } else {
        baseMessage.message = { conversation: new TextDecoder().decode(node.content) }
      }
    } catch {
      baseMessage.message = { conversation: new TextDecoder().decode(node.content) }
    }
  }

  return { message: baseMessage, type: upsertType, lidMappings }
}
