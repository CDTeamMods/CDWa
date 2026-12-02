import { WABinaryConstants, SINGLE_BYTE_TOKENS, DOUBLE_BYTE_TOKENS } from './constants.js'
import type { BinaryNode, BinaryNodeAttributes } from '../types/index.js'

/**
 * Decodificador de stanzas do WhatsApp a partir de fluxos de bytes WABinary v3.
 *
 * Lê a representação compactada em árvore do WhatsApp, resolvendo tokens simples e duplos,
 * JIDs compactados (`JID_PAIR`, `AD_JID`, `FB_JID`, `INTEROP_JID`), strings empacotadas
 * (`HEX_8`, `NIBBLE_8`) e payloads binários (`BINARY_8`, `BINARY_20`, `BINARY_32`).
 */
export class BinaryDecoder {
  private buffer: Uint8Array = new Uint8Array(0)
  private offset = 0

  /**
   * Decodifica um array de bytes WABinary em uma árvore de nós `BinaryNode`.
   *
   * @param buffer - Dados binários brutos do frame WABinary recebido.
   * @returns Nó raiz decodificado com suas propriedades e filhos.
   * @throws {Error} Se o buffer contiver tokens inválidos ou chegar a um fim prematuro.
   */
  decode(buffer: Uint8Array): BinaryNode {
    this.buffer = buffer
    this.offset = 0
    return this.readNode()
  }

  private readByte(): number {
    if (this.offset >= this.buffer.length) {
      throw new Error(`Unexpected EOF in WABinary stream at offset ${this.offset}`)
    }
    const b = this.buffer[this.offset]!
    this.offset += 1
    return b
  }

  private readBytes(length: number): Uint8Array {
    if (this.offset + length > this.buffer.length) {
      throw new Error(
        `Buffer underrun: requested ${length} bytes, have ${this.buffer.length - this.offset}`
      )
    }
    const slice = this.buffer.slice(this.offset, this.offset + length)
    this.offset += length
    return slice
  }

  private readInt16(): number {
    const b0 = this.readByte()
    const b1 = this.readByte()
    return (b0 << 8) | b1
  }

  private readInt20(): number {
    const b0 = this.readByte()
    const b1 = this.readByte()
    const b2 = this.readByte()
    return ((b0 & 0x0f) << 16) | (b1 << 8) | b2
  }

  private readInt32(): number {
    const b0 = this.readByte()
    const b1 = this.readByte()
    const b2 = this.readByte()
    const b3 = this.readByte()
    return ((b0 << 24) | (b1 << 16) | (b2 << 8) | b3) >>> 0
  }

  private readListSize(): number {
    const tag = this.readByte()
    if (tag === WABinaryConstants.LIST_EMPTY) {
      return 0
    }
    if (tag === WABinaryConstants.LIST_8) {
      return this.readByte()
    }
    if (tag === WABinaryConstants.LIST_16) {
      return this.readInt16()
    }
    throw new Error(`Invalid list tag byte: ${tag}`)
  }

  private unpackNibble(value: number): string {
    if (value >= 0 && value <= 9) {
      return String.fromCharCode(48 + value)
    }
    if (value === 10) return '-'
    if (value === 11) return '.'
    if (value === 15) return '\0'
    throw new Error(`Invalid nibble value: ${value}`)
  }

  private unpackHex(value: number): string {
    if (value >= 0 && value <= 9) {
      return String.fromCharCode(48 + value)
    }
    if (value >= 10 && value <= 15) {
      return String.fromCharCode(65 + (value - 10))
    }
    throw new Error(`Invalid hex nibble value: ${value}`)
  }

  private readPacked8(tag: number): string {
    const startByte = this.readByte()
    const byteCount = startByte & 0x7f
    const isHex = tag === WABinaryConstants.HEX_8
    let result = ''

    for (let i = 0; i < byteCount; i++) {
      const curByte = this.readByte()
      const high = (curByte & 0xf0) >>> 4
      const low = curByte & 0x0f
      if (isHex) {
        result += this.unpackHex(high) + this.unpackHex(low)
      } else {
        result += this.unpackNibble(high) + this.unpackNibble(low)
      }
    }

    if ((startByte & 0x80) !== 0) {
      result = result.slice(0, result.length - 1)
    }

    return result
  }

  private readStringFromChars(length: number): string {
    const bytes = this.readBytes(length)
    return new TextDecoder().decode(bytes)
  }

  private readString(): string {
    const tag = this.readByte()

    if (tag === WABinaryConstants.LIST_EMPTY) {
      return ''
    }

    if (tag > 0 && tag < SINGLE_BYTE_TOKENS.length) {
      return SINGLE_BYTE_TOKENS[tag] ?? ''
    }

    switch (tag) {
      case WABinaryConstants.DICTIONARY_0:
      case WABinaryConstants.DICTIONARY_1:
      case WABinaryConstants.DICTIONARY_2:
      case WABinaryConstants.DICTIONARY_3: {
        const dictIdx = tag - WABinaryConstants.DICTIONARY_0
        const tokenIdx = this.readByte()
        const token = DOUBLE_BYTE_TOKENS[dictIdx]?.[tokenIdx]
        if (token === undefined) {
          throw new Error(`Invalid double-byte token: dict=${dictIdx}, index=${tokenIdx}`)
        }
        return token
      }

      case WABinaryConstants.BINARY_8:
        return this.readStringFromChars(this.readByte())

      case WABinaryConstants.BINARY_20:
        return this.readStringFromChars(this.readInt20())

      case WABinaryConstants.BINARY_32:
        return this.readStringFromChars(this.readInt32())

      case WABinaryConstants.JID_PAIR: {
        const user = this.readString()
        const server = this.readString()
        return user ? `${user}@${server}` : server
      }

      case WABinaryConstants.AD_JID: {
        const domainType = this.readByte()
        const device = this.readByte()
        const user = this.readString()
        const server =
          domainType === 1
            ? 'lid'
            : domainType === 128
              ? 'hosted'
              : domainType === 129
                ? 'hosted.lid'
                : 's.whatsapp.net'
        return device > 0 ? `${user}:${device}@${server}` : `${user}@${server}`
      }

      case WABinaryConstants.FB_JID: {
        const user = this.readString()
        const device = this.readInt16()
        const server = this.readString()
        return device > 0 ? `${user}:${device}@${server}` : `${user}@${server}`
      }

      case WABinaryConstants.INTEROP_JID: {
        const user = this.readString()
        const device = this.readInt16()
        const integrator = this.readInt16()
        const server = this.readString()
        return device > 0
          ? `${integrator}-${user}:${device}@${server}`
          : `${integrator}-${user}@${server}`
      }

      case WABinaryConstants.NIBBLE_8:
      case WABinaryConstants.HEX_8:
        return this.readPacked8(tag)

      default:
        throw new Error(`Unsupported string tag: ${tag} at offset ${this.offset - 1}`)
    }
  }

  private readNode(): BinaryNode {
    const listSize = this.readListSize()
    if (listSize === 0) {
      throw new Error('Invalid empty node')
    }

    const tag = this.readString()
    const attrs: BinaryNodeAttributes = {}
    let remaining = listSize - 1

    // Lê pares de chave e valor de atributos
    while (remaining > 1) {
      const key = this.readString()
      const val = this.readString()
      attrs[key] = val
      remaining -= 2
    }

    let content: BinaryNode[] | string | Uint8Array | undefined

    if (remaining === 1) {
      const peekByte = this.buffer[this.offset]
      if (
        peekByte === WABinaryConstants.LIST_EMPTY ||
        peekByte === WABinaryConstants.LIST_8 ||
        peekByte === WABinaryConstants.LIST_16
      ) {
        const childCount = this.readListSize()
        const children: BinaryNode[] = []
        for (let i = 0; i < childCount; i++) {
          children.push(this.readNode())
        }
        content = children
      } else if (
        peekByte === WABinaryConstants.BINARY_8 ||
        peekByte === WABinaryConstants.BINARY_20 ||
        peekByte === WABinaryConstants.BINARY_32
      ) {
        const nextTag = this.readByte()
        const length =
          nextTag === WABinaryConstants.BINARY_8
            ? this.readByte()
            : nextTag === WABinaryConstants.BINARY_20
              ? this.readInt20()
              : this.readInt32()
        content = this.readBytes(length)
      } else {
        content = this.readString()
      }
    }

    return { tag, attrs, content }
  }
}
