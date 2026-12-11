import { BinaryProtocol } from '../binary/index.js'
import { MediaCrypto, type MediaType, type MediaUploadResult } from './media.js'
import { injectStickerExif, type StickerExifMetadata } from './webpExif.js'
import type {
  AnyMessageContent,
  LinkPreviewInput,
  MediaUploadFn,
  MessageOptions,
} from './types.js'
import type { WAContextInfo, WAMessageContent } from './proto.js'
import type { BinaryNode } from '../types/index.js'

export interface BuiltProtoMessage {
  protoMessage: WAMessageContent
  stanzaType: 'text' | 'media' | 'reaction'
  mediaTypeAttr?: string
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
  quoted?: MessageOptions['quoted']
): WAContextInfo | undefined {
  const ctx: WAContextInfo = {}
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
  return Object.keys(ctx).length > 0 ? ctx : undefined
}

function hasLinkPreviewData(lp: LinkPreviewInput | null | undefined): lp is LinkPreviewInput {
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
   * Constrói o objeto Protobuf `WAMessageContent` correspondente ao conteúdo fornecido,
   * criptografando e fazendo upload de mídias na CDN da Meta via `options.uploadMedia` quando aplicável.
   */
  static async buildProtoMessage(
    content: AnyMessageContent,
    options: MessageOptions = {}
  ): Promise<BuiltProtoMessage> {
    const uploadIfAvailable = async (
      encrypted: ReturnType<typeof MediaCrypto.encryptMedia>,
      mediaType: MediaType,
      uploadFn?: MediaUploadFn
    ): Promise<MediaUploadResult | undefined> => {
      if (!uploadFn) return undefined
      return uploadFn(encrypted, mediaType)
    }

    // 1. Mensagem de Texto (simples ou ExtendedTextMessage com linkPreview / mentions / quoted)
    if ('text' in content) {
      const contextInfo = buildContextInfo(content.mentions, options.quoted)
      const lp = content.linkPreview

      if (hasLinkPreviewData(lp) || contextInfo) {
        const matchedText = lp?.matchedText ?? lp?.['matched-text'] ?? lp?.url
        const canonicalUrl = lp?.canonicalUrl ?? lp?.['canonical-url'] ?? matchedText
        const jpegThumbnail = normalizeThumbnail(lp?.jpegThumbnail)

        return {
          stanzaType: 'text',
          protoMessage: {
            extendedTextMessage: {
              text: content.text,
              ...(matchedText ? { matchedText } : {}),
              ...(canonicalUrl ? { canonicalUrl } : {}),
              ...(lp?.title ? { title: lp.title } : {}),
              ...(lp?.description ? { description: lp.description } : {}),
              ...(jpegThumbnail ? { jpegThumbnail } : {}),
              ...(contextInfo ? { contextInfo } : {}),
            },
          },
        }
      }

      return {
        stanzaType: 'text',
        protoMessage: {
          conversation: content.text,
        },
      }
    }

    // 2. Mensagem de Imagem
    if ('image' in content) {
      const buffer = await this.resolveMediaBuffer(content.image)
      const encrypted = MediaCrypto.encryptMedia(buffer, 'image')
      const uploaded = await uploadIfAvailable(encrypted, 'image', options.uploadMedia)
      const contextInfo = buildContextInfo(content.mentions, options.quoted)
      const jpegThumbnail = normalizeThumbnail(content.jpegThumbnail)

      return {
        stanzaType: 'media',
        mediaTypeAttr: 'image',
        protoMessage: {
          imageMessage: {
            ...(uploaded?.url ? { url: uploaded.url } : {}),
            ...(uploaded?.directPath ? { directPath: uploaded.directPath } : {}),
            ...(uploaded?.mediaKeyTimestamp ? { mediaKeyTimestamp: uploaded.mediaKeyTimestamp } : {}),
            mimetype: content.mimetype || 'image/jpeg',
            ...(content.caption !== undefined ? { caption: content.caption } : {}),
            fileLength: buffer.length,
            fileSha256: encrypted.fileSha256,
            fileEncSha256: encrypted.fileEncSha256,
            mediaKey: encrypted.mediaKey,
            ...(content.width !== undefined ? { width: content.width } : {}),
            ...(content.height !== undefined ? { height: content.height } : {}),
            ...(jpegThumbnail ? { jpegThumbnail } : {}),
            ...(content.viewOnce ? { viewOnce: true } : {}),
            ...(contextInfo ? { contextInfo } : {}),
          },
        },
      }
    }

    // 3. Mensagem de Vídeo / GIF / PTV
    if ('video' in content) {
      const buffer = await this.resolveMediaBuffer(content.video)
      const encrypted = MediaCrypto.encryptMedia(buffer, 'video')
      const uploaded = await uploadIfAvailable(encrypted, 'video', options.uploadMedia)
      const contextInfo = buildContextInfo(content.mentions, options.quoted)
      const jpegThumbnail = normalizeThumbnail(content.jpegThumbnail)

      const videoPayload = {
        ...(uploaded?.url ? { url: uploaded.url } : {}),
        ...(uploaded?.directPath ? { directPath: uploaded.directPath } : {}),
        ...(uploaded?.mediaKeyTimestamp ? { mediaKeyTimestamp: uploaded.mediaKeyTimestamp } : {}),
        mimetype: content.mimetype || 'video/mp4',
        ...(content.caption !== undefined ? { caption: content.caption } : {}),
        ...(content.seconds !== undefined ? { seconds: content.seconds } : {}),
        ...(content.gifPlayback ? { gifPlayback: true } : {}),
        fileLength: buffer.length,
        fileSha256: encrypted.fileSha256,
        fileEncSha256: encrypted.fileEncSha256,
        mediaKey: encrypted.mediaKey,
        ...(content.width !== undefined ? { width: content.width } : {}),
        ...(content.height !== undefined ? { height: content.height } : {}),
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
      const buffer = await this.resolveMediaBuffer(content.audio)
      const encrypted = MediaCrypto.encryptMedia(buffer, 'audio')
      const uploaded = await uploadIfAvailable(encrypted, 'audio', options.uploadMedia)
      const contextInfo = buildContextInfo(undefined, options.quoted)

      return {
        stanzaType: 'media',
        mediaTypeAttr: content.ptt ? 'ptt' : 'audio',
        protoMessage: {
          audioMessage: {
            ...(uploaded?.url ? { url: uploaded.url } : {}),
            ...(uploaded?.directPath ? { directPath: uploaded.directPath } : {}),
            ...(uploaded?.mediaKeyTimestamp ? { mediaKeyTimestamp: uploaded.mediaKeyTimestamp } : {}),
            mimetype: content.mimetype || (content.ptt ? 'audio/ogg; codecs=opus' : 'audio/mp4'),
            ptt: Boolean(content.ptt),
            ...(content.seconds !== undefined ? { seconds: content.seconds } : {}),
            ...(content.waveform ? { waveform: content.waveform } : {}),
            fileLength: buffer.length,
            fileSha256: encrypted.fileSha256,
            fileEncSha256: encrypted.fileEncSha256,
            mediaKey: encrypted.mediaKey,
            ...(contextInfo ? { contextInfo } : {}),
          },
        },
      }
    }

    // 5. Mensagem de Figurinha (Sticker)
    if ('sticker' in content) {
      const buffer = await this.resolveMediaBuffer(content.sticker)
      const encrypted = MediaCrypto.encryptMedia(buffer, 'sticker')
      const uploaded = await uploadIfAvailable(encrypted, 'sticker', options.uploadMedia)
      const contextInfo = buildContextInfo(undefined, options.quoted)

      return {
        stanzaType: 'media',
        mediaTypeAttr: 'sticker',
        protoMessage: {
          stickerMessage: {
            ...(uploaded?.url ? { url: uploaded.url } : {}),
            ...(uploaded?.directPath ? { directPath: uploaded.directPath } : {}),
            ...(uploaded?.mediaKeyTimestamp ? { mediaKeyTimestamp: uploaded.mediaKeyTimestamp } : {}),
            mimetype: content.mimetype || 'image/webp',
            width: content.width ?? 512,
            height: content.height ?? 512,
            ...(content.isAnimated !== undefined ? { isAnimated: content.isAnimated } : {}),
            fileLength: buffer.length,
            fileSha256: encrypted.fileSha256,
            fileEncSha256: encrypted.fileEncSha256,
            mediaKey: encrypted.mediaKey,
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
      const contextInfo = buildContextInfo(undefined, options.quoted)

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
      const buffer = await this.resolveMediaBuffer(content.document)
      const encrypted = MediaCrypto.encryptMedia(buffer, 'document')
      const uploaded = await uploadIfAvailable(encrypted, 'document', options.uploadMedia)
      const contextInfo = buildContextInfo(undefined, options.quoted)
      const jpegThumbnail = normalizeThumbnail(content.jpegThumbnail)

      return {
        stanzaType: 'media',
        mediaTypeAttr: 'document',
        protoMessage: {
          documentMessage: {
            ...(uploaded?.url ? { url: uploaded.url } : {}),
            ...(uploaded?.directPath ? { directPath: uploaded.directPath } : {}),
            ...(uploaded?.mediaKeyTimestamp ? { mediaKeyTimestamp: uploaded.mediaKeyTimestamp } : {}),
            mimetype: content.mimetype,
            fileName: content.fileName || 'file',
            title: content.fileName || 'file',
            ...(content.caption !== undefined ? { caption: content.caption } : {}),
            ...(content.pageCount !== undefined ? { pageCount: content.pageCount } : {}),
            fileLength: buffer.length,
            fileSha256: encrypted.fileSha256,
            fileEncSha256: encrypted.fileEncSha256,
            mediaKey: encrypted.mediaKey,
            ...(jpegThumbnail ? { jpegThumbnail } : {}),
            ...(contextInfo ? { contextInfo } : {}),
          },
        },
      }
    }

    // 7. Localização
    if ('location' in content) {
      const contextInfo = buildContextInfo(undefined, options.quoted)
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
      const contextInfo = buildContextInfo(undefined, options.quoted)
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
      const contextInfo = buildContextInfo(undefined, options.quoted)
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

    // 1. Mensagem de Texto (com suporte opcional a linkPreview)
    if ('text' in content) {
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
        const res = await fetch((source as { url: string }).url)
        if (!res.ok) {
          throw new Error(`Failed to fetch media URL: HTTP ${res.status}`)
        }
        const arrayBuf = await res.arrayBuffer()
        return new Uint8Array(arrayBuf)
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
