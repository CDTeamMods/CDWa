import { describe, it, expect, afterEach } from 'vitest'
import { promises as fs } from 'fs'
import os from 'os'
import path from 'path'
import {
  BufferJSON,
  initAuthCreds,
  useSecureAuthState,
  CryptoEngine,
  buildClientPayload,
  type AuthenticationCreds,
} from '../src/index.js'

const tempDirs: string[] = []

async function createTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cdwa-bufferjson-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true })
  }
})

describe('BufferJSON Serialization Compatibility', () => {
  it('deve serializar Buffer e Uint8Array (incluindo subarray com byteOffset) no formato { type: "Buffer", data: base64 }', () => {
    const rawBuf = Buffer.from([1, 2, 3, 4])
    const fullArray = new Uint8Array([9, 10, 11, 12, 13, 14])
    const subView = fullArray.subarray(2, 5) // [11, 12, 13]

    const payload = {
      buf: rawBuf,
      u8: subView,
      text: 'ok',
      num: 42,
      nested: { empty: new Uint8Array(0) },
    }

    const json = JSON.stringify(payload, BufferJSON.replacer)
    const rawParsed = JSON.parse(json)

    expect(rawParsed.buf).toEqual({
      type: 'Buffer',
      data: rawBuf.toString('base64'),
    })
    expect(rawParsed.u8).toEqual({
      type: 'Buffer',
      data: Buffer.from([11, 12, 13]).toString('base64'),
    })
    expect(rawParsed.nested.empty).toEqual({
      type: 'Buffer',
      data: '',
    })

    const revived = JSON.parse(json, BufferJSON.reviver)
    expect(Buffer.isBuffer(revived.buf)).toBe(true)
    expect(revived.buf).toBeInstanceOf(Uint8Array)
    expect(Array.from(revived.buf)).toEqual([1, 2, 3, 4])

    expect(Buffer.isBuffer(revived.u8)).toBe(true)
    expect(Array.from(revived.u8)).toEqual([11, 12, 13])

    expect(Buffer.isBuffer(revived.nested.empty)).toBe(true)
    expect(revived.nested.empty.length).toBe(0)
    expect(revived.text).toBe('ok')
    expect(revived.num).toBe(42)
  })

  it('deve ser idempotente ao re-serializar objetos já no formato BufferJSON', () => {
    const alreadySerialized = {
      key: { type: 'Buffer', data: Buffer.from('cdwa-secret').toString('base64') },
      legacyCdwa: { __type: 'Buffer', data: Buffer.from('legacy-bytes').toString('base64') },
    }

    const json = JSON.stringify(alreadySerialized, BufferJSON.replacer)
    const revived = JSON.parse(json, BufferJSON.reviver)

    expect(revived.key.toString('utf-8')).toBe('cdwa-secret')
    expect(revived.legacyCdwa.toString('utf-8')).toBe('legacy-bytes')
  })

  it('deve restaurar formatos Baileys, Node Buffer.toJSON(), buffer:true e legado CDWA (__type)', () => {
    const rawJson = JSON.stringify({
      baileysBase64: { type: 'Buffer', data: Buffer.from([10, 20, 30]).toString('base64') },
      nodeArray: { type: 'Buffer', data: [40, 50, 60] },
      cdwaLegacy: { __type: 'Buffer', data: Buffer.from([70, 80, 90]).toString('base64') },
      baileysLegacy: { buffer: true, value: Buffer.from([100, 110]).toString('base64') },
    })

    const revived = JSON.parse(rawJson, BufferJSON.reviver)

    expect(Array.from(revived.baileysBase64)).toEqual([10, 20, 30])
    expect(Array.from(revived.nodeArray)).toEqual([40, 50, 60])
    expect(Array.from(revived.cdwaLegacy)).toEqual([70, 80, 90])
    expect(Array.from(revived.baileysLegacy)).toEqual([100, 110])
  })

  it('deve preservar integridade completa de AuthenticationCreds com CryptoEngine e buildClientPayload após round-trip', () => {
    const original = initAuthCreds()
    const serialized = JSON.stringify(original, BufferJSON.replacer)
    const restored = JSON.parse(serialized, BufferJSON.reviver) as AuthenticationCreds

    expect(Buffer.from(restored.noiseKey.public).toString('hex')).toBe(
      Buffer.from(original.noiseKey.public).toString('hex')
    )
    expect(Buffer.from(restored.noiseKey.private).toString('hex')).toBe(
      Buffer.from(original.noiseKey.private).toString('hex')
    )
    expect(Buffer.from(restored.signedIdentityKey.public).toString('hex')).toBe(
      Buffer.from(original.signedIdentityKey.public).toString('hex')
    )
    expect(Buffer.from(restored.signedPreKey.signature).toString('hex')).toBe(
      Buffer.from(original.signedPreKey.signature).toString('hex')
    )
    expect(restored.registrationId).toBe(original.registrationId)
    expect(restored.advSecretKey).toBe(original.advSecretKey)
    expect(restored.registered).toBe(false)

    // Valida compatibilidade real com @noble/curves e protobufjs
    const sharedBefore = CryptoEngine.sharedKey(
      original.noiseKey.private,
      original.signedIdentityKey.public
    )
    const sharedAfter = CryptoEngine.sharedKey(
      restored.noiseKey.private,
      restored.signedIdentityKey.public
    )
    expect(Buffer.from(sharedAfter).toString('hex')).toBe(
      Buffer.from(sharedBefore).toString('hex')
    )

    const payload = buildClientPayload({
      auth: {
        creds: restored,
        keys: {
          get: async () => ({}),
          set: async () => {},
        },
      },
    })
    expect(payload.length).toBeGreaterThan(50)
  })

  it('deve manter retrocompatibilidade ao carregar creds.json legado (__type: "Buffer") em useSecureAuthState()', async () => {
    const dir = await createTempDir()
    const creds = initAuthCreds()
    const legacyJson = JSON.stringify(creds, (_, value) => {
      if (value instanceof Uint8Array) {
        return { __type: 'Buffer', data: Buffer.from(value).toString('base64') }
      }
      return value
    })
    await fs.writeFile(path.join(dir, 'creds.json'), legacyJson, 'utf-8')

    const loaded = await useSecureAuthState(dir)
    expect(loaded.creds.noiseKey.public).toBeInstanceOf(Uint8Array)
    expect(Buffer.from(loaded.creds.noiseKey.public).toString('hex')).toBe(
      Buffer.from(creds.noiseKey.public).toString('hex')
    )

    // Após salvar novamente, o arquivo passa a usar o formato padronizado { type: 'Buffer', data: base64 }
    await loaded.saveCreds?.()
    const rewrittenRaw = await fs.readFile(path.join(dir, 'creds.json'), 'utf-8')
    const rewrittenParsed = JSON.parse(rewrittenRaw)
    expect(rewrittenParsed.noiseKey.public.type).toBe('Buffer')
    expect(typeof rewrittenParsed.noiseKey.public.data).toBe('string')
  })
})
