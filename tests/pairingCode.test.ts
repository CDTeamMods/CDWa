import { describe, it, expect, vi, afterEach } from 'vitest'
import { promises as fs } from 'fs'
import os from 'os'
import path from 'path'
import makeWASocket, {
  useSecureAuthState,
  BinaryProtocol,
  CryptoEngine,
  bytesToCrockford,
  getCompanionPlatformId,
  type AuthenticationCreds,
  type BinaryNode,
} from '../src/index.js'

const tempDirs: string[] = []

async function createTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cdwa-pairing-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  vi.restoreAllMocks()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true })
  }
})

describe('Phone Number Pairing (8-Digit Pairing Code)', () => {
  it('deve converter 5 bytes em código Crockford de 8 caracteres sem caracteres ambíguos', () => {
    const code = bytesToCrockford(new Uint8Array([0x12, 0x34, 0x56, 0x78, 0x9a]))
    expect(code).toHaveLength(8)
    expect(code).toMatch(/^[1-9A-HJ-NP-TV-Z]{8}$/)
  })

  it('deve cifrar e decifrar chave efêmera com PBKDF2-SHA256 + AES-256-CTR (80 bytes)', async () => {
    const keyPair = CryptoEngine.generateKeyPair()
    const pairingCode = 'ABCD1234'

    const wrapped = await CryptoEngine.wrapPairingEphemeralKey(pairingCode, keyPair.public)
    expect(wrapped).toHaveLength(80) // 32 salt + 16 iv + 32 ciphertext

    const salt = wrapped.slice(0, 32)
    const iv = wrapped.slice(32, 48)
    const ciphertext = wrapped.slice(48)

    const derivedKey = await CryptoEngine.derivePairingCodeKey(pairingCode, salt)
    expect(derivedKey).toHaveLength(32)

    const decrypted = CryptoEngine.aesCtrDecrypt(derivedKey, ciphertext, iv)
    expect(Buffer.from(decrypted).toString('hex')).toBe(Buffer.from(keyPair.public).toString('hex'))
  })

  it('deve gerar código de 8 dígitos, enviar stanza link_code_companion_reg, persistir creds e emitir creds.update', async () => {
    const dir = await createTempDir()
    const auth = await useSecureAuthState(dir)
    const sock = makeWASocket({
      auth,
      browser: ['Windows', 'Chrome', '158.0.8127.89'],
    })

    const sentNodes: BinaryNode[] = []
    vi.spyOn(sock.socket, 'sendNode').mockImplementation((node: BinaryNode) => {
      sentNodes.push(node)
    })

    const credsEvents: Array<Partial<AuthenticationCreds>> = []
    sock.on('creds.update', (update: Partial<AuthenticationCreds>) => {
      credsEvents.push(update)
    })

    const code = await sock.requestPairingCode('+55 (11) 99999-9999')

    expect(code).toHaveLength(8)
    expect(code).toMatch(/^[1-9A-HJ-NP-TV-Z]{8}$/)

    // Verifica credenciais atualizadas e evento emitido
    expect(auth.creds.pairingCode).toBe(code)
    expect(auth.creds.me).toEqual({ id: '5511999999999@s.whatsapp.net', name: '~' })
    expect(auth.creds.registered).toBe(false)
    expect(credsEvents).toEqual([
      {
        pairingCode: code,
        me: { id: '5511999999999@s.whatsapp.net', name: '~' },
      },
    ])

    // Verifica persistência real no disco
    const reloaded = await useSecureAuthState(dir)
    expect(reloaded.creds.pairingCode).toBe(code)
    expect(reloaded.creds.me).toEqual({ id: '5511999999999@s.whatsapp.net', name: '~' })

    // Verifica estrutura completa da stanza WABinary enviada
    expect(sentNodes).toHaveLength(1)
    const iqNode = sentNodes[0]!
    expect(iqNode.tag).toBe('iq')
    expect(iqNode.attrs.to).toBe('s.whatsapp.net')
    expect(iqNode.attrs.type).toBe('set')
    expect(iqNode.attrs.xmlns).toBe('md')

    const regNode = BinaryProtocol.getChildNode(iqNode, 'link_code_companion_reg')
    expect(regNode).toBeDefined()
    expect(regNode!.attrs).toEqual({
      jid: '5511999999999@s.whatsapp.net',
      stage: 'companion_hello',
      should_show_push_notification: 'true',
    })

    const wrappedNode = BinaryProtocol.getChildNode(
      regNode!,
      'link_code_pairing_wrapped_companion_ephemeral_pub'
    )
    expect(wrappedNode?.content).toBeInstanceOf(Uint8Array)
    const wrappedBytes = wrappedNode!.content as Uint8Array
    expect(wrappedBytes).toHaveLength(80)

    // Descriptografa o payload enviado na stanza usando o código retornado
    const salt = wrappedBytes.slice(0, 32)
    const iv = wrappedBytes.slice(32, 48)
    const ciphertext = wrappedBytes.slice(48)
    const derivedKey = await CryptoEngine.derivePairingCodeKey(code, salt)
    const decryptedPubKey = CryptoEngine.aesCtrDecrypt(derivedKey, ciphertext, iv)
    expect(Buffer.from(decryptedPubKey).toString('hex')).toBe(
      Buffer.from(auth.creds.pairingEphemeralKeyPair.public).toString('hex')
    )

    const noisePubNode = BinaryProtocol.getChildNode(regNode!, 'companion_server_auth_key_pub')
    expect(Buffer.from(noisePubNode!.content as Uint8Array).toString('hex')).toBe(
      Buffer.from(auth.creds.noiseKey.public).toString('hex')
    )

    expect(BinaryProtocol.getChildNode(regNode!, 'companion_platform_id')?.content).toBe('1')
    expect(BinaryProtocol.getChildNode(regNode!, 'companion_platform_display')?.content).toBe(
      'Chrome (Windows)'
    )
    expect(BinaryProtocol.getChildNode(regNode!, 'link_code_pairing_nonce')?.content).toBe('0')

    // Garante que a stanza serializa em WABinary sem erros
    const encoded = BinaryProtocol.encode(iqNode)
    expect(encoded.length).toBeGreaterThan(100)
  })

  it('deve aceitar customPairingCode válido de 8 caracteres e normalizar para maiúsculas', async () => {
    const dir = await createTempDir()
    const auth = await useSecureAuthState(dir)
    const sock = makeWASocket({ auth, browser: ['Windows', 'Edge', '158.0.4370.45'] })
    const sentNodes: BinaryNode[] = []
    vi.spyOn(sock.socket, 'sendNode').mockImplementation((n: BinaryNode) => sentNodes.push(n))

    const code = await sock.requestPairingCode('5511999999999', 'cdwa2026')
    expect(code).toBe('CDWA2026')
    expect(auth.creds.pairingCode).toBe('CDWA2026')

    const regNode = BinaryProtocol.getChildNode(sentNodes[0]!, 'link_code_companion_reg')!
    expect(BinaryProtocol.getChildNode(regNode, 'companion_platform_id')?.content).toBe(
      getCompanionPlatformId('Edge')
    )
  })

  it('deve rejeitar chamadas sem auth, com telefone inválido ou customPairingCode com tamanho diferente de 8', async () => {
    const sockWithoutAuth = makeWASocket()
    await expect(sockWithoutAuth.requestPairingCode('5511999999999')).rejects.toThrow(
      'AuthenticationState must be provided'
    )

    const dir = await createTempDir()
    const auth = await useSecureAuthState(dir)
    const sock = makeWASocket({ auth })
    vi.spyOn(sock.socket, 'sendNode').mockImplementation(() => {})

    await expect(sock.requestPairingCode('123')).rejects.toThrow('Invalid phone number')
    await expect(sock.requestPairingCode('5511999999999', 'SHORT')).rejects.toThrow(
      'Custom pairing code must be exactly 8 characters'
    )
  })
})
