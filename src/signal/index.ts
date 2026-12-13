import { timingSafeEqual } from 'crypto'
import type { AuthenticationCreds, KeyPair, SignalKeyStore } from '../types/index.js'
import { LIDMappingStore, type LIDPNPair } from './lidMapping.js'
import {
  createSenderKeyState,
  decodePreKeyWhisperMessage,
  decodeSenderKeyDistributionMessage,
  encodePreKeyWhisperMessage,
  initInitiatorSession,
  initResponderSession,
  jidToSignalAddress,
  ratchetDecrypt,
  ratchetEncrypt,
  senderKeyDecrypt,
  senderKeyEncrypt,
  unprefixPublicKey,
  type RemotePreKeyBundle,
  type SenderKeyState,
  type SignalSessionState,
} from './protocol.js'

function arePublicKeysEqual(a?: Uint8Array, b?: Uint8Array): boolean {
  if (!a || !b) return false
  try {
    const ua = unprefixPublicKey(a)
    const ub = unprefixPublicKey(b)
    if (ua.length !== ub.length) return false
    return timingSafeEqual(ua, ub)
  } catch {
    return false
  }
}

export * from './protocol.js'
export * from './lidMapping.js'

export interface SignalSessionCipher {
  encrypt(plaintext: Uint8Array): Promise<{ type: number; body: Uint8Array }>
  decrypt(ciphertext: Uint8Array): Promise<Uint8Array>
}

/**
 * Motor de gerenciamento do protocolo Signal para criptografia ponta a ponta (E2EE).
 *
 * Responsável por estabelecer e rotacionar sessões X3DH / Double Ratchet (`pkmsg` e `msg`)
 * e chaves de remetente de grupos (`skmsg` / Sender Keys) com persistência no `SignalKeyStore`.
 */
export class SignalEngine {
  private keyStore: SignalKeyStore
  private creds?: AuthenticationCreds
  private onLidMappingsStored?: (pairs: LIDPNPair[]) => void
  /** Repositório de mapeamento bidirecional LID <-> PN (compatível com `signalRepository.lidMapping`) */
  public readonly lidMapping: LIDMappingStore

  /**
   * Inicializa o motor Signal com o repositório de chaves e credenciais opcionais.
   *
   * @param keyStore - Adaptador de persistência de chaves (`SignalKeyStore`).
   * @param creds - Credenciais locais da sessão (necessárias para X3DH / `pkmsg`).
   */
  constructor(keyStore: SignalKeyStore, creds?: AuthenticationCreds) {
    this.keyStore = keyStore
    this.creds = creds
    this.lidMapping = new LIDMappingStore(keyStore)
  }

  /**
   * Atualiza as credenciais locais utilizadas nas operações criptográficas X3DH/Signal.
   */
  setCreds(creds: AuthenticationCreds): void {
    this.creds = creds
  }

  /**
   * Converte um JID do WhatsApp para o endereço Signal padrão (`usuario.dispositivo` ou `lid_1.dispositivo`).
   */
  jidToSignalAddress(jid: string): string {
    return jidToSignalAddress(jid)
  }

  /**
   * Alias compatível com `signalRepository.jidToSignalProtocolAddress(jid)` do Baileys.
   */
  jidToSignalProtocolAddress(jid: string): string {
    return jidToSignalAddress(jid)
  }

  /**
   * Recupera o estado atual de uma sessão Double Ratchet para um determinado contato ou dispositivo.
   *
   * @param address - Endereço do destinatário no formato `numero.dispositivo` (ex: `5511999999999.0`).
   * @returns O objeto com dados da sessão ou `null` caso ainda não exista sessão estabelecida.
   */
  async getSession(address: string): Promise<SignalSessionState | null> {
    const sessions = await this.keyStore.get<SignalSessionState>('session', [address])
    return sessions[address] || null
  }

  /**
   * Salva o estado atualizado de uma sessão Double Ratchet após a rotação ou recepção de chaves.
   *
   * @param address - Endereço do contato ou dispositivo.
   * @param sessionData - Dados da sessão atualizada a serem persistidos.
   */
  async saveSession(
    address: string,
    sessionData: SignalSessionState | Record<string, unknown>
  ): Promise<void> {
    await this.keyStore.set({
      session: {
        [address]: sessionData,
      },
    })
  }

  /**
   * Remove uma ou mais sessões Double Ratchet corrompidas ou expiradas do repositório de chaves.
   * Aceita tanto endereços Signal (`5511999999999.0`, `12345_1.0`) quanto JIDs completos (`@s.whatsapp.net`, `@lid`).
   */
  async deleteSession(addressOrJids: string | string[]): Promise<void> {
    const items = Array.isArray(addressOrJids) ? addressOrJids : [addressOrJids]
    if (items.length === 0) return

    const deletions: Record<string, null> = {}
    for (const item of items) {
      if (!item || typeof item !== 'string') continue
      const addr = item.includes('@') ? jidToSignalAddress(item) : item
      if (addr) {
        deletions[addr] = null
      }
    }

    if (Object.keys(deletions).length > 0) {
      await this.keyStore.set({
        session: deletions,
      })
    }
  }

  /**
   * Registra callback opcional invocado sempre que novos mapeamentos `LID <-> PN` são persistidos.
   */
  setOnLidMappingsStored(callback?: (pairs: LIDPNPair[]) => void): void {
    this.onLidMappingsStored = callback
  }

  /**
   * Persiste mapeamentos `LID <-> PN` no `lidMapping` interno.
   */
  async storeLIDPNMappings(pairs: LIDPNPair[]): Promise<LIDPNPair[]> {
    const stored = await this.lidMapping.storeLIDPNMappings(pairs)
    if (stored.length > 0) {
      this.onLidMappingsStored?.(stored)
    }
    return stored
  }

  /**
   * Recupera a Sender Key (chave de remetente) para criptografia otimizada em grupos do WhatsApp.
   *
   * @param groupId - Identificador do grupo (ex: `123456789-987654@g.us`).
   * @param senderId - Identificador JID ou endereço Signal do participante do grupo.
   * @returns Registro da chave de remetente ou `null` se inexistente.
   */
  async getGroupSenderKey(groupId: string, senderId: string): Promise<SenderKeyState | null> {
    const normalizedSender = senderId.includes('@') ? jidToSignalAddress(senderId) : senderId
    const keyKey = `${groupId}::${normalizedSender}`
    const keys = await this.keyStore.get<SenderKeyState>('sender-key', [keyKey])
    if (keys[keyKey]) {
      return keys[keyKey]!
    }
    if (normalizedSender !== senderId) {
      const legacyKey = `${groupId}::${senderId}`
      const legacy = await this.keyStore.get<SenderKeyState>('sender-key', [legacyKey])
      return legacy[legacyKey] || null
    }
    return null
  }

  /**
   * Persiste uma Sender Key de grupo no repositório de chaves.
   */
  async saveGroupSenderKey(
    groupId: string,
    senderId: string,
    state: SenderKeyState
  ): Promise<void> {
    const normalizedSender = senderId.includes('@') ? jidToSignalAddress(senderId) : senderId
    const keyKey = `${groupId}::${normalizedSender}`
    await this.keyStore.set({
      'sender-key': {
        [keyKey]: state,
      },
    })
  }

  /**
   * Criptografa um payload binário para um destinatário 1:1 usando Double Ratchet (`msg`)
   * ou inicia uma nova sessão X3DH (`pkmsg`) quando `remoteBundle` for fornecido.
   */
  async encryptMessage(
    addressOrJid: string,
    plaintext: Uint8Array,
    remoteBundle?: RemotePreKeyBundle,
    credsOverride?: AuthenticationCreds
  ): Promise<{ type: 'pkmsg' | 'msg'; ciphertext: Uint8Array }> {
    const address = addressOrJid.includes('@') ? jidToSignalAddress(addressOrJid) : addressOrJid
    const existing = await this.getSession(address)

    if (existing) {
      const ciphertext = ratchetEncrypt(existing, plaintext)
      await this.saveSession(address, existing)
      return { type: 'msg', ciphertext }
    }

    const activeCreds = credsOverride ?? this.creds
    if (!activeCreds) {
      throw new Error('Cannot initiate X3DH session: missing local AuthenticationCreds')
    }
    if (!remoteBundle) {
      throw new Error(`No matching sessions for ${address} and no remote PreKeyBundle provided`)
    }

    const { session, baseKey } = initInitiatorSession({
      localIdentityKey: activeCreds.signedIdentityKey,
      remoteBundle,
    })

    const innerWhisper = ratchetEncrypt(session, plaintext)
    const pkmsg = encodePreKeyWhisperMessage({
      registrationId: activeCreds.registrationId,
      preKeyId: remoteBundle.preKey?.keyId,
      signedPreKeyId: remoteBundle.signedPreKey.keyId,
      baseKey: baseKey.public,
      identityKey: activeCreds.signedIdentityKey.public,
      message: innerWhisper,
    })

    await this.saveSession(address, session)
    return { type: 'pkmsg', ciphertext: pkmsg }
  }

  /**
   * Resolve endereços Signal alternativos (`PN <-> LID`) preservando o identificador de dispositivo.
   */
  private async resolveAlternateSignalAddresses(addressOrJid: string): Promise<string[]> {
    if (!addressOrJid || typeof addressOrJid !== 'string') {
      return []
    }

    let user = ''
    let isLid = false
    let safeDevice = 0

    if (addressOrJid.includes('@')) {
      const [userPart = '', serverPart = ''] = addressOrJid.split('@')
      const [rawUser = '', deviceStr] = userPart.split(':')
      const parsedDevice = deviceStr ? Number.parseInt(deviceStr, 10) : 0
      safeDevice = Number.isNaN(parsedDevice) ? 0 : parsedDevice
      user = rawUser
      isLid = serverPart.toLowerCase() === 'lid'
    } else {
      const dotIdx = addressOrJid.lastIndexOf('.')
      const basePart = dotIdx >= 0 ? addressOrJid.slice(0, dotIdx) : addressOrJid
      const devicePart = dotIdx >= 0 ? addressOrJid.slice(dotIdx + 1) : ''
      const parsedDevice = devicePart ? Number.parseInt(devicePart, 10) : 0
      safeDevice = Number.isNaN(parsedDevice) ? 0 : parsedDevice
      isLid = basePart.endsWith('_1')
      user = isLid ? basePart.slice(0, -2) : basePart
    }

    if (!user) {
      return []
    }

    const primary = isLid ? `${user}_1.${safeDevice}` : `${user}.${safeDevice}`
    const alternates: string[] = []

    const mappedJid = isLid
      ? await this.lidMapping.getPNForLID(`${user}:${safeDevice}@lid`)
      : await this.lidMapping.getLIDForPN(`${user}:${safeDevice}@s.whatsapp.net`)

    if (mappedJid) {
      const mappedAddr = jidToSignalAddress(mappedJid)
      if (mappedAddr && mappedAddr !== primary && !alternates.includes(mappedAddr)) {
        alternates.push(mappedAddr)
      }
    }

    return alternates
  }

  /**
   * Descriptografa uma mensagem Signal Double Ratchet (`<enc type="msg">`) de uma sessão existente
   * e persiste o estado rotacionado no `SignalKeyStore`.
   */
  async decryptWhisperMessage(addressOrJid: string, ciphertext: Uint8Array): Promise<Uint8Array> {
    const address = addressOrJid.includes('@') ? jidToSignalAddress(addressOrJid) : addressOrJid
    let session = await this.getSession(address)
    if (!session) {
      const alternates = await this.resolveAlternateSignalAddresses(addressOrJid)
      for (const altAddr of alternates) {
        const altSession = await this.getSession(altAddr)
        if (altSession) {
          session = altSession
          break
        }
      }
    }
    if (!session) {
      throw new Error(`No matching sessions for ${address}`)
    }

    const plaintext = ratchetDecrypt(session, ciphertext)
    await this.saveSession(address, session)
    return plaintext
  }

  /**
   * Descriptografa uma mensagem Signal inicial X3DH (`<enc type="pkmsg">`), cria/atualiza a sessão
   * Double Ratchet no `SignalKeyStore` e consome a one-time PreKey utilizada (se aplicável).
   */
  async decryptPreKeyWhisperMessage(
    addressOrJid: string,
    ciphertext: Uint8Array,
    credsOverride?: AuthenticationCreds
  ): Promise<Uint8Array> {
    const address = addressOrJid.includes('@') ? jidToSignalAddress(addressOrJid) : addressOrJid
    const activeCreds = credsOverride ?? this.creds
    if (!activeCreds) {
      throw new Error('Cannot decrypt PreKeyWhisperMessage: missing local AuthenticationCreds')
    }

    const decoded = decodePreKeyWhisperMessage(ciphertext)

    // 0. Reutiliza sessão existente quando a `remoteBaseKey` é a mesma (no Signal Protocol,
    // enquanto não respondemos ao remetente, todas as mensagens consecutivas chegam como `pkmsg`
    // reutilizando a mesma `baseKey` e o mesmo `preKeyId`, que já foi consumido na 1ª mensagem).
    let existing = await this.getSession(address)
    if (!existing) {
      const alternates = await this.resolveAlternateSignalAddresses(addressOrJid)
      for (const altAddr of alternates) {
        const altSession = await this.getSession(altAddr)
        if (altSession) {
          existing = altSession
          break
        }
      }
    }
    if (existing) {
      if (existing.remoteBaseKey && arePublicKeysEqual(existing.remoteBaseKey, decoded.baseKey)) {
        const plaintext = ratchetDecrypt(existing, decoded.message)
        await this.saveSession(address, existing)
        return plaintext
      }

      // Retrocompatibilidade com sessões salvas antes de `remoteBaseKey` existir no estado:
      // `ratchetDecrypt` valida o MAC antes de mutar a sessão, então só aceita se pertencer à mesma sessão.
      if (!existing.remoteBaseKey) {
        try {
          const plaintext = ratchetDecrypt(existing, decoded.message)
          existing.remoteBaseKey = decoded.baseKey
          await this.saveSession(address, existing)
          return plaintext
        } catch {
          // MAC/counter incompatível -> trata como nova sessão X3DH
        }
      }
    }

    // 1. Localiza a SignedPreKey correspondente
    let localSignedPreKey: KeyPair | undefined
    if (activeCreds.signedPreKey.keyId === decoded.signedPreKeyId) {
      localSignedPreKey = activeCreds.signedPreKey
    } else {
      const storedSigned = await this.keyStore.get<KeyPair>('signed-pre-key', [
        String(decoded.signedPreKeyId),
      ])
      localSignedPreKey = storedSigned[String(decoded.signedPreKeyId)]
    }
    if (!localSignedPreKey) {
      throw new Error(`Missing SignedPreKey: ${decoded.signedPreKeyId}`)
    }

    // 2. Se o remetente usou uma one-time PreKey, carrega do SignalKeyStore
    let localPreKey: KeyPair | undefined
    if (decoded.preKeyId !== undefined) {
      const preKeys = await this.keyStore.get<KeyPair>('pre-key', [String(decoded.preKeyId)])
      localPreKey = preKeys[String(decoded.preKeyId)]
      if (!localPreKey) {
        throw new Error(`Invalid PreKey ID: ${decoded.preKeyId}`)
      }
    }

    // 3. Executa X3DH Responder + primeiro passo do Double Ratchet
    const session = initResponderSession({
      localIdentityKey: activeCreds.signedIdentityKey,
      localSignedPreKey,
      localPreKey,
      remoteIdentityKey: decoded.identityKey,
      remoteBaseKey: decoded.baseKey,
      remoteRegistrationId: decoded.registrationId,
    })

    const plaintext = ratchetDecrypt(session, decoded.message)

    // 4. Persiste nova sessão e consome a PreKey utilizada
    await this.saveSession(address, session)
    if (decoded.preKeyId !== undefined) {
      await this.keyStore.set({
        'pre-key': {
          [String(decoded.preKeyId)]: null,
        },
      })
    }

    return plaintext
  }

  /**
   * Cria e persiste uma Sender Key local para envio E2EE em um grupo, retornando a
   * `SenderKeyDistributionMessage` pronta para distribuição aos participantes.
   */
  async createSenderKeyDistribution(
    groupId: string,
    senderIdOrJid: string
  ): Promise<{ state: SenderKeyState; distributionMessage: Uint8Array }> {
    const { state, distributionMessage } = createSenderKeyState()
    await this.saveGroupSenderKey(groupId, senderIdOrJid, state)
    return { state, distributionMessage }
  }

  /**
   * Processa uma `SenderKeyDistributionMessage` recebida (normalmente dentro de `Message.senderKeyDistributionMessage`)
   * e armazena a Sender Key do participante para decriptação de mensagens `<enc type="skmsg">` do grupo.
   *
   * Caso já exista um estado salvo para o mesmo `keyId` com `iteration >= decoded.iteration`,
   * mantém o estado atual intacto para evitar regressão de iteração e perda de `messageKeys`.
   */
  async processSenderKeyDistributionMessage(
    groupId: string,
    senderIdOrJid: string,
    distributionBytes: Uint8Array
  ): Promise<SenderKeyState> {
    const decoded = decodeSenderKeyDistributionMessage(distributionBytes)
    const existing = await this.getGroupSenderKey(groupId, senderIdOrJid)

    if (existing && existing.keyId === decoded.id && existing.iteration >= decoded.iteration) {
      return existing
    }

    const state: SenderKeyState = {
      keyId: decoded.id,
      iteration: decoded.iteration,
      chainKey: decoded.chainKey,
      signingPublicKey: decoded.signingKey,
      messageKeys:
        existing && existing.keyId === decoded.id ? { ...existing.messageKeys } : {},
    }
    await this.saveGroupSenderKey(groupId, senderIdOrJid, state)
    return state
  }

  /**
   * Criptografa uma mensagem de grupo (`skmsg`) usando a Sender Key local do grupo e persiste a nova iteração.
   */
  async encryptSenderKeyMessage(
    groupId: string,
    senderIdOrJid: string,
    plaintext: Uint8Array
  ): Promise<Uint8Array> {
    const state = await this.getGroupSenderKey(groupId, senderIdOrJid)
    if (!state) {
      throw new Error(`No sender key found for group ${groupId} and sender ${senderIdOrJid}`)
    }
    const ciphertext = senderKeyEncrypt(state, plaintext)
    await this.saveGroupSenderKey(groupId, senderIdOrJid, state)
    return ciphertext
  }

  /**
   * Descriptografa uma mensagem de grupo (`<enc type="skmsg">`) usando a Sender Key persistida do remetente.
   */
  async decryptSenderKeyMessage(
    groupId: string,
    senderIdOrJid: string,
    ciphertext: Uint8Array,
    options: { verifySignature?: boolean } = {}
  ): Promise<Uint8Array> {
    const state = await this.getGroupSenderKey(groupId, senderIdOrJid)
    if (!state) {
      throw new Error(`No sender key session for group ${groupId} and sender ${senderIdOrJid}`)
    }
    const plaintext = senderKeyDecrypt(state, ciphertext, options)
    await this.saveGroupSenderKey(groupId, senderIdOrJid, state)
    return plaintext
  }
}
