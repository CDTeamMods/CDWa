import protobuf from 'protobufjs'
import { CryptoEngine } from './index.js'
import { sha256 } from '@noble/hashes/sha2.js'
import type { KeyPair } from '../types/index.js'

/**
 * Identificador do padrão Noise Protocol utilizado pelo WhatsApp Web.
 */
export const NOISE_PROTOCOL_NAME = 'Noise_XX_25519_AESGCM_SHA256'

/**
 * Versão atual do dicionário WABinary utilizado no cabeçalho Noise do WhatsApp Web.
 */
export const WA_DICT_VERSION = 3

/**
 * Cabeçalho e prólogo oficial do WhatsApp para o handshake Noise ("WA\x06\x03").
 */
export const WA_NOISE_HEADER = new Uint8Array([87, 65, 6, WA_DICT_VERSION]) // "WA\x06\x03"

/**
 * Encapsula um payload binário com cabeçalho de tamanho de 3 bytes Big Endian
 * (e prólogo opcional, como `WA_NOISE_HEADER` na primeira mensagem do handshake).
 *
 * @param payload - Bytes do payload a enquadrar.
 * @param prefix - Prefixo opcional (ex: `WA_NOISE_HEADER`).
 * @returns Frame binário pronto para envio no WebSocket do WhatsApp.
 */
export function frameNoisePayload(payload: Uint8Array, prefix?: Uint8Array): Uint8Array {
  const prefixLen = prefix ? prefix.length : 0
  const length = payload.length
  const frame = new Uint8Array(prefixLen + 3 + length)
  if (prefix) {
    frame.set(prefix, 0)
  }
  frame[prefixLen] = (length >> 16) & 0xff
  frame[prefixLen + 1] = (length >> 8) & 0xff
  frame[prefixLen + 2] = length & 0xff
  frame.set(payload, prefixLen + 3)
  return frame
}

function encodeClientHelloHandshake(ephemeral: Uint8Array): Uint8Array {
  // HandshakeMessage { ClientHello clientHello = 2; }
  // ClientHello { bytes ephemeral = 1; }
  const clientHelloWriter = protobuf.Writer.create()
  clientHelloWriter.uint32((1 << 3) | 2).bytes(ephemeral)

  const handshakeWriter = protobuf.Writer.create()
  handshakeWriter.uint32((2 << 3) | 2).bytes(clientHelloWriter.finish())
  return handshakeWriter.finish()
}

function decodeServerHelloHandshake(payload: Uint8Array): {
  ephemeral: Uint8Array
  static: Uint8Array
  payload: Uint8Array
} {
  // HandshakeMessage { ServerHello serverHello = 3; }
  // ServerHello { bytes ephemeral = 1; bytes static = 2; bytes payload = 3; }
  const reader = protobuf.Reader.create(payload)
  let serverHelloBytes: Uint8Array | null = null

  while (reader.pos < reader.len) {
    const tag = reader.uint32()
    const fieldNumber = tag >>> 3
    if (fieldNumber === 3 && (tag & 7) === 2) {
      serverHelloBytes = reader.bytes()
    } else {
      reader.skipType(tag & 7)
    }
  }

  if (!serverHelloBytes) {
    throw new Error('Missing serverHello in WhatsApp HandshakeMessage')
  }

  const shReader = protobuf.Reader.create(serverHelloBytes)
  let ephemeral: Uint8Array = new Uint8Array(0)
  let serverStatic: Uint8Array = new Uint8Array(0)
  let certPayload: Uint8Array = new Uint8Array(0)

  while (shReader.pos < shReader.len) {
    const tag = shReader.uint32()
    const fieldNumber = tag >>> 3
    if (fieldNumber === 1 && (tag & 7) === 2) {
      ephemeral = shReader.bytes()
    } else if (fieldNumber === 2 && (tag & 7) === 2) {
      serverStatic = shReader.bytes()
    } else if (fieldNumber === 3 && (tag & 7) === 2) {
      certPayload = shReader.bytes()
    } else {
      shReader.skipType(tag & 7)
    }
  }

  if (ephemeral.length !== 32) {
    throw new Error(`Invalid ServerHello ephemeral key length: expected 32, got ${ephemeral.length}`)
  }
  if (serverStatic.length < 48) {
    throw new Error(`Invalid ServerHello static key length: expected at least 48, got ${serverStatic.length}`)
  }

  return {
    ephemeral,
    static: serverStatic,
    payload: certPayload,
  }
}

function encodeClientFinishHandshake(
  encryptedStatic: Uint8Array,
  encryptedPayload: Uint8Array
): Uint8Array {
  // HandshakeMessage { ClientFinish clientFinish = 4; }
  // ClientFinish { bytes static = 1; bytes payload = 2; }
  const clientFinishWriter = protobuf.Writer.create()
  clientFinishWriter.uint32((1 << 3) | 2).bytes(encryptedStatic)
  clientFinishWriter.uint32((2 << 3) | 2).bytes(encryptedPayload)

  const handshakeWriter = protobuf.Writer.create()
  handshakeWriter.uint32((4 << 3) | 2).bytes(clientFinishWriter.finish())
  return handshakeWriter.finish()
}

/**
 * Estado da cifra simétrica do Noise com contador sequencial (Nonce).
 *
 * Gerencia a encriptação e decriptação de stanzas com incremento automático de nonce
 * e associação de dados autenticados (AD).
 */
export class NoiseCipherState {
  private key: Uint8Array | null = null
  private nonce = 0

  /**
   * Cria uma instância da cifra com ou sem chave pré-estabelecida.
   *
   * @param key - Chave simétrica inicial (32 bytes) opcional.
   */
  constructor(key?: Uint8Array) {
    if (key) {
      this.key = key
    }
  }

  /**
   * Indica se a cifra simétrica possui uma chave definida.
   *
   * @returns `true` se possuir chave ativa, caso contrário `false`.
   */
  hasKey(): boolean {
    return this.key !== null
  }

  /**
   * Define uma nova chave simétrica e reseta o contador de nonce para zero.
   *
   * @param key - Nova chave de 32 bytes.
   */
  setKey(key: Uint8Array): void {
    this.key = key
    this.nonce = 0
  }

  /**
   * Criptografa dados em texto plano utilizando AES-GCM com os dados autenticados (AD) fornecidos,
   * incrementando sequencialmente o contador interno de nonce.
   *
   * @param ad - Dados autenticados adicionais (AD / Hash do handshake).
   * @param plaintext - Mensagem a ser cifrada.
   * @returns Texto cifrado com a tag de autenticação.
   */
  encryptWithAd(ad: Uint8Array, plaintext: Uint8Array): Uint8Array {
    if (!this.key) {
      return plaintext
    }
    const iv = this.generateNonceBuffer(this.nonce)
    this.nonce += 1
    return CryptoEngine.aesGcmEncrypt(this.key, plaintext, iv, ad)
  }

  /**
   * Descriptografa dados cifrados utilizando AES-GCM com os dados autenticados (AD) fornecidos,
   * incrementando sequencialmente o contador de nonce.
   *
   * @param ad - Dados autenticados adicionais (AD / Hash do handshake).
   * @param ciphertext - Texto cifrado com tag a ser decifrado.
   * @returns Mensagem decodificada em texto plano.
   */
  decryptWithAd(ad: Uint8Array, ciphertext: Uint8Array): Uint8Array {
    if (!this.key) {
      return ciphertext
    }
    const iv = this.generateNonceBuffer(this.nonce)
    this.nonce += 1
    return CryptoEngine.aesGcmDecrypt(this.key, ciphertext, iv, ad)
  }

  /**
   * Converte o contador numérico de nonce em um buffer de 12 bytes no formato Big Endian.
   *
   * @param nonce - Contador inteiro sequencial.
   * @returns Buffer de 12 bytes representando o IV.
   * @internal
   */
  private generateNonceBuffer(nonce: number): Uint8Array {
    const buffer = new Uint8Array(12)
    const view = new DataView(buffer.buffer)
    // 4 bytes zerados + inteiro 64-bit Big Endian nos últimos 8 bytes
    view.setUint32(4, Math.floor(nonce / 0x100000000), false)
    view.setUint32(8, nonce >>> 0, false)
    return buffer
  }
}

/**
 * Máquina de estado do Noise XX Handshake para o WhatsApp Web.
 *
 * Executa as 3 etapas de troca de chaves encapsuladas em Protobuf `HandshakeMessage`:
 * 1. -> e (ClientHello precedido pelo prólogo WA e tamanho de 3 bytes)
 * 2. <- e, ee, s, es (ServerHello recebido do servidor)
 * 3. -> s, se (ClientFinish com chave estática e ClientPayload, derivando chaves de transporte)
 */
export class NoiseHandshake {
  private symmetricState: {
    h: Uint8Array
    ck: Uint8Array
    cipher: NoiseCipherState
  }
  private localEphemeral: KeyPair
  private localStatic: KeyPair
  private remoteEphemeral: Uint8Array | null = null
  private remoteStatic: Uint8Array | null = null

  /**
   * Inicializa o processo de handshake Noise XX com a chave de identidade estática do cliente.
   *
   * @param localStaticKey - Par de chaves Curve25519 estático local.
   */
  constructor(localStaticKey: KeyPair) {
    this.localStatic = localStaticKey
    this.localEphemeral = CryptoEngine.generateKeyPair()

    // Especificação Noise (Seção 5.2): nomes <= 32 bytes são preenchidos com zeros à direita;
    // nomes > 32 bytes são reduzidos via SHA-256.
    const protocolNameBytes = new TextEncoder().encode(NOISE_PROTOCOL_NAME)
    let initialHash: Uint8Array
    if (protocolNameBytes.length <= 32) {
      initialHash = new Uint8Array(32)
      initialHash.set(protocolNameBytes, 0)
    } else {
      initialHash = sha256(protocolNameBytes)
    }

    this.symmetricState = {
      h: new Uint8Array(initialHash),
      ck: new Uint8Array(initialHash),
      cipher: new NoiseCipherState(),
    }

    // Mistura o prólogo inicial do WhatsApp (WA_NOISE_HEADER) no hash
    this.mixHash(WA_NOISE_HEADER)
  }

  /**
   * Concatena dados ao hash de handshake atual e recalcula o SHA-256 (mixHash).
   *
   * @param data - Dados a serem incorporados no hash de autenticação do handshake.
   * @internal
   */
  private mixHash(data: Uint8Array): void {
    const merged = new Uint8Array(this.symmetricState.h.length + data.length)
    merged.set(this.symmetricState.h, 0)
    merged.set(data, this.symmetricState.h.length)
    this.symmetricState.h = sha256(merged)
  }

  /**
   * Atualiza a chaining key (ck) e deriva nova chave simétrica utilizando HKDF (mixKey).
   *
   * @param data - Material de chave gerado por Diffie-Hellman.
   * @internal
   */
  private mixKey(data: Uint8Array): void {
    // HKDF-Extract e Expand com Chaining Key
    const derived = CryptoEngine.deriveKey(data, '', this.symmetricState.ck, 64)
    this.symmetricState.ck = derived.slice(0, 32)
    const tempK = derived.slice(32, 64)
    this.symmetricState.cipher.setKey(tempK)
  }

  /**
   * Passo 1: Inicia o Handshake enviando o prólogo `WA_NOISE_HEADER` + frame de 3 bytes +
   * Protobuf `HandshakeMessage.clientHello` com a chave efêmera local (`e`).
   *
   * @returns Frame binário pronto para envio ao servidor WhatsApp Web.
   */
  startHandshake(): Uint8Array {
    this.mixHash(this.localEphemeral.public)
    const handshakePayload = encodeClientHelloHandshake(this.localEphemeral.public)
    return frameNoisePayload(handshakePayload, WA_NOISE_HEADER)
  }

  /**
   * Passo 2: Processa a resposta do servidor WhatsApp (Protobuf `HandshakeMessage.serverHello`: `e`, `ee`, `s`, `es`).
   *
   * Aceita tanto o payload Protobuf desenquadrado quanto um frame completo precedido pelo tamanho de 3 bytes.
   *
   * @param serverBuffer - Resposta binária enviada pelo servidor.
   * @returns Payload descriptografado (certificado Noise) emitido pelo servidor.
   */
  processServerHello(serverBuffer: Uint8Array): Uint8Array {
    let handshakePayload = serverBuffer
    if (serverBuffer.length >= 3) {
      const framedLen =
        (serverBuffer[0]! << 16) | (serverBuffer[1]! << 8) | serverBuffer[2]!
      if (framedLen === serverBuffer.length - 3) {
        handshakePayload = serverBuffer.slice(3)
      }
    }

    const serverHello = decodeServerHelloHandshake(handshakePayload)

    // e: Chave efêmera remota (32 bytes)
    this.remoteEphemeral = serverHello.ephemeral
    this.mixHash(this.remoteEphemeral)

    // ee: Diffie-Hellman entre as duas chaves efêmeras
    const ee = CryptoEngine.sharedKey(this.localEphemeral.private, this.remoteEphemeral)
    this.mixKey(ee)

    // s: Chave estática encriptada do servidor (48 bytes = 32 bytes de chave + 16 bytes auth tag do AES-GCM)
    const encryptedStatic = serverHello.static
    this.remoteStatic = this.symmetricState.cipher.decryptWithAd(
      this.symmetricState.h,
      encryptedStatic
    )
    this.mixHash(encryptedStatic)

    // es: Diffie-Hellman entre a chave efêmera local e a chave estática do servidor
    const es = CryptoEngine.sharedKey(this.localEphemeral.private, this.remoteStatic)
    this.mixKey(es)

    // Payload final criptografado da resposta do servidor (NoiseCertificate)
    const encryptedPayload = serverHello.payload
    const decryptedPayload = this.symmetricState.cipher.decryptWithAd(
      this.symmetricState.h,
      encryptedPayload
    )
    this.mixHash(encryptedPayload)

    return decryptedPayload
  }

  /**
   * Passo 3: Envia a resposta final de autenticação do cliente (`s`, `se` + `ClientPayload`)
   * encapsulada em Protobuf `HandshakeMessage.clientFinish` com cabeçalho de 3 bytes.
   * Deriva as chaves simétricas finais de transporte para leitura e escrita.
   *
   * @param payload - Dados de identificação do cliente e versão da aplicação (`ClientPayload`).
   * @returns Objeto com o frame final de handshake (`handshakeMessage`) e os cipher states de leitura (`readCipher`) e escrita (`writeCipher`).
   * @throws {Error} Se a chave efêmera remota não tiver sido recebida no passo 2.
   */
  finishHandshake(payload: Uint8Array): {
    handshakeMessage: Uint8Array
    writeCipher: NoiseCipherState
    readCipher: NoiseCipherState
  } {
    // s: Encripta nossa chave estática de identidade
    const encryptedStatic = this.symmetricState.cipher.encryptWithAd(
      this.symmetricState.h,
      this.localStatic.public
    )
    this.mixHash(encryptedStatic)

    // se: Diffie-Hellman entre nossa chave estática e a efêmera do servidor
    if (!this.remoteEphemeral) {
      throw new Error('Remote ephemeral key is missing in Noise Handshake')
    }
    const se = CryptoEngine.sharedKey(this.localStatic.private, this.remoteEphemeral)
    this.mixKey(se)

    // Encripta o payload final (ClientPayload Protobuf)
    const encryptedPayload = this.symmetricState.cipher.encryptWithAd(
      this.symmetricState.h,
      payload
    )
    this.mixHash(encryptedPayload)

    // Encapsula em Protobuf HandshakeMessage.clientFinish + 3 bytes de tamanho
    const finishPayload = encodeClientFinishHandshake(encryptedStatic, encryptedPayload)
    const handshakeMessage = frameNoisePayload(finishPayload)

    // Divide a chaining key em 2 chaves finais de transporte (Split)
    const transportKeys = CryptoEngine.deriveKey(new Uint8Array(0), '', this.symmetricState.ck, 64)
    const writeKey = transportKeys.slice(0, 32)
    const readKey = transportKeys.slice(32, 64)

    return {
      handshakeMessage,
      writeCipher: new NoiseCipherState(writeKey),
      readCipher: new NoiseCipherState(readKey),
    }
  }
}
