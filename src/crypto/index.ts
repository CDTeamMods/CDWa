import { ed25519, x25519 } from '@noble/curves/ed25519.js'
import { hkdf } from '@noble/hashes/hkdf.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { gcm } from '@noble/ciphers/aes.js'
import { createCipheriv, createDecipheriv, createHash, pbkdf2, randomBytes } from 'crypto'
import type { KeyPair } from '../types/index.js'

const XEDDSA_HASH1_PREFIX = new Uint8Array(32).fill(0xff)
XEDDSA_HASH1_PREFIX[0] = 0xfe

function bytesToNumberLE(bytes: Uint8Array): bigint {
  let result = 0n
  for (let i = bytes.length - 1; i >= 0; i--) {
    result = (result << 8n) | BigInt(bytes[i]!)
  }
  return result
}

function numberToBytesLE(num: bigint, length = 32): Uint8Array {
  const out = new Uint8Array(length)
  let remaining = num
  for (let i = 0; i < length; i++) {
    out[i] = Number(remaining & 0xffn)
    remaining >>= 8n
  }
  return out
}

function modBigInt(a: bigint, m: bigint): bigint {
  const r = a % m
  return r >= 0n ? r : r + m
}

function sha512Chunks(...chunks: Uint8Array[]): Uint8Array {
  const hash = createHash('sha512')
  for (const chunk of chunks) {
    hash.update(chunk)
  }
  return new Uint8Array(hash.digest())
}

/**
 * Alfabeto Base32 Crockford utilizado pelo WhatsApp Web para códigos de pareamento de 8 caracteres.
 */
const CROCKFORD_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTVWXYZ'

/**
 * Número oficial de iterações PBKDF2-HMAC-SHA256 usado no pareamento por código de telefone (2 << 16 = 131.072).
 */
const PAIRING_CODE_PBKDF2_ITERATIONS = 2 << 16

/**
 * Converte bytes aleatórios em código Base32 Crockford (5 bytes = 8 caracteres).
 *
 * @param bytes - Sequência de bytes a converter.
 * @returns String em alfabeto Crockford sem caracteres ambíguos (`0`, `I`, `O`, `U`).
 */
export function bytesToCrockford(bytes: Uint8Array): string {
  let value = 0
  let bitCount = 0
  const result: string[] = []

  for (let i = 0; i < bytes.length; i++) {
    value = (value << 8) | (bytes[i]! & 0xff)
    bitCount += 8

    while (bitCount >= 5) {
      result.push(CROCKFORD_ALPHABET.charAt((value >>> (bitCount - 5)) & 31))
      bitCount -= 5
    }
  }

  if (bitCount > 0) {
    result.push(CROCKFORD_ALPHABET.charAt((value << (5 - bitCount)) & 31))
  }

  return result.join('')
}

/**
 * Utilitários criptográficos de alta performance e segurança para o protocolo WhatsApp.
 *
 * Provê operações com curvas elípticas Curve25519 (X25519), derivação de chaves HKDF (RFC 5869),
 * cifras autenticadas AES-256-GCM e encriptação segura at-rest para credenciais.
 */
export class CryptoEngine {
  /**
   * Gera um novo par de chaves Curve25519 (Diffie-Hellman).
   *
   * @returns Par de chaves contendo `private` (32 bytes) e `public` (32 bytes).
   * @example
   * ```ts
   * const pair = CryptoEngine.generateKeyPair()
   * ```
   */
  static generateKeyPair(): KeyPair {
    const priv = randomBytes(32)
    const pub = x25519.getPublicKey(priv)
    return {
      private: new Uint8Array(priv),
      public: new Uint8Array(pub),
    }
  }

  /**
   * Executa Diffie-Hellman compartilhado (Shared Secret) usando Curve25519 (X25519).
   *
   * @param privateKey - Chave privada Curve25519 (32 bytes).
   * @param publicKey - Chave pública Curve25519 remota (32 bytes).
   * @returns Segredo compartilhado calculado (32 bytes).
   * @example
   * ```ts
   * const sharedSecret = CryptoEngine.sharedKey(myPriv, peerPub)
   * ```
   */
  static sharedKey(privateKey: Uint8Array, publicKey: Uint8Array): Uint8Array {
    return x25519.getSharedSecret(privateKey, publicKey)
  }

  /**
   * Assina uma mensagem utilizando XEdDSA sobre Curve25519 (compatível com Signal / WhatsApp Multi-Device).
   *
   * Gera uma assinatura de 64 bytes verificável a partir da chave pública Montgomery X25519 correspondente,
   * utilizada em `signedPreKey.signature` (`DevicePairingRegistrationData.eSkeySig`).
   *
   * @param privateKey - Chave privada Curve25519 (32 bytes).
   * @param message - Mensagem a ser assinada (ex: chave pública prefixada com `0x05`).
   * @returns Assinatura digital XEdDSA de 64 bytes.
   */
  static signCurve25519(privateKey: Uint8Array, message: Uint8Array): Uint8Array {
    if (privateKey.length !== 32) {
      throw new Error(`Invalid Curve25519 private key length: expected 32, got ${privateKey.length}`)
    }

    const L = ed25519.Point.Fn.ORDER
    const clamped = new Uint8Array(privateKey)
    clamped[0] = clamped[0]! & 248
    clamped[31] = (clamped[31]! & 127) | 64

    let a = modBigInt(bytesToNumberLE(clamped), L)
    const A = new Uint8Array(ed25519.Point.BASE.multiply(a).toBytes())

    // Garante bit de sinal 0 em A (compatível tanto com XEdDSA quanto com curve25519_verify do libsignal)
    if ((A[31]! & 0x80) !== 0) {
      a = modBigInt(L - a, L)
      A[31] = A[31]! & 0x7f
    }

    const aBytes = numberToBytesLE(a, 32)
    const z = new Uint8Array(randomBytes(64))
    const rHash = sha512Chunks(XEDDSA_HASH1_PREFIX, aBytes, message, z)
    let r = modBigInt(bytesToNumberLE(rHash), L)
    if (r === 0n) {
      r = 1n
    }

    const R = new Uint8Array(ed25519.Point.BASE.multiply(r).toBytes())
    const hHash = sha512Chunks(R, A, message)
    const h = modBigInt(bytesToNumberLE(hHash), L)
    const s = modBigInt(r + h * a, L)
    const S = numberToBytesLE(s, 32)

    const signature = new Uint8Array(64)
    signature.set(R, 0)
    signature.set(S, 32)
    return signature
  }

  /**
   * Verifica uma assinatura XEdDSA / Signal Curve25519 de 64 bytes usando a chave pública Montgomery X25519.
   *
   * @param publicKey - Chave pública Curve25519 (32 bytes, ou 33 bytes prefixada com `0x05`).
   * @param message - Mensagem originalmente assinada.
   * @param signature - Assinatura de 64 bytes a verificar.
   * @returns `true` se a assinatura for válida, caso contrário `false`.
   */
  static verifyCurve25519(
    publicKey: Uint8Array,
    message: Uint8Array,
    signature: Uint8Array
  ): boolean {
    if (signature.length !== 64) return false

    const rawPub =
      publicKey.length === 33 && publicKey[0] === 0x05 ? publicKey.subarray(1) : publicKey
    if (rawPub.length !== 32) return false

    try {
      const Fp = ed25519.Point.Fp
      const uBytes = new Uint8Array(rawPub)
      uBytes[31] = uBytes[31]! & 0x7f
      const u = bytesToNumberLE(uBytes)
      const denom = Fp.add(u, 1n)
      if (denom === 0n) return false

      const y = Fp.mul(Fp.sub(u, 1n), Fp.inv(denom))
      const edPub = numberToBytesLE(y, 32)
      const signBit = signature[63]! & 0x80
      edPub[31] = (edPub[31]! & 0x7f) | signBit

      const cleanSig = new Uint8Array(signature)
      cleanSig[63] = cleanSig[63]! & 0x7f

      return ed25519.verify(cleanSig, message, edPub)
    } catch {
      return false
    }
  }

  /**
   * Deriva chaves criptográficas utilizando HKDF baseado em SHA-256 (RFC 5869).
   *
   * @param secret - Material de chave de entrada (IKM).
   * @param info - Informação de contexto / etiqueta de domínio.
   * @param salt - Sal opcional para a etapa de extração.
   * @param length - Tamanho em bytes da chave derivada (padrão: 32).
   * @returns Chave derivada de tamanho especificado.
   * @example
   * ```ts
   * const derived = CryptoEngine.deriveKey(sharedKey, 'WhatsApp Info', salt, 64)
   * ```
   */
  static deriveKey(
    secret: Uint8Array,
    info: string | Uint8Array,
    salt?: Uint8Array,
    length = 32
  ): Uint8Array {
    const infoBytes = typeof info === 'string' ? new TextEncoder().encode(info) : info
    return hkdf(sha256, secret, salt, infoBytes, length)
  }

  /**
   * Criptografa dados em texto plano utilizando AES-256-GCM (cifra autenticada com tag).
   *
   * @param key - Chave de criptografia de 256 bits (32 bytes).
   * @param plaintext - Dados a serem criptografados.
   * @param iv - Vetor de inicialização (IV / Nonce de 12 bytes).
   * @param additionalData - Dados autenticados adicionais (AD) opcionais.
   * @returns Texto cifrado concatenado com a authentication tag (16 bytes).
   * @example
   * ```ts
   * const ciphertext = CryptoEngine.aesGcmEncrypt(key, plaintext, iv)
   * ```
   */
  static aesGcmEncrypt(
    key: Uint8Array,
    plaintext: Uint8Array,
    iv: Uint8Array,
    additionalData?: Uint8Array
  ): Uint8Array {
    const cipher = gcm(key, iv, additionalData)
    return cipher.encrypt(plaintext)
  }

  /**
   * Descriptografa e verifica a autenticidade de dados utilizando AES-256-GCM.
   *
   * @param key - Chave de 256 bits (32 bytes).
   * @param ciphertext - Texto cifrado com a authentication tag anexada.
   * @param iv - Vetor de inicialização (12 bytes).
   * @param additionalData - Dados autenticados adicionais (AD) que devem bater com a encriptação.
   * @returns Dados originais decodificados em texto plano.
   * @throws {Error} Se a tag de autenticação for inválida ou os dados tiverem sido corrompidos.
   * @example
   * ```ts
   * const plaintext = CryptoEngine.aesGcmDecrypt(key, ciphertext, iv)
   * ```
   */
  static aesGcmDecrypt(
    key: Uint8Array,
    ciphertext: Uint8Array,
    iv: Uint8Array,
    additionalData?: Uint8Array
  ): Uint8Array {
    const cipher = gcm(key, iv, additionalData)
    return cipher.decrypt(ciphertext)
  }

  /**
   * Encripta um payload com uma senha mestra para proteger credenciais em repouso no disco (at-rest).
   *
   * @param payload - Dados a serem protegidos.
   * @param masterPassphrase - Senha definida pelo usuário para derivar a chave mestre.
   * @returns Pacote contendo `iv` (hex), `salt` (hex) e `data` (base64).
   * @example
   * ```ts
   * const bundle = CryptoEngine.encryptAtRest(buffer, 'senha-mestre')
   * ```
   */
  static encryptAtRest(payload: Uint8Array, masterPassphrase: string): { iv: string; salt: string; data: string } {
    const salt = randomBytes(16)
    const iv = randomBytes(12)
    const key = hkdf(sha256, new TextEncoder().encode(masterPassphrase), salt, new TextEncoder().encode('cdwa-at-rest'), 32)
    const encrypted = this.aesGcmEncrypt(key, payload, iv)

    return {
      salt: Buffer.from(salt).toString('hex'),
      iv: Buffer.from(iv).toString('hex'),
      data: Buffer.from(encrypted).toString('base64'),
    }
  }

  /**
   * Descriptografa um pacote protegido em repouso utilizando a senha mestra.
   *
   * @param encryptedBundle - Objeto com `iv`, `salt` e `data`.
   * @param masterPassphrase - Mesma senha informada no momento da encriptação.
   * @returns Dados originais em `Uint8Array`.
   * @throws {Error} Caso a senha esteja incorreta ou o conteúdo tenha sido violado.
   * @example
   * ```ts
   * const originalBytes = CryptoEngine.decryptAtRest(bundle, 'senha-mestre')
   * ```
   */
  static decryptAtRest(
    encryptedBundle: { iv: string; salt: string; data: string },
    masterPassphrase: string
  ): Uint8Array {
    const salt = Buffer.from(encryptedBundle.salt, 'hex')
    const iv = Buffer.from(encryptedBundle.iv, 'hex')
    const data = Buffer.from(encryptedBundle.data, 'base64')
    const key = hkdf(sha256, new TextEncoder().encode(masterPassphrase), salt, new TextEncoder().encode('cdwa-at-rest'), 32)

    return this.aesGcmDecrypt(key, data, iv)
  }

  /**
   * Deriva a chave simétrica AES-256 de 32 bytes a partir do código de pareamento de 8 dígitos
   * usando PBKDF2-HMAC-SHA256 com 131.072 iterações (`2 << 16`), conforme protocolo Multi-Device do WhatsApp.
   *
   * @param pairingCode - Código de pareamento de 8 caracteres.
   * @param salt - Salt aleatório de 32 bytes.
   * @returns Chave derivada de 32 bytes.
   */
  static derivePairingCodeKey(pairingCode: string, salt: Uint8Array): Promise<Uint8Array> {
    return new Promise((resolve, reject) => {
      pbkdf2(
        pairingCode,
        salt,
        PAIRING_CODE_PBKDF2_ITERATIONS,
        32,
        'sha256',
        (err, derivedKey) => {
          if (err) {
            reject(err)
            return
          }
          resolve(new Uint8Array(derivedKey))
        }
      )
    })
  }

  /**
   * Criptografa dados utilizando AES-256-CTR (usado para encapsular a chave efêmera no pareamento por telefone).
   *
   * @param key - Chave simétrica de 32 bytes.
   * @param plaintext - Bytes a criptografar.
   * @param iv - Vetor de inicialização de 16 bytes.
   * @returns Bytes cifrados.
   */
  static aesCtrEncrypt(key: Uint8Array, plaintext: Uint8Array, iv: Uint8Array): Uint8Array {
    const cipher = createCipheriv('aes-256-ctr', key, iv)
    return new Uint8Array(Buffer.concat([cipher.update(plaintext), cipher.final()]))
  }

  /**
   * Descriptografa dados cifrados utilizando AES-256-CTR.
   *
   * @param key - Chave simétrica de 32 bytes.
   * @param ciphertext - Bytes cifrados.
   * @param iv - Vetor de inicialização de 16 bytes.
   * @returns Bytes decifrados.
   */
  static aesCtrDecrypt(key: Uint8Array, ciphertext: Uint8Array, iv: Uint8Array): Uint8Array {
    const decipher = createDecipheriv('aes-256-ctr', key, iv)
    return new Uint8Array(Buffer.concat([decipher.update(ciphertext), decipher.final()]))
  }

  /**
   * Gera o payload `link_code_pairing_wrapped_companion_ephemeral_pub` (80 bytes: `salt[32] || iv[16] || ciphertext[32]`)
   * encapsulando a chave pública efêmera de pareamento com a chave derivada do código de 8 caracteres.
   *
   * @param pairingCode - Código de pareamento de 8 caracteres.
   * @param ephemeralPublicKey - Chave pública efêmera Curve25519 (32 bytes).
   * @returns Buffer de 80 bytes pronto para envio na stanza `link_code_companion_reg`.
   */
  static async wrapPairingEphemeralKey(
    pairingCode: string,
    ephemeralPublicKey: Uint8Array
  ): Promise<Uint8Array> {
    const salt = new Uint8Array(randomBytes(32))
    const iv = new Uint8Array(randomBytes(16))
    const key = await this.derivePairingCodeKey(pairingCode, salt)
    const ciphered = this.aesCtrEncrypt(key, ephemeralPublicKey, iv)

    const result = new Uint8Array(salt.length + iv.length + ciphered.length)
    result.set(salt, 0)
    result.set(iv, salt.length)
    result.set(ciphered, salt.length + iv.length)
    return result
  }
}

export * from './noise.js'
