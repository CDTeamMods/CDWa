import type { SignalKeyStore } from '../types/index.js'

/**
 * Par de mapeamento entre um identificador vinculado (LID) e um número de telefone (PN).
 */
export interface LIDPNPair {
  lid: string
  pn: string
}

function extractUserAndDevice(jidOrNumber: string): { user: string; device?: string } {
  const [userPart = ''] = jidOrNumber.trim().split('@')
  const [user = '', device] = userPart.split(':')
  return {
    user: user.replace(/\D/g, '') || user,
    device: device && device.length > 0 ? device : undefined,
  }
}

/**
 * Repositório bidirecional de mapeamento `LID <-> PN` (Phone Number) respaldado pelo `SignalKeyStore`.
 *
 * Persiste registros sob a categoria `'lid-mapping'` no mesmo formato padrão do WhatsApp Web / Baileys v7:
 * - `<pnUser>` -> `<lidUser>`
 * - `<lidUser>_reverse` -> `<pnUser>`
 *
 * Mantém também cache em memória (Map) para resolução instantânea sem I/O repetitivo.
 */
export class LIDMappingStore {
  private keyStore: SignalKeyStore
  private pnToLidCache = new Map<string, string>()
  private lidToPnCache = new Map<string, string>()

  constructor(keyStore: SignalKeyStore) {
    this.keyStore = keyStore
  }

  /**
   * Armazena um par `LID <-> PN` em memória e no `SignalKeyStore` subjacente.
   */
  async storeLIDPNMapping(lid: string, pn: string): Promise<void> {
    await this.storeLIDPNMappings([{ lid, pn }])
  }

  /**
   * Armazena em lote múltiplos pares `LID <-> PN` no `SignalKeyStore` (`lid-mapping`).
   */
  async storeLIDPNMappings(pairs: LIDPNPair[]): Promise<LIDPNPair[]> {
    const entries: Record<string, string> = {}
    const stored: LIDPNPair[] = []

    for (const pair of pairs) {
      if (!pair?.lid || !pair?.pn) continue
      const { user: lidUser } = extractUserAndDevice(pair.lid)
      const { user: pnUser } = extractUserAndDevice(pair.pn)
      if (!lidUser || !pnUser) continue

      if (
        this.pnToLidCache.get(pnUser) === lidUser &&
        this.lidToPnCache.get(lidUser) === pnUser
      ) {
        continue
      }

      this.pnToLidCache.set(pnUser, lidUser)
      this.lidToPnCache.set(lidUser, pnUser)

      entries[pnUser] = lidUser
      entries[`${lidUser}_reverse`] = pnUser
      stored.push({
        lid: `${lidUser}@lid`,
        pn: `${pnUser}@s.whatsapp.net`,
      })
    }

    if (Object.keys(entries).length > 0) {
      await this.keyStore.set({
        'lid-mapping': entries,
      })
    }

    return stored
  }

  /**
   * Resolve o JID de telefone (`@s.whatsapp.net`) associado a um JID ou número LID (`@lid`).
   * Preserva o sufixo `:device` quando presente na entrada.
   */
  async getPNForLID(lid: string): Promise<string | null> {
    if (!lid || typeof lid !== 'string') return null
    const { user: lidUser, device } = extractUserAndDevice(lid)
    if (!lidUser) return null

    let pnUser = this.lidToPnCache.get(lidUser)
    if (!pnUser) {
      const reverseKey = `${lidUser}_reverse`
      const result = await this.keyStore.get<string>('lid-mapping', [reverseKey])
      const raw = result[reverseKey]
      if (typeof raw === 'string' && raw.length > 0) {
        pnUser = extractUserAndDevice(raw).user
        this.lidToPnCache.set(lidUser, pnUser)
        this.pnToLidCache.set(pnUser, lidUser)
      }
    }

    if (!pnUser) return null
    return device ? `${pnUser}:${device}@s.whatsapp.net` : `${pnUser}@s.whatsapp.net`
  }

  /**
   * Resolve o JID LID (`@lid`) associado a um JID ou número de telefone (`@s.whatsapp.net`).
   * Preserva o sufixo `:device` quando presente na entrada.
   */
  async getLIDForPN(pn: string): Promise<string | null> {
    if (!pn || typeof pn !== 'string') return null
    const { user: pnUser, device } = extractUserAndDevice(pn)
    if (!pnUser) return null

    let lidUser = this.pnToLidCache.get(pnUser)
    if (!lidUser) {
      const result = await this.keyStore.get<string>('lid-mapping', [pnUser])
      const raw = result[pnUser]
      if (typeof raw === 'string' && raw.length > 0) {
        lidUser = extractUserAndDevice(raw).user
        this.pnToLidCache.set(pnUser, lidUser)
        this.lidToPnCache.set(lidUser, pnUser)
      }
    }

    if (!lidUser) return null
    return device ? `${lidUser}:${device}@lid` : `${lidUser}@lid`
  }

  /**
   * Limpa o cache em memória de mapeamentos LID <-> PN (sem apagar o banco/disco).
   */
  clearCache(): void {
    this.pnToLidCache.clear()
    this.lidToPnCache.clear()
  }
}
