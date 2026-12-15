import { BinaryProtocol } from '../binary/index.js'
import { MediaCrypto, type MediaType, type MediaUploadResult } from './media.js'
import { injectStickerExif, type StickerExifMetadata } from './webpExif.js'
import { generateLinkPreview } from './linkPreview.js'
import { readResponseBytesLimited, safeFetch } from '../utils/networkSecurity.js'
import type {
  AnyMessageContent,
  LinkPreviewInput,
  MediaData,
  MediaUploadFn,
  MessageKeyInput,
  MessageOptions,
  PreUploadedMedia,
} from './types.js'
import {
  ProtocolMessageType,
  type WAContextInfo,
  type WAMessageContent,
  type WAMessageKey,
} from './proto.js'
import type { BinaryNode } from '../types/index.js'

export interface BuiltProtoMessage {
  protoMessage: WAMessageContent
  stanzaType: 'text' | 'media' | 'reaction'
  mediaTypeAttr?: string
  editAttr?: '1' | '7' | '8'
}

function normalizeThumbnail(
  raw: Uint8Array | Buffer | string | undefined
): Uint8Array | undefined {
  if (!raw) return undefined
  if (typeof raw === 'string') {
    return new Uint8Array(Buffer.from(raw, 'base64'))
  }
  return new Uint8Array(raw)
}

function buildContextInfo(
  mentions?: string[],
  options?: Pick<MessageOptions, 'quoted' | 'isForwarded' | 'forwardingScore'>
): WAContextInfo | undefined {
  const ctx: WAContextInfo = {}
  const quoted = options?.quoted
  if (mentions && mentions.length > 0) {
    ctx.mentionedJid = mentions
  }
  if (quoted?.key) {
    ctx.stanzaId = quoted.key.id
    if (quoted.key.participant) {
      ctx.participant = quoted.key.participant
    } else if (quoted.key.remoteJid) {
      ctx.participant = quoted.key.remoteJid
    }
    if (quoted.key.remoteJid) {
      ctx.remoteJid = quoted.key.remoteJid
    }
    if (quoted.message) {
      ctx.quotedMessage = quoted.message as WAMessageContent
    }
  }
  if (options?.forwardingScore !== undefined) {
    ctx.forwardingScore = options.forwardingScore
  }
  if (options?.isForwarded !== undefined) {
    ctx.isForwarded = options.isForwarded
  }
  return Object.keys(ctx).length > 0 ? ctx : undefined
}

function isPreUploadedMedia(value: unknown): value is PreUploadedMedia {
  if (!value || typeof value !== 'object') return false
  const v = value as Record<string, unknown>
  return (
    typeof v.url === 'string' &&
    v.url.length > 0 &&
    typeof v.directPath === 'string' &&
    v.directPath.length > 0 &&
    v.mediaKey instanceof Uint8Array &&
    v.fileSha256 instanceof Uint8Array &&
    v.fileEncSha256 instanceof Uint8Array &&
    typeof v.fileLength === 'number'
  )
}

function resolvePreUploadedMedia(
  source: MediaData,
  uploadedMedia?: PreUploadedMedia
): PreUploadedMedia | undefined {
  if (isPreUploadedMedia(uploadedMedia)) {
    return uploadedMedia
  }
  if (isPreUploadedMedia(source)) {
    return source
  }
  return undefined
}

function hasLinkPreviewData(
  lp: LinkPreviewInput | boolean | null | undefined
): lp is LinkPreviewInput {
  if (!lp || typeof lp !== 'object') return false
  return Boolean(
    lp.title ||
      lp.description ||
      lp.jpegThumbnail ||
      lp.canonicalUrl ||
      lp['canonical-url'] ||
      lp.matchedText ||
      lp['matched-text'] ||
      lp.url
  )
}

function buildProtocolKey(key: MessageKeyInput): Partial<WAMessageKey> {
  return {
    remoteJid: key.remoteJid,
    id: key.id,
    ...(key.fromMe !== undefined ? { fromMe: key.fromMe } : {}),
    ...(key.participant ? { participant: key.participant } : {}),
  }
}

async function resolveLinkPreview(
  text: string,
  linkPreview: LinkPreviewInput | boolean | null | undefined,
  options: MessageOptions
): Promise<LinkPreviewInput | null | undefined> {
  if (linkPreview === false || linkPreview === null) {
    return null
  }
  if (hasLinkPreviewData(linkPreview)) {
    return linkPreview
  }
  if (linkPreview === true || (linkPreview === undefined && options.autoLinkPreview)) {
    return generateLinkPreview(text)
  }
  return undefined
}

function buildTextProtoContent(
  text: string,
  mentions: string[] | undefined,
  lp: LinkPreviewInput | null | undefined,
  options: MessageOptions
): WAMessageContent {
  const contextInfo = buildContextInfo(mentions, options)

  if (hasLinkPreviewData(lp) || contextInfo) {
    const matchedText = lp?.matchedText ?? lp?.['matched-text'] ?? lp?.url
    const canonicalUrl = lp?.canonicalUrl ?? lp?.['canonical-url'] ?? matchedText
    const jpegThumbnail = normalizeThumbnail(lp?.jpegThumbnail)

    return {
      extendedTextMessage: {
        text,
        ...(matchedText ? { matchedText } : {}),
        ...(canonicalUrl ? { canonicalUrl } : {}),
        ...(lp?.title ? { title: lp.title } : {}),
        ...(lp?.description ? { description: lp.description } : {}),
        ...(jpegThumbnail ? { jpegThumbnail } : {}),
        ...(contextInfo ? { contextInfo } : {}),
      },
    }
  }

  return {
    conversation: text,
  }
}

/**
 * Construtor de mensagens Protobuf (`WAProto.Message`) e stanzas WABinary (`<message>`) do WhatsApp.
 *
 * Responsável por traduzir diferentes tipos de conteúdos (texto com `linkPreview`, imagem, vídeo,
 * áudio/PTT com `seconds`, figurinha `sticker`, documentos, localização, contatos e reações)
 * em payloads Protobuf prontos para encriptação Signal E2EE e upload na CDN da Meta.
 */
export class MessageBuilder {
  /**
   * Gera um identificador único de mensagem no padrão WhatsApp Web Multi-Device (`3EB0...`).
   */
  static generateMessageId(): string {
    return `3EB0${Date.now().toString(16).toUpperCase()}${Math.floor(Math.random() * 10000)
      .toString()
      .padStart(4, '0')}`
  }

  /**
   * Criptografa e faz upload de mídia (imagem, vídeo, áudio, figurinha ou documento) uma única vez
   * na CDN da Meta, retornando um novo `AnyMessageContent` com `uploadedMedia` preenchido para
   * reutilização direta em múltiplos envios sem baixar/re-criptografar/re-enviar.
   */
  static async prepareMediaUpload(
    content: AnyMessageContent,
    uploadMedia?: MediaUploadFn
  ): Promise<AnyMessageContent> {
    if (!uploadMedia) {
      return content
    }

    const uploadSingle = async (
      source: MediaData,
      existing: PreUploadedMedia | undefined,
      mediaType: MediaType,
      extra?: Partial<Pick<PreUploadedMedia, 'mimetype' | 'width' | 'height' | 'seconds'>>
    ): Promise<PreUploadedMedia | undefined> => {
      if (resolvePreUploadedMedia(source, existing)) {
        return undefined
      }
      const buffer = await this.resolveMediaBuffer(source)
      const encrypted = MediaCrypto.encryptMedia(buffer, mediaType)
      const uploaded = await uploadMedia(encrypted, mediaType)
      return {
        url: uploaded.url,
        directPath: uploaded.directPath,
        mediaKey: encrypted.mediaKey,
        fileSha256: encrypted.fileSha256,
        fileEncSha256: encrypted.fileEncSha256,
        fileLength: buffer.length,
        ...(uploaded.mediaKeyTimestamp !== undefined
          ? { mediaKeyTimestamp: uploaded.mediaKeyTimestamp }
          : {}),
        ...(extra?.mimetype ? { mimetype: extra.mimetype } : {}),
        ...(extra?.width !== undefined ? { width: extra.width } : {}),
        ...(extra?.height !== undefined ? { height: extra.height } : {}),
        ...(extra?.seconds !== undefined ? { seconds: extra.seconds } : {}),
      }
    }

    if ('image' in content) {
      const uploadedMedia = await uploadSingle(content.image, content.uploadedMedia, 'image', {
        mimetype: content.mimetype,
        width: content.width,
        height: content.height,
      })
      return uploadedMedia ? { ...content, uploadedMedia } : content
    }

    if ('video' in content) {
      const uploadedMedia = await uploadSingle(content.video, content.uploadedMedia, 'video', {
        mimetype: content.mimetype,
        width: content.width,
        height: content.height,
        seconds: content.seconds,
      })
      return uploadedMedia ? { ...content, uploadedMedia } : content
    }

    if ('audio' in content) {
      const uploadedMedia = await uploadSingle(content.audio, content.uploadedMedia, 'audio', {
        mimetype: content.mimetype,
        seconds: content.seconds,
      })
      return uploadedMedia ? { ...content, uploadedMedia } : content
    }

    if ('sticker' in content) {
      const uploadedMedia = await uploadSingle(content.sticker, content.uploadedMedia, 'sticker', {
        mimetype: content.mimetype,
        width: content.width,
        height: content.height,
      })
      return uploadedMedia ? { ...content, uploadedMedia } : content
    }

    if ('document' in content) {
      const uploadedMedia = await uploadSingle(content.document, content.uploadedMedia, 'document', {
        mimetype: content.mimetype,
      })
      return uploadedMedia ? { ...content, uploadedMedia } : content
    }

    return content
  }

  /**
   * Constrói o objeto Protobuf `WAMessageContent` correspondente ao conteúdo fornecido,
   * criptografando e fazendo upload de mídias na CDN da Meta via `options.uploadMedia` quando aplicável.
   */
  static async buildProtoMessage(
    content: AnyMessageContent,
    options: MessageOptions = {},
    jid?: string
  ): Promise<BuiltProtoMessage> {
    const uploadIfAvailable = async (
      encrypted: ReturnType<typeof MediaCrypto.encryptMedia>,
      mediaType: MediaType,
      uploadFn?: MediaUploadFn
    ): Promise<MediaUploadResult | undefined> => {
      if (!uploadFn) return undefined
      return uploadFn(encrypted, mediaType)
    }

    const resolveOrUploadMedia = async (
      source: MediaData,
      uploadedMedia: PreUploadedMedia | undefined,
      mediaType: MediaType
    ): Promise<{
      url?: string
      directPath?: string
      mediaKeyTimestamp?: number
      fileLength: number
      fileSha256: Uint8Array
      fileEncSha256: Uint8Array
      mediaKey: Uint8Array
      preUploaded?: PreUploadedMedia
    }> => {
      const preUploaded = resolvePreUploadedMedia(source, uploadedMedia)
      if (preUploaded) {
        return {
          url: preUploaded.url,
          directPath: preUploaded.directPath,
          ...(preUploaded.mediaKeyTimestamp !== undefined
            ? { mediaKeyTimestamp: preUploaded.mediaKeyTimestamp }
            : {}),
          fileLength: preUploaded.fileLength,
          fileSha256: preUploaded.fileSha256,
          fileEncSha256: preUploaded.fileEncSha256,
          mediaKey: preUploaded.mediaKey,
          preUploaded,
        }
      }

      const buffer = await this.resolveMediaBuffer(source)
      const encrypted = MediaCrypto.encryptMedia(buffer, mediaType)
      const uploaded = await uploadIfAvailable(encrypted, mediaType, options.uploadMedia)

      return {
        ...(uploaded?.url ? { url: uploaded.url } : {}),
        ...(uploaded?.directPath ? { directPath: uploaded.directPath } : {}),
        ...(uploaded?.mediaKeyTimestamp !== undefined
          ? { mediaKeyTimestamp: uploaded.mediaKeyTimestamp }
          : {}),
        fileLength: buffer.length,
        fileSha256: encrypted.fileSha256,
        fileEncSha256: encrypted.fileEncSha256,
        mediaKey: encrypted.mediaKey,
      }
    }

    // 0. Mensagens de protocolo: Apagar para todos (REVOKE) e Editar mensagem (MESSAGE_EDIT)
    // Devem ser avaliadas antes de `'text' in content`, pois `EditMessageContent` também possui `text`.
    if ('delete' in content) {
      const targetJid = jid ?? content.delete.remoteJid ?? ''
      const editAttr =
        targetJid.endsWith('@g.us') && content.delete.fromMe === false ? '8' : '7'
      return {
        stanzaType: 'text',
        editAttr,
        protoMessage: {
          protocolMessage: {
            key: buildProtocolKey(content.delete),
            type: ProtocolMessageType.REVOKE,
          },
        },
      }
    }

    if ('edit' in content) {
      const lp = await resolveLinkPreview(content.text, content.linkPreview, options)
      const editedMessage = buildTextProtoContent(content.text, content.mentions, lp, options)
      return {
        stanzaType: 'text',
        editAttr: '1',
        protoMessage: {
          protocolMessage: {
            key: buildProtocolKey(content.edit),
            type: ProtocolMessageType.MESSAGE_EDIT,
            editedMessage,
            timestampMs: options.timestamp ? options.timestamp * 1000 : Date.now(),
          },
        },
      }
    }

    // 1. Mensagem de Texto (simples ou ExtendedTextMessage com linkPreview / mentions / quoted)
    if ('text' in content) {
      const lp = await resolveLinkPreview(content.text, content.linkPreview, options)
      return {
        stanzaType: 'text',
        protoMessage: buildTextProtoContent(content.text, content.mentions, lp, options),
      }
    }

    // 2. Mensagem de Imagem
    if ('image' in content) {
      const media = await resolveOrUploadMedia(content.image, content.uploadedMedia, 'image')
      const contextInfo = buildContextInfo(content.mentions, options)
      const jpegThumbnail = normalizeThumbnail(content.jpegThumbnail)
      const width = content.width ?? media.preUploaded?.width
      const height = content.height ?? media.preUploaded?.height

      return {
        stanzaType: 'media',
        mediaTypeAttr: 'image',
        protoMessage: {
          imageMessage: {
            ...(media.url ? { url: media.url } : {}),
            ...(media.directPath ? { directPath: media.directPath } : {}),
            ...(media.mediaKeyTimestamp !== undefined
              ? { mediaKeyTimestamp: media.mediaKeyTimestamp }
              : {}),
            mimetype: content.mimetype || media.preUploaded?.mimetype || 'image/jpeg',
            ...(content.caption !== undefined ? { caption: content.caption } : {}),
            fileLength: media.fileLength,
            fileSha256: media.fileSha256,
            fileEncSha256: media.fileEncSha256,
            mediaKey: media.mediaKey,
            ...(width !== undefined ? { width } : {}),
            ...(height !== undefined ? { height } : {}),
            ...(jpegThumbnail ? { jpegThumbnail } : {}),
            ...(content.viewOnce ? { viewOnce: true } : {}),
            ...(contextInfo ? { contextInfo } : {}),
          },
        },
      }
    }

    // 3. Mensagem de Vídeo / GIF / PTV
    if ('video' in content) {
      const media = await resolveOrUploadMedia(content.video, content.uploadedMedia, 'video')
      const contextInfo = buildContextInfo(content.mentions, options)
      const jpegThumbnail = normalizeThumbnail(content.jpegThumbnail)
      const seconds = content.seconds ?? media.preUploaded?.seconds
      const width = content.width ?? media.preUploaded?.width
      const height = content.height ?? media.preUploaded?.height

      const videoPayload = {
        ...(media.url ? { url: media.url } : {}),
        ...(media.directPath ? { directPath: media.directPath } : {}),
        ...(media.mediaKeyTimestamp !== undefined
          ? { mediaKeyTimestamp: media.mediaKeyTimestamp }
          : {}),
        mimetype: content.mimetype || media.preUploaded?.mimetype || 'video/mp4',
        ...(content.caption !== undefined ? { caption: content.caption } : {}),
        ...(seconds !== undefined ? { seconds } : {}),
        ...(content.gifPlayback ? { gifPlayback: true } : {}),
        fileLength: media.fileLength,
        fileSha256: media.fileSha256,
        fileEncSha256: media.fileEncSha256,
        mediaKey: media.mediaKey,
        ...(width !== undefined ? { width } : {}),
        ...(height !== undefined ? { height } : {}),
        ...(jpegThumbnail ? { jpegThumbnail } : {}),
        ...(content.viewOnce ? { viewOnce: true } : {}),
        ...(contextInfo ? { contextInfo } : {}),
      }

      return {
        stanzaType: 'media',
        mediaTypeAttr: content.gifPlayback ? 'gif' : 'video',
        protoMessage: content.ptv ? { ptvMessage: videoPayload } : { videoMessage: videoPayload },
      }
    }

    // 4. Mensagem de Áudio / Nota de Voz (PTT com `seconds` opcional)
    if ('audio' in content) {
      const media = await resolveOrUploadMedia(content.audio, content.uploadedMedia, 'audio')
      const contextInfo = buildContextInfo(undefined, options)
      const seconds = content.seconds ?? media.preUploaded?.seconds

      return {
        stanzaType: 'media',
        mediaTypeAttr: content.ptt ? 'ptt' : 'audio',
        protoMessage: {
          audioMessage: {
            ...(media.url ? { url: media.url } : {}),
            ...(media.directPath ? { directPath: media.directPath } : {}),
            ...(media.mediaKeyTimestamp !== undefined
              ? { mediaKeyTimestamp: media.mediaKeyTimestamp }
              : {}),
            mimetype:
              content.mimetype ||
              media.preUploaded?.mimetype ||
              (content.ptt ? 'audio/ogg; codecs=opus' : 'audio/mp4'),
            ptt: Boolean(content.ptt),
            ...(seconds !== undefined ? { seconds } : {}),
            ...(content.waveform ? { waveform: content.waveform } : {}),
            fileLength: media.fileLength,
            fileSha256: media.fileSha256,
            fileEncSha256: media.fileEncSha256,
            mediaKey: media.mediaKey,
            ...(contextInfo ? { contextInfo } : {}),
          },
        },
      }
    }

    // 5. Mensagem de Figurinha (Sticker)
    if ('sticker' in content) {
      const media = await resolveOrUploadMedia(content.sticker, content.uploadedMedia, 'sticker')
      const contextInfo = buildContextInfo(undefined, options)

      return {
        stanzaType: 'media',
        mediaTypeAttr: 'sticker',
        protoMessage: {
          stickerMessage: {
            ...(media.url ? { url: media.url } : {}),
            ...(media.directPath ? { directPath: media.directPath } : {}),
            ...(media.mediaKeyTimestamp !== undefined
              ? { mediaKeyTimestamp: media.mediaKeyTimestamp }
              : {}),
            mimetype: content.mimetype || media.preUploaded?.mimetype || 'image/webp',
            width: content.width ?? media.preUploaded?.width ?? 512,
            height: content.height ?? media.preUploaded?.height ?? 512,
            ...(content.isAnimated !== undefined ? { isAnimated: content.isAnimated } : {}),
            fileLength: media.fileLength,
            fileSha256: media.fileSha256,
            fileEncSha256: media.fileEncSha256,
            mediaKey: media.mediaKey,
            ...(contextInfo ? { contextInfo } : {}),
          },
        },
      }
    }

    // 5b. Mensagem de Figurinha com Áudio (Sound Sticker — Protobuf field 134 + StickerMessage.26)
    if ('audioSticker' in content) {
      const payload = content.audioSticker
      const [rawStickerBuffer, audioBuffer] = await Promise.all([
        this.resolveMediaBuffer(payload.sticker),
        this.resolveMediaBuffer(payload.audio),
      ])

      const width = payload.width ?? 512
      const height = payload.height ?? 512
      const emojiList = Array.isArray(payload.emojis)
        ? payload.emojis.filter((e) => e.length > 0)
        : typeof payload.emojis === 'string' && payload.emojis.length > 0
          ? [payload.emojis]
          : ['🔊']
      const emojisString = emojiList.join('')

      const encryptedAudio = MediaCrypto.encryptMedia(audioBuffer, 'audio')
      const soundSha256Base64 = Buffer.from(encryptedAudio.fileSha256).toString('base64')

      let stickerBuffer = rawStickerBuffer
      if (payload.injectExif !== false) {
        const exifMeta: StickerExifMetadata = {
          ...(payload.packId ? { 'sticker-pack-id': payload.packId } : {}),
          ...(payload.packName ? { 'sticker-pack-name': payload.packName } : {}),
          ...(payload.packPublisher ? { 'sticker-pack-publisher': payload.packPublisher } : {}),
          emojis: emojiList,
          'sound-sha256': soundSha256Base64,
        }
        stickerBuffer = injectStickerExif(rawStickerBuffer, exifMeta, { width, height })
      }

      const encryptedSticker = MediaCrypto.encryptMedia(stickerBuffer, 'sticker')
      const [uploadedSticker, uploadedAudio] = await Promise.all([
        uploadIfAvailable(encryptedSticker, 'sticker', options.uploadMedia),
        uploadIfAvailable(encryptedAudio, 'audio', options.uploadMedia),
      ])
      const contextInfo = buildContextInfo(undefined, options)

      return {
        stanzaType: 'media',
        mediaTypeAttr: 'sticker',
        protoMessage: {
          audioStickerMessage: {
            message: {
              stickerMessage: {
                ...(uploadedSticker?.url ? { url: uploadedSticker.url } : {}),
                ...(uploadedSticker?.directPath ? { directPath: uploadedSticker.directPath } : {}),
                ...(uploadedSticker?.mediaKeyTimestamp
                  ? { mediaKeyTimestamp: uploadedSticker.mediaKeyTimestamp }
                  : {}),
                mimetype: payload.mimetype || 'image/webp',
                width,
                height,
                isAnimated: payload.isAnimated ?? true,
                fileLength: stickerBuffer.length,
                fileSha256: encryptedSticker.fileSha256,
                fileEncSha256: encryptedSticker.fileEncSha256,
                mediaKey: encryptedSticker.mediaKey,
                emojis: emojisString,
                audioMessage: {
                  ...(uploadedAudio?.url ? { url: uploadedAudio.url } : {}),
                  ...(uploadedAudio?.directPath ? { directPath: uploadedAudio.directPath } : {}),
                  ...(uploadedAudio?.mediaKeyTimestamp
                    ? { mediaKeyTimestamp: uploadedAudio.mediaKeyTimestamp }
                    : {}),
                  mimetype: payload.audioMimetype || 'audio/ogg; codecs=opus',
                  ptt: false,
                  ...(payload.seconds !== undefined ? { seconds: payload.seconds } : {}),
                  ...(payload.waveform ? { waveform: payload.waveform } : {}),
                  fileLength: audioBuffer.length,
                  fileSha256: encryptedAudio.fileSha256,
                  fileEncSha256: encryptedAudio.fileEncSha256,
                  mediaKey: encryptedAudio.mediaKey,
                },
                ...(contextInfo ? { contextInfo } : {}),
              },
            },
          },
        },
      }
    }

    // 6. Mensagem de Documento
    if ('document' in content) {
      const media = await resolveOrUploadMedia(content.document, content.uploadedMedia, 'document')
      const contextInfo = buildContextInfo(undefined, options)
      const jpegThumbnail = normalizeThumbnail(content.jpegThumbnail)

      return {
        stanzaType: 'media',
        mediaTypeAttr: 'document',
        protoMessage: {
          documentMessage: {
            ...(media.url ? { url: media.url } : {}),
            ...(media.directPath ? { directPath: media.directPath } : {}),
            ...(media.mediaKeyTimestamp !== undefined
              ? { mediaKeyTimestamp: media.mediaKeyTimestamp }
              : {}),
            mimetype: content.mimetype || media.preUploaded?.mimetype || 'application/octet-stream',
            fileName: content.fileName || 'file',
            title: content.fileName || 'file',
            ...(content.caption !== undefined ? { caption: content.caption } : {}),
            ...(content.pageCount !== undefined ? { pageCount: content.pageCount } : {}),
            fileLength: media.fileLength,
            fileSha256: media.fileSha256,
            fileEncSha256: media.fileEncSha256,
            mediaKey: media.mediaKey,
            ...(jpegThumbnail ? { jpegThumbnail } : {}),
            ...(contextInfo ? { contextInfo } : {}),
          },
        },
      }
    }

    // 7. Localização
    if ('location' in content) {
      const contextInfo = buildContextInfo(undefined, options)
      return {
        stanzaType: 'text',
        protoMessage: {
          locationMessage: {
            degreesLatitude: content.location.degreesLatitude,
            degreesLongitude: content.location.degreesLongitude,
            ...(content.location.name ? { name: content.location.name } : {}),
            ...(content.location.address ? { address: content.location.address } : {}),
            ...(content.location.url ? { url: content.location.url } : {}),
            ...(contextInfo ? { contextInfo } : {}),
          },
        },
      }
    }

    // 8. Contato único
    if ('contact' in content) {
      const contextInfo = buildContextInfo(undefined, options)
      return {
        stanzaType: 'text',
        protoMessage: {
          contactMessage: {
            displayName: content.contact.displayName,
            vcard: content.contact.vcard,
            ...(contextInfo ? { contextInfo } : {}),
          },
        },
      }
    }

    // 9. Múltiplos contatos
    if ('contacts' in content) {
      const contextInfo = buildContextInfo(undefined, options)
      return {
        stanzaType: 'text',
        protoMessage: {
          contactsArrayMessage: {
            displayName: content.contacts.displayName,
            contacts: content.contacts.contacts.map((c) => ({
              displayName: c.displayName,
              vcard: c.vcard,
            })),
            ...(contextInfo ? { contextInfo } : {}),
          },
        },
      }
    }

    // 10. Reação
    if ('react' in content) {
      return {
        stanzaType: 'reaction',
        protoMessage: {
          reactionMessage: {
            text: content.react.text,
            key: {
              remoteJid: content.react.key.remoteJid,
              id: content.react.key.id,
              ...(content.react.key.fromMe !== undefined
                ? { fromMe: content.react.key.fromMe }
                : {}),
              ...(content.react.key.participant
                ? { participant: content.react.key.participant }
                : {}),
            },
            senderTimestampMs: Date.now(),
          },
        },
      }
    }

    throw new Error('Unsupported message content type')
  }

  /**
   * Converte qualquer conteúdo de mensagem suportado em uma stanza `<message>` WABinary estruturada.
   * Mantido para uso direto de baixo nível e retrocompatibilidade; para envio com Signal E2EE + upload CDN,
   * utilize `sock.sendMessage()` ou `MessageBuilder.buildProtoMessage()`.
   */
  static async buildMessageNode(
    jid: string,
    content: AnyMessageContent,
    options: MessageOptions = {}
  ): Promise<{ node: BinaryNode; messageId: string }> {
    const messageId = options.messageId || this.generateMessageId()
    const timestamp = options.timestamp || Math.floor(Date.now() / 1000)

    const messageAttrs: Record<string, string | number | undefined> = {
      id: messageId,
      to: jid,
      type: 'text',
      t: timestamp,
    }

    let payloadContent: Uint8Array | BinaryNode[] = new Uint8Array(0)

    // 0. Mensagens de protocolo: Apagar para todos (REVOKE) e Editar mensagem (MESSAGE_EDIT)
    if ('delete' in content) {
      payloadContent = [
        BinaryProtocol.createNode('protocol', {
          type: 'revoke',
          targetId: content.delete.id,
          targetJid: content.delete.remoteJid,
        }),
      ]
    } else if ('edit' in content) {
      payloadContent = [
        BinaryProtocol.createNode('protocol', {
          type: 'edit',
          targetId: content.edit.id,
          targetJid: content.edit.remoteJid,
          text: content.text,
        }),
      ]
    }

    // 1. Mensagem de Texto (com suporte opcional a linkPreview)
    else if ('text' in content) {
      if (hasLinkPreviewData(content.linkPreview)) {
        const lp = content.linkPreview
        payloadContent = [
          BinaryProtocol.createNode('extended_text', {
            text: content.text,
            title: lp.title,
            description: lp.description,
            matchedText: lp.matchedText ?? lp['matched-text'] ?? lp.url,
            canonicalUrl: lp.canonicalUrl ?? lp['canonical-url'] ?? lp.url,
          }),
        ]
      } else {
        payloadContent = new TextEncoder().encode(content.text)
      }
    }

    // 2. Mensagem de Imagem
    else if ('image' in content) {
      messageAttrs.type = 'media'
      messageAttrs.mediatype = 'image'
      const buffer = await this.resolveMediaBuffer(content.image)
      const encrypted = MediaCrypto.encryptMedia(buffer, 'image')

      payloadContent = [
        BinaryProtocol.createNode('image', {
          mimetype: content.mimetype || 'image/jpeg',
          caption: content.caption,
          fileLength: buffer.length,
          fileSha256: Buffer.from(encrypted.fileSha256).toString('base64'),
          fileEncSha256: Buffer.from(encrypted.fileEncSha256).toString('base64'),
          mediaKey: Buffer.from(encrypted.mediaKey).toString('base64'),
        }),
      ]
    }

    // 3. Mensagem de Vídeo
    else if ('video' in content) {
      messageAttrs.type = 'media'
      messageAttrs.mediatype = 'video'
      const buffer = await this.resolveMediaBuffer(content.video)
      const encrypted = MediaCrypto.encryptMedia(buffer, 'video')

      payloadContent = [
        BinaryProtocol.createNode('video', {
          mimetype: content.mimetype || 'video/mp4',
          caption: content.caption,
          seconds: content.seconds,
          gifPlayback: content.gifPlayback ? 'true' : undefined,
          ptv: content.ptv ? 'true' : undefined,
          fileLength: buffer.length,
          fileSha256: Buffer.from(encrypted.fileSha256).toString('base64'),
          fileEncSha256: Buffer.from(encrypted.fileEncSha256).toString('base64'),
          mediaKey: Buffer.from(encrypted.mediaKey).toString('base64'),
        }),
      ]
    }

    // 4. Mensagem de Áudio
    else if ('audio' in content) {
      messageAttrs.type = 'media'
      messageAttrs.mediatype = 'audio'
      const buffer = await this.resolveMediaBuffer(content.audio)
      const encrypted = MediaCrypto.encryptMedia(buffer, 'audio')

      payloadContent = [
        BinaryProtocol.createNode('audio', {
          mimetype: content.mimetype || (content.ptt ? 'audio/ogg; codecs=opus' : 'audio/mp4'),
          ptt: content.ptt ? 'true' : 'false',
          seconds: content.seconds,
          fileLength: buffer.length,
          fileSha256: Buffer.from(encrypted.fileSha256).toString('base64'),
          fileEncSha256: Buffer.from(encrypted.fileEncSha256).toString('base64'),
          mediaKey: Buffer.from(encrypted.mediaKey).toString('base64'),
        }),
      ]
    }

    // 5. Mensagem de Figurinha (Sticker)
    else if ('sticker' in content) {
      messageAttrs.type = 'media'
      messageAttrs.mediatype = 'sticker'
      const buffer = await this.resolveMediaBuffer(content.sticker)
      const encrypted = MediaCrypto.encryptMedia(buffer, 'sticker')

      payloadContent = [
        BinaryProtocol.createNode('sticker', {
          mimetype: content.mimetype || 'image/webp',
          width: content.width ?? 512,
          height: content.height ?? 512,
          isAnimated: content.isAnimated ? 'true' : undefined,
          fileLength: buffer.length,
          fileSha256: Buffer.from(encrypted.fileSha256).toString('base64'),
          fileEncSha256: Buffer.from(encrypted.fileEncSha256).toString('base64'),
          mediaKey: Buffer.from(encrypted.mediaKey).toString('base64'),
        }),
      ]
    }

    // 5b. Mensagem de Figurinha com Áudio (Sound Sticker)
    else if ('audioSticker' in content) {
      messageAttrs.type = 'media'
      messageAttrs.mediatype = 'sticker'
      const payload = content.audioSticker
      const [rawStickerBuffer, audioBuffer] = await Promise.all([
        this.resolveMediaBuffer(payload.sticker),
        this.resolveMediaBuffer(payload.audio),
      ])
      const encryptedAudio = MediaCrypto.encryptMedia(audioBuffer, 'audio')
      const stickerBuffer =
        payload.injectExif !== false
          ? injectStickerExif(
              rawStickerBuffer,
              {
                ...(payload.packId ? { 'sticker-pack-id': payload.packId } : {}),
                ...(payload.packName ? { 'sticker-pack-name': payload.packName } : {}),
                ...(payload.packPublisher ? { 'sticker-pack-publisher': payload.packPublisher } : {}),
                emojis: Array.isArray(payload.emojis)
                  ? payload.emojis
                  : payload.emojis
                    ? [payload.emojis]
                    : ['🔊'],
                'sound-sha256': Buffer.from(encryptedAudio.fileSha256).toString('base64'),
              },
              { width: payload.width ?? 512, height: payload.height ?? 512 }
            )
          : rawStickerBuffer
      const encryptedSticker = MediaCrypto.encryptMedia(stickerBuffer, 'sticker')

      payloadContent = [
        BinaryProtocol.createNode(
          'audio_sticker',
          {
            mimetype: payload.mimetype || 'image/webp',
            width: payload.width ?? 512,
            height: payload.height ?? 512,
            isAnimated: (payload.isAnimated ?? true) ? 'true' : 'false',
            fileLength: stickerBuffer.length,
            fileSha256: Buffer.from(encryptedSticker.fileSha256).toString('base64'),
            fileEncSha256: Buffer.from(encryptedSticker.fileEncSha256).toString('base64'),
            mediaKey: Buffer.from(encryptedSticker.mediaKey).toString('base64'),
          },
          [
            BinaryProtocol.createNode('audio', {
              mimetype: payload.audioMimetype || 'audio/ogg; codecs=opus',
              seconds: payload.seconds,
              fileLength: audioBuffer.length,
              fileSha256: Buffer.from(encryptedAudio.fileSha256).toString('base64'),
              fileEncSha256: Buffer.from(encryptedAudio.fileEncSha256).toString('base64'),
              mediaKey: Buffer.from(encryptedAudio.mediaKey).toString('base64'),
            }),
          ]
        ),
      ]
    }

    // 6. Mensagem de Documento
    else if ('document' in content) {
      messageAttrs.type = 'media'
      messageAttrs.mediatype = 'document'
      const buffer = await this.resolveMediaBuffer(content.document)
      const encrypted = MediaCrypto.encryptMedia(buffer, 'document')

      payloadContent = [
        BinaryProtocol.createNode('document', {
          mimetype: content.mimetype,
          fileName: content.fileName || 'file',
          caption: content.caption,
          fileLength: buffer.length,
          fileSha256: Buffer.from(encrypted.fileSha256).toString('base64'),
          fileEncSha256: Buffer.from(encrypted.fileEncSha256).toString('base64'),
          mediaKey: Buffer.from(encrypted.mediaKey).toString('base64'),
        }),
      ]
    }

    // 7. Mensagem de Localização
    else if ('location' in content) {
      messageAttrs.type = 'location'
      payloadContent = [
        BinaryProtocol.createNode('location', {
          degreesLatitude: content.location.degreesLatitude,
          degreesLongitude: content.location.degreesLongitude,
          name: content.location.name,
          address: content.location.address,
          url: content.location.url,
        }),
      ]
    }

    // 8. Mensagem de Contato
    else if ('contact' in content) {
      messageAttrs.type = 'contact'
      payloadContent = [
        BinaryProtocol.createNode('contact', {
          displayName: content.contact.displayName,
          vcard: content.contact.vcard,
        }),
      ]
    }

    // 9. Mensagem de Múltiplos Contatos
    else if ('contacts' in content) {
      messageAttrs.type = 'contacts'
      const contactNodes = content.contacts.contacts.map((c) =>
        BinaryProtocol.createNode('contact', {
          displayName: c.displayName,
          vcard: c.vcard,
        })
      )
      payloadContent = [
        BinaryProtocol.createNode(
          'contacts',
          { displayName: content.contacts.displayName },
          contactNodes
        ),
      ]
    }

    // 10. Reação
    else if ('react' in content) {
      messageAttrs.type = 'reaction'
      payloadContent = [
        BinaryProtocol.createNode('reaction', {
          text: content.react.text,
          targetId: content.react.key.id,
          targetJid: content.react.key.remoteJid,
        }),
      ]
    }

    const node = BinaryProtocol.createNode('message', messageAttrs, payloadContent)

    return {
      node,
      messageId,
    }
  }

  /**
   * Resolve diferentes fontes de mídia (Buffer, Uint8Array, URL ou ReadableStream) para `Uint8Array`.
   *
   * @internal
   */
  private static async resolveMediaBuffer(source: unknown): Promise<Uint8Array> {
    if (source instanceof Uint8Array) {
      return source
    }
    if (Buffer.isBuffer(source)) {
      return new Uint8Array(source)
    }
    if (typeof source === 'object' && source !== null) {
      if ('url' in source && typeof (source as { url?: unknown }).url === 'string') {
        const { response: res } = await safeFetch((source as { url: string }).url, {
          allowedProtocols: ['http:', 'https:'],
          timeoutMs: 30000,
          maxRedirects: 5,
        })
        if (!res.ok) {
          throw new Error(`Failed to fetch media URL: HTTP ${res.status}`)
        }
        return readResponseBytesLimited(res, 128 * 1024 * 1024, { throwOnExceed: true })
      }
      if ('stream' in source && (source as { stream?: unknown }).stream) {
        const stream = (source as { stream: NodeJS.ReadableStream }).stream
        const chunks: Buffer[] = []
        for await (const chunk of stream) {
          chunks.push(
            Buffer.isBuffer(chunk)
              ? chunk
              : typeof chunk === 'string'
                ? Buffer.from(chunk)
                : Buffer.from(chunk as Uint8Array)
          )
        }
        return new Uint8Array(Buffer.concat(chunks))
      }
    }
    throw new Error('Unsupported media source format')
  }
}
