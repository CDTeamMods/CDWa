import type { AuthenticationCreds, AuthenticationState, SignalKeyStore } from '../types/index.js'
import { BufferJSON, initAuthCreds } from './index.js'

/**
 * Resultado padronizado retornado pelos adapters de estado de autenticação.
 */
export interface AuthStateAdapterResult {
  /** Estado de autenticação compatível com `makeWASocket({ auth: state })` */
  state: AuthenticationState
  /** Persiste as credenciais atuais (`state.creds`) no backend de armazenamento */
  saveCreds: () => Promise<void>
  /** Remove credenciais e chaves associadas à sessão no backend de armazenamento */
  clearState: () => Promise<void>
}

/**
 * Interface estrutural compatível com `Collection` do driver oficial `mongodb`.
 */
export interface MongoAuthCollection {
  findOne(filter: Record<string, unknown>): Promise<Record<string, unknown> | null>
  updateOne(
    filter: Record<string, unknown>,
    update: Record<string, unknown>,
    options?: { upsert?: boolean; [key: string]: unknown }
  ): Promise<unknown>
  deleteOne?(filter: Record<string, unknown>): Promise<unknown>
  deleteMany?(filter: Record<string, unknown>): Promise<unknown>
}

/**
 * Interface estrutural compatível com clientes `ioredis` e `node-redis` v4+.
 */
export interface RedisAuthClient {
  get(key: string): Promise<string | null>
  set(key: string, value: string): Promise<unknown>
  del(key: string): Promise<number>
  keys?(pattern: string): Promise<string[]>
  scanIterator?(options?: { MATCH?: string; COUNT?: number }): AsyncIterable<string | string[]>
}

function serializeWithBufferJSON(value: unknown): string {
  return JSON.stringify(value, BufferJSON.replacer)
}

function deserializeWithBufferJSON<T>(raw: unknown): T | null {
  if (raw === null || raw === undefined) {
    return null
  }
  if (typeof raw === 'string') {
    return JSON.parse(raw, BufferJSON.reviver) as T
  }
  return JSON.parse(JSON.stringify(raw), BufferJSON.reviver) as T
}

function normalizeLoadedCreds(creds: AuthenticationCreds | null): AuthenticationCreds | null {
  if (!creds) {
    return null
  }
  if (typeof creds.registered !== 'boolean') {
    creds.registered = Boolean(creds.me?.id)
  }
  return creds
}

/**
 * Cria um estado de autenticação persistente usando uma coleção do MongoDB.
 *
 * Persiste `creds` e chaves do protocolo Signal serializadas com `BufferJSON`,
 * utilizando chaves compostas por `sessionId` (`${sessionId}:creds` e `${sessionId}:${type}:${id}`).
 *
 * @param collection - Instância compatível com `Collection` do driver `mongodb`.
 * @param sessionId - Identificador da sessão para isolamento multi-tenant (padrão: `'default'`).
 */
export async function useMongoAuthState(
  collection: MongoAuthCollection,
  sessionId = 'default'
): Promise<AuthStateAdapterResult> {
  const credsDocId = `${sessionId}:creds`

  const readRecord = async <T>(docId: string): Promise<T | null> => {
    const doc = await collection.findOne({ _id: docId })
    if (!doc) {
      return null
    }
    const payload = 'data' in doc ? doc.data : doc
    return deserializeWithBufferJSON<T>(payload)
  }

  const writeRecord = async (docId: string, value: unknown): Promise<void> => {
    const serialized = serializeWithBufferJSON(value)
    await collection.updateOne(
      { _id: docId },
      { $set: { sessionId, data: serialized } },
      { upsert: true }
    )
  }

  const removeRecord = async (docId: string): Promise<void> => {
    if (collection.deleteOne) {
      await collection.deleteOne({ _id: docId })
      return
    }
    if (collection.deleteMany) {
      await collection.deleteMany({ _id: docId })
    }
  }

  let creds = normalizeLoadedCreds(await readRecord<AuthenticationCreds>(credsDocId))
  if (!creds) {
    creds = initAuthCreds()
    await writeRecord(credsDocId, creds)
  }

  const saveCreds = async (): Promise<void> => {
    await writeRecord(credsDocId, creds)
  }

  const clearState = async (): Promise<void> => {
    if (collection.deleteMany) {
      await collection.deleteMany({ sessionId })
      return
    }
    await removeRecord(credsDocId)
  }

  const keys: SignalKeyStore = {
    get: async <T>(type: string, ids: string[]): Promise<Record<string, T>> => {
      const result: Record<string, T> = {}
      if (ids.length === 0) {
        return result
      }

      const entries = await Promise.all(
        ids.map(async (id) => {
          const item = await readRecord<T>(`${sessionId}:${type}:${id}`)
          return [id, item] as const
        })
      )

      for (const [id, item] of entries) {
        if (item !== null && item !== undefined) {
          result[id] = item
        }
      }

      return result
    },

    set: async (data: Record<string, Record<string, unknown>>): Promise<void> => {
      const operations: Promise<void>[] = []

      for (const [type, entries] of Object.entries(data)) {
        for (const [id, value] of Object.entries(entries)) {
          const docId = `${sessionId}:${type}:${id}`
          if (value === null || value === undefined) {
            operations.push(removeRecord(docId))
          } else {
            operations.push(writeRecord(docId, value))
          }
        }
      }

      await Promise.all(operations)
    },

    clear: clearState,
  }

  return {
    state: {
      creds,
      keys,
      saveCreds,
    },
    saveCreds,
    clearState,
  }
}

/**
 * Cria um estado de autenticação persistente usando Redis (`ioredis` ou `node-redis` v4+).
 *
 * Persiste `creds` e chaves do protocolo Signal serializadas com `BufferJSON`,
 * utilizando chaves prefixadas (`${prefix}:creds` e `${prefix}:${type}:${id}`).
 *
 * @param client - Cliente Redis compatível com `ioredis` ou `node-redis`.
 * @param prefix - Prefixo das chaves da sessão no Redis (padrão: `'cdwa:auth:default'`).
 */
export async function useRedisAuthState(
  client: RedisAuthClient,
  prefix = 'cdwa:auth:default'
): Promise<AuthStateAdapterResult> {
  const normalizedPrefix = prefix.endsWith(':') ? prefix.slice(0, -1) : prefix
  const credsKey = `${normalizedPrefix}:creds`
  const trackedKeys = new Set<string>([credsKey])

  const readKey = async <T>(key: string): Promise<T | null> => {
    const raw = await client.get(key)
    if (raw === null || raw === undefined) {
      return null
    }
    return deserializeWithBufferJSON<T>(raw)
  }

  const writeKey = async (key: string, value: unknown): Promise<void> => {
    trackedKeys.add(key)
    await client.set(key, serializeWithBufferJSON(value))
  }

  const removeKey = async (key: string): Promise<void> => {
    trackedKeys.delete(key)
    await client.del(key)
  }

  let creds = normalizeLoadedCreds(await readKey<AuthenticationCreds>(credsKey))
  if (!creds) {
    creds = initAuthCreds()
    await writeKey(credsKey, creds)
  }

  const saveCreds = async (): Promise<void> => {
    await writeKey(credsKey, creds)
  }

  const clearState = async (): Promise<void> => {
    const pattern = `${normalizedPrefix}:*`
    const keysToDelete = new Set<string>(trackedKeys)

    if (client.scanIterator) {
      for await (const entry of client.scanIterator({ MATCH: pattern, COUNT: 100 })) {
        if (Array.isArray(entry)) {
          for (const key of entry) {
            keysToDelete.add(key)
          }
        } else {
          keysToDelete.add(entry)
        }
      }
    } else if (client.keys) {
      const matched = await client.keys(pattern)
      for (const key of matched) {
        keysToDelete.add(key)
      }
    }

    await Promise.all(Array.from(keysToDelete, (key) => client.del(key)))
    trackedKeys.clear()
  }

  const keys: SignalKeyStore = {
    get: async <T>(type: string, ids: string[]): Promise<Record<string, T>> => {
      const result: Record<string, T> = {}
      if (ids.length === 0) {
        return result
      }

      const entries = await Promise.all(
        ids.map(async (id) => {
          const redisKey = `${normalizedPrefix}:${type}:${id}`
          const item = await readKey<T>(redisKey)
          if (item !== null && item !== undefined) {
            trackedKeys.add(redisKey)
          }
          return [id, item] as const
        })
      )

      for (const [id, item] of entries) {
        if (item !== null && item !== undefined) {
          result[id] = item
        }
      }

      return result
    },

    set: async (data: Record<string, Record<string, unknown>>): Promise<void> => {
      const operations: Promise<void>[] = []

      for (const [type, entries] of Object.entries(data)) {
        for (const [id, value] of Object.entries(entries)) {
          const redisKey = `${normalizedPrefix}:${type}:${id}`
          if (value === null || value === undefined) {
            operations.push(removeKey(redisKey))
          } else {
            operations.push(writeKey(redisKey, value))
          }
        }
      }

      await Promise.all(operations)
    },

    clear: clearState,
  }

  return {
    state: {
      creds,
      keys,
      saveCreds,
    },
    saveCreds,
    clearState,
  }
}
