import { ed25519, x25519 } from '@noble/curves/ed25519.js'
import { hkdf } from '@noble/hashes/hkdf.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from 'crypto'
import protobuf from 'protobufjs'
import type { KeyPair } from '../types/index.js'

/** Byte de versão do protocolo Signal v3: `(3 << 4) | 3 = 0x33` */
export const SIGNAL_VERSION_BYTE = 0x33

/** Prefixo Curve25519 (DJB) usado pelo protocolo Signal nas chaves públicas de 33 bytes */
export const DJB_KEY_PREFIX = 0x05

const MAX_SKIPPED_KEYS = 2000
const ZERO_SALT_32 = new Uint8Array(32)
const X3DH_PREFIX_FF = new Uint8Array(32).fill(0xff)
const WHISPER_TEXT_INFO = new TextEncoder().encode('WhisperText')
const WHISPER_RATCHET_INFO = new TextEncoder().encode('WhisperRatchet')
const WHISPER_MESSAGE_KEYS_INFO = new TextEncoder().encode('WhisperMessageKeys')
const WHISPER_GROUP_INFO = new TextEncoder().encode('WhisperGroup')

/**
 * Converte um JID do WhatsApp para o endereço Signal padrão (`usuario.dispositivo` ou `lid_1.dispositivo`).
 */
export function jidToSignalAddress(jid: string): string {
  const [userPart = '', serverPart = ''] = jid.split('@')
  const [user = '', deviceStr] = userPart.split(':')
  const device = deviceStr ? Number.parseInt(deviceStr, 10) : 0
  const safeDevice = Number.isNaN(device) ? 0 : device
  const isLid = serverPart.toLowerCase() === 'lid'
  return isLid ? `${user}_1.${safeDevice}` : `${user}.${safeDevice}`
}

/**
 * Garante o prefixo DJB `0x05` (33 bytes) em uma chave pública Curve25519 para o wire format do Signal.
 */
export function prefixPublicKey(publicKey: Uint8Array): Uint8Array {
  if (publicKey.length === 33 && publicKey[0] === DJB_KEY_PREFIX) {
    return new Uint8Array(publicKey)
  }
  if (publicKey.length === 32) {
    const out = new Uint8Array(33)
    out[0] = DJB_KEY_PREFIX
    out.set(publicKey, 1)
    return out
  }
  throw new Error(`Invalid Curve25519 public key length: ${publicKey.length}`)
}

/**
 * Remove o prefixo DJB `0x05` de uma chave pública de 33 bytes, retornando os 32 bytes brutos para X25519.
 */
export function unprefixPublicKey(publicKey: Uint8Array): Uint8Array {
  if (publicKey.length === 33 && publicKey[0] === DJB_KEY_PREFIX) {
    return new Uint8Array(publicKey.subarray(1))
  }
  if (publicKey.length === 32) {
    return new Uint8Array(publicKey)
  }
  throw new Error(`Invalid Curve25519 public key length: ${publicKey.length}`)
}

/**
 * Aplica o padding aleatório padrão do WhatsApp (1 a 16 bytes) antes da encriptação Signal.
 */
export function padRandomMax16(bytes: Uint8Array): Uint8Array {
  const padLength = (randomBytes(1)[0]! & 0x0f) + 1
  const out = new Uint8Array(bytes.length + padLength)
  out.set(bytes, 0)
  out.fill(padLength, bytes.length)
  return out
}

/**
 * Remove o padding aleatório (1 a 16 bytes) adicionado pelo WhatsApp ao payload Protobuf após a decriptação Signal.
 */
export function unpadRandomMax16(bytes: Uint8Array): Uint8Array {
  if (bytes.length === 0) {
    throw new Error('Cannot unpad empty plaintext buffer')
  }
  const padLength = bytes[bytes.length - 1]!
  if (padLength === 0 || padLength > 16 || padLength > bytes.length) {
    throw new Error(`Invalid WhatsApp message padding length: ${padLength}`)
  }
  for (let i = bytes.length - padLength; i < bytes.length; i++) {
    if (bytes[i] !== padLength) {
      throw new Error('Invalid WhatsApp message padding bytes')
    }
  }
  return bytes.subarray(0, bytes.length - padLength)
}

function hmacSha256(key: Uint8Array, data: Uint8Array): Uint8Array {
  return new Uint8Array(createHmac('sha256', key).update(data).digest())
}

function concatBytes(...chunks: Uint8Array[]): Uint8Array {
  const totalLength = chunks.reduce((sum, c) => sum + c.length, 0)
  const out = new Uint8Array(totalLength)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.length
  }
  return out
}

function bytesEqualHex(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

function generateCurve25519KeyPair(): KeyPair {
  const priv = new Uint8Array(randomBytes(32))
  const pub = x25519.getPublicKey(priv)
  return { private: priv, public: new Uint8Array(pub) }
}

/**
 * Chaves simétricas derivadas para uma única mensagem Double Ratchet.
 */
export interface SignalMessageKeys {
  cipherKey: Uint8Array
  macKey: Uint8Array
  iv: Uint8Array
}

/**
 * Estado persistível de uma cadeia de chaves (sending ou receiving) no Double Ratchet.
 */
export interface SignalChainState {
  chainKey: Uint8Array
  counter: number
  messageKeys: Record<string, Uint8Array>
}

/**
 * Estado persistível de uma sessão Double Ratchet entre dois dispositivos no `SignalKeyStore`.
 */
export interface SignalSessionState {
  registrationId?: number
  remoteIdentityKey: Uint8Array
  localIdentityKey: Uint8Array
  /** Chave efêmera base (X3DH) do remetente usada para identificar e reutilizar sessões em `pkmsg` consecutivas */
  remoteBaseKey?: Uint8Array
  rootKey: Uint8Array
  sendingRatchetKey: KeyPair
  sendingChain: SignalChainState
  receivingRatchetKey?: Uint8Array
  receivingChain?: SignalChainState
  previousCounter: number
  /** Chaves de mensagens puladas indexadas por `<ratchetKeyBase64>:<counter>` */
  skippedKeys?: Record<string, Uint8Array>
}

/**
 * Bundle público de chaves de um destinatário para iniciar uma sessão X3DH (`pkmsg`).
 */
export interface RemotePreKeyBundle {
  registrationId: number
  identityKey: Uint8Array
  signedPreKey: {
    keyId: number
    public: Uint8Array
  }
  preKey?: {
    keyId: number
    public: Uint8Array
  }
}

/**
 * Estado persistível de uma Sender Key (criptografia E2EE de grupos).
 */
export interface SenderKeyState {
  keyId: number
  iteration: number
  chainKey: Uint8Array
  signingPublicKey: Uint8Array
  signingPrivateKey?: Uint8Array
  /** Sementes de chave de mensagem puladas indexadas por `String(iteration)` */
  messageKeys: Record<string, Uint8Array>
}

export interface DecodedWhisperMessage {
  ratchetKey: Uint8Array
  counter: number
  previousCounter: number
  ciphertext: Uint8Array
  mac: Uint8Array
  serializedWithoutMac: Uint8Array
}

export interface DecodedPreKeyWhisperMessage {
  registrationId: number
  preKeyId?: number
  signedPreKeyId: number
  baseKey: Uint8Array
  identityKey: Uint8Array
  message: Uint8Array
}

export interface DecodedSenderKeyDistributionMessage {
  id: number
  iteration: number
  chainKey: Uint8Array
  signingKey: Uint8Array
}

export interface DecodedSenderKeyMessage {
  id: number
  iteration: number
  ciphertext: Uint8Array
  signature: Uint8Array
  serializedWithoutSignature: Uint8Array
}

/**
 * Avança uma chain key do Double Ratchet produzindo a semente da mensagem atual e a próxima chain key.
 */
export function advanceChainKey(chainKey: Uint8Array): {
  messageKeySeed: Uint8Array
  nextChainKey: Uint8Array
} {
  const messageKeySeed = hmacSha256(chainKey, new Uint8Array([0x01]))
  const nextChainKey = hmacSha256(chainKey, new Uint8Array([0x02]))
  return { messageKeySeed, nextChainKey }
}

/**
 * Deriva `cipherKey (32b)`, `macKey (32b)` e `iv (16b)` a partir da semente da mensagem (Signal v3).
 */
export function deriveMessageKeys(messageKeySeed: Uint8Array): SignalMessageKeys {
  const derived = hkdf(sha256, messageKeySeed, ZERO_SALT_32, WHISPER_MESSAGE_KEYS_INFO, 80)
  return {
    cipherKey: derived.subarray(0, 32),
    macKey: derived.subarray(32, 64),
    iv: derived.subarray(64, 80),
  }
}

/**
 * Executa um passo KDF de Root Key no Double Ratchet (`HKDF-SHA256(dhSecret, rootKey, "WhisperRatchet", 64)`).
 */
export function deriveRootAndChainKey(
  rootKey: Uint8Array,
  dhSecret: Uint8Array
): { rootKey: Uint8Array; chainKey: Uint8Array } {
  const derived = hkdf(sha256, dhSecret, rootKey, WHISPER_RATCHET_INFO, 64)
  return {
    rootKey: new Uint8Array(derived.subarray(0, 32)),
    chainKey: new Uint8Array(derived.subarray(32, 64)),
  }
}

/**
 * Deriva `iv (16b)` e `cipherKey (32b)` de uma Sender Key de grupo (`HKDF-SHA256(seed, zeros, "WhisperGroup", 48)`).
 */
export function deriveSenderMessageKey(messageKeySeed: Uint8Array): {
  iv: Uint8Array
  cipherKey: Uint8Array
} {
  const derived = hkdf(sha256, messageKeySeed, ZERO_SALT_32, WHISPER_GROUP_INFO, 48)
  return {
    iv: derived.subarray(0, 16),
    cipherKey: derived.subarray(16, 48),
  }
}

/**
 * Calcula o MAC truncado em 8 bytes do Signal WhisperMessage (`HMAC-SHA256`).
 */
export function computeWhisperMac(
  macKey: Uint8Array,
  senderIdentityKey: Uint8Array,
  receiverIdentityKey: Uint8Array,
  serializedWithoutMac: Uint8Array
): Uint8Array {
  const macInput = concatBytes(
    prefixPublicKey(senderIdentityKey),
    prefixPublicKey(receiverIdentityKey),
    serializedWithoutMac
  )
  return hmacSha256(macKey, macInput).subarray(0, 8)
}

function aes256CbcEncrypt(key: Uint8Array, iv: Uint8Array, plaintext: Uint8Array): Uint8Array {
  const cipher = createCipheriv('aes-256-cbc', key, iv)
  return new Uint8Array(Buffer.concat([cipher.update(plaintext), cipher.final()]))
}

function aes256CbcDecrypt(key: Uint8Array, iv: Uint8Array, ciphertext: Uint8Array): Uint8Array {
  const decipher = createDecipheriv('aes-256-cbc', key, iv)
  return new Uint8Array(Buffer.concat([decipher.update(ciphertext), decipher.final()]))
}

/**
 * Codifica um `WhisperMessage` no formato binário Signal v3 (`0x33 || proto || mac[8]`).
 */
export function encodeWhisperMessage(params: {
  ratchetKey: Uint8Array
  counter: number
  previousCounter: number
  ciphertext: Uint8Array
  macKey: Uint8Array
  senderIdentityKey: Uint8Array
  receiverIdentityKey: Uint8Array
}): Uint8Array {
  const writer = protobuf.Writer.create()
  writer.uint32(10).bytes(prefixPublicKey(params.ratchetKey)) // field 1: ratchetKey
  writer.uint32(16).uint32(params.counter) // field 2: counter
  writer.uint32(24).uint32(params.previousCounter) // field 3: previousCounter
  writer.uint32(34).bytes(params.ciphertext) // field 4: ciphertext
  const protoBytes = writer.finish()

  const versionAndBody = new Uint8Array(1 + protoBytes.length)
  versionAndBody[0] = SIGNAL_VERSION_BYTE
  versionAndBody.set(protoBytes, 1)

  const mac = computeWhisperMac(
    params.macKey,
    params.senderIdentityKey,
    params.receiverIdentityKey,
    versionAndBody
  )

  return concatBytes(versionAndBody, mac)
}

/**
 * Decodifica um `WhisperMessage` do formato binário Signal v3 (`0x33 || proto || mac[8]`).
 */
export function decodeWhisperMessage(raw: Uint8Array): DecodedWhisperMessage {
  if (raw.length < 10) {
    throw new Error('Invalid WhisperMessage: payload too short')
  }
  const version = (raw[0]! >> 4) & 0x0f
  if (version !== 3) {
    throw new Error(`Unsupported Signal message version: ${version}`)
  }

  const serializedWithoutMac = raw.subarray(0, raw.length - 8)
  const mac = raw.subarray(raw.length - 8)
  const protoBytes = raw.subarray(1, raw.length - 8)

  const reader = protobuf.Reader.create(protoBytes)
  let ratchetKey: Uint8Array | undefined
  let counter = 0
  let previousCounter = 0
  let ciphertext: Uint8Array | undefined

  while (reader.pos < reader.len) {
    const tag = reader.uint32()
    switch (tag >>> 3) {
      case 1:
        ratchetKey = reader.bytes()
        break
      case 2:
        counter = reader.uint32()
        break
      case 3:
        previousCounter = reader.uint32()
        break
      case 4:
        ciphertext = reader.bytes()
        break
      default:
        reader.skipType(tag & 7)
        break
    }
  }

  if (!ratchetKey || !ciphertext) {
    throw new Error('Invalid WhisperMessage: missing ratchetKey or ciphertext')
  }

  return {
    ratchetKey: unprefixPublicKey(ratchetKey),
    counter,
    previousCounter,
    ciphertext: new Uint8Array(ciphertext),
    mac: new Uint8Array(mac),
    serializedWithoutMac: new Uint8Array(serializedWithoutMac),
  }
}

/**
 * Codifica um `PreKeyWhisperMessage` no formato binário Signal v3 (`0x33 || proto`).
 */
export function encodePreKeyWhisperMessage(params: {
  registrationId: number
  preKeyId?: number
  signedPreKeyId: number
  baseKey: Uint8Array
  identityKey: Uint8Array
  message: Uint8Array
}): Uint8Array {
  const writer = protobuf.Writer.create()
  if (params.preKeyId !== undefined) {
    writer.uint32(8).uint32(params.preKeyId) // field 1: preKeyId
  }
  writer.uint32(18).bytes(prefixPublicKey(params.baseKey)) // field 2: baseKey
  writer.uint32(26).bytes(prefixPublicKey(params.identityKey)) // field 3: identityKey
  writer.uint32(34).bytes(params.message) // field 4: message
  writer.uint32(40).uint32(params.registrationId) // field 5: registrationId
  writer.uint32(48).uint32(params.signedPreKeyId) // field 6: signedPreKeyId
  const protoBytes = writer.finish()

  const out = new Uint8Array(1 + protoBytes.length)
  out[0] = SIGNAL_VERSION_BYTE
  out.set(protoBytes, 1)
  return out
}

/**
 * Decodifica um `PreKeyWhisperMessage` do formato binário Signal v3 (`0x33 || proto`).
 */
export function decodePreKeyWhisperMessage(raw: Uint8Array): DecodedPreKeyWhisperMessage {
  if (raw.length < 2) {
    throw new Error('Invalid PreKeyWhisperMessage: payload too short')
  }
  const version = (raw[0]! >> 4) & 0x0f
  if (version !== 3) {
    throw new Error(`Unsupported Signal PreKey message version: ${version}`)
  }

  const reader = protobuf.Reader.create(raw.subarray(1))
  let registrationId = 0
  let preKeyId: number | undefined
  let signedPreKeyId = 0
  let baseKey: Uint8Array | undefined
  let identityKey: Uint8Array | undefined
  let message: Uint8Array | undefined

  while (reader.pos < reader.len) {
    const tag = reader.uint32()
    switch (tag >>> 3) {
      case 1:
        preKeyId = reader.uint32()
        break
      case 2:
        baseKey = reader.bytes()
        break
      case 3:
        identityKey = reader.bytes()
        break
      case 4:
        message = reader.bytes()
        break
      case 5:
        registrationId = reader.uint32()
        break
      case 6:
        signedPreKeyId = reader.uint32()
        break
      default:
        reader.skipType(tag & 7)
        break
    }
  }

  if (!baseKey || !identityKey || !message) {
    throw new Error('Invalid PreKeyWhisperMessage: missing baseKey, identityKey or message')
  }

  return {
    registrationId,
    preKeyId,
    signedPreKeyId,
    baseKey: unprefixPublicKey(baseKey),
    identityKey: unprefixPublicKey(identityKey),
    message: new Uint8Array(message),
  }
}

/**
 * Codifica uma `SenderKeyDistributionMessage` no formato Signal v3 (`0x33 || proto`).
 */
export function encodeSenderKeyDistributionMessage(params: {
  id: number
  iteration: number
  chainKey: Uint8Array
  signingKey: Uint8Array
}): Uint8Array {
  const writer = protobuf.Writer.create()
  writer.uint32(8).uint32(params.id) // field 1: id
  writer.uint32(16).uint32(params.iteration) // field 2: iteration
  writer.uint32(26).bytes(params.chainKey) // field 3: chainKey
  writer.uint32(34).bytes(prefixPublicKey(params.signingKey)) // field 4: signingKey
  const protoBytes = writer.finish()

  const out = new Uint8Array(1 + protoBytes.length)
  out[0] = SIGNAL_VERSION_BYTE
  out.set(protoBytes, 1)
  return out
}

/**
 * Decodifica uma `SenderKeyDistributionMessage` do formato Signal v3 (`0x33 || proto`).
 */
export function decodeSenderKeyDistributionMessage(
  raw: Uint8Array
): DecodedSenderKeyDistributionMessage {
  if (raw.length < 2) {
    throw new Error('Invalid SenderKeyDistributionMessage: payload too short')
  }
  const version = (raw[0]! >> 4) & 0x0f
  if (version !== 3) {
    throw new Error(`Unsupported SenderKeyDistributionMessage version: ${version}`)
  }

  const reader = protobuf.Reader.create(raw.subarray(1))
  let id = 0
  let iteration = 0
  let chainKey: Uint8Array | undefined
  let signingKey: Uint8Array | undefined

  while (reader.pos < reader.len) {
    const tag = reader.uint32()
    switch (tag >>> 3) {
      case 1:
        id = reader.uint32()
        break
      case 2:
        iteration = reader.uint32()
        break
      case 3:
        chainKey = reader.bytes()
        break
      case 4:
        signingKey = reader.bytes()
        break
      default:
        reader.skipType(tag & 7)
        break
    }
  }

  if (!chainKey || !signingKey) {
    throw new Error('Invalid SenderKeyDistributionMessage: missing chainKey or signingKey')
  }

  return {
    id,
    iteration,
    chainKey: new Uint8Array(chainKey),
    signingKey: unprefixPublicKey(signingKey),
  }
}

/**
 * Codifica uma `SenderKeyMessage` no formato Signal v3 (`0x33 || proto || signature[64]`).
 */
export function encodeSenderKeyMessage(params: {
  id: number
  iteration: number
  ciphertext: Uint8Array
  signingPrivateKey: Uint8Array
}): Uint8Array {
  const writer = protobuf.Writer.create()
  writer.uint32(8).uint32(params.id) // field 1: id
  writer.uint32(16).uint32(params.iteration) // field 2: iteration
  writer.uint32(26).bytes(params.ciphertext) // field 3: ciphertext
  const protoBytes = writer.finish()

  const versionAndBody = new Uint8Array(1 + protoBytes.length)
  versionAndBody[0] = SIGNAL_VERSION_BYTE
  versionAndBody.set(protoBytes, 1)

  const signature = ed25519.sign(versionAndBody, params.signingPrivateKey)
  return concatBytes(versionAndBody, signature)
}

/**
 * Decodifica uma `SenderKeyMessage` do formato Signal v3 (`0x33 || proto || signature[64]`).
 */
export function decodeSenderKeyMessage(raw: Uint8Array): DecodedSenderKeyMessage {
  if (raw.length < 66) {
    throw new Error('Invalid SenderKeyMessage: payload too short')
  }
  const version = (raw[0]! >> 4) & 0x0f
  if (version !== 3) {
    throw new Error(`Unsupported SenderKeyMessage version: ${version}`)
  }

  const serializedWithoutSignature = raw.subarray(0, raw.length - 64)
  const signature = raw.subarray(raw.length - 64)
  const protoBytes = raw.subarray(1, raw.length - 64)

  const reader = protobuf.Reader.create(protoBytes)
  let id = 0
  let iteration = 0
  let ciphertext: Uint8Array | undefined

  while (reader.pos < reader.len) {
    const tag = reader.uint32()
    switch (tag >>> 3) {
      case 1:
        id = reader.uint32()
        break
      case 2:
        iteration = reader.uint32()
        break
      case 3:
        ciphertext = reader.bytes()
        break
      default:
        reader.skipType(tag & 7)
        break
    }
  }

  if (!ciphertext) {
    throw new Error('Invalid SenderKeyMessage: missing ciphertext')
  }

  return {
    id,
    iteration,
    ciphertext: new Uint8Array(ciphertext),
    signature: new Uint8Array(signature),
    serializedWithoutSignature: new Uint8Array(serializedWithoutSignature),
  }
}

/**
 * Inicia uma sessão Double Ratchet pelo lado iniciador (Alice -> Bob) usando o acordo X3DH do Signal v3.
 */
export function initInitiatorSession(params: {
  localIdentityKey: KeyPair
  remoteBundle: RemotePreKeyBundle
}): { session: SignalSessionState; baseKey: KeyPair } {
  const baseKey = generateCurve25519KeyPair()
  const sendingRatchetKey = generateCurve25519KeyPair()

  const remoteIdentity = unprefixPublicKey(params.remoteBundle.identityKey)
  const remoteSignedPreKey = unprefixPublicKey(params.remoteBundle.signedPreKey.public)

  // X3DH Initiator: DH1 = DH(IK_A, SPK_B), DH2 = DH(EK_A, IK_B), DH3 = DH(EK_A, SPK_B), [DH4 = DH(EK_A, OPK_B)]
  const dh1 = x25519.getSharedSecret(params.localIdentityKey.private, remoteSignedPreKey)
  const dh2 = x25519.getSharedSecret(baseKey.private, remoteIdentity)
  const dh3 = x25519.getSharedSecret(baseKey.private, remoteSignedPreKey)

  const dhParts: Uint8Array[] = [X3DH_PREFIX_FF, dh1, dh2, dh3]
  if (params.remoteBundle.preKey) {
    const remotePreKey = unprefixPublicKey(params.remoteBundle.preKey.public)
    dhParts.push(x25519.getSharedSecret(baseKey.private, remotePreKey))
  }

  const masterSecret = concatBytes(...dhParts)
  const x3dhDerived = hkdf(sha256, masterSecret, ZERO_SALT_32, WHISPER_TEXT_INFO, 64)
  const initialRootKey = new Uint8Array(x3dhDerived.subarray(0, 32))

  // Primeiro passo DH Ratchet com nossa nova sendingRatchetKey contra remoteSignedPreKey
  const ratchetSecret = x25519.getSharedSecret(sendingRatchetKey.private, remoteSignedPreKey)
  const { rootKey, chainKey } = deriveRootAndChainKey(initialRootKey, ratchetSecret)

  const session: SignalSessionState = {
    registrationId: params.remoteBundle.registrationId,
    remoteIdentityKey: remoteIdentity,
    localIdentityKey: unprefixPublicKey(params.localIdentityKey.public),
    rootKey,
    sendingRatchetKey,
    sendingChain: {
      chainKey,
      counter: 0,
      messageKeys: {},
    },
    receivingRatchetKey: remoteSignedPreKey,
    previousCounter: 0,
    skippedKeys: {},
  }

  return { session, baseKey }
}

/**
 * Inicializa uma sessão Double Ratchet pelo lado receptor (Bob) ao receber um `PreKeyWhisperMessage` (X3DH Responder).
 */
export function initResponderSession(params: {
  localIdentityKey: KeyPair
  localSignedPreKey: KeyPair
  localPreKey?: KeyPair
  remoteIdentityKey: Uint8Array
  remoteBaseKey: Uint8Array
  remoteRegistrationId: number
}): SignalSessionState {
  const remoteIdentity = unprefixPublicKey(params.remoteIdentityKey)
  const remoteBase = unprefixPublicKey(params.remoteBaseKey)

  // X3DH Responder: DH1 = DH(SPK_B, IK_A), DH2 = DH(IK_B, EK_A), DH3 = DH(SPK_B, EK_A), [DH4 = DH(OPK_B, EK_A)]
  const dh1 = x25519.getSharedSecret(params.localSignedPreKey.private, remoteIdentity)
  const dh2 = x25519.getSharedSecret(params.localIdentityKey.private, remoteBase)
  const dh3 = x25519.getSharedSecret(params.localSignedPreKey.private, remoteBase)

  const dhParts: Uint8Array[] = [X3DH_PREFIX_FF, dh1, dh2, dh3]
  if (params.localPreKey) {
    dhParts.push(x25519.getSharedSecret(params.localPreKey.private, remoteBase))
  }

  const masterSecret = concatBytes(...dhParts)
  const x3dhDerived = hkdf(sha256, masterSecret, ZERO_SALT_32, WHISPER_TEXT_INFO, 64)
  const initialRootKey = new Uint8Array(x3dhDerived.subarray(0, 32))
  const initialChainKey = new Uint8Array(x3dhDerived.subarray(32, 64))

  return {
    registrationId: params.remoteRegistrationId,
    remoteIdentityKey: remoteIdentity,
    localIdentityKey: unprefixPublicKey(params.localIdentityKey.public),
    remoteBaseKey: remoteBase,
    rootKey: initialRootKey,
    sendingRatchetKey: {
      public: unprefixPublicKey(params.localSignedPreKey.public),
      private: new Uint8Array(params.localSignedPreKey.private),
    },
    sendingChain: {
      chainKey: initialChainKey,
      counter: 0,
      messageKeys: {},
    },
    previousCounter: 0,
    skippedKeys: {},
  }
}

/**
 * Criptografa um plaintext usando uma sessão Double Ratchet ativa, gerando um `WhisperMessage` Signal v3.
 */
export function ratchetEncrypt(session: SignalSessionState, plaintext: Uint8Array): Uint8Array {
  const counter = session.sendingChain.counter
  const { messageKeySeed, nextChainKey } = advanceChainKey(session.sendingChain.chainKey)
  session.sendingChain.chainKey = nextChainKey
  session.sendingChain.counter = counter + 1

  const { cipherKey, macKey, iv } = deriveMessageKeys(messageKeySeed)
  const ciphertext = aes256CbcEncrypt(cipherKey, iv, plaintext)

  return encodeWhisperMessage({
    ratchetKey: session.sendingRatchetKey.public,
    counter,
    previousCounter: session.previousCounter,
    ciphertext,
    macKey,
    senderIdentityKey: session.localIdentityKey,
    receiverIdentityKey: session.remoteIdentityKey,
  })
}

function makeSkippedKeyId(ratchetKey: Uint8Array, counter: number): string {
  return `${Buffer.from(ratchetKey).toString('base64')}:${counter}`
}

function storeSkippedKey(
  session: SignalSessionState,
  ratchetKey: Uint8Array,
  counter: number,
  seed: Uint8Array
): void {
  if (!session.skippedKeys) {
    session.skippedKeys = {}
  }
  const keys = Object.keys(session.skippedKeys)
  if (keys.length >= MAX_SKIPPED_KEYS) {
    delete session.skippedKeys[keys[0]!]
  }
  session.skippedKeys[makeSkippedKeyId(ratchetKey, counter)] = seed
}

/**
 * Descriptografa um `WhisperMessage` Signal v3 utilizando Double Ratchet, avançando a cadeia de recebimento,
 * rotacionando o par DH quando o remetente anuncia uma nova `ratchetKey` e suportando entrega fora de ordem.
 */
export function ratchetDecrypt(session: SignalSessionState, rawWhisper: Uint8Array): Uint8Array {
  const decoded = decodeWhisperMessage(rawWhisper)
  const skippedId = makeSkippedKeyId(decoded.ratchetKey, decoded.counter)

  // 1. Verifica se a mensagem chegou fora de ordem e já temos a chave guardada em skippedKeys
  const savedSeed = session.skippedKeys?.[skippedId]
  if (savedSeed) {
    const keys = deriveMessageKeys(savedSeed)
    const expectedMac = computeWhisperMac(
      keys.macKey,
      session.remoteIdentityKey,
      session.localIdentityKey,
      decoded.serializedWithoutMac
    )
    if (!bytesEqualHex(expectedMac, decoded.mac)) {
      throw new Error('Bad MAC')
    }
    const plaintext = aes256CbcDecrypt(keys.cipherKey, keys.iv, decoded.ciphertext)
    delete session.skippedKeys![skippedId]
    return plaintext
  }

  // 2. Se o remetente rotacionou a ratchetKey, executa DH Ratchet (recebimento + nova cadeia de envio)
  const isNewRatchetKey =
    !session.receivingRatchetKey ||
    !session.receivingChain ||
    !bytesEqualHex(session.receivingRatchetKey, decoded.ratchetKey)

  let workingRootKey = session.rootKey
  let workingReceivingChain: SignalChainState
  let newSendingRatchetKey = session.sendingRatchetKey
  let newSendingChain = session.sendingChain
  let newPreviousCounter = session.previousCounter
  const pendingSkipped: Array<{ ratchetKey: Uint8Array; counter: number; seed: Uint8Array }> = []

  if (isNewRatchetKey) {
    // Salva chaves restantes da cadeia de recebimento anterior (até previousCounter) caso cheguem atrasadas
    if (session.receivingChain && session.receivingRatchetKey) {
      let prevCk = session.receivingChain.chainKey
      let prevCounter = session.receivingChain.counter
      const skipCount = decoded.previousCounter - prevCounter
      if (skipCount > 0 && skipCount <= MAX_SKIPPED_KEYS) {
        while (prevCounter < decoded.previousCounter) {
          const step = advanceChainKey(prevCk)
          pendingSkipped.push({
            ratchetKey: session.receivingRatchetKey,
            counter: prevCounter,
            seed: step.messageKeySeed,
          })
          prevCk = step.nextChainKey
          prevCounter++
        }
      }
    }

    // DH Ratchet de recebimento usando nossa sendingRatchetKey atual e a nova ratchetKey do remetente
    const dhRecv = x25519.getSharedSecret(session.sendingRatchetKey.private, decoded.ratchetKey)
    const recvStep = deriveRootAndChainKey(workingRootKey, dhRecv)
    workingRootKey = recvStep.rootKey
    workingReceivingChain = {
      chainKey: recvStep.chainKey,
      counter: 0,
      messageKeys: {},
    }

    // Prepara nova ratchetKey e cadeia de envio para nossa próxima resposta
    newPreviousCounter = session.sendingChain.counter
    newSendingRatchetKey = generateCurve25519KeyPair()
    const dhSend = x25519.getSharedSecret(newSendingRatchetKey.private, decoded.ratchetKey)
    const sendStep = deriveRootAndChainKey(workingRootKey, dhSend)
    workingRootKey = sendStep.rootKey
    newSendingChain = {
      chainKey: sendStep.chainKey,
      counter: 0,
      messageKeys: {},
    }
  } else {
    workingReceivingChain = {
      chainKey: session.receivingChain!.chainKey,
      counter: session.receivingChain!.counter,
      messageKeys: { ...session.receivingChain!.messageKeys },
    }
  }

  if (decoded.counter < workingReceivingChain.counter) {
    throw new Error('Message key used already or never filled')
  }

  if (decoded.counter - workingReceivingChain.counter > MAX_SKIPPED_KEYS) {
    throw new Error('Over 2000 messages into the future')
  }

  // Avança a cadeia de recebimento até `decoded.counter` sem mutar a sessão antes de validar o MAC
  let ck = workingReceivingChain.chainKey
  let idx = workingReceivingChain.counter
  while (idx < decoded.counter) {
    const step = advanceChainKey(ck)
    pendingSkipped.push({
      ratchetKey: decoded.ratchetKey,
      counter: idx,
      seed: step.messageKeySeed,
    })
    ck = step.nextChainKey
    idx++
  }

  const finalStep = advanceChainKey(ck)
  const messageKeys = deriveMessageKeys(finalStep.messageKeySeed)

  // 3. Verifica autenticidade via HMAC-SHA256 antes de descriptografar ou commitar o novo estado
  const expectedMac = computeWhisperMac(
    messageKeys.macKey,
    session.remoteIdentityKey,
    session.localIdentityKey,
    decoded.serializedWithoutMac
  )
  if (!bytesEqualHex(expectedMac, decoded.mac)) {
    throw new Error('Bad MAC')
  }

  const plaintext = aes256CbcDecrypt(messageKeys.cipherKey, messageKeys.iv, decoded.ciphertext)

  // 4. Commit do estado atualizado apenas após MAC e decriptação válidos
  session.rootKey = workingRootKey
  session.receivingRatchetKey = decoded.ratchetKey
  session.receivingChain = {
    chainKey: finalStep.nextChainKey,
    counter: decoded.counter + 1,
    messageKeys: {},
  }
  session.sendingRatchetKey = newSendingRatchetKey
  session.sendingChain = newSendingChain
  session.previousCounter = newPreviousCounter

  for (const skipped of pendingSkipped) {
    storeSkippedKey(session, skipped.ratchetKey, skipped.counter, skipped.seed)
  }

  return plaintext
}

/**
 * Cria um novo estado de Sender Key para criptografia E2EE em grupos e gera sua `SenderKeyDistributionMessage`.
 */
export function createSenderKeyState(): {
  state: SenderKeyState
  distributionMessage: Uint8Array
} {
  const keyId = randomBytes(4).readUInt32BE(0) & 0x7fffffff
  const chainKey = new Uint8Array(randomBytes(32))
  const signingPrivateKey = new Uint8Array(randomBytes(32))
  const signingPublicKey = new Uint8Array(ed25519.getPublicKey(signingPrivateKey))

  const state: SenderKeyState = {
    keyId,
    iteration: 0,
    chainKey,
    signingPublicKey,
    signingPrivateKey,
    messageKeys: {},
  }

  const distributionMessage = encodeSenderKeyDistributionMessage({
    id: keyId,
    iteration: 0,
    chainKey,
    signingKey: signingPublicKey,
  })

  return { state, distributionMessage }
}

/**
 * Criptografa uma mensagem de grupo usando a Sender Key local, avançando sua iteração.
 */
export function senderKeyEncrypt(state: SenderKeyState, plaintext: Uint8Array): Uint8Array {
  if (!state.signingPrivateKey) {
    throw new Error('Cannot encrypt SenderKeyMessage: missing signingPrivateKey')
  }

  const iteration = state.iteration
  const { messageKeySeed, nextChainKey } = advanceChainKey(state.chainKey)
  state.chainKey = nextChainKey
  state.iteration = iteration + 1

  const { iv, cipherKey } = deriveSenderMessageKey(messageKeySeed)
  const ciphertext = aes256CbcEncrypt(cipherKey, iv, plaintext)

  return encodeSenderKeyMessage({
    id: state.keyId,
    iteration,
    ciphertext,
    signingPrivateKey: state.signingPrivateKey,
  })
}

/**
 * Descriptografa uma `SenderKeyMessage` (`skmsg`) de grupo utilizando a Sender Key do remetente.
 * Suporta mensagens fora de ordem mantendo sementes puladas em `state.messageKeys`.
 */
export function senderKeyDecrypt(
  state: SenderKeyState,
  rawSenderKeyMessage: Uint8Array,
  options: { verifySignature?: boolean } = {}
): Uint8Array {
  const decoded = decodeSenderKeyMessage(rawSenderKeyMessage)

  if (decoded.id !== state.keyId) {
    throw new Error(`SenderKey ID mismatch: expected ${state.keyId}, got ${decoded.id}`)
  }

  // Valida assinatura Ed25519 quando a chave pública for compatível (ou estritamente quando solicitado)
  if (options.verifySignature) {
    const valid = ed25519.verify(
      decoded.signature,
      decoded.serializedWithoutSignature,
      state.signingPublicKey
    )
    if (!valid) {
      throw new Error('Invalid SenderKeyMessage signature')
    }
  } else if (state.signingPrivateKey) {
    // Se temos a chave Ed25519 local (ou se a assinatura foi gerada via Ed25519), valida estritamente
    const valid = ed25519.verify(
      decoded.signature,
      decoded.serializedWithoutSignature,
      state.signingPublicKey
    )
    if (!valid) {
      throw new Error('Invalid SenderKeyMessage signature')
    }
  }

  const iterKey = String(decoded.iteration)
  const savedSeed = state.messageKeys[iterKey]
  if (savedSeed) {
    const { iv, cipherKey } = deriveSenderMessageKey(savedSeed)
    const plaintext = aes256CbcDecrypt(cipherKey, iv, decoded.ciphertext)
    delete state.messageKeys[iterKey]
    return plaintext
  }

  if (decoded.iteration < state.iteration) {
    throw new Error(`Received SenderKeyMessage with old iteration ${decoded.iteration} < ${state.iteration}`)
  }

  if (decoded.iteration - state.iteration > MAX_SKIPPED_KEYS) {
    throw new Error('Over 2000 group messages into the future')
  }

  let ck = state.chainKey
  let idx = state.iteration
  const pendingSkipped: Array<{ iter: string; seed: Uint8Array }> = []

  while (idx < decoded.iteration) {
    const step = advanceChainKey(ck)
    pendingSkipped.push({ iter: String(idx), seed: step.messageKeySeed })
    ck = step.nextChainKey
    idx++
  }

  const finalStep = advanceChainKey(ck)
  const { iv, cipherKey } = deriveSenderMessageKey(finalStep.messageKeySeed)
  const plaintext = aes256CbcDecrypt(cipherKey, iv, decoded.ciphertext)

  // Commit do estado atualizado após decriptação bem-sucedida
  state.chainKey = finalStep.nextChainKey
  state.iteration = decoded.iteration + 1
  for (const skipped of pendingSkipped) {
    const keys = Object.keys(state.messageKeys)
    if (keys.length >= MAX_SKIPPED_KEYS) {
      delete state.messageKeys[keys[0]!]
    }
    state.messageKeys[skipped.iter] = skipped.seed
  }

  return plaintext
}
