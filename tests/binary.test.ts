import { describe, it, expect } from 'vitest'
import { BinaryProtocol, WABinaryConstants } from '../src/binary/index.js'
import { createGroupFetchAllParticipatingQueryNode } from '../src/client/queries.js'
import type { BinaryNode } from '../src/types/index.js'

describe('WABinary Protocol', () => {
  it('deve codificar e decodificar um nó simples com atributos', () => {
    const node: BinaryNode = {
      tag: 'iq',
      attrs: {
        to: 's.whatsapp.net',
        type: 'set',
        id: '12345',
      },
      content: undefined,
    }

    const encoded = BinaryProtocol.encode(node)
    expect(encoded.length).toBeGreaterThan(0)

    const decoded = BinaryProtocol.decode(encoded)
    expect(decoded.tag).toBe('iq')
    expect(decoded.attrs.to).toBe('s.whatsapp.net')
    expect(decoded.attrs.type).toBe('set')
    expect(decoded.attrs.id).toBe('12345')
  })

  it('deve codificar JIDs sem usuário (@g.us e s.whatsapp.net) no formato oficial JID_PAIR(LIST_EMPTY, server)', () => {
    const gallNode = createGroupFetchAllParticipatingQueryNode('gall-1796230404786-1539')
    const encoded = BinaryProtocol.encode(gallNode)

    // Root: LIST_8(10), 'iq'(25), 'to'(17), JID_PAIR(250), LIST_EMPTY(0), 'g.us'(28)
    expect(encoded[0]).toBe(WABinaryConstants.LIST_8)
    expect(encoded[1]).toBe(10)
    expect(encoded[2]).toBe(25) // 'iq'
    expect(encoded[3]).toBe(17) // 'to'
    expect(encoded[4]).toBe(WABinaryConstants.JID_PAIR)
    expect(encoded[5]).toBe(WABinaryConstants.LIST_EMPTY)
    expect(encoded[6]).toBe(28) // 'g.us'

    const decoded = BinaryProtocol.decode(encoded)
    expect(decoded.tag).toBe('iq')
    expect(decoded.attrs.to).toBe('g.us')
    expect(decoded.attrs.xmlns).toBe('w:g2')
    expect(decoded.attrs.id).toBe('gall-1796230404786-1539')

    // Também deve codificar to="s.whatsapp.net" e to="@s.whatsapp.net" como JID_PAIR(LIST_EMPTY, 's.whatsapp.net')
    for (const target of ['s.whatsapp.net', '@s.whatsapp.net']) {
      const iq = BinaryProtocol.createNode('iq', { to: target, type: 'get', id: 'ping-1' })
      const bytes = BinaryProtocol.encode(iq)
      expect(bytes[3]).toBe(17) // 'to'
      expect(bytes[4]).toBe(WABinaryConstants.JID_PAIR)
      expect(bytes[5]).toBe(WABinaryConstants.LIST_EMPTY)
      expect(bytes[6]).toBe(3) // 's.whatsapp.net'
      expect(BinaryProtocol.decode(bytes).attrs.to).toBe('s.whatsapp.net')
    }

    // Round-trip completo da stanza de keep-alive <iq to="s.whatsapp.net" type="get" xmlns="w:p" id="ping-..."><ping/></iq>
    const pingStanza = BinaryProtocol.createNode(
      'iq',
      {
        to: 's.whatsapp.net',
        type: 'get',
        xmlns: 'w:p',
        id: 'ping-1776113927000',
      },
      [BinaryProtocol.createNode('ping')]
    )
    const encodedPing = BinaryProtocol.encode(pingStanza)
    const decodedPing = BinaryProtocol.decode(encodedPing)
    expect(decodedPing.tag).toBe('iq')
    expect(decodedPing.attrs).toEqual({
      to: 's.whatsapp.net',
      type: 'get',
      xmlns: 'w:p',
      id: 'ping-1776113927000',
    })
    expect(Array.isArray(decodedPing.content)).toBe(true)
    expect(decodedPing.content).toEqual([{ tag: 'ping', attrs: {}, content: undefined }])
  })

  it('deve decodificar strings NIBBLE_8 de tamanho ímpar sem truncar o último dígito', () => {
    // 13 dígitos (tamanho ímpar): "5511999999999"
    // NIBBLE_8 (0xFF), startByte = 7 | 0x80 = 0x87, bytes = 55 11 99 99 99 99 9F
    const wireNode = Uint8Array.from([
      0xf8, 0x05, // LIST_8(5): tag + 2 attrs
      0x19, // 'iq'
      0x08, 0xff, 0x87, 0x55, 0x11, 0x99, 0x99, 0x99, 0x99, 0x9f, // id = NIBBLE_8('5511999999999')
      0x06, 0xfa, 0xff, 0x87, 0x55, 0x11, 0x99, 0x99, 0x99, 0x99, 0x9f, 0x03, // from = 5511999999999@s.whatsapp.net
    ])

    const decoded = BinaryProtocol.decode(wireNode)
    expect(decoded.attrs.id).toBe('5511999999999')
    expect(decoded.attrs.from).toBe('5511999999999@s.whatsapp.net')

    // Round-trip via encoder -> decoder com número de dígitos ímpar e AD_JID
    const roundTrip = BinaryProtocol.decode(
      BinaryProtocol.encode(
        BinaryProtocol.createNode('iq', {
          id: '123456789',
          to: '5511999999999:12@s.whatsapp.net',
          from: '1203630420000000001@g.us',
        })
      )
    )
    expect(roundTrip.attrs.id).toBe('123456789')
    expect(roundTrip.attrs.to).toBe('5511999999999:12@s.whatsapp.net')
    expect(roundTrip.attrs.from).toBe('1203630420000000001@g.us')
  })

  it('deve serializar e deserializar nós aninhados (árvores de stanzas)', () => {
    const childNode: BinaryNode = {
      tag: 'ping',
      attrs: {},
      content: undefined,
    }

    const parentNode: BinaryNode = {
      tag: 'iq',
      attrs: { id: 'ping-1' },
      content: [childNode],
    }

    const encoded = BinaryProtocol.encode(parentNode)
    const decoded = BinaryProtocol.decode(encoded)

    expect(decoded.tag).toBe('iq')
    expect(Array.isArray(decoded.content)).toBe(true)
    const children = decoded.content as BinaryNode[]
    expect(children).toHaveLength(1)
    expect(children[0]?.tag).toBe('ping')
  })

  it('deve preservar payload em bytes (Buffer)', () => {
    const rawPayload = new Uint8Array([1, 2, 3, 4, 5, 255])
    const node: BinaryNode = {
      tag: 'message',
      attrs: { type: 'text' },
      content: rawPayload,
    }

    const encoded = BinaryProtocol.encode(node)
    const decoded = BinaryProtocol.decode(encoded)

    expect(decoded.tag).toBe('message')
    expect(decoded.content instanceof Uint8Array).toBe(true)
    expect(decoded.content).toEqual(rawPayload)
  })
})
