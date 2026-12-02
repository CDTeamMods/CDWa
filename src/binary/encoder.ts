import { WABinaryConstants, TOKEN_MAP, DOUBLE_BYTE_TOKEN_MAP } from './constants.js'
import type { BinaryNode } from '../types/index.js'

const KNOWN_JID_SERVERS = new Set([
  's.whatsapp.net',
  'g.us',
  'lid',
  'broadcast',
  'newsletter',
  'c.us',
  'hosted',
  'hosted.lid',
  'call',
  'bot',
])

const JID_ATTR_KEYS = new Set([
  'to',
  'from',
  'jid',
  'participant',
  'recipient',
  'target',
])

/**
 * Codificador de stanzas XML em bytes compatíveis com o WhatsApp Web (WABinary v3).
 *
 * Transforma estruturas `BinaryNode` em sequência de bytes compactada utilizando
 * os dicionários de tokens de 1 e 2 bytes do WhatsApp, JIDs compactados e marcadores binários.
 */
export class BinaryEncoder {
  private buffer: number[] = []

  /**
   * Codifica um nó binário (`BinaryNode`) em uma sequência de bytes `Uint8Array`.
   *
   * @param node - Estrutura de nó contendo tag, atributos e conteúdo a ser codificado.
   * @returns Array de bytes formatado de acordo com o protocolo WABinary v3.
   */
  encode(node: BinaryNode): Uint8Array {
    this.buffer = []
    this.writeNode(node)
    return new Uint8Array(this.buffer)
  }

  private writeByte(byte: number): void {
    this.buffer.push(byte & 0xff)
  }

  private writeBytes(bytes: Uint8Array | number[]): void {
    for (let i = 0; i < bytes.length; i++) {
      this.writeByte(bytes[i]!)
    }
  }

  private writeInt16(value: number): void {
    this.writeByte((value >> 8) & 0xff)
    this.writeByte(value & 0xff)
  }

  private writeInt20(value: number): void {
    this.writeByte((value >> 16) & 0x0f)
    this.writeByte((value >> 8) & 0xff)
    this.writeByte(value & 0xff)
  }

  private writeInt32(value: number): void {
    this.writeByte((value >>> 24) & 0xff)
    this.writeByte((value >>> 16) & 0xff)
    this.writeByte((value >>> 8) & 0xff)
    this.writeByte(value & 0xff)
  }

  private writeByteLength(length: number): void {
    if (length < 256) {
      this.writeByte(WABinaryConstants.BINARY_8)
      this.writeByte(length)
    } else if (length < 1 << 20) {
      this.writeByte(WABinaryConstants.BINARY_20)
      this.writeInt20(length)
    } else {
      this.writeByte(WABinaryConstants.BINARY_32)
      this.writeInt32(length)
    }
  }

  private writeListStart(size: number): void {
    if (size === 0) {
      this.writeByte(WABinaryConstants.LIST_EMPTY)
    } else if (size < 256) {
      this.writeByte(WABinaryConstants.LIST_8)
      this.writeByte(size)
    } else {
      this.writeByte(WABinaryConstants.LIST_16)
      this.writeInt16(size)
    }
  }

  private writeStringRaw(str: string): void {
    const encoded = new TextEncoder().encode(str)
    this.writeByteLength(encoded.length)
    this.writeBytes(encoded)
  }

  private writeJidPair(user: string, server: string): void {
    this.writeByte(WABinaryConstants.JID_PAIR)
    if (user.length > 0) {
      this.writeString(user)
    } else {
      this.writeByte(WABinaryConstants.LIST_EMPTY)
    }
    this.writeString(server)
  }

  private isNibble(str: string): boolean {
    if (str.length === 0 || str.length > WABinaryConstants.PACKED_MAX) {
      return false
    }
    for (let i = 0; i < str.length; i++) {
      const ch = str[i]!
      if (!(ch >= '0' && ch <= '9') && ch !== '-' && ch !== '.') {
        return false
      }
    }
    return true
  }

  private isHex(str: string): boolean {
    if (str.length === 0 || str.length > WABinaryConstants.PACKED_MAX) {
      return false
    }
    for (let i = 0; i < str.length; i++) {
      const ch = str[i]!
      if (!(ch >= '0' && ch <= '9') && !(ch >= 'A' && ch <= 'F')) {
        return false
      }
    }
    return true
  }

  private packNibble(ch: string): number {
    if (ch >= '0' && ch <= '9') return ch.charCodeAt(0) - 48
    if (ch === '-') return 10
    if (ch === '.') return 11
    if (ch === '\0') return 15
    throw new Error(`Invalid nibble char: "${ch}"`)
  }

  private packHex(ch: string): number {
    if (ch >= '0' && ch <= '9') return ch.charCodeAt(0) - 48
    if (ch >= 'A' && ch <= 'F') return 10 + (ch.charCodeAt(0) - 65)
    if (ch === '\0') return 15
    throw new Error(`Invalid hex char: "${ch}"`)
  }

  private writePackedBytes(str: string, type: 'nibble' | 'hex'): void {
    this.writeByte(type === 'nibble' ? WABinaryConstants.NIBBLE_8 : WABinaryConstants.HEX_8)
    let roundedLength = Math.ceil(str.length / 2)
    if (str.length % 2 !== 0) {
      roundedLength |= 0x80
    }
    this.writeByte(roundedLength)

    const half = Math.floor(str.length / 2)
    for (let i = 0; i < half; i++) {
      const c1 = str[2 * i]!
      const c2 = str[2 * i + 1]!
      const high = type === 'nibble' ? this.packNibble(c1) : this.packHex(c1)
      const low = type === 'nibble' ? this.packNibble(c2) : this.packHex(c2)
      this.writeByte((high << 4) | low)
    }

    if (str.length % 2 !== 0) {
      const last = str[str.length - 1]!
      const high = type === 'nibble' ? this.packNibble(last) : this.packHex(last)
      const low = type === 'nibble' ? this.packNibble('\0') : this.packHex('\0')
      this.writeByte((high << 4) | low)
    }
  }

  private writeString(str: string): void {
    if (str === '') {
      this.writeByte(WABinaryConstants.BINARY_8)
      this.writeByte(0)
      return
    }

    const singleToken = TOKEN_MAP.get(str)
    if (singleToken !== undefined) {
      this.writeByte(singleToken)
      return
    }

    const doubleToken = DOUBLE_BYTE_TOKEN_MAP.get(str)
    if (doubleToken !== undefined) {
      this.writeByte(WABinaryConstants.DICTIONARY_0 + doubleToken.dict)
      this.writeByte(doubleToken.index)
      return
    }

    if (this.isNibble(str)) {
      this.writePackedBytes(str, 'nibble')
      return
    }

    if (this.isHex(str)) {
      this.writePackedBytes(str, 'hex')
      return
    }

    // Codifica JIDs no formato oficial JID_PAIR / AD_JID (incluindo domínios sem usuário como "@g.us" e "@s.whatsapp.net")
    const atIndex = str.indexOf('@')
    if (atIndex >= 0 && atIndex === str.lastIndexOf('@')) {
      const userPart = str.slice(0, atIndex)
      const server = str.slice(atIndex + 1)
      if (KNOWN_JID_SERVERS.has(server)) {
        const colonIdx = userPart.indexOf(':')
        if (
          colonIdx > 0 &&
          (server === 's.whatsapp.net' ||
            server === 'lid' ||
            server === 'hosted' ||
            server === 'hosted.lid')
        ) {
          const user = userPart.slice(0, colonIdx)
          const device = Number.parseInt(userPart.slice(colonIdx + 1), 10)
          if (!Number.isNaN(device) && device >= 0 && device <= 255) {
            const domainType =
              server === 'lid'
                ? 1
                : server === 'hosted'
                  ? 128
                  : server === 'hosted.lid'
                    ? 129
                    : 0
            this.writeByte(WABinaryConstants.AD_JID)
            this.writeByte(domainType)
            this.writeByte(device)
            this.writeString(user)
            return
          }
        }

        this.writeJidPair(userPart, server)
        return
      }
    }

    this.writeStringRaw(str)
  }

  private writeNode(node: BinaryNode): void {
    const validAttrs = Object.entries(node.attrs).filter(([, value]) => value !== undefined)
    const hasContent = node.content !== undefined

    // [tag, attrs..., content (se houver)]
    const listSize = 1 + validAttrs.length * 2 + (hasContent ? 1 : 0)
    this.writeListStart(listSize)

    // Escreve a Tag
    this.writeString(node.tag)

    // Escreve os Atributos (Pares chave=valor)
    for (const [key, value] of validAttrs) {
      this.writeString(key)
      const strValue = String(value)
      if (JID_ATTR_KEYS.has(key) && KNOWN_JID_SERVERS.has(strValue)) {
        this.writeJidPair('', strValue)
      } else {
        this.writeString(strValue)
      }
    }

    // Escreve o Conteúdo (Nós filhos, string ou buffer)
    if (hasContent) {
      if (Array.isArray(node.content)) {
        this.writeListStart(node.content.length)
        for (const child of node.content) {
          this.writeNode(child)
        }
      } else if (typeof node.content === 'string') {
        this.writeString(node.content)
      } else if (node.content instanceof Uint8Array) {
        this.writeByteLength(node.content.length)
        this.writeBytes(node.content)
      }
    }
  }
}
