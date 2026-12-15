import { describe, it, expect, vi, afterEach } from 'vitest'
import { promises as fs } from 'fs'
import os from 'os'
import path from 'path'
import { randomBytes } from 'crypto'
import makeWASocket, {
  ALL_WA_PATCH_NAMES,
  BinaryProtocol,
  MediaCrypto,
  ProtocolMessageType,
  createStarSyncdPatch,
  decodeSyncdMutations,
  decodeSyncdPatch,
  decodeSyncdSnapshot,
  decodeWAMessage,
  decryptSyncdMutation,
  encodeSyncdMutations,
  encodeSyncdPatch,
  encodeSyncdSnapshot,
  encodeWAMessage,
  encryptSyncdMutation,
  expandAppStateKeys,
  parseAppStateSyncResponse,
  processSyncdMutationsToEvents,
  useSecureAuthState,
  type AppStateSyncKeyRecord,
  type AppStateSyncVersionState,
  type Chat,
  type Contact,
  type LIDPNPair,
  type MessageUpdateEvent,
  type WAPatchName,
} from '../src/index.js'

const tempDirs: string[] = []

async function createTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cdwa-app-state-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true })
  }
})

describe('App State Sync (Syncd / md-app-state / resyncAppState)', () => {
  it('1. realiza round-trip Protobuf de APP_STATE_SYNC_KEY_SHARE e persiste app-state-sync-key + creds.myAppStateKeyId via handleIncomingMessage', async () => {
    const dir = await createTempDir()
    const auth = await useSecureAuthState(dir)
    auth.creds.me = { id: '5511000000000@s.whatsapp.net' }
    const sock = makeWASocket({ auth })

    const keyId1 = new Uint8Array([1, 2, 3, 4, 5, 6])
    const keyData1 = new Uint8Array(randomBytes(32))
    const keyId2 = new Uint8Array([10, 20, 30, 40, 50, 60])
    const keyData2 = new Uint8Array(randomBytes(32))

    const encoded = encodeWAMessage({
      protocolMessage: {
        type: ProtocolMessageType.APP_STATE_SYNC_KEY_SHARE,
        appStateSyncKeyShare: {
          keys: [
            {
              keyId: { keyId: keyId1 },
              keyData: {
                keyData: keyData1,
                fingerprint: {
                  rawId: 101,
                  currentIndex: 1,
                  deviceIndexes: [0, 1],
                },
                timestamp: 1700000000,
              },
            },
            {
              keyId: { keyId: keyId2 },
              keyData: {
                keyData: keyData2,
                fingerprint: {
                  rawId: 102,
                  currentIndex: 2,
                  deviceIndexes: [0, 2, 3],
                },
                timestamp: 1700000100,
              },
            },
          ],
        },
      },
    })

    const decoded = decodeWAMessage(encoded)
    expect(decoded.protocolMessage?.type).toBe(ProtocolMessageType.APP_STATE_SYNC_KEY_SHARE)
    const decodedKeys = decoded.protocolMessage?.appStateSyncKeyShare?.keys ?? []
    expect(decodedKeys).toHaveLength(2)
    expect(Buffer.from(decodedKeys[0]!.keyId!.keyId!)).toEqual(Buffer.from(keyId1))
    expect(Buffer.from(decodedKeys[0]!.keyData!.keyData!)).toEqual(Buffer.from(keyData1))
    expect(decodedKeys[0]!.keyData!.fingerprint).toEqual({
      rawId: 101,
      currentIndex: 1,
      deviceIndexes: [0, 1],
    })
    expect(decodedKeys[1]!.keyData!.timestamp).toBe(1700000100)

    const upsertSpy = vi.fn()
    sock.ev.on('messages.upsert', upsertSpy)

    const credsPromise = new Promise<void>((resolve) => {
      sock.ev.once('creds.update', (update) => {
        if (update.myAppStateKeyId) resolve()
      })
    })

    sock.socket.emit(
      'node',
      BinaryProtocol.createNode('message', { id: 'KEY-SHARE-1', from: '5511888888888@s.whatsapp.net' }, [
        BinaryProtocol.createNode('plaintext', {}, encoded),
      ])
    )

    await credsPromise
    expect(upsertSpy).not.toHaveBeenCalled()

    const keyId1B64 = Buffer.from(keyId1).toString('base64')
    const keyId2B64 = Buffer.from(keyId2).toString('base64')
    expect(auth.creds.myAppStateKeyId).toBe(keyId2B64)

    const stored = await auth.keys.get<AppStateSyncKeyRecord>('app-state-sync-key', [
      keyId1B64,
      keyId2B64,
    ])
    expect(Buffer.from(stored[keyId1B64]!.keyData)).toEqual(Buffer.from(keyData1))
    expect(Buffer.from(stored[keyId2B64]!.keyData)).toEqual(Buffer.from(keyData2))
    expect(stored[keyId2B64]!.fingerprint?.deviceIndexes).toEqual([0, 2, 3])
  })

  it('2. expandAppStateKeys + encriptação/decriptação de SyncdSnapshot e SyncdPatch (incluindo externalMutations via md-app-state)', async () => {
    const keyId = new Uint8Array([7, 8, 9, 10])
    const keyIdB64 = Buffer.from(keyId).toString('base64')
    const keyData = new Uint8Array(randomBytes(32))

    const expanded = expandAppStateKeys(keyData)
    expect(expanded.indexKey).toHaveLength(32)
    expect(expanded.valueEncryptionKey).toHaveLength(32)
    expect(expanded.valueMacKey).toHaveLength(32)
    expect(expanded.snapshotMacKey).toHaveLength(32)
    expect(expanded.patchMacKey).toHaveLength(32)

    const contactMut = encryptSyncdMutation({
      index: ['contact', '5511999990001@s.whatsapp.net'],
      value: {
        timestamp: 1700001000000,
        contactAction: {
          fullName: 'Alice Sync',
          firstName: 'Alice',
          lidJid: '1234567890@lid',
          pnJid: '5511999990001@s.whatsapp.net',
        },
      },
      keyId,
      keyData,
      version: 2,
    })

    const snapshotBytes = encodeSyncdSnapshot({
      version: { version: 5 },
      records: [contactMut.record!],
      keyId: { id: keyId },
    })

    const decodedSnap = decodeSyncdSnapshot(snapshotBytes)
    expect(decodedSnap.version?.version).toBe(5)
    expect(decodedSnap.records).toHaveLength(1)

    const decryptedSnapMut = await decryptSyncdMutation(
      { operation: 'set', record: decodedSnap.records[0]! },
      (id) => (id === keyIdB64 ? { keyData } : undefined)
    )
    expect(decryptedSnapMut?.operation).toBe('set')
    expect(decryptedSnapMut?.index).toEqual(['contact', '5511999990001@s.whatsapp.net'])
    expect(decryptedSnapMut?.value?.contactAction?.fullName).toBe('Alice Sync')

    const pinMut = encryptSyncdMutation({
      index: ['pin_v1', '5511999990001@s.whatsapp.net'],
      value: {
        timestamp: 1700002000000,
        pinAction: { pinned: true },
      },
      keyId,
      keyData,
    })

    const extMut = encryptSyncdMutation({
      index: ['archive', '5511999990002@s.whatsapp.net'],
      value: {
        timestamp: 1700003000000,
        archiveChatAction: { archived: true },
      },
      keyId,
      keyData,
    })

    const extBytes = encodeSyncdMutations({ mutations: [extMut] })
    const decodedExt = decodeSyncdMutations(extBytes)
    expect(decodedExt.mutations).toHaveLength(1)

    const patchBytes = encodeSyncdPatch({
      version: { version: 6 },
      mutations: [pinMut],
      externalMutations: {
        directPath: '/v/t62.7118-24/mock-ext',
        mediaKey: new Uint8Array(randomBytes(32)),
        fileSizeBytes: extBytes.length,
      },
      keyId: { id: keyId },
    })

    const decodedPatch = decodeSyncdPatch(patchBytes)
    expect(decodedPatch.version?.version).toBe(6)
    expect(decodedPatch.mutations).toHaveLength(1)
    expect(decodedPatch.externalMutations?.directPath).toBe('/v/t62.7118-24/mock-ext')

    const decryptedPatchMut = await decryptSyncdMutation(decodedPatch.mutations[0]!, (id) =>
      id === keyIdB64 ? { keyData } : undefined
    )
    expect(decryptedPatchMut?.value?.pinAction?.pinned).toBe(true)
  })

  it('3. sock.resyncAppState() emite contacts.upsert, chats.update, chats.delete, lid-mapping.update, atualiza me.name e persiste app-state-sync-version', async () => {
    const dir = await createTempDir()
    const auth = await useSecureAuthState(dir)
    auth.creds.me = { id: '5511000000000@s.whatsapp.net' }
    const sock = makeWASocket({ auth })

    const keyId = new Uint8Array([11, 22, 33, 44])
    const keyIdB64 = Buffer.from(keyId).toString('base64')
    const keyData = new Uint8Array(randomBytes(32))

    await auth.keys.set({
      'app-state-sync-key': {
        [keyIdB64]: { keyData },
      },
    })

    const contactMut = encryptSyncdMutation({
      index: ['contact', '5511999990010@s.whatsapp.net'],
      value: {
        timestamp: 1700001000000,
        contactAction: {
          fullName: 'Carlos Silva',
          lidJid: '9988776655@lid',
          pnJid: '5511999990010@s.whatsapp.net',
        },
      },
      keyId,
      keyData,
    })

    const pushNameMut = encryptSyncdMutation({
      index: ['setting_pushName'],
      value: {
        timestamp: 1700001500000,
        pushNameSetting: { name: 'Meu Novo Nome' },
      },
      keyId,
      keyData,
    })

    const snapshotBytes = encodeSyncdSnapshot({
      version: { version: 3 },
      records: [contactMut.record!, pushNameMut.record!],
      keyId: { id: keyId },
    })

    const pinMut = encryptSyncdMutation({
      index: ['pin_v1', '5511999990010@s.whatsapp.net'],
      value: { timestamp: 1700002000000, pinAction: { pinned: true } },
      keyId,
      keyData,
    })
    const muteMut = encryptSyncdMutation({
      index: ['mute', '5511999990010@s.whatsapp.net'],
      value: {
        timestamp: 1700002100000,
        muteAction: { muted: true, muteEndTimestamp: 1700099000000 },
      },
      keyId,
      keyData,
    })
    const archiveMut = encryptSyncdMutation({
      index: ['archive', '5511999990011@s.whatsapp.net'],
      value: { timestamp: 1700002200000, archiveChatAction: { archived: true } },
      keyId,
      keyData,
    })
    const readMut = encryptSyncdMutation({
      index: ['markChatAsRead', '5511999990011@s.whatsapp.net'],
      value: { timestamp: 1700002300000, markChatAsReadAction: { read: true } },
      keyId,
      keyData,
    })
    const deleteMut = encryptSyncdMutation({
      index: ['deleteChat', '5511999990012@s.whatsapp.net'],
      value: {
        timestamp: 1700002400000,
        deleteChatAction: { messageRange: { lastMessageTimestamp: 1700002000 } },
      },
      keyId,
      keyData,
    })

    const extMutationsBytes = encodeSyncdMutations({ mutations: [archiveMut, readMut, deleteMut] })
    const encryptedExt = MediaCrypto.encryptMedia(extMutationsBytes, 'md-app-state')

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        return new Response(Buffer.from(encryptedExt.ciphertext), { status: 200 })
      })
    )

    const patch1Bytes = encodeSyncdPatch({
      version: { version: 4 },
      mutations: [pinMut, muteMut],
      keyId: { id: keyId },
    })

    const patch2Bytes = encodeSyncdPatch({
      version: { version: 5 },
      mutations: [],
      externalMutations: {
        mediaKey: encryptedExt.mediaKey,
        directPath: '/v/t62.7118-24/app-state-ext',
        fileSha256: encryptedExt.fileSha256,
        fileEncSha256: encryptedExt.fileEncSha256,
        fileSizeBytes: extMutationsBytes.length,
      },
      keyId: { id: keyId },
    })

    let queryCalls = 0
    vi.spyOn(sock.socket, 'query').mockImplementation(async (iqNode) => {
      queryCalls += 1
      if (queryCalls === 1) {
        return BinaryProtocol.createNode('iq', { type: 'result' }, [
          BinaryProtocol.createNode('sync', {}, [
            BinaryProtocol.createNode(
              'collection',
              { name: 'regular_high', version: '4', has_more_patches: 'true' },
              [
                BinaryProtocol.createNode('snapshot', {}, snapshotBytes),
                BinaryProtocol.createNode('patches', {}, [
                  BinaryProtocol.createNode('patch', {}, patch1Bytes),
                ]),
              ]
            ),
          ]),
        ])
      }

      // Segunda chamada (paginada por has_more_patches="true") deve enviar version="4" e return_snapshot="false"
      const syncChild = BinaryProtocol.getChildNode(iqNode, 'sync')
      const colChild = syncChild ? BinaryProtocol.getChildNode(syncChild, 'collection') : undefined
      expect(colChild?.attrs.version).toBe('4')
      expect(colChild?.attrs.return_snapshot).toBe('false')

      return BinaryProtocol.createNode('iq', { type: 'result' }, [
        BinaryProtocol.createNode('sync', {}, [
          BinaryProtocol.createNode(
            'collection',
            { name: 'regular_high', version: '5', has_more_patches: 'false' },
            [
              BinaryProtocol.createNode('patches', {}, [
                BinaryProtocol.createNode('patch', {}, patch2Bytes),
              ]),
            ]
          ),
        ]),
      ])
    })

    const contactsUpsert: Contact[] = []
    const chatsUpdate: Array<Partial<Chat> & { id: string }> = []
    const chatsDelete: string[] = []
    const lidMappings: LIDPNPair[] = []

    sock.ev.on('contacts.upsert', (c) => contactsUpsert.push(...c))
    sock.ev.on('chats.update', (c) => chatsUpdate.push(...c))
    sock.ev.on('chats.delete', (c) => chatsDelete.push(...c))
    sock.ev.on('lid-mapping.update', (m) => lidMappings.push(m))

    await sock.resyncAppState(['regular_high'])

    expect(queryCalls).toBe(2)
    expect(contactsUpsert).toEqual([
      {
        id: '5511999990010@s.whatsapp.net',
        name: 'Carlos Silva',
        lid: '9988776655@lid',
        phoneNumber: '5511999990010@s.whatsapp.net',
      },
    ])
    expect(lidMappings).toContainEqual({
      lid: '9988776655@lid',
      pn: '5511999990010@s.whatsapp.net',
    })
    expect(chatsUpdate).toContainEqual({
      id: '5511999990010@s.whatsapp.net',
      pinned: 1700002000,
    })
    expect(chatsUpdate).toContainEqual({
      id: '5511999990010@s.whatsapp.net',
      muteEndTime: 1700099000,
    })
    expect(chatsUpdate).toContainEqual({
      id: '5511999990011@s.whatsapp.net',
      archived: true,
    })
    expect(chatsUpdate).toContainEqual({
      id: '5511999990011@s.whatsapp.net',
      unreadCount: 0,
    })
    expect(chatsDelete).toEqual(['5511999990012@s.whatsapp.net'])
    expect(auth.creds.me?.name).toBe('Meu Novo Nome')

    const savedVersions = await auth.keys.get<AppStateSyncVersionState>('app-state-sync-version', [
      'regular_high',
    ])
    expect(savedVersions.regular_high?.version).toBe(5)
  })

  it('4. <notification type="server_sync"><collection name="regular_high"/></notification> dispara resyncAppState(["regular_high"]) automaticamente', async () => {
    const dir = await createTempDir()
    const auth = await useSecureAuthState(dir)
    auth.creds.me = { id: '5511000000000@s.whatsapp.net' }
    const sock = makeWASocket({ auth })

    const resyncSpy = vi.spyOn(sock, 'resyncAppState').mockResolvedValue(undefined)

    sock.socket.emit(
      'node',
      BinaryProtocol.createNode('notification', { type: 'server_sync', id: 'NOTIF-SS-1' }, [
        BinaryProtocol.createNode('collection', { name: 'regular_high' }),
      ])
    )

    await vi.waitFor(() => {
      expect(resyncSpy).toHaveBeenCalledTimes(1)
    })
    expect(resyncSpy).toHaveBeenCalledWith(['regular_high'])

    // Sem filhos <collection> específicos -> sincroniza ALL_WA_PATCH_NAMES
    sock.socket.emit(
      'node',
      BinaryProtocol.createNode('notification', { type: 'server_sync', id: 'NOTIF-SS-2' }, [])
    )

    await vi.waitFor(() => {
      expect(resyncSpy).toHaveBeenCalledTimes(2)
    })
    const secondArg = resyncSpy.mock.calls[1]![0] as readonly WAPatchName[]
    expect(secondArg).toEqual(ALL_WA_PATCH_NAMES)
  })

  it('5. parseAppStateSyncResponse() lida com <external_blob>/<reference> de 32 bytes não-protobuf e protobuf corrompido sem lançar exceção', () => {
    const hash32 = new Uint8Array(randomBytes(32))
    const corruptedProto = new Uint8Array([0xff, 0xff, 0xff, 0x01, 0x02, 0x03])

    const iqNode = BinaryProtocol.createNode('iq', { type: 'result' }, [
      BinaryProtocol.createNode('sync', {}, [
        BinaryProtocol.createNode('collection', { name: 'regular', version: '10' }, [
          BinaryProtocol.createNode('snapshot', {}, [
            BinaryProtocol.createNode('external_blob', {}, hash32),
          ]),
        ]),
        BinaryProtocol.createNode('collection', { name: 'regular_high', version: '11' }, [
          BinaryProtocol.createNode('snapshot', {}, [
            BinaryProtocol.createNode(
              'reference',
              { direct_path: '/v/t62.7118-24/attr-fallback' },
              hash32
            ),
          ]),
        ]),
        BinaryProtocol.createNode('collection', { name: 'critical_block', version: '12' }, [
          BinaryProtocol.createNode('snapshot', {}, [
            BinaryProtocol.createNode('external_blob', {}, corruptedProto),
          ]),
        ]),
      ]),
    ])

    const parsed = parseAppStateSyncResponse(iqNode)
    expect(parsed).toHaveLength(3)
    expect(parsed[0]!.snapshotExternalBlob).toBeUndefined()
    expect(parsed[1]!.snapshotExternalBlob).toEqual({
      directPath: '/v/t62.7118-24/attr-fallback',
    })
    expect(parsed[2]!.snapshotExternalBlob).toBeUndefined()
  })

  it('6. resyncAppState() ignora registros e patches/snapshots corrompidos mantendo registros válidos', async () => {
    const dir = await createTempDir()
    const auth = await useSecureAuthState(dir)
    auth.creds.me = { id: '5511000000000@s.whatsapp.net' }
    const sock = makeWASocket({ auth })

    const keyId = new Uint8Array([15, 25, 35, 45])
    const keyIdB64 = Buffer.from(keyId).toString('base64')
    const keyData = new Uint8Array(randomBytes(32))
    const missingKeyId = new Uint8Array([99, 98, 97, 96])

    await auth.keys.set({
      'app-state-sync-key': {
        [keyIdB64]: { keyData },
      },
    })

    const validContactMut = encryptSyncdMutation({
      index: ['contact', '5511999991111@s.whatsapp.net'],
      value: {
        timestamp: 1700005000000,
        contactAction: {
          fullName: 'Contato Válido',
        },
      },
      keyId,
      keyData,
    })

    // Registro com MAC inválido
    const badMacMut = encryptSyncdMutation({
      index: ['contact', '5511999992222@s.whatsapp.net'],
      value: {
        timestamp: 1700005100000,
        contactAction: { fullName: 'MAC Inválido' },
      },
      keyId,
      keyData,
    })
    const tamperedBlob = new Uint8Array(badMacMut.record!.value!.blob!)
    tamperedBlob[tamperedBlob.length - 1] ^= 0xff
    badMacMut.record!.value!.blob = tamperedBlob

    // Registro com keyId ausente (não encontrado no keystore)
    const missingKeyMut = encryptSyncdMutation({
      index: ['contact', '5511999993333@s.whatsapp.net'],
      value: {
        timestamp: 1700005200000,
        contactAction: { fullName: 'Chave Ausente' },
      },
      keyId: missingKeyId,
      keyData,
    })

    // Registro sem keyId e com payload inválido
    const malformedRecord = {
      index: { value: new Uint8Array(32) },
      value: { blob: new Uint8Array([1, 2, 3]) },
    }

    const snapshotBytes = encodeSyncdSnapshot({
      version: { version: 7 },
      records: [badMacMut.record!, validContactMut.record!, missingKeyMut.record!, malformedRecord],
      keyId: { id: keyId },
    })

    const validPinMut = encryptSyncdMutation({
      index: ['pin_v1', '5511999991111@s.whatsapp.net'],
      value: { timestamp: 1700006000000, pinAction: { pinned: true } },
      keyId,
      keyData,
    })

    const validPatchBytes = encodeSyncdPatch({
      version: { version: 8 },
      mutations: [
        { operation: 'set', record: malformedRecord },
        validPinMut,
        badMacMut,
      ],
      keyId: { id: keyId },
    })

    const corruptedPatchBytes = new Uint8Array([0xff, 0xfe, 0xfd, 0x00, 0x01])

    vi.spyOn(sock.socket, 'query').mockResolvedValue(
      BinaryProtocol.createNode('iq', { type: 'result' }, [
        BinaryProtocol.createNode('sync', {}, [
          BinaryProtocol.createNode(
            'collection',
            { name: 'regular_high', version: '8', has_more_patches: 'false' },
            [
              BinaryProtocol.createNode('snapshot', {}, snapshotBytes),
              BinaryProtocol.createNode('patches', {}, [
                BinaryProtocol.createNode('patch', {}, corruptedPatchBytes),
                BinaryProtocol.createNode('patch', {}, validPatchBytes),
              ]),
            ]
          ),
        ]),
      ])
    )

    const contactsUpsert: Contact[] = []
    const chatsUpdate: Array<Partial<Chat> & { id: string }> = []
    sock.ev.on('contacts.upsert', (c) => contactsUpsert.push(...c))
    sock.ev.on('chats.update', (c) => chatsUpdate.push(...c))

    await expect(sock.resyncAppState(['regular_high'])).resolves.toBeUndefined()

    expect(contactsUpsert).toEqual([
      {
        id: '5511999991111@s.whatsapp.net',
        name: 'Contato Válido',
      },
    ])
    expect(chatsUpdate).toContainEqual({
      id: '5511999991111@s.whatsapp.net',
      pinned: 1700006000,
    })

    const savedVersions = await auth.keys.get<AppStateSyncVersionState>('app-state-sync-version', [
      'regular_high',
    ])
    expect(savedVersions.regular_high?.version).toBe(8)
  })

  it('7. realiza round-trip de starAction (encode/decode) e processSyncdMutationsToEvents emite messages.update com starred', async () => {
    const keyId = new Uint8Array([21, 22, 23, 24])
    const keyIdB64 = Buffer.from(keyId).toString('base64')
    const keyData = new Uint8Array(randomBytes(32))

    const starMut = encryptSyncdMutation({
      index: ['star', '5511999990020@s.whatsapp.net', 'MSG-STAR-1', '1', '0'],
      value: {
        timestamp: 1700010000000,
        starAction: { starred: true },
      },
      keyId,
      keyData,
      version: 2,
    })

    const unstarGroupMut = encryptSyncdMutation({
      index: [
        'star',
        '120363000000000001@g.us',
        'MSG-STAR-2',
        '0',
        '5511999990021@s.whatsapp.net',
      ],
      value: {
        timestamp: 1700010005000,
        starAction: { starred: false },
      },
      keyId,
      keyData,
      version: 2,
    })

    const decodedStar = await decryptSyncdMutation(starMut, (id) =>
      id === keyIdB64 ? { keyData } : undefined
    )
    const decodedUnstar = await decryptSyncdMutation(unstarGroupMut, (id) =>
      id === keyIdB64 ? { keyData } : undefined
    )

    expect(decodedStar?.version).toBe(2)
    expect(decodedStar?.index).toEqual([
      'star',
      '5511999990020@s.whatsapp.net',
      'MSG-STAR-1',
      '1',
      '0',
    ])
    expect(decodedStar?.value?.starAction).toEqual({ starred: true })

    expect(decodedUnstar?.value?.starAction).toEqual({ starred: false })

    const dispatched = processSyncdMutationsToEvents([decodedStar!, decodedUnstar!])
    expect(dispatched.messagesUpdate).toEqual([
      {
        key: {
          remoteJid: '5511999990020@s.whatsapp.net',
          id: 'MSG-STAR-1',
          fromMe: true,
        },
        update: {
          starred: true,
        },
      },
      {
        key: {
          remoteJid: '120363000000000001@g.us',
          id: 'MSG-STAR-2',
          fromMe: false,
          participant: '5511999990021@s.whatsapp.net',
        },
        update: {
          starred: false,
        },
      },
    ])
  })

  it('8. createStarSyncdPatch + sock.chatModify()/starMessage() envia patch regular_high via IQ e atualiza versão e messages.update', async () => {
    const dir = await createTempDir()
    const auth = await useSecureAuthState(dir)
    auth.creds.me = { id: '5511000000000@s.whatsapp.net' }

    const keyId = new Uint8Array([31, 32, 33, 34])
    const keyIdB64 = Buffer.from(keyId).toString('base64')
    const keyData = new Uint8Array(randomBytes(32))

    await auth.keys.set({
      'app-state-sync-key': {
        [keyIdB64]: { keyData },
      },
      'app-state-sync-version': {
        regular_high: { version: 4 },
      },
    })
    auth.creds.myAppStateKeyId = keyIdB64

    const sock = makeWASocket({ auth })

    const directPatch = createStarSyncdPatch({
      jid: '5511999990030@s.whatsapp.net',
      messages: [{ id: 'MSG-DIRECT-1', fromMe: false }],
      star: true,
      keyId,
      keyData,
      currentVersion: 4,
      timestamp: 1700020000000,
    })
    expect(directPatch.nextVersion).toBe(5)
    expect(directPatch.nextHash).toHaveLength(128)
    expect(directPatch.patch.snapshotMac).toHaveLength(32)
    expect(directPatch.patch.patchMac).toHaveLength(32)
    expect(directPatch.patch.mutations).toHaveLength(1)

    const sentIqs: Array<{
      collectionName?: string
      version?: string
      returnSnapshot?: string
      patchBytes?: Uint8Array
    }> = []

    vi.spyOn(sock.socket, 'query').mockImplementation(async (iqNode) => {
      const syncNode = BinaryProtocol.getChildNode(iqNode, 'sync')
      const colNode = syncNode ? BinaryProtocol.getChildNode(syncNode, 'collection') : undefined
      const patchNode = colNode ? BinaryProtocol.getChildNode(colNode, 'patch') : undefined
      sentIqs.push({
        collectionName: colNode?.attrs.name ? String(colNode.attrs.name) : undefined,
        version: colNode?.attrs.version ? String(colNode.attrs.version) : undefined,
        returnSnapshot: colNode?.attrs.return_snapshot
          ? String(colNode.attrs.return_snapshot)
          : undefined,
        patchBytes:
          patchNode?.content instanceof Uint8Array ? new Uint8Array(patchNode.content) : undefined,
      })

      return BinaryProtocol.createNode('iq', { type: 'result' }, [
        BinaryProtocol.createNode('sync', {}, [
          BinaryProtocol.createNode('collection', {
            name: 'regular_high',
            version: '5',
            type: 'regular',
          }),
        ]),
      ])
    })

    const updates: MessageUpdateEvent = []
    sock.ev.on('messages.update', (u) => updates.push(...u))

    await sock.chatModify(
      {
        star: {
          messages: [
            { id: 'MSG-100', fromMe: true },
            { id: 'MSG-101', fromMe: false, participant: '5511999990031@s.whatsapp.net' },
          ],
          star: true,
        },
      },
      '120363000000000002@g.us'
    )

    expect(sentIqs).toHaveLength(1)
    expect(sentIqs[0]!.collectionName).toBe('regular_high')
    expect(sentIqs[0]!.version).toBe('4')
    expect(sentIqs[0]!.returnSnapshot).toBe('false')
    expect(sentIqs[0]!.patchBytes).toBeInstanceOf(Uint8Array)

    const decodedPatch = decodeSyncdPatch(sentIqs[0]!.patchBytes!)
    expect(decodedPatch.version?.version).toBe(5)
    expect(decodedPatch.snapshotMac).toHaveLength(32)
    expect(decodedPatch.patchMac).toHaveLength(32)
    expect(decodedPatch.mutations).toHaveLength(2)

    const dec0 = await decryptSyncdMutation(decodedPatch.mutations[0]!, (id) =>
      id === keyIdB64 ? { keyData } : undefined
    )
    const dec1 = await decryptSyncdMutation(decodedPatch.mutations[1]!, (id) =>
      id === keyIdB64 ? { keyData } : undefined
    )
    expect(dec0?.index).toEqual(['star', '120363000000000002@g.us', 'MSG-100', '1', '0'])
    expect(dec0?.value?.starAction).toEqual({ starred: true })
    expect(dec0?.version).toBe(2)

    expect(dec1?.index).toEqual([
      'star',
      '120363000000000002@g.us',
      'MSG-101',
      '0',
      '5511999990031@s.whatsapp.net',
    ])
    expect(dec1?.value?.starAction).toEqual({ starred: true })

    expect(updates).toEqual([
      {
        key: { remoteJid: '120363000000000002@g.us', id: 'MSG-100', fromMe: true },
        update: { starred: true },
      },
      {
        key: {
          remoteJid: '120363000000000002@g.us',
          id: 'MSG-101',
          fromMe: false,
          participant: '5511999990031@s.whatsapp.net',
        },
        update: { starred: true },
      },
    ])

    await sock.starMessage('5511999990030@s.whatsapp.net', { id: 'MSG-102', fromMe: true }, false)
    expect(sentIqs).toHaveLength(2)
    expect(sentIqs[1]!.version).toBe('5')

    const savedVersions = await auth.keys.get<AppStateSyncVersionState>('app-state-sync-version', [
      'regular_high',
    ])
    expect(savedVersions.regular_high?.version).toBe(6)
    expect(savedVersions.regular_high?.hash).toHaveLength(128)
  })

  it('9. sock.chatModify() suporta mute, mute: null, pin, archive e markRead com coleção, payload decodificável e chats.update', async () => {
    const dir = await createTempDir()
    const auth = await useSecureAuthState(dir)
    auth.creds.me = { id: '5511000000000@s.whatsapp.net' }

    const keyId = new Uint8Array([41, 42, 43, 44])
    const keyIdB64 = Buffer.from(keyId).toString('base64')
    const keyData = new Uint8Array(randomBytes(32))

    await auth.keys.set({
      'app-state-sync-key': {
        [keyIdB64]: { keyData },
      },
      'app-state-sync-version': {
        regular_high: { version: 10 },
        regular_low: { version: 20 },
      },
    })
    auth.creds.myAppStateKeyId = keyIdB64

    const sock = makeWASocket({ auth })
    const jid = '5511999990040@s.whatsapp.net'

    const sentBatches: Array<
      Array<{
        collectionName: string
        version: string
        returnSnapshot: string
        patchBytes: Uint8Array
      }>
    > = []

    vi.spyOn(sock.socket, 'query').mockImplementation(async (iqNode) => {
      const syncNode = BinaryProtocol.getChildNode(iqNode, 'sync')
      const colNodes =
        syncNode && Array.isArray(syncNode.content)
          ? syncNode.content.filter((c): c is typeof iqNode => typeof c !== 'string' && !(c instanceof Uint8Array) && c.tag === 'collection')
          : []

      const batch = colNodes.map((colNode) => {
        const patchNode = BinaryProtocol.getChildNode(colNode, 'patch')
        return {
          collectionName: String(colNode.attrs.name),
          version: String(colNode.attrs.version),
          returnSnapshot: String(colNode.attrs.return_snapshot),
          patchBytes:
            patchNode?.content instanceof Uint8Array ? new Uint8Array(patchNode.content) : new Uint8Array(),
        }
      })
      sentBatches.push(batch)

      return BinaryProtocol.createNode('iq', { type: 'result' }, [
        BinaryProtocol.createNode(
          'sync',
          {},
          batch.map((item) =>
            BinaryProtocol.createNode('collection', {
              name: item.collectionName,
              version: String(Number(item.version) + 1),
              type: 'regular',
            })
          )
        ),
      ])
    })

    const chatUpdates: Array<Partial<Chat> & { id: string }> = []
    sock.ev.on('chats.update', (updates) => chatUpdates.push(...updates))

    const muteUntilMs = 1700050000000
    await sock.chatModify({ mute: muteUntilMs }, jid)

    expect(sentBatches).toHaveLength(1)
    expect(sentBatches[0]).toHaveLength(1)
    expect(sentBatches[0]![0]!.collectionName).toBe('regular_high')
    expect(sentBatches[0]![0]!.version).toBe('10')

    const mutePatch = decodeSyncdPatch(sentBatches[0]![0]!.patchBytes)
    const decMute = await decryptSyncdMutation(mutePatch.mutations[0]!, (id) =>
      id === keyIdB64 ? { keyData } : undefined
    )
    expect(decMute?.index).toEqual(['mute', jid])
    expect(decMute?.value?.muteAction).toEqual({
      muted: true,
      muteEndTimestamp: muteUntilMs,
    })
    expect(chatUpdates[0]).toEqual({
      id: jid,
      muteEndTime: Math.floor(muteUntilMs / 1000),
    })

    await sock.chatModify({ mute: null }, jid)
    expect(sentBatches[1]![0]!.collectionName).toBe('regular_high')
    expect(sentBatches[1]![0]!.version).toBe('11')
    const unmutePatch = decodeSyncdPatch(sentBatches[1]![0]!.patchBytes)
    const decUnmute = await decryptSyncdMutation(unmutePatch.mutations[0]!, (id) =>
      id === keyIdB64 ? { keyData } : undefined
    )
    expect(decUnmute?.index).toEqual(['mute', jid])
    expect(decUnmute?.value?.muteAction).toEqual({
      muted: false,
      muteEndTimestamp: 0,
    })
    expect(chatUpdates[1]).toEqual({
      id: jid,
      muteEndTime: 0,
    })

    await sock.chatModify({ pin: true }, jid)
    expect(sentBatches[2]![0]!.collectionName).toBe('regular_low')
    expect(sentBatches[2]![0]!.version).toBe('20')
    const pinPatch = decodeSyncdPatch(sentBatches[2]![0]!.patchBytes)
    const decPin = await decryptSyncdMutation(pinPatch.mutations[0]!, (id) =>
      id === keyIdB64 ? { keyData } : undefined
    )
    expect(decPin?.index).toEqual(['pin_v1', jid])
    expect(decPin?.value?.pinAction).toEqual({ pinned: true })
    expect(chatUpdates[2]?.id).toBe(jid)
    expect(typeof chatUpdates[2]?.pinned).toBe('number')
    expect(chatUpdates[2]!.pinned!).toBeGreaterThan(0)

    await sock.chatModify({ archive: true }, jid)
    expect(sentBatches[3]![0]!.collectionName).toBe('regular_low')
    expect(sentBatches[3]![0]!.version).toBe('21')
    const archivePatch = decodeSyncdPatch(sentBatches[3]![0]!.patchBytes)
    const decArchive = await decryptSyncdMutation(archivePatch.mutations[0]!, (id) =>
      id === keyIdB64 ? { keyData } : undefined
    )
    expect(decArchive?.index).toEqual(['archive', jid])
    expect(decArchive?.value?.archiveChatAction).toEqual({ archived: true })
    expect(chatUpdates[3]).toEqual({ id: jid, archived: true })

    await sock.chatModify({ markRead: true }, jid)
    expect(sentBatches[4]![0]!.collectionName).toBe('regular_low')
    expect(sentBatches[4]![0]!.version).toBe('22')
    const markReadPatch = decodeSyncdPatch(sentBatches[4]![0]!.patchBytes)
    const decMarkRead = await decryptSyncdMutation(markReadPatch.mutations[0]!, (id) =>
      id === keyIdB64 ? { keyData } : undefined
    )
    expect(decMarkRead?.index).toEqual(['markChatAsRead', jid])
    expect(decMarkRead?.value?.markChatAsReadAction).toEqual({ read: true })
    expect(chatUpdates[4]).toEqual({ id: jid, unreadCount: 0 })

    // Múltiplas propriedades combinadas (regular_high + regular_low no mesmo chatModify)
    await sock.chatModify(
      { mute: muteUntilMs, pin: false, archive: false, markRead: false },
      jid
    )
    expect(sentBatches[5]).toHaveLength(2)
    expect(sentBatches[5]!.map((b) => b.collectionName)).toEqual(['regular_high', 'regular_low'])
    const combinedLowPatch = decodeSyncdPatch(sentBatches[5]![1]!.patchBytes)
    expect(combinedLowPatch.mutations).toHaveLength(3)
    expect(chatUpdates[5]).toEqual({
      id: jid,
      muteEndTime: Math.floor(muteUntilMs / 1000),
      pinned: 0,
      archived: false,
      unreadCount: -1,
    })

    const savedVersions = await auth.keys.get<AppStateSyncVersionState>('app-state-sync-version', [
      'regular_high',
      'regular_low',
    ])
    expect(savedVersions.regular_high?.version).toBe(13)
    expect(savedVersions.regular_high?.hash).toHaveLength(128)
    expect(savedVersions.regular_low?.version).toBe(24)
    expect(savedVersions.regular_low?.hash).toHaveLength(128)
  })
})
