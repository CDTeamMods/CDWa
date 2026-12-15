import { describe, it, expect, vi, afterEach } from 'vitest'
import protobuf from 'protobufjs'
import { sha256 } from '@noble/hashes/sha2.js'
import {
  CryptoEngine,
  NoiseHandshake,
  NoiseCipherState,
  WA_NOISE_HEADER,
  NOISE_PROTOCOL_NAME,
} from '../src/crypto/index.js'
import { BinaryProtocol } from '../src/binary/index.js'
import makeWASocket, {
  initAuthCreds,
  DisconnectError,
  DisconnectReason,
  type BinaryNode,
  type ConnectionUpdate,
} from '../src/index.js'

/**
 * Simula o lado servidor do WhatsApp Web no protocolo Noise_XX_25519_AESGCM_SHA256
 * com framing de 3 bytes Big Endian e envelopes Protobuf HandshakeMessage.
 */
function simulateWhatsAppServerHello(clientHelloFrame: Uint8Array) {
  // 1. Verifica prólogo WA\x06\x03 (4 bytes) + frame length (3 bytes)
  expect(Array.from(clientHelloFrame.slice(0, 4))).toEqual(Array.from(WA_NOISE_HEADER))
  const frameLen =
    (clientHelloFrame[4]! << 16) | (clientHelloFrame[5]! << 8) | clientHelloFrame[6]!
  expect(clientHelloFrame.length).toBe(4 + 3 + frameLen)

  // 2. Decodifica HandshakeMessage.clientHello.ephemeral (field 2 -> field 1)
  const hsBytes = clientHelloFrame.slice(7)
  const hsReader = protobuf.Reader.create(hsBytes)
  let clientHelloBytes: Uint8Array | null = null
  while (hsReader.pos < hsReader.len) {
    const tag = hsReader.uint32()
    if (tag >>> 3 === 2) {
      clientHelloBytes = hsReader.bytes()
    } else {
      hsReader.skipType(tag & 7)
    }
  }
  expect(clientHelloBytes).not.toBeNull()

  const chReader = protobuf.Reader.create(clientHelloBytes!)
  let clientEphemeral = new Uint8Array(0)
  while (chReader.pos < chReader.len) {
    const tag = chReader.uint32()
    if (tag >>> 3 === 1) {
      clientEphemeral = chReader.bytes()
    } else {
      chReader.skipType(tag & 7)
    }
  }
  expect(clientEphemeral).toHaveLength(32)

  // 3. Estado simétrico oficial Noise XX (protocol_name de 28 bytes zero-padded para 32 bytes)
  const protoBuf = new Uint8Array(32)
  protoBuf.set(new TextEncoder().encode(NOISE_PROTOCOL_NAME), 0)
  let h = new Uint8Array(protoBuf)
  let ck = new Uint8Array(protoBuf)
  const cipher = new NoiseCipherState()

  const mixHash = (data: Uint8Array) => {
    const merged = new Uint8Array(h.length + data.length)
    merged.set(h, 0)
    merged.set(data, h.length)
    h = sha256(merged)
  }
  const mixKey = (data: Uint8Array) => {
    const derived = CryptoEngine.deriveKey(data, '', ck, 64)
    ck = derived.slice(0, 32)
    cipher.setKey(derived.slice(32, 64))
  }

  mixHash(WA_NOISE_HEADER)
  mixHash(clientEphemeral)

  // 4. Monta ServerHello (e, ee, s, es + payload)
  const serverEphemeral = CryptoEngine.generateKeyPair()
  const serverStatic = CryptoEngine.generateKeyPair()
  const fakeCert = new TextEncoder().encode('whatsapp-noise-cert-fixture')

  mixHash(serverEphemeral.public)
  mixKey(CryptoEngine.sharedKey(serverEphemeral.private, clientEphemeral))

  const encServerStatic = cipher.encryptWithAd(h, serverStatic.public)
  mixHash(encServerStatic)

  mixKey(CryptoEngine.sharedKey(serverStatic.private, clientEphemeral))

  const encCert = cipher.encryptWithAd(h, fakeCert)
  mixHash(encCert)

  const shWriter = protobuf.Writer.create()
  shWriter.uint32((1 << 3) | 2).bytes(serverEphemeral.public)
  shWriter.uint32((2 << 3) | 2).bytes(encServerStatic)
  shWriter.uint32((3 << 3) | 2).bytes(encCert)

  const serverHsWriter = protobuf.Writer.create()
  serverHsWriter.uint32((3 << 3) | 2).bytes(shWriter.finish())
  const serverHelloPayload = serverHsWriter.finish()

  const verifyClientFinish = (clientFinishFrame: Uint8Array) => {
    const len =
      (clientFinishFrame[0]! << 16) | (clientFinishFrame[1]! << 8) | clientFinishFrame[2]!
    expect(clientFinishFrame.length).toBe(3 + len)

    const reader = protobuf.Reader.create(clientFinishFrame.slice(3))
    let cfBytes: Uint8Array | null = null
    while (reader.pos < reader.len) {
      const tag = reader.uint32()
      if (tag >>> 3 === 4) cfBytes = reader.bytes()
      else reader.skipType(tag & 7)
    }
    expect(cfBytes).not.toBeNull()

    const cfReader = protobuf.Reader.create(cfBytes!)
    let encClientStatic = new Uint8Array(0)
    let encClientPayload = new Uint8Array(0)
    while (cfReader.pos < cfReader.len) {
      const tag = cfReader.uint32()
      if (tag >>> 3 === 1) encClientStatic = cfReader.bytes()
      else if (tag >>> 3 === 2) encClientPayload = cfReader.bytes()
      else cfReader.skipType(tag & 7)
    }

    const clientStatic = cipher.decryptWithAd(h, encClientStatic)
    mixHash(encClientStatic)
    mixKey(CryptoEngine.sharedKey(serverEphemeral.private, clientStatic))
    const decryptedClientPayload = cipher.decryptWithAd(h, encClientPayload)
    mixHash(encClientPayload)

    const split = CryptoEngine.deriveKey(new Uint8Array(0), '', ck, 64)
    return {
      clientStatic,
      decryptedClientPayload,
      // No lado servidor, read = write do cliente e write = read do cliente
      serverReadCipher: new NoiseCipherState(split.slice(0, 32)),
      serverWriteCipher: new NoiseCipherState(split.slice(32, 64)),
    }
  }

  return { serverHelloPayload, fakeCert, verifyClientFinish }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('Noise XX Handshake, WABinary v3 & QR pair-device regression', () => {
  it('deve completar o handshake Noise XX com framing 3-byte e Protobuf HandshakeMessage compatível com WhatsApp Web', () => {
    const clientStatic = CryptoEngine.generateKeyPair()
    const noise = new NoiseHandshake(clientStatic)

    const clientHelloFrame = noise.startHandshake()
    const { serverHelloPayload, fakeCert, verifyClientFinish } =
      simulateWhatsAppServerHello(clientHelloFrame)

    const decryptedCert = noise.processServerHello(serverHelloPayload)
    expect(Buffer.from(decryptedCert).toString('utf-8')).toBe(
      Buffer.from(fakeCert).toString('utf-8')
    )

    const clientPayload = new TextEncoder().encode('client-payload-bytes')
    const { handshakeMessage, writeCipher, readCipher } = noise.finishHandshake(clientPayload)

    const serverSide = verifyClientFinish(handshakeMessage)
    expect(Buffer.from(serverSide.clientStatic).toString('hex')).toBe(
      Buffer.from(clientStatic.public).toString('hex')
    )
    expect(Buffer.from(serverSide.decryptedClientPayload).toString('utf-8')).toBe(
      'client-payload-bytes'
    )

    // Verifica comunicação simétrica bidirecional pós-handshake
    const clientMsg = writeCipher.encryptWithAd(new Uint8Array(0), new TextEncoder().encode('ping'))
    const serverRead = serverSide.serverReadCipher.decryptWithAd(new Uint8Array(0), clientMsg)
    expect(new TextDecoder().decode(serverRead)).toBe('ping')

    const serverMsg = serverSide.serverWriteCipher.encryptWithAd(
      new Uint8Array(0),
      new TextEncoder().encode('pong')
    )
    const clientRead = readCipher.decryptWithAd(new Uint8Array(0), serverMsg)
    expect(new TextDecoder().decode(clientRead)).toBe('pong')
  })

  it('deve decodificar stanza real pair-device do WhatsApp Web (WABinary v3 com DOUBLE_BYTE_TOKENS, JID_PAIR e HEX_8)', () => {
    // Stanza real capturada do servidor wss://web.whatsapp.com/ws/chat (com refs sintéticos no mesmo formato)
    const ref1 = '2@TestRefTokenOne1234567890=='
    const ref2 = '2@TestRefTokenTwo0987654321=='
    const ref1Bytes = Buffer.from(ref1, 'utf-8')
    const ref2Bytes = Buffer.from(ref2, 'utf-8')

    // <iq from="s.whatsapp.net" type="set" id="986960010" xmlns="md"><pair-device><ref>...</ref><ref>...</ref></pair-device></iq>
    const realWireStanza = Uint8Array.from([
      0xf8, 0x0a, // LIST_8(10)
      0x19, // 'iq'
      0x06, 0xfa, 0x00, 0x03, // from = JID_PAIR(LIST_EMPTY, 's.whatsapp.net')
      0x04, 0x5a, // type = 'set'
      0x08, 0xfb, 0x85, 0x98, 0x69, 0x60, 0x01, 0x0f, // id = HEX_8('986960010')
      0x16, 0xfc, 0x02, 0x6d, 0x64, // xmlns = BINARY_8('md')
      0xf8, 0x01, // 1 child
      0xf8, 0x02, 0xed, 0xee, // LIST_8(2), DICTIONARY_1[238] = 'pair-device'
      0xf8, 0x02, // 2 refs
      0xf8, 0x02, 0xed, 0x50, 0xfc, ref1Bytes.length, ...ref1Bytes, // DICTIONARY_1[80] = 'ref'
      0xf8, 0x02, 0xed, 0x50, 0xfc, ref2Bytes.length, ...ref2Bytes,
    ])

    const decoded = BinaryProtocol.decode(realWireStanza)
    expect(decoded.tag).toBe('iq')
    expect(decoded.attrs.from).toBe('s.whatsapp.net')
    expect(decoded.attrs.type).toBe('set')
    expect(decoded.attrs.id).toBe('986960010')
    expect(decoded.attrs.xmlns).toBe('md')

    const pairDevice = BinaryProtocol.getChildNode(decoded, 'pair-device')
    expect(pairDevice).toBeDefined()
    const refs = BinaryProtocol.getChildrenNodes(pairDevice!, 'ref')
    expect(refs).toHaveLength(2)
    expect(Buffer.from(refs[0]!.content as Uint8Array).toString('utf-8')).toBe(ref1)
    expect(Buffer.from(refs[1]!.content as Uint8Array).toString('utf-8')).toBe(ref2)
  })

  it('deve emitir QR code e enviar ACK <iq type="result"> ao receber <iq type="set" xmlns="md"><pair-device> com ref em Uint8Array', () => {
    const creds = initAuthCreds()
    const sock = makeWASocket({
      auth: {
        creds,
        keys: {
          get: async () => ({}),
          set: async () => {},
        },
      },
      printQRInTerminal: false,
    })

    const sentNodes: BinaryNode[] = []
    vi.spyOn(sock.socket, 'sendNode').mockImplementation((node: BinaryNode) => {
      sentNodes.push(node)
    })

    const updates: ConnectionUpdate[] = []
    sock.on('connection.update', (update: ConnectionUpdate) => {
      updates.push(update)
    })

    const ref = '2@SampleLiveWhatsAppRefToken=='
    const pairDeviceStanza = BinaryProtocol.createNode(
      'iq',
      { from: 's.whatsapp.net', type: 'set', id: '986960010', xmlns: 'md' },
      [
        BinaryProtocol.createNode('pair-device', {}, [
          BinaryProtocol.createNode('ref', {}, new TextEncoder().encode(ref)),
        ]),
      ]
    )

    sock.socket.emit('node', pairDeviceStanza)

    const qrUpdate = updates.find((u) => Boolean(u.qr))
    expect(qrUpdate).toBeDefined()
    const expectedQr = [
      ref,
      Buffer.from(creds.noiseKey.public).toString('base64'),
      Buffer.from(creds.signedIdentityKey.public).toString('base64'),
      creds.advSecretKey,
    ].join(',')
    expect(qrUpdate!.qr).toBe(expectedQr)

    // Deve confirmar o IQ pair-device com <iq to="s.whatsapp.net" type="result" id="986960010" />
    expect(sentNodes).toContainEqual(
      BinaryProtocol.createNode('iq', {
        to: 's.whatsapp.net',
        type: 'result',
        id: '986960010',
      })
    )

    sock.disconnect()
  })

  it('deve desconectar com DisconnectError estruturado ao receber <failure> ou <stream:error>', () => {
    const creds = initAuthCreds()
    const sock = makeWASocket({
      auth: {
        creds,
        keys: {
          get: async () => ({}),
          set: async () => {},
        },
      },
      printQRInTerminal: false,
    })

    const updates: ConnectionUpdate[] = []
    sock.on('connection.update', (update: ConnectionUpdate) => {
      updates.push(update)
    })

    // 1. <failure reason="405" /> (versão rejeitada pelo servidor)
    sock.socket.emit('node', BinaryProtocol.createNode('failure', { reason: '405' }))
    const failUpdate = updates.pop()
    expect(failUpdate?.connection).toBe('close')
    expect(failUpdate?.lastDisconnect?.error).toBeInstanceOf(DisconnectError)
    expect((failUpdate?.lastDisconnect?.error as DisconnectError).statusCode).toBe(405)

    // 2. <stream:error code="515" /> (restart required pós-pareamento)
    sock.socket.emit('node', BinaryProtocol.createNode('stream:error', { code: '515' }))
    const restartUpdate = updates.pop()
    expect(restartUpdate?.connection).toBe('close')
    expect((restartUpdate?.lastDisconnect?.error as DisconnectError).statusCode).toBe(
      DisconnectReason.restartRequired
    )

    // 3. <stream:error><conflict type="replaced" /></stream:error>
    sock.socket.emit(
      'node',
      BinaryProtocol.createNode('stream:error', {}, [
        BinaryProtocol.createNode('conflict', { type: 'replaced' }),
      ])
    )
    const conflictUpdate = updates.pop()
    expect(conflictUpdate?.connection).toBe('close')
    expect((conflictUpdate?.lastDisconnect?.error as DisconnectError).statusCode).toBe(
      DisconnectReason.connectionReplaced
    )

    sock.disconnect()
  })
})
