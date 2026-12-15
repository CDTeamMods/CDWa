import { describe, it, expect } from 'vitest'
import {
  useMongoAuthState,
  useRedisAuthState,
  type MongoAuthCollection,
  type RedisAuthClient,
} from '../src/auth/index.js'

function createInMemoryMongoCollection(): {
  collection: MongoAuthCollection
  store: Map<string, Record<string, unknown>>
} {
  const store = new Map<string, Record<string, unknown>>()

  const matchesFilter = (doc: Record<string, unknown>, filter: Record<string, unknown>): boolean => {
    return Object.entries(filter).every(([key, value]) => doc[key] === value)
  }

  const collection: MongoAuthCollection = {
    async findOne(filter) {
      if (typeof filter._id === 'string') {
        const doc = store.get(filter._id)
        return doc && matchesFilter(doc, filter) ? { ...doc } : null
      }
      for (const doc of store.values()) {
        if (matchesFilter(doc, filter)) {
          return { ...doc }
        }
      }
      return null
    },

    async updateOne(filter, update, options) {
      const id = typeof filter._id === 'string' ? filter._id : undefined
      if (!id) {
        throw new Error('Mock MongoAuthCollection requer _id no filtro')
      }

      const existing = store.get(id)
      if (!existing && !options?.upsert) {
        return { matchedCount: 0, modifiedCount: 0 }
      }

      const setFields = (update.$set as Record<string, unknown> | undefined) ?? {}
      const nextDoc: Record<string, unknown> = {
        ...(existing ?? { _id: id }),
        ...setFields,
        _id: id,
      }
      store.set(id, nextDoc)
      return { matchedCount: existing ? 1 : 0, modifiedCount: existing ? 1 : 0, upsertedCount: existing ? 0 : 1 }
    },

    async deleteOne(filter) {
      if (typeof filter._id === 'string') {
        const deleted = store.delete(filter._id)
        return { deletedCount: deleted ? 1 : 0 }
      }
      for (const [id, doc] of store.entries()) {
        if (matchesFilter(doc, filter)) {
          store.delete(id)
          return { deletedCount: 1 }
        }
      }
      return { deletedCount: 0 }
    },

    async deleteMany(filter) {
      let deletedCount = 0
      for (const [id, doc] of store.entries()) {
        if (matchesFilter(doc, filter)) {
          store.delete(id)
          deletedCount += 1
        }
      }
      return { deletedCount }
    },
  }

  return { collection, store }
}

function globToRegex(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')
  return new RegExp(`^${escaped}$`)
}

function createInMemoryRedisClient(mode: 'ioredis' | 'node-redis' = 'ioredis'): {
  client: RedisAuthClient
  store: Map<string, string>
} {
  const store = new Map<string, string>()

  const client: RedisAuthClient = {
    async get(key) {
      return store.get(key) ?? null
    },
    async set(key, value) {
      store.set(key, value)
      return 'OK'
    },
    async del(key) {
      return store.delete(key) ? 1 : 0
    },
  }

  if (mode === 'ioredis') {
    client.keys = async (pattern) => {
      const regex = globToRegex(pattern)
      return Array.from(store.keys()).filter((k) => regex.test(k))
    }
  } else {
    client.scanIterator = async function* (options) {
      const regex = globToRegex(options?.MATCH ?? '*')
      for (const key of Array.from(store.keys())) {
        if (regex.test(key)) {
          yield key
        }
      }
    }
  }

  return { client, store }
}

describe('useMongoAuthState', () => {
  it('inicializa credenciais, persiste com saveCreds e preserva Buffer/Uint8Array ao recarregar', async () => {
    const { collection } = createInMemoryMongoCollection()

    const first = await useMongoAuthState(collection, 'sessao-1')
    expect(first.state.creds.registered).toBe(false)
    expect(first.state.creds.noiseKey.public).toBeInstanceOf(Uint8Array)
    expect(first.state.creds.signedIdentityKey.private).toBeInstanceOf(Uint8Array)

    first.state.creds.registered = true
    first.state.creds.me = { id: '5511999999999@s.whatsapp.net', name: 'Tester' }
    await first.saveCreds()

    const reloaded = await useMongoAuthState(collection, 'sessao-1')
    expect(reloaded.state.creds.registered).toBe(true)
    expect(reloaded.state.creds.me).toEqual({
      id: '5511999999999@s.whatsapp.net',
      name: 'Tester',
    })
    expect(Buffer.isBuffer(reloaded.state.creds.noiseKey.public)).toBe(true)
    expect(reloaded.state.creds.noiseKey.public).toEqual(Buffer.from(first.state.creds.noiseKey.public))
    expect(Buffer.isBuffer(reloaded.state.creds.signedPreKey.signature)).toBe(true)
    expect(reloaded.state.creds.signedPreKey.signature).toEqual(
      Buffer.from(first.state.creds.signedPreKey.signature)
    )
  })

  it('suporta leitura/escrita em lote em keys.get/keys.set e deleção com null', async () => {
    const { collection } = createInMemoryMongoCollection()
    const { state } = await useMongoAuthState(collection, 'sessao-keys')

    const pubKey1 = new Uint8Array([1, 2, 3, 4])
    const privKey1 = Buffer.from([5, 6, 7, 8])

    await state.keys.set({
      'pre-key': {
        '1': { public: pubKey1, private: privKey1 },
        '2': { public: new Uint8Array([9, 10]), private: new Uint8Array([11, 12]) },
      },
      session: {
        '5511888888888.0': { chainKey: Buffer.from('abc', 'utf8') },
      },
    })

    const preKeys = await state.keys.get<{ public: Uint8Array; private: Uint8Array }>('pre-key', ['1', '2', '3'])
    expect(Object.keys(preKeys)).toEqual(['1', '2'])
    expect(Buffer.isBuffer(preKeys['1']?.public)).toBe(true)
    expect(preKeys['1']?.public).toEqual(Buffer.from(pubKey1))
    expect(preKeys['1']?.private).toEqual(privKey1)
    expect(preKeys['3']).toBeUndefined()

    const sessions = await state.keys.get<{ chainKey: Buffer }>('session', ['5511888888888.0'])
    expect(Buffer.isBuffer(sessions['5511888888888.0']?.chainKey)).toBe(true)
    expect(sessions['5511888888888.0']?.chainKey.toString('utf8')).toBe('abc')

    // Deleção passando null
    await state.keys.set({
      'pre-key': {
        '1': null,
      },
    })

    const afterDelete = await state.keys.get('pre-key', ['1', '2'])
    expect(afterDelete['1']).toBeUndefined()
    expect(afterDelete['2']).toBeDefined()
  })

  it('isola sessões por sessionId e limpa apenas a sessão alvo em clearState()', async () => {
    const { collection, store } = createInMemoryMongoCollection()

    const authA = await useMongoAuthState(collection, 'tenant-a')
    const authB = await useMongoAuthState(collection, 'tenant-b')

    await authA.state.keys.set({
      'pre-key': { '10': { secret: Buffer.from('A') } },
    })
    await authB.state.keys.set({
      'pre-key': { '10': { secret: Buffer.from('B') } },
    })

    expect(store.has('tenant-a:creds')).toBe(true)
    expect(store.has('tenant-a:pre-key:10')).toBe(true)
    expect(store.has('tenant-b:creds')).toBe(true)
    expect(store.has('tenant-b:pre-key:10')).toBe(true)

    await authA.clearState()

    expect(store.has('tenant-a:creds')).toBe(false)
    expect(store.has('tenant-a:pre-key:10')).toBe(false)
    expect(store.has('tenant-b:creds')).toBe(true)
    expect(store.has('tenant-b:pre-key:10')).toBe(true)

    const bKeys = await authB.state.keys.get<{ secret: Buffer }>('pre-key', ['10'])
    expect(bKeys['10']?.secret.toString('utf8')).toBe('B')
  })
})

describe('useRedisAuthState', () => {
  it('persiste creds e recarrega preservando Buffer/Uint8Array via BufferJSON', async () => {
    const { client } = createInMemoryRedisClient('ioredis')

    const first = await useRedisAuthState(client, 'cdwa:auth:bot1')
    first.state.creds.registered = true
    first.state.creds.me = { id: '5511777777777@s.whatsapp.net' }
    await first.saveCreds()

    const reloaded = await useRedisAuthState(client, 'cdwa:auth:bot1')
    expect(reloaded.state.creds.registered).toBe(true)
    expect(reloaded.state.creds.me?.id).toBe('5511777777777@s.whatsapp.net')
    expect(Buffer.isBuffer(reloaded.state.creds.noiseKey.private)).toBe(true)
    expect(reloaded.state.creds.noiseKey.private).toEqual(Buffer.from(first.state.creds.noiseKey.private))
    expect(Buffer.isBuffer(reloaded.state.creds.signedIdentityKey.public)).toBe(true)
    expect(reloaded.state.creds.signedIdentityKey.public).toEqual(
      Buffer.from(first.state.creds.signedIdentityKey.public)
    )
  })

  it('suporta keys.set, keys.get, deleção com null e clearState() com ioredis (keys)', async () => {
    const { client, store } = createInMemoryRedisClient('ioredis')
    const auth = await useRedisAuthState(client, 'cdwa:auth:redis-a')
    await useRedisAuthState(client, 'cdwa:auth:redis-b')

    await auth.state.keys.set({
      'sender-key': {
        'group1::user1': { key: new Uint8Array([21, 22, 23]) },
        'group1::user2': { key: new Uint8Array([24, 25, 26]) },
      },
    })

    const loaded = await auth.state.keys.get<{ key: Buffer }>('sender-key', [
      'group1::user1',
      'group1::user2',
      'missing',
    ])
    expect(Object.keys(loaded)).toEqual(['group1::user1', 'group1::user2'])
    expect(Buffer.isBuffer(loaded['group1::user1']?.key)).toBe(true)
    expect(loaded['group1::user1']?.key).toEqual(Buffer.from([21, 22, 23]))

    await auth.state.keys.set({
      'sender-key': {
        'group1::user1': null,
      },
    })

    const afterDelete = await auth.state.keys.get('sender-key', ['group1::user1', 'group1::user2'])
    expect(afterDelete['group1::user1']).toBeUndefined()
    expect(afterDelete['group1::user2']).toBeDefined()

    await auth.clearState()

    expect(store.has('cdwa:auth:redis-a:creds')).toBe(false)
    expect(store.has('cdwa:auth:redis-a:sender-key:group1::user2')).toBe(false)
    expect(store.has('cdwa:auth:redis-b:creds')).toBe(true)
  })

  it('suporta clearState() com node-redis (scanIterator)', async () => {
    const { client, store } = createInMemoryRedisClient('node-redis')
    const auth = await useRedisAuthState(client, 'cdwa:auth:node-redis')

    await auth.state.keys.set({
      session: {
        peer1: { data: Buffer.from('session-1') },
      },
    })

    expect(store.has('cdwa:auth:node-redis:creds')).toBe(true)
    expect(store.has('cdwa:auth:node-redis:session:peer1')).toBe(true)

    await auth.clearState()

    expect(store.size).toBe(0)
  })
})
