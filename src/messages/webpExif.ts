/**
 * Utilitários puros (sem dependências externas) para leitura e injeção de metadados
 * EXIF no padrão do WhatsApp (`tag 0x5741` / `"WA"`) em containers RIFF WebP.
 *
 * Utilizado tanto para pacotes de figurinhas comuns (`sticker-pack-id`, `sticker-pack-name`,
 * `sticker-pack-publisher`, `emojis`) quanto para figurinhas com áudio (`sound-sha256`).
 */

export interface StickerExifMetadata {
  'sticker-pack-id'?: string
  'sticker-pack-name'?: string
  'sticker-pack-publisher'?: string
  emojis?: string[]
  'sound-sha256'?: string
  [key: string]: unknown
}

interface RiffChunk {
  fourCC: string
  data: Uint8Array
}

const TIFF_HEADER_LE_PREFIX = new Uint8Array([
  0x49, 0x49, 0x2a, 0x00, // Little-endian TIFF ("II*\0")
  0x08, 0x00, 0x00, 0x00, // Offset para o primeiro IFD (8)
  0x01, 0x00, // 1 entrada no IFD
  0x41, 0x57, // Tag 0x5741 ("WA" em little-endian)
  0x07, 0x00, // Tipo: UNDEFINED (7)
  0x00, 0x00, 0x00, 0x00, // Comprimento do JSON (preenchido dinamicamente)
  0x16, 0x00, 0x00, 0x00, // Offset do valor (22 bytes)
])

const VP8X_FLAG_ANIMATION = 0x02
const VP8X_FLAG_EXIF = 0x08
const VP8X_FLAG_ALPHA = 0x10

function readFourCC(buf: Uint8Array, offset: number): string {
  return String.fromCharCode(buf[offset]!, buf[offset + 1]!, buf[offset + 2]!, buf[offset + 3]!)
}

function writeFourCC(buf: Uint8Array, offset: number, fourCC: string): void {
  buf[offset] = fourCC.charCodeAt(0)
  buf[offset + 1] = fourCC.charCodeAt(1)
  buf[offset + 2] = fourCC.charCodeAt(2)
  buf[offset + 3] = fourCC.charCodeAt(3)
}

function readUint32LE(buf: Uint8Array, offset: number): number {
  return (
    (buf[offset]! |
      (buf[offset + 1]! << 8) |
      (buf[offset + 2]! << 16) |
      (buf[offset + 3]! << 24)) >>>
    0
  )
}

function writeUint32LE(buf: Uint8Array, offset: number, value: number): void {
  buf[offset] = value & 0xff
  buf[offset + 1] = (value >>> 8) & 0xff
  buf[offset + 2] = (value >>> 16) & 0xff
  buf[offset + 3] = (value >>> 24) & 0xff
}

function writeUint24LE(buf: Uint8Array, offset: number, value: number): void {
  buf[offset] = value & 0xff
  buf[offset + 1] = (value >>> 8) & 0xff
  buf[offset + 2] = (value >>> 16) & 0xff
}

function isWebPRiff(buf: Uint8Array): boolean {
  if (buf.length < 12) return false
  return readFourCC(buf, 0) === 'RIFF' && readFourCC(buf, 8) === 'WEBP'
}

function parseWebPChunks(buf: Uint8Array): RiffChunk[] | null {
  if (!isWebPRiff(buf)) return null
  const chunks: RiffChunk[] = []
  let offset = 12
  while (offset + 8 <= buf.length) {
    const fourCC = readFourCC(buf, offset)
    const size = readUint32LE(buf, offset + 4)
    const dataStart = offset + 8
    const dataEnd = dataStart + size
    if (dataEnd > buf.length) {
      return null
    }
    chunks.push({
      fourCC,
      data: buf.subarray(dataStart, dataEnd),
    })
    // Chunks RIFF com tamanho ímpar possuem 1 byte de padding
    offset = dataEnd + (size % 2)
  }
  return chunks
}

function detectCanvasDimensions(
  chunks: RiffChunk[],
  fallback?: { width?: number; height?: number }
): { width: number; height: number; hasAlpha: boolean } {
  let width = fallback?.width ?? 512
  let height = fallback?.height ?? 512
  let hasAlpha = chunks.some((c) => c.fourCC === 'ALPH')

  for (const chunk of chunks) {
    if (chunk.fourCC === 'VP8 ' && chunk.data.length >= 10) {
      // Keyframe VP8: bytes 3..5 == 0x9d 0x01 0x2a
      if (chunk.data[3] === 0x9d && chunk.data[4] === 0x01 && chunk.data[5] === 0x2a) {
        width = (chunk.data[6]! | (chunk.data[7]! << 8)) & 0x3fff
        height = (chunk.data[8]! | (chunk.data[9]! << 8)) & 0x3fff
        break
      }
    } else if (chunk.fourCC === 'VP8L' && chunk.data.length >= 5) {
      // Lossless VP8L: signature byte 0x2f seguido de 28 bits (14b width-1, 14b height-1, 1b alpha)
      if (chunk.data[0] === 0x2f) {
        const bits = readUint32LE(chunk.data, 1)
        width = (bits & 0x3fff) + 1
        height = ((bits >>> 14) & 0x3fff) + 1
        if (((bits >>> 28) & 1) === 1) {
          hasAlpha = true
        }
        break
      }
    }
  }

  return {
    width: Math.max(1, width),
    height: Math.max(1, height),
    hasAlpha,
  }
}

/**
 * Monta o payload binário TIFF EXIF no formato esperado pelo WhatsApp (`tag 0x5741` / `"WA"`).
 */
export function buildWhatsAppExifPayload(metadata: StickerExifMetadata): Uint8Array {
  const jsonBytes = new TextEncoder().encode(JSON.stringify(metadata))
  const exif = new Uint8Array(TIFF_HEADER_LE_PREFIX.length + jsonBytes.length)
  exif.set(TIFF_HEADER_LE_PREFIX, 0)
  writeUint32LE(exif, 14, jsonBytes.length)
  exif.set(jsonBytes, TIFF_HEADER_LE_PREFIX.length)
  return exif
}

/**
 * Extrai o JSON de metadados EXIF do WhatsApp de um buffer WebP, ou retorna `null` caso não exista.
 */
export function extractStickerExif(webpBuffer: Uint8Array): StickerExifMetadata | null {
  const chunks = parseWebPChunks(webpBuffer)
  if (!chunks) return null

  const exifChunk = chunks.find((c) => c.fourCC === 'EXIF')
  if (!exifChunk || exifChunk.data.length === 0) return null

  const data = exifChunk.data
  let jsonSlice: Uint8Array | null = null

  // Verifica cabeçalho TIFF padrão (22 bytes)
  if (
    data.length > 22 &&
    ((data[0] === 0x49 && data[1] === 0x49 && data[2] === 0x2a && data[3] === 0x00) ||
      (data[0] === 0x4d && data[1] === 0x4d && data[2] === 0x00 && data[3] === 0x2a))
  ) {
    jsonSlice = data.subarray(22)
  } else {
    const braceIdx = data.indexOf(0x7b) // '{'
    if (braceIdx >= 0) {
      jsonSlice = data.subarray(braceIdx)
    }
  }

  if (!jsonSlice) return null

  try {
    const raw = new TextDecoder().decode(jsonSlice).replace(/\0+$/, '').trim()
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as StickerExifMetadata
    }
  } catch {
    return null
  }
  return null
}

/**
 * Injeta ou atualiza o chunk `EXIF` com metadados do WhatsApp (incluindo `sound-sha256`
 * para figurinhas com áudio) em um buffer RIFF WebP, preservando chunks de animação (`ANIM`/`ANMF`)
 * e atualizando o cabeçalho `VP8X` automaticamente.
 *
 * Caso o buffer de entrada não seja um container RIFF WebP válido, retorna o buffer original inalterado.
 */
export function injectStickerExif(
  webpBuffer: Uint8Array,
  metadata: StickerExifMetadata,
  dimensions?: { width?: number; height?: number }
): Uint8Array {
  const chunks = parseWebPChunks(webpBuffer)
  if (!chunks) {
    return webpBuffer
  }

  const existingExif = extractStickerExif(webpBuffer) ?? {}
  const mergedMetadata: StickerExifMetadata = {
    ...existingExif,
    ...metadata,
  }

  const nonExifChunks = chunks.filter((c) => c.fourCC !== 'EXIF')
  const outputChunks: RiffChunk[] = []

  const firstChunk = nonExifChunks[0]
  if (firstChunk && firstChunk.fourCC === 'VP8X' && firstChunk.data.length >= 10) {
    const vp8xData = new Uint8Array(firstChunk.data)
    vp8xData[0] = vp8xData[0]! | VP8X_FLAG_EXIF
    outputChunks.push({ fourCC: 'VP8X', data: vp8xData })
    outputChunks.push(...nonExifChunks.slice(1))
  } else {
    const { width, height, hasAlpha } = detectCanvasDimensions(nonExifChunks, dimensions)
    const hasAnim = nonExifChunks.some((c) => c.fourCC === 'ANIM')
    const vp8xData = new Uint8Array(10)
    let flags = VP8X_FLAG_EXIF
    if (hasAlpha) flags |= VP8X_FLAG_ALPHA
    if (hasAnim) flags |= VP8X_FLAG_ANIMATION
    vp8xData[0] = flags
    writeUint24LE(vp8xData, 4, width - 1)
    writeUint24LE(vp8xData, 7, height - 1)

    outputChunks.push({ fourCC: 'VP8X', data: vp8xData })
    outputChunks.push(...nonExifChunks)
  }

  const exifPayload = buildWhatsAppExifPayload(mergedMetadata)
  outputChunks.push({ fourCC: 'EXIF', data: exifPayload })

  let bodyLength = 4 // "WEBP"
  for (const chunk of outputChunks) {
    bodyLength += 8 + chunk.data.length + (chunk.data.length % 2)
  }

  const out = new Uint8Array(8 + bodyLength)
  writeFourCC(out, 0, 'RIFF')
  writeUint32LE(out, 4, bodyLength)
  writeFourCC(out, 8, 'WEBP')

  let offset = 12
  for (const chunk of outputChunks) {
    writeFourCC(out, offset, chunk.fourCC)
    writeUint32LE(out, offset + 4, chunk.data.length)
    out.set(chunk.data, offset + 8)
    offset += 8 + chunk.data.length
    if (chunk.data.length % 2 === 1) {
      out[offset] = 0
      offset += 1
    }
  }

  return out
}
