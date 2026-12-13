import type { RemotePreKeyBundle } from '../signal/index.js'
import type { MediaType, EncryptedMediaResult, MediaUploadResult } from './media.js'
import type { WAMessageContent, WAMessageKey } from './proto.js'

/**
 * Tipos e interfaces de conteúdo de mensagens para o CDWA.
 */

/**
 * Metadados de prévia de link (OpenGraph / Link Preview) enviados em mensagens de texto.
 * Aceita tanto chaves camelCase (`matchedText`, `canonicalUrl`) quanto o formato Baileys (`matched-text`, `canonical-url`).
 */
export interface LinkPreviewInput {
  /** URL original do link */
  url?: string
  /** Texto/URL correspondente no corpo da mensagem (formato Baileys) */
  'matched-text'?: string
  /** Texto/URL correspondente no corpo da mensagem */
  matchedText?: string
  /** URL canônica resolvida (formato Baileys) */
  'canonical-url'?: string
  /** URL canônica resolvida */
  canonicalUrl?: string
  /** Título exibido no card de preview */
  title?: string
  /** Descrição exibida no card de preview */
  description?: string
  /** Miniatura JPEG (Buffer, Uint8Array ou string base64) */
  jpegThumbnail?: Uint8Array | Buffer | string
  /** URL original da miniatura (opcional) */
  originalThumbnailUrl?: string
}

/**
 * Mensagem de texto simples com suporte opcional a menções (@usuário) e prévia de link (`linkPreview`).
 */
export interface TextMessageContent {
  /** Texto da mensagem */
  text: string
  /** Lista de JIDs mencionados no corpo da mensagem */
  mentions?: string[]
  /** Metadados de prévia de link (OpenGraph); informe `null` ou `false` para desativar explicitamente */
  linkPreview?: LinkPreviewInput | boolean | null
}

/**
 * Fonte de mídia via URL remota ou Stream.
 */
export interface MediaUploadSource {
  /** URL pública de onde a mídia será baixada */
  url?: string
  /** Stream legível contendo os dados binários */
  stream?: NodeJS.ReadableStream
}

/**
 * Metadados completos de mídia já criptografada e enviada à CDN da Meta (`mmg.whatsapp.net`),
 * permitindo reutilização direta em múltiplos envios sem baixar/re-criptografar/re-enviar.
 */
export interface PreUploadedMedia {
  /** URL completa retornada pela CDN da Meta */
  url: string
  /** Caminho relativo na CDN da Meta */
  directPath: string
  /** Chave simétrica de 32 bytes usada para criptografar a mídia */
  mediaKey: Uint8Array
  /** Hash SHA-256 do arquivo original (plaintext) */
  fileSha256: Uint8Array
  /** Hash SHA-256 do arquivo criptografado (ciphertext + mac) */
  fileEncSha256: Uint8Array
  /** Tamanho em bytes do arquivo original */
  fileLength: number
  /** Tipo MIME opcional */
  mimetype?: string
  /** Largura em pixels (opcional) */
  width?: number
  /** Altura em pixels (opcional) */
  height?: number
  /** Duração em segundos (opcional) */
  seconds?: number
  /** Timestamp da mediaKey retornado pela CDN (opcional) */
  mediaKeyTimestamp?: number
}

/**
 * Tipos de entrada aceitos para payloads de mídia.
 */
export type MediaData = Uint8Array | Buffer | MediaUploadSource | PreUploadedMedia

/**
 * Mensagem de imagem com legenda opcional.
 */
export interface ImageMessageContent {
  /** Buffer, Uint8Array, URL ou Stream da imagem */
  image: MediaData
  /** Legenda da imagem */
  caption?: string
  /** Tipo MIME da imagem (padrão: `image/jpeg`) */
  mimetype?: string
  /** Largura da imagem em pixels (opcional) */
  width?: number
  /** Altura da imagem em pixels (opcional) */
  height?: number
  /** Miniatura JPEG em bytes (opcional) */
  jpegThumbnail?: Uint8Array | Buffer
  /** Enviar como visualização única */
  viewOnce?: boolean
  /** JIDs mencionados na legenda */
  mentions?: string[]
  /** Metadados de mídia já enviada à CDN da Meta para reutilização sem novo upload */
  uploadedMedia?: PreUploadedMedia
}

/**
 * Mensagem de vídeo com legenda e opções de reprodução como GIF ou nota de vídeo circular (PTV).
 */
export interface VideoMessageContent {
  /** Buffer, Uint8Array, URL ou Stream do vídeo */
  video: MediaData
  /** Legenda do vídeo */
  caption?: string
  /** Tipo MIME do vídeo (padrão: `video/mp4`) */
  mimetype?: string
  /** Duração do vídeo em segundos (opcional) */
  seconds?: number
  /** Reproduzir automaticamente em loop como GIF */
  gifPlayback?: boolean
  /** Nota de vídeo circular (Push to Video - PTV) */
  ptv?: boolean
  /** Largura do vídeo em pixels (opcional) */
  width?: number
  /** Altura do vídeo em pixels (opcional) */
  height?: number
  /** Miniatura JPEG em bytes (opcional) */
  jpegThumbnail?: Uint8Array | Buffer
  /** Enviar como visualização única */
  viewOnce?: boolean
  /** JIDs mencionados na legenda */
  mentions?: string[]
  /** Metadados de mídia já enviada à CDN da Meta para reutilização sem novo upload */
  uploadedMedia?: PreUploadedMedia
}

/**
 * Mensagem de áudio ou nota de voz (PTT).
 */
export interface AudioMessageContent {
  /** Buffer, Uint8Array, URL ou Stream do áudio */
  audio: MediaData
  /** Tipo MIME do áudio (ex: `audio/ogg; codecs=opus` para notas de voz ou `audio/mp4`) */
  mimetype?: string
  /** `true` para exibir como nota de voz gravada pelo usuário (PTT com microfone azul) */
  ptt?: boolean
  /** Duração do áudio em segundos (exibida no player de nota de voz PTT) */
  seconds?: number
  /** Forma de onda (waveform) opcional em bytes para notas de voz PTT */
  waveform?: Uint8Array
  /** Metadados de mídia já enviada à CDN da Meta para reutilização sem novo upload */
  uploadedMedia?: PreUploadedMedia
}

/**
 * Mensagem de figurinha (Sticker em formato WebP).
 */
export interface StickerMessageContent {
  /** Buffer, Uint8Array, URL ou Stream da figurinha */
  sticker: MediaData
  /** Tipo MIME da figurinha (padrão: `image/webp`) */
  mimetype?: string
  /** Largura da figurinha em pixels (padrão: 512) */
  width?: number
  /** Altura da figurinha em pixels (padrão: 512) */
  height?: number
  /** Indica se a figurinha é animada */
  isAnimated?: boolean
  /** Metadados de mídia já enviada à CDN da Meta para reutilização sem novo upload */
  uploadedMedia?: PreUploadedMedia
}

/**
 * Payload de uma figurinha com áudio (Sound Sticker / `audioStickerMessage`).
 * Combina um arquivo WebP (512x512, preferencialmente animado) com uma faixa de áudio Ogg/Opus.
 */
export interface AudioStickerPayload {
  /** Buffer, Uint8Array, URL ou Stream da figurinha WebP (512x512) */
  sticker: MediaData
  /** Buffer, Uint8Array, URL ou Stream do áudio acompanhante (Ogg/Opus mono 48 kHz, até ~10s) */
  audio: MediaData
  /** Tipo MIME da figurinha (padrão: `image/webp`) */
  mimetype?: string
  /** Tipo MIME do áudio (padrão: `audio/ogg; codecs=opus`) */
  audioMimetype?: string
  /** Largura da figurinha em pixels (padrão: 512) */
  width?: number
  /** Altura da figurinha em pixels (padrão: 512) */
  height?: number
  /** Indica se a figurinha é animada (padrão: `true`, exigido pelo WhatsApp para figurinhas com som) */
  isAnimated?: boolean
  /** Duração do áudio em segundos (opcional, recomendado entre 1 e 10) */
  seconds?: number
  /** Emojis associados à figurinha (padrão: `'🔊'`) */
  emojis?: string | string[]
  /** Forma de onda (waveform) opcional em bytes para o áudio */
  waveform?: Uint8Array
  /** ID do pacote de figurinhas injetado no EXIF do WebP (opcional) */
  packId?: string
  /** Nome do pacote de figurinhas injetado no EXIF do WebP (opcional) */
  packName?: string
  /** Autor/publicador do pacote injetado no EXIF do WebP (opcional) */
  packPublisher?: string
  /**
   * Injeta automaticamente o chunk EXIF do WhatsApp (`sound-sha256` + metadados)
   * em buffers RIFF WebP antes do upload (padrão: `true`).
   */
  injectExif?: boolean
}

/**
 * Mensagem de figurinha com áudio (Sound Sticker do WhatsApp, campo Protobuf 134).
 */
export interface AudioStickerMessageContent {
  audioSticker: AudioStickerPayload
}

/**
 * Mensagem de documento/arquivo genérico (PDF, ZIP, DOCX, etc).
 */
export interface DocumentMessageContent {
  /** Buffer, Uint8Array, URL ou Stream do arquivo */
  document: MediaData
  /** Tipo MIME do documento (obrigatório, ex: `application/pdf`) */
  mimetype: string
  /** Nome do arquivo com extensão (ex: `relatorio.pdf`) */
  fileName?: string
  /** Legenda descritiva do arquivo */
  caption?: string
  /** Número de páginas (opcional, ex.: PDFs) */
  pageCount?: number
  /** Miniatura JPEG em bytes (opcional) */
  jpegThumbnail?: Uint8Array | Buffer
  /** Metadados de mídia já enviada à CDN da Meta para reutilização sem novo upload */
  uploadedMedia?: PreUploadedMedia
}

/**
 * Mensagem contendo localização geográfica.
 */
export interface LocationMessageContent {
  location: {
    /** Latitude em graus */
    degreesLatitude: number
    /** Longitude em graus */
    degreesLongitude: number
    /** Nome do local (ex: "Aeroporto Internacional") */
    name?: string
    /** Endereço por extenso */
    address?: string
    /** URL de navegação ou mapa */
    url?: string
  }
}

/**
 * Cartão de contato individual no formato vCard.
 */
export interface ContactItem {
  /** Nome de exibição do contato */
  displayName: string
  /** Conteúdo do vCard versão 3.0 */
  vcard: string
}

/**
 * Mensagem enviando um cartão de contato único.
 */
export interface ContactMessageContent {
  contact: ContactItem
}

/**
 * Mensagem enviando múltiplos cartões de contato agrupados.
 */
export interface ContactsArrayMessageContent {
  contacts: {
    /** Nome descritivo da lista de contatos */
    displayName: string
    /** Lista de contatos */
    contacts: ContactItem[]
  }
}

/**
 * Reação com emoji a uma mensagem pré-existente.
 */
export interface ReactionMessageContent {
  react: {
    /** Emoji da reação (ex: "👍", "❤️") ou string vazia `""` para remover a reação */
    text: string
    /** Identificadores da mensagem alvo da reação */
    key: {
      remoteJid: string
      id: string
      fromMe?: boolean
      participant?: string
    }
  }
}

/**
 * Chave de identificação de uma mensagem alvo (compatível com `WAMessageKey`).
 */
export type MessageKeyInput = Partial<WAMessageKey> & Pick<WAMessageKey, 'remoteJid' | 'id'>

/**
 * Apagar uma mensagem para todos (`ProtocolMessage` com `type: ProtocolMessageType.REVOKE`).
 */
export interface DeleteMessageContent {
  /** Chave da mensagem a ser apagada para todos */
  delete: MessageKeyInput
}

/**
 * Editar o texto de uma mensagem enviada anteriormente (`ProtocolMessage` com `type: ProtocolMessageType.MESSAGE_EDIT`).
 */
export interface EditMessageContent {
  /** Chave da mensagem original a ser editada */
  edit: MessageKeyInput
  /** Novo conteúdo textual da mensagem */
  text: string
  /** Lista opcional de JIDs mencionados no texto editado */
  mentions?: string[]
  /** Metadados opcionais de prévia de link no texto editado */
  linkPreview?: LinkPreviewInput | boolean | null
}

/**
 * União de todos os tipos válidos de conteúdo aceitos pelo método `sendMessage`.
 */
export type AnyMessageContent =
  | TextMessageContent
  | ImageMessageContent
  | VideoMessageContent
  | AudioMessageContent
  | StickerMessageContent
  | AudioStickerMessageContent
  | DocumentMessageContent
  | LocationMessageContent
  | ContactMessageContent
  | ContactsArrayMessageContent
  | ReactionMessageContent
  | DeleteMessageContent
  | EditMessageContent

/**
 * Callback responsável por fazer upload de mídia criptografada para os servidores CDN da Meta.
 */
export type MediaUploadFn = (
  encrypted: EncryptedMediaResult,
  mediaType: MediaType
) => Promise<MediaUploadResult>

/**
 * Opções complementares de envio de mensagens.
 */
export interface MessageOptions {
  /** Citação de mensagem anterior (mensagem respondida/quoted) */
  quoted?: {
    key: {
      remoteJid: string
      id: string
      fromMe?: boolean
      participant?: string
    }
    message?: WAMessageContent | Record<string, unknown>
  }
  /** Indica se a mensagem é encaminhada */
  isForwarded?: boolean
  /** Contagem de encaminhamentos da mensagem */
  forwardingScore?: number
  /** Timestamp Unix personalizado (em segundos) para a mensagem */
  timestamp?: number
  /** Identificador personalizado para a mensagem (opcional) */
  messageId?: string
  /** Bundle público X3DH opcional do destinatário para iniciar uma nova sessão 1:1 sem consulta IQ adicional */
  remoteBundle?: RemotePreKeyBundle
  /** Função customizada de upload para CDN da Meta (por padrão utiliza `sock.waUploadToServer`) */
  uploadMedia?: MediaUploadFn
  /** Gera automaticamente a prévia de link (`linkPreview`) para URLs em mensagens de texto quando `linkPreview` não for informado explicitamente */
  autoLinkPreview?: boolean
}

/**
 * Resultado padronizado retornado por `sock.sendMessage(...)`.
 * Combina a chave `key` + `messageTimestamp` (compatível com Baileys) com `messageId` (retrocompatível com CDWA).
 */
export interface SendMessageResult {
  /** Identificador único da mensagem gerada */
  messageId: string
  /** Chave estruturada da mensagem enviada (`{ id, remoteJid, fromMe: true }`) */
  key: WAMessageKey
  /** Timestamp Unix (em segundos) do envio da mensagem */
  messageTimestamp: number
  /** Conteúdo Protobuf `WAProto.Message` efetivamente cifrado e enviado (incluindo `url` e `directPath` de mídia) */
  message: WAMessageContent
}
