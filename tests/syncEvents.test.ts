import { describe, it, expect, vi, afterEach } from 'vitest'
import { promises as fs } from 'fs'
import os from 'os'
import path from 'path'
import { deflateSync } from 'zlib'
import protobuf from 'protobufjs'
import makeWASocket, {
  useSecureAuthState,
  BinaryProtocol,
  HistorySyncType,
  MediaCrypto,
  ProtocolMessageType,
  WAMessageStatus,
  buildClientPayload,
  buildHistorySyncEvent,
  decodeHistorySync,
  encodeHistorySync,
  encodeWAMessage,
  padRandomMax16,
  type Chat,
  type Contact,
  type GroupMetadata,
  type GroupParticipantsUpdateEvent,
  type GroupUpdate,
  type LIDPNPair,
  type MessageDeleteEvent,
  type MessageUpdateEvent,
  type MessagingHistoryCompleteEvent,
  type MessagingHistorySetEvent,
  type PresenceUpdateEvent,
} from '../src/index.js'

const tempDirs: string[] = []

async function createTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cdwa-sync-events-test-'))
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

describe('WhatsAppClient Synchronization Events', () => {
  it('deve processar messaging-history.set (zlib inline e CDN md-msg-hist), respeitar syncFullHistory/shouldSyncHistoryMessage e registrar LIDs', async () => {
    const dir = await createTempDir()
    const auth = await useSecureAuthState(dir)

    // Verifica que `syncFullHistory: true` é propagado no ClientPayload de pareamento
    const payloadFull = buildClientPayload({ auth, syncFullHistory: true })
    const payloadLight = buildClientPayload({ auth, syncFullHistory: false })
    expect(Buffer.from(payloadFull).equals(Buffer.from(payloadLight))).toBe(false)

    // 1. Testa filtro shouldSyncHistoryMessage bloqueando FULL e aceitando RECENT
    const sock = makeWASocket({
      auth,
      syncFullHistory: false,
      shouldSyncHistoryMessage: ({ syncType }) => syncType !== HistorySyncType.FULL,
    })

    // Verifica alias `sock.ev`
    expect(sock.ev).toBe(sock)

    const historyEvents: MessagingHistorySetEvent[] = []
    const lidEvents: LIDPNPair[] = []
    sock.ev.on('messaging-history.set', (ev: MessagingHistorySetEvent) => historyEvents.push(ev))
    sock.ev.on('lid-mapping.update', (m: LIDPNPair) => lidEvents.push(m))

    const rawHistory = encodeHistorySync({
      syncType: HistorySyncType.RECENT,
      progress: 100,
      conversations: [
        {
          id: '5511999999999@s.whatsapp.net',
          name: 'Cliente VIP',
          unreadCount: 2,
          conversationTimestamp: 1733005000,
          lidJid: '123450001@lid',
          messages: [
            {
              key: { remoteJid: '5511999999999@s.whatsapp.net', fromMe: false, id: 'HIST-1' },
              message: { conversation: 'Mensagem histórica' },
              messageTimestamp: 1733004999,
              pushName: 'Maria',
            },
          ],
        },
      ],
      pushnames: [{ id: '5511999999999@s.whatsapp.net', pushname: 'Maria' }],
      phoneNumberToLidMappings: [
        { lidJid: '123450001@lid', pnJid: '5511999999999@s.whatsapp.net' },
      ],
    })

    const compressedHistory = new Uint8Array(deflateSync(rawHistory))

    // Lote FULL deve ser ignorado pelo shouldSyncHistoryMessage
    const skipped = await sock.processHistorySyncNotification({
      syncType: HistorySyncType.FULL,
      initialHistBootstrapInlinePayload: compressedHistory,
    })
    expect(skipped).toBeNull()
    expect(historyEvents).toHaveLength(0)

    // Lote RECENT via ProtocolMessage HISTORY_SYNC_NOTIFICATION recebido no socket
    const histPromise = new Promise<MessagingHistorySetEvent>((r) =>
      sock.once('messaging-history.set', r)
    )
    const protoNotif = encodeWAMessage({
      protocolMessage: {
        type: ProtocolMessageType.HISTORY_SYNC_NOTIFICATION,
        historySyncNotification: {
          syncType: HistorySyncType.RECENT,
          progress: 100,
          peerDataOperationRequestId: 'REQ-ON-DEMAND-1',
          initialHistBootstrapInlinePayload: compressedHistory,
        },
      },
    })

    sock.socket.emit(
      'node',
      BinaryProtocol.createNode('message', { id: 'HS-1', from: '5511888888888@s.whatsapp.net' }, [
        BinaryProtocol.createNode('plaintext', {}, protoNotif),
      ])
    )

    const histEvent = await histPromise
    expect(histEvent.syncType).toBe(HistorySyncType.RECENT)
    expect(histEvent.progress).toBe(100)
    expect(histEvent.isLatest).toBe(true)
    expect(histEvent.peerDataRequestSessionId).toBe('REQ-ON-DEMAND-1')
    expect(histEvent.chats).toHaveLength(1)
    expect(histEvent.chats[0]!.name).toBe('Cliente VIP')
    expect(histEvent.contacts).toHaveLength(1)
    expect(histEvent.contacts[0]!.notify).toBe('Maria')
    expect(histEvent.messages).toHaveLength(1)
    expect(histEvent.messages[0]!.message?.conversation).toBe('Mensagem histórica')

    expect(lidEvents).toContainEqual({
      lid: '123450001@lid',
      pn: '5511999999999@s.whatsapp.net',
    })

    // 2. Testa download + decriptação HMAC/AES-CBC + descompressão zlib de blob `md-msg-hist` na CDN
    const encryptedHist = MediaCrypto.encryptMedia(compressedHistory, 'md-msg-hist')
    const mockFetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      arrayBuffer: async () =>
        encryptedHist.ciphertext.buffer.slice(
          encryptedHist.ciphertext.byteOffset,
          encryptedHist.ciphertext.byteOffset + encryptedHist.ciphertext.byteLength
        ),
    })) as unknown as typeof fetch

    const downloadedEvent = await sock.processHistorySyncNotification(
      {
        syncType: HistorySyncType.ON_DEMAND,
        mediaKey: encryptedHist.mediaKey,
        directPath: '/v/t62.7118-24/history-chunk.enc',
        fileSha256: encryptedHist.fileSha256,
        fileEncSha256: encryptedHist.fileEncSha256,
        progress: 50,
      },
      { fetchImpl: mockFetch }
    )

    expect(mockFetch).toHaveBeenCalledTimes(1)
    expect(downloadedEvent?.chats).toHaveLength(1)
    expect(downloadedEvent?.messages[0]!.key.id).toBe('HIST-1')
    expect(historyEvents).toHaveLength(2)
  })

  it('deve decodificar HistorySync real do WhatsApp com disappearingMode (17), wallpaper (26), clearMedia (25), messageHistoryBundle (70) e PhoneNumberToLIDMapping oficial', () => {
    // Constrói um payload binário idêntico ao WAProto.proto oficial enviado pelos servidores da Meta
    // 1. DisappearingMode submessage (Conversation field 17, wire type 2)
    const disappearingModeBytes = protobuf.Writer.create()
      .uint32(8).uint32(1)
      .uint32(16).uint32(2)
      .uint32(26).string('5511999999999@s.whatsapp.net')
      .finish()

    // 2. WallpaperSettings submessage (Conversation field 26, wire type 2)
    const wallpaperBytes = protobuf.Writer.create()
      .uint32(10).string('wallpaper.jpg')
      .uint32(16).uint32(80)
      .finish()

    // 3. Message com field 70 (MessageHistoryBundle com string bsid no field 1) + field 58 (editedMessage)
    const historyBundleBytes = protobuf.Writer.create()
      .uint32(10).string('bundle-secret-id-not-a-protobuf-message')
      .finish()
    const editedInner = encodeWAMessage({ conversation: 'Editada real' })
    const editedFutureProof = protobuf.Writer.create().uint32(10).bytes(editedInner).finish()
    const waMsgBytes = protobuf.Writer.create()
      .uint32((58 << 3) | 2).bytes(editedFutureProof)
      .uint32((70 << 3) | 2).bytes(historyBundleBytes)
      .finish()

    // 4. WebMessageInfo com field 25 (bool clearMedia = true, wire type 0) e field 26 (messageStubParameters)
    const msgKeyBytes = protobuf.Writer.create()
      .uint32(10).string('5511999999999@s.whatsapp.net')
      .uint32(16).bool(false)
      .uint32(26).string('REAL-HIST-MSG-1')
      .finish()
    const webMsgInfoBytes = protobuf.Writer.create()
      .uint32(10).bytes(msgKeyBytes)
      .uint32(18).bytes(waMsgBytes)
      .uint32(24).uint64(1733008000)
      .uint32((25 << 3) | 0).bool(true) // clearMedia = true (varint!)
      .uint32((26 << 3) | 2).string('param-1') // messageStubParameters
      .finish()
    const histSyncMsgBytes = protobuf.Writer.create().uint32(10).bytes(webMsgInfoBytes).finish()

    // 5. Conversation oficial
    const convBytes = protobuf.Writer.create()
      .uint32(10).string('5511999999999@s.whatsapp.net') // 1: id
      .uint32(18).bytes(histSyncMsgBytes) // 2: messages
      .uint32((6 << 3) | 0).uint32(4) // 6: unreadCount
      .uint32((12 << 3) | 0).uint64(1733008000) // 12: conversationTimestamp
      .uint32((13 << 3) | 2).string('Grupo Oficial') // 13: name
      .uint32((16 << 3) | 0).bool(true) // 16: archived
      .uint32((17 << 3) | 2).bytes(disappearingModeBytes) // 17: disappearingMode (submessage!)
      .uint32((26 << 3) | 2).bytes(wallpaperBytes) // 26: wallpaper (submessage!)
      .uint32((39 << 3) | 2).string('5511999999999@s.whatsapp.net') // 39: pnJid
      .uint32((42 << 3) | 2).string('555666777@lid') // 42: lidJid
      .finish()

    // 6. PhoneNumberToLIDMapping oficial: 1 = pnJid, 2 = lidJid
    const lidMapBytes = protobuf.Writer.create()
      .uint32(10).string('5511999999999@s.whatsapp.net')
      .uint32(18).string('555666777@lid')
      .finish()

    const realHistorySyncBytes = protobuf.Writer.create()
      .uint32(8).int32(HistorySyncType.INITIAL_BOOTSTRAP)
      .uint32(18).bytes(convBytes)
      .uint32((15 << 3) | 2).bytes(lidMapBytes)
      .finish()

    const decoded = decodeHistorySync(realHistorySyncBytes)
    expect(decoded.conversations).toHaveLength(1)
    const conv = decoded.conversations[0]!
    expect(conv.id).toBe('5511999999999@s.whatsapp.net')
    expect(conv.name).toBe('Grupo Oficial')
    expect(conv.unreadCount).toBe(4)
    expect(conv.archived).toBe(true)
    expect(conv.pnJid).toBe('5511999999999@s.whatsapp.net')
    expect(conv.lidJid).toBe('555666777@lid')
    expect(conv.messages).toHaveLength(1)
    expect(conv.messages[0]!.messageStubParameters).toEqual(['param-1'])
    expect(conv.messages[0]!.message?.editedMessage?.message?.conversation).toBe('Editada real')
    expect(decoded.phoneNumberToLidMappings).toEqual([
      { pnJid: '5511999999999@s.whatsapp.net', lidJid: '555666777@lid' },
    ])
  })

  it('deve propagar remoteJidAlt nas mensagens e preservar pnJid/lidJid em event.chats no HistorySync', () => {
    const { event, lidMappings } = buildHistorySyncEvent({
      syncType: HistorySyncType.RECENT,
      progress: 100,
      phoneNumberToLidMappings: [
        { pnJid: '5511911111111@s.whatsapp.net', lidJid: '111000111@lid' },
        // Mapeamento com números crus sem domínio (formato que o servidor da Meta também envia)
        { pnJid: '5511922222222', lidJid: '222000222' },
      ],
      pushnames: [],
      conversations: [
        // 1. Conversa @lid com pnJid (field 39) e lidJid (field 42) explícitos
        {
          id: '333000333@lid',
          name: 'Contato LID Explícito',
          pnJid: '5511933333333@s.whatsapp.net',
          lidJid: '333000333@lid',
          messages: [
            {
              key: { remoteJid: '333000333@lid', fromMe: false, id: 'MSG-LID-EXPLICIT' },
              message: { conversation: 'Oi via LID' },
              messageTimestamp: 1733010001,
            },
            {
              key: {
                remoteJid: '333000333@lid',
                remoteJidAlt: '5511999990000@s.whatsapp.net',
                fromMe: false,
                id: 'MSG-KEEP-ALT',
              },
              message: { conversation: 'Já tinha alt' },
              messageTimestamp: 1733010002,
            },
          ],
        },
        // 2. Conversa @lid SEM pnJid, cruzada com history.phoneNumberToLidMappings
        {
          id: '111000111@lid',
          name: 'Contato LID Mapeado',
          messages: [
            {
              key: { remoteJid: '111000111@lid', fromMe: false, id: 'MSG-LID-MAPPED' },
              message: { conversation: 'Oi via mapping' },
              messageTimestamp: 1733010003,
            },
          ],
        },
        // 3. Conversa @lid SEM pnJid, cruzada com mapping sem domínio (@s.whatsapp.net/@lid)
        {
          id: '222000222@lid',
          messages: [
            {
              key: { remoteJid: '222000222:4@lid', fromMe: false, id: 'MSG-LID-RAW-MAP' },
              message: { conversation: 'Oi com sufixo de device' },
              messageTimestamp: 1733010004,
            },
          ],
        },
        // 4. Conversa com conv.id em @s.whatsapp.net e mensagem vinda com remoteJid em @lid
        {
          id: '5511944444444@s.whatsapp.net',
          name: 'Conversa PN com msg LID',
          messages: [
            {
              key: { remoteJid: '444000444@lid', fromMe: false, id: 'MSG-PN-CONV-LID-MSG' },
              message: { conversation: 'Mensagem em LID dentro de conv PN' },
              messageTimestamp: 1733010005,
            },
          ],
        },
        // 5. Conversa @s.whatsapp.net com lidJid (field 42) -> propaga lidJid em chat e remoteJidAlt na msg
        {
          id: '5511955555555@s.whatsapp.net',
          lidJid: '555000555@lid',
          messages: [
            {
              key: { remoteJid: '5511955555555@s.whatsapp.net', fromMe: true, id: 'MSG-PN-WITH-LID' },
              message: { conversation: 'Mensagem em PN' },
              messageTimestamp: 1733010006,
            },
          ],
        },
        // 6. Grupo (@g.us) -> não deve receber pnJid, lidJid nem remoteJidAlt, mas enriquece participantAlt
        {
          id: '120363042000000000@g.us',
          name: 'Grupo Teste',
          messages: [
            {
              key: {
                remoteJid: '120363042000000000@g.us',
                fromMe: false,
                id: 'MSG-GROUP',
                participant: '111000111@lid',
              },
              message: { conversation: 'Oi grupo' },
              messageTimestamp: 1733010007,
            },
            {
              key: {
                remoteJid: '120363042000000000@g.us',
                fromMe: false,
                id: 'MSG-GROUP-PN-PARTICIPANT',
                participant: '5511922222222@s.whatsapp.net',
              },
              message: { conversation: 'Oi grupo via PN' },
              messageTimestamp: 1733010008,
            },
            {
              key: {
                remoteJid: '120363042000000000@g.us',
                fromMe: false,
                id: 'MSG-GROUP-KEEP-PARTICIPANT-ALT',
                participant: '666000666@lid',
                participantAlt: '5511966666666@s.whatsapp.net',
              },
              message: { conversation: 'Já tinha participantAlt' },
              messageTimestamp: 1733010009,
            },
          ],
        },
      ],
    })

    // Verifica event.chats preservando pnJid e lidJid sem duplicar mensagens em chat.messages
    const chat1 = event.chats.find((c) => c.id === '333000333@lid')!
    expect(chat1.pnJid).toBe('5511933333333@s.whatsapp.net')
    expect(chat1.lidJid).toBe('333000333@lid')
    expect(chat1.messages).toBeUndefined()

    const chat2 = event.chats.find((c) => c.id === '111000111@lid')!
    expect(chat2.pnJid).toBe('5511911111111@s.whatsapp.net')
    expect(chat2.messages).toBeUndefined()

    const chat3 = event.chats.find((c) => c.id === '222000222@lid')!
    expect(chat3.pnJid).toBe('5511922222222@s.whatsapp.net')
    expect(chat3.messages).toBeUndefined()

    const chat4 = event.chats.find((c) => c.id === '5511944444444@s.whatsapp.net')!
    expect(chat4.messages).toBeUndefined()

    const chat5 = event.chats.find((c) => c.id === '5511955555555@s.whatsapp.net')!
    expect(chat5.lidJid).toBe('555000555@lid')
    expect(chat5.messages).toBeUndefined()

    const chatGroup = event.chats.find((c) => c.id === '120363042000000000@g.us')!
    expect(chatGroup.pnJid).toBeUndefined()
    expect(chatGroup.lidJid).toBeUndefined()
    expect(chatGroup.messages).toBeUndefined()

    // Verifica event.messages com remoteJidAlt e participantAlt propagados
    const byId = new Map(event.messages.map((m) => [m.key.id, m]))
    expect(byId.get('MSG-LID-EXPLICIT')?.key.remoteJidAlt).toBe('5511933333333@s.whatsapp.net')
    expect(byId.get('MSG-KEEP-ALT')?.key.remoteJidAlt).toBe('5511999990000@s.whatsapp.net')
    expect(byId.get('MSG-LID-MAPPED')?.key.remoteJidAlt).toBe('5511911111111@s.whatsapp.net')
    expect(byId.get('MSG-LID-RAW-MAP')?.key.remoteJidAlt).toBe('5511922222222@s.whatsapp.net')
    expect(byId.get('MSG-PN-CONV-LID-MSG')?.key.remoteJidAlt).toBe('5511944444444@s.whatsapp.net')
    expect(byId.get('MSG-PN-WITH-LID')?.key.remoteJidAlt).toBe('555000555@lid')
    expect(byId.get('MSG-GROUP')?.key.remoteJidAlt).toBeUndefined()
    expect(byId.get('MSG-GROUP')?.key.participantAlt).toBe('5511911111111@s.whatsapp.net')
    expect(byId.get('MSG-GROUP-PN-PARTICIPANT')?.key.remoteJidAlt).toBeUndefined()
    expect(byId.get('MSG-GROUP-PN-PARTICIPANT')?.key.participantAlt).toBe('222000222@lid')
    expect(byId.get('MSG-GROUP-KEEP-PARTICIPANT-ALT')?.key.remoteJidAlt).toBeUndefined()
    expect(byId.get('MSG-GROUP-KEEP-PARTICIPANT-ALT')?.key.participantAlt).toBe(
      '5511966666666@s.whatsapp.net'
    )

    // Verifica que mapeamentos descobertos também foram registrados em lidMappings
    expect(lidMappings).toContainEqual({
      lid: '444000444@lid',
      pn: '5511944444444@s.whatsapp.net',
    })
    expect(lidMappings).toContainEqual({
      lid: '333000333@lid',
      pn: '5511933333333@s.whatsapp.net',
    })
    expect(lidMappings).toContainEqual({
      lid: '666000666@lid',
      pn: '5511966666666@s.whatsapp.net',
    })
  })

  it('deve emitir isLatest: true apenas ao concluir a fase final conforme syncFullHistory', () => {
    const baseHistory = {
      conversations: [],
      pushnames: [],
      phoneNumberToLidMappings: [],
    }

    // Fases intermediárias/auxiliares nunca emitem isLatest mesmo com progress: 100
    for (const phase of [
      HistorySyncType.INITIAL_BOOTSTRAP,
      HistorySyncType.INITIAL_STATUS_V3,
      HistorySyncType.PUSH_NAME,
      HistorySyncType.NON_BLOCKING_DATA,
      HistorySyncType.ON_DEMAND,
    ]) {
      expect(
        buildHistorySyncEvent({ ...baseHistory, syncType: phase, progress: 100 }).event.isLatest
      ).toBeUndefined()
      expect(
        buildHistorySyncEvent({ ...baseHistory, syncType: phase, progress: 100 }, undefined, undefined, {
          syncFullHistory: true,
        }).event.isLatest
      ).toBeUndefined()
    }

    // Com syncFullHistory: false (padrão) -> fase final é RECENT
    expect(
      buildHistorySyncEvent({ ...baseHistory, syncType: HistorySyncType.RECENT, progress: 100 }).event
        .isLatest
    ).toBe(true)
    expect(
      buildHistorySyncEvent({ ...baseHistory, syncType: HistorySyncType.RECENT, progress: 50 }).event
        .isLatest
    ).toBeUndefined()
    expect(
      buildHistorySyncEvent({ ...baseHistory, syncType: HistorySyncType.FULL, progress: 100 }).event
        .isLatest
    ).toBeUndefined()

    // Com syncFullHistory: true -> fase final é FULL
    expect(
      buildHistorySyncEvent(
        { ...baseHistory, syncType: HistorySyncType.RECENT, progress: 100 },
        undefined,
        undefined,
        { syncFullHistory: true }
      ).event.isLatest
    ).toBeUndefined()
    expect(
      buildHistorySyncEvent(
        { ...baseHistory, syncType: HistorySyncType.FULL, progress: 100 },
        undefined,
        undefined,
        { syncFullHistory: true }
      ).event.isLatest
    ).toBe(true)
    expect(
      buildHistorySyncEvent(
        { ...baseHistory, syncType: HistorySyncType.FULL, progress: 80 },
        undefined,
        undefined,
        { syncFullHistory: true }
      ).event.isLatest
    ).toBeUndefined()
  })

  it('deve enriquecer participantAlt em mensagens de grupo via LIDMappingStore em processHistorySyncNotification', async () => {
    const dir = await createTempDir()
    const auth = await useSecureAuthState(dir)
    const sock = makeWASocket({ auth, syncFullHistory: false })

    // Pré-popula o LIDMappingStore com dois pares (LID -> PN e PN -> LID)
    await sock.signal!.storeLIDPNMappings([
      { lid: '888000888@lid', pn: '5511988888888@s.whatsapp.net' },
      { lid: '999000999@lid', pn: '5511999998888@s.whatsapp.net' },
    ])

    const groupHistoryRaw = encodeHistorySync({
      syncType: HistorySyncType.RECENT,
      progress: 100,
      conversations: [
        {
          id: '120363042000000123@g.us',
          name: 'Grupo Lookup Store',
          messages: [
            {
              key: {
                remoteJid: '120363042000000123@g.us',
                fromMe: false,
                id: 'GRP-STORE-LID',
                participant: '888000888@lid',
              },
              message: { conversation: 'Participante LID' },
              messageTimestamp: 1733030001,
            },
            {
              key: {
                remoteJid: '120363042000000123@g.us',
                fromMe: false,
                id: 'GRP-STORE-PN',
                participant: '5511999998888@s.whatsapp.net',
              },
              message: { conversation: 'Participante PN' },
              messageTimestamp: 1733030002,
            },
          ],
        },
      ],
      pushnames: [],
      phoneNumberToLidMappings: [],
    })

    const event = await sock.processHistorySyncNotification({
      syncType: HistorySyncType.RECENT,
      progress: 100,
      initialHistBootstrapInlinePayload: new Uint8Array(deflateSync(groupHistoryRaw)),
    })

    expect(event).not.toBeNull()
    expect(event!.isLatest).toBe(true)
    expect(event!.chats[0]!.messages).toBeUndefined()
    const byId = new Map(event!.messages.map((m) => [m.key.id, m]))
    expect(byId.get('GRP-STORE-LID')?.key.remoteJidAlt).toBeUndefined()
    expect(byId.get('GRP-STORE-LID')?.key.participantAlt).toBe('5511988888888@s.whatsapp.net')
    expect(byId.get('GRP-STORE-PN')?.key.remoteJidAlt).toBeUndefined()
    expect(byId.get('GRP-STORE-PN')?.key.participantAlt).toBe('999000999@lid')
  })

  it('deve serializar chunks de HistorySync em fila FIFO, propagando mapeamentos LID <-> PN entre chunks sem travar após erro', async () => {
    const dir = await createTempDir()
    const auth = await useSecureAuthState(dir)
    const sock = makeWASocket({ auth, syncFullHistory: true })

    const emissionOrder: string[] = []
    const emittedEvents: MessagingHistorySetEvent[] = []
    sock.ev.on('lid-mapping.update', (m: LIDPNPair) => {
      emissionOrder.push(`lid:${m.lid}->${m.pn}`)
    })
    sock.ev.on('messaging-history.set', (ev: MessagingHistorySetEvent) => {
      emissionOrder.push(`history:${ev.syncType}`)
      emittedEvents.push(ev)
    })

    // Chunk 1 (INITIAL_BOOTSTRAP via CDN lento): traz apenas phoneNumberToLidMappings
    const chunk1Raw = encodeHistorySync({
      syncType: HistorySyncType.INITIAL_BOOTSTRAP,
      progress: 30,
      conversations: [],
      pushnames: [],
      phoneNumberToLidMappings: [
        { lidJid: '777000777@lid', pnJid: '5511977777777@s.whatsapp.net' },
      ],
    })
    const chunk1Encrypted = MediaCrypto.encryptMedia(new Uint8Array(deflateSync(chunk1Raw)), 'md-msg-hist')

    let releaseChunk1Download!: () => void
    const chunk1Gate = new Promise<void>((resolve) => {
      releaseChunk1Download = resolve
    })

    const slowFetch = vi.fn(async () => {
      await chunk1Gate
      return {
        ok: true,
        status: 200,
        arrayBuffer: async () =>
          chunk1Encrypted.ciphertext.buffer.slice(
            chunk1Encrypted.ciphertext.byteOffset,
            chunk1Encrypted.ciphertext.byteOffset + chunk1Encrypted.ciphertext.byteLength
          ),
      }
    }) as unknown as typeof fetch

    // Chunk 2 (RECENT inline, instantâneo): traz conversa e mensagem em @lid SEM pnJid nem phoneNumberToLidMappings
    const chunk2Raw = encodeHistorySync({
      syncType: HistorySyncType.RECENT,
      progress: 60,
      conversations: [
        {
          id: '777000777@lid',
          name: 'Contato de Outro Chunk',
          messages: [
            {
              key: { remoteJid: '777000777@lid', fromMe: false, id: 'MSG-CROSS-CHUNK' },
              message: { conversation: 'Mensagem no chunk 2' },
              messageTimestamp: 1733020001,
            },
          ],
        },
      ],
      pushnames: [],
      phoneNumberToLidMappings: [],
    })
    const chunk2Compressed = new Uint8Array(deflateSync(chunk2Raw))

    // Chunk 3 (CDN que falha com erro 500) -> não deve travar o Chunk 4
    const failingFetch = vi.fn(async () => ({
      ok: false,
      status: 500,
      statusText: 'Internal Server Error',
    })) as unknown as typeof fetch

    // Chunk 4 (FULL inline) -> deve executar normalmente após falha do Chunk 3
    const chunk4Raw = encodeHistorySync({
      syncType: HistorySyncType.FULL,
      progress: 100,
      conversations: [
        {
          id: '777000777@lid',
          messages: [
            {
              key: { remoteJid: '777000777@lid', fromMe: true, id: 'MSG-AFTER-ERROR' },
              message: { conversation: 'Após erro' },
              messageTimestamp: 1733020002,
            },
          ],
        },
      ],
      pushnames: [],
      phoneNumberToLidMappings: [],
    })
    const chunk4Compressed = new Uint8Array(deflateSync(chunk4Raw))

    // Dispara todos em paralelo sem aguardar
    const p1 = sock.processHistorySyncNotification(
      {
        syncType: HistorySyncType.INITIAL_BOOTSTRAP,
        mediaKey: chunk1Encrypted.mediaKey,
        directPath: '/v/t62.7118-24/chunk-1.enc',
        fileSha256: chunk1Encrypted.fileSha256,
        fileEncSha256: chunk1Encrypted.fileEncSha256,
        progress: 30,
      },
      { fetchImpl: slowFetch }
    )
    const p2 = sock.processHistorySyncNotification({
      syncType: HistorySyncType.RECENT,
      progress: 60,
      initialHistBootstrapInlinePayload: chunk2Compressed,
    })
    const p3 = sock.processHistorySyncNotification(
      {
        syncType: HistorySyncType.PUSH_NAME,
        mediaKey: chunk1Encrypted.mediaKey,
        directPath: '/v/t62.7118-24/chunk-3-fail.enc',
      },
      { fetchImpl: failingFetch }
    )
    const p4 = sock.processHistorySyncNotification({
      syncType: HistorySyncType.FULL,
      progress: 100,
      initialHistBootstrapInlinePayload: chunk4Compressed,
    })

    // Antes de liberar o download do Chunk 1, nenhum chunk posterior pode ter sido emitido
    await new Promise((r) => setTimeout(r, 25))
    expect(emittedEvents).toHaveLength(0)

    // Libera o Chunk 1 e aguarda todos
    releaseChunk1Download()
    const [r1, r2, r3Result, r4] = await Promise.allSettled([p1, p2, p3, p4])

    expect(r1.status).toBe('fulfilled')
    expect(r2.status).toBe('fulfilled')
    expect(r3Result.status).toBe('rejected')
    expect(r4.status).toBe('fulfilled')

    // Ordem estritamente serializada: mapeamento LID do chunk 1 -> chunk 1 -> chunk 2 -> chunk 4
    expect(emissionOrder).toEqual([
      'lid:777000777@lid->5511977777777@s.whatsapp.net',
      `history:${HistorySyncType.INITIAL_BOOTSTRAP}`,
      `history:${HistorySyncType.RECENT}`,
      `history:${HistorySyncType.FULL}`,
    ])

    // Chunk 2 recebeu pnJid no chat e remoteJidAlt na mensagem cruzando com o LIDMappingStore populado pelo Chunk 1
    const recentEv = emittedEvents[1]!
    expect(recentEv.chats[0]!.pnJid).toBe('5511977777777@s.whatsapp.net')
    expect(recentEv.messages[0]!.key.remoteJidAlt).toBe('5511977777777@s.whatsapp.net')

    // Chunk 4 também executou normalmente após o erro do Chunk 3 e recebeu remoteJidAlt
    const fullEv = emittedEvents[2]!
    expect(fullEv.messages[0]!.key.id).toBe('MSG-AFTER-ERROR')
    expect(fullEv.messages[0]!.key.remoteJidAlt).toBe('5511977777777@s.whatsapp.net')
  })

  it('deve emitir messages.update (edições e recibos de entrega/leitura) e messages.delete (revogação e clear chat)', async () => {
    const aliceDir = await createTempDir()
    const bobDir = await createTempDir()
    const aliceAuth = await useSecureAuthState(aliceDir)
    const bobAuth = await useSecureAuthState(bobDir)

    const aliceJid = '5511999999999@s.whatsapp.net'
    const bobJid = '5511888888888@s.whatsapp.net'

    const aliceSock = makeWASocket({ auth: aliceAuth })
    const bobSock = makeWASocket({ auth: bobAuth })
    await bobSock.updateCreds({ registered: true, me: { id: bobJid } })

    const bobBundle = {
      registrationId: bobAuth.creds.registrationId,
      identityKey: bobAuth.creds.signedIdentityKey.public,
      signedPreKey: {
        keyId: bobAuth.creds.signedPreKey.keyId,
        public: bobAuth.creds.signedPreKey.public,
      },
    }

    const msgUpdates: MessageUpdateEvent[] = []
    const msgDeletes: MessageDeleteEvent[] = []
    bobSock.on('messages.update', (u: MessageUpdateEvent) => msgUpdates.push(u))
    bobSock.on('messages.delete', (d: MessageDeleteEvent) => msgDeletes.push(d))

    // 1. Recibo de leitura (com lista em lote) -> messages.update status=READ
    bobSock.socket.emit(
      'node',
      BinaryProtocol.createNode('receipt', { from: aliceJid, id: 'M-1', type: 'read' }, [
        BinaryProtocol.createNode('list', {}, [BinaryProtocol.createNode('item', { id: 'M-2' })]),
      ])
    )
    // Recibo de entrega (sem type) -> status=DELIVERY_ACK
    bobSock.socket.emit(
      'node',
      BinaryProtocol.createNode('receipt', { from: aliceJid, id: 'M-3' })
    )

    expect(msgUpdates[0]).toEqual([
      { key: { remoteJid: aliceJid, id: 'M-1', fromMe: true }, update: { status: WAMessageStatus.READ } },
      { key: { remoteJid: aliceJid, id: 'M-2', fromMe: true }, update: { status: WAMessageStatus.READ } },
    ])
    expect(msgUpdates[1]).toEqual([
      {
        key: { remoteJid: aliceJid, id: 'M-3', fromMe: true },
        update: { status: WAMessageStatus.DELIVERY_ACK },
      },
    ])

    // 2. Edição de mensagem (ProtocolMessage MESSAGE_EDIT cifrada via Signal E2EE)
    const editProto = padRandomMax16(
      encodeWAMessage({
        protocolMessage: {
          type: ProtocolMessageType.MESSAGE_EDIT,
          key: { remoteJid: aliceJid, id: 'M-10', fromMe: false },
          editedMessage: { conversation: 'Texto corrigido!' },
          timestampMs: 1733006000000,
        },
      })
    )
    const editEnc = await aliceSock.signal!.encryptMessage(bobJid, editProto, bobBundle)

    const editPromise = new Promise<MessageUpdateEvent>((r) => bobSock.once('messages.update', r))
    bobSock.socket.emit(
      'node',
      BinaryProtocol.createNode('message', { id: 'EDIT-WRAP-1', from: aliceJid, t: 1733006000 }, [
        BinaryProtocol.createNode('enc', { type: 'pkmsg', v: '2' }, editEnc.ciphertext),
      ])
    )
    const editEvent = await editPromise
    expect(editEvent[0]!.key.id).toBe('M-10')
    expect(editEvent[0]!.update.message?.conversation).toBe('Texto corrigido!')

    // 3. Revogação "Apagar para todos" (ProtocolMessage REVOKE)
    const revokeProto = padRandomMax16(
      encodeWAMessage({
        protocolMessage: {
          type: ProtocolMessageType.REVOKE,
          key: { remoteJid: aliceJid, id: 'M-10', fromMe: false },
        },
      })
    )
    const revokeEnc = await aliceSock.signal!.encryptMessage(bobJid, revokeProto)

    const deletePromise = new Promise<MessageDeleteEvent>((r) => bobSock.once('messages.delete', r))
    bobSock.socket.emit(
      'node',
      BinaryProtocol.createNode('message', { id: 'REV-1', from: aliceJid, t: 1733006010 }, [
        BinaryProtocol.createNode('enc', { type: 'msg', v: '2' }, revokeEnc.ciphertext),
      ])
    )
    const delEvent = await deletePromise
    expect(delEvent).toEqual({
      keys: [{ remoteJid: aliceJid, id: 'M-10', fromMe: false }],
    })

    // 4. Limpeza completa de conversa (`<notification type="chat"><clear jid="..."/>`)
    const clearPromise = new Promise<MessageDeleteEvent>((r) => bobSock.once('messages.delete', r))
    bobSock.socket.emit(
      'node',
      BinaryProtocol.createNode('notification', { type: 'chat' }, [
        BinaryProtocol.createNode('clear', { jid: aliceJid }),
      ])
    )
    expect(await clearPromise).toEqual({ jid: aliceJid, all: true })
  })

  it('deve emitir presence.update para online/offline, digitando (composing), gravando áudio (recording) e pausado', () => {
    const sock = makeWASocket()
    const events: PresenceUpdateEvent[] = []
    sock.on('presence.update', (e: PresenceUpdateEvent) => events.push(e))

    const jid = '5511999999999@s.whatsapp.net'

    sock.socket.emit('node', BinaryProtocol.createNode('presence', { from: jid, type: 'available' }))
    sock.socket.emit(
      'node',
      BinaryProtocol.createNode('chatstate', { from: jid }, [BinaryProtocol.createNode('composing')])
    )
    sock.socket.emit(
      'node',
      BinaryProtocol.createNode('chatstate', { from: jid }, [
        BinaryProtocol.createNode('composing', { media: 'audio' }),
      ])
    )
    sock.socket.emit(
      'node',
      BinaryProtocol.createNode('chatstate', { from: jid }, [BinaryProtocol.createNode('paused')])
    )

    expect(events).toEqual([
      { id: jid, presences: { [jid]: { lastKnownPresence: 'available' } } },
      { id: jid, presences: { [jid]: { lastKnownPresence: 'composing' } } },
      { id: jid, presences: { [jid]: { lastKnownPresence: 'recording' } } },
      { id: jid, presences: { [jid]: { lastKnownPresence: 'paused' } } },
    ])
  })

  it('deve emitir groups.upsert, groups.update, group-participants.update, contacts.upsert/update e chats.upsert/update/delete', async () => {
    const dir = await createTempDir()
    const auth = await useSecureAuthState(dir)
    const sock = makeWASocket({ auth })

    const groupsUpserts: GroupMetadata[][] = []
    const groupsUpdates: GroupUpdate[][] = []
    const participantEvents: GroupParticipantsUpdateEvent[] = []
    const contactsUpserts: Contact[][] = []
    const contactsUpdates: Array<Array<Partial<Contact> & { id: string }>> = []
    const chatsUpserts: Chat[][] = []
    const chatsUpdates: Array<Array<Partial<Chat> & { id: string }>> = []
    const chatsDeletes: string[][] = []

    sock.on('groups.upsert', (g: GroupMetadata[]) => groupsUpserts.push(g))
    sock.on('groups.update', (g: GroupUpdate[]) => groupsUpdates.push(g))
    sock.on('group-participants.update', (e: GroupParticipantsUpdateEvent) =>
      participantEvents.push(e)
    )
    sock.on('contacts.upsert', (c: Contact[]) => contactsUpserts.push(c))
    sock.on('contacts.update', (c: Array<Partial<Contact> & { id: string }>) =>
      contactsUpdates.push(c)
    )
    sock.on('chats.upsert', (c: Chat[]) => chatsUpserts.push(c))
    sock.on('chats.update', (c: Array<Partial<Chat> & { id: string }>) => chatsUpdates.push(c))
    sock.on('chats.delete', (ids: string[]) => chatsDeletes.push(ids))

    const groupJid = '120363042000000000@g.us'
    const userJid = '5511999999999@s.whatsapp.net'

    const waitEvents = Promise.all([
      new Promise<void>((r) => sock.once('groups.upsert', () => r())),
      new Promise<void>((r) => sock.once('groups.update', () => r())),
      new Promise<void>((r) => sock.once('group-participants.update', () => r())),
      new Promise<void>((r) => sock.once('contacts.upsert', () => r())),
      new Promise<void>((r) => sock.once('contacts.update', () => r())),
      new Promise<void>((r) => sock.once('chats.delete', () => r())),
    ])

    // 1. Novo grupo (`w:gp2` `<create>`) -> groups.upsert + chats.upsert
    sock.socket.emit(
      'node',
      BinaryProtocol.createNode('notification', { type: 'w:gp2', from: groupJid, t: 1733007000 }, [
        BinaryProtocol.createNode('create', {}, [
          BinaryProtocol.createNode('group', { id: groupJid, subject: 'Suporte VIP' }, [
            BinaryProtocol.createNode('participant', { jid: userJid, type: 'superadmin' }),
          ]),
        ]),
      ])
    )

    // 2. Alteração de assunto e participantes (`w:gp2` `<subject>` e `<remove>`)
    sock.socket.emit(
      'node',
      BinaryProtocol.createNode(
        'notification',
        { type: 'w:gp2', from: groupJid, participant: userJid, t: 1733007010 },
        [
          BinaryProtocol.createNode('subject', { subject: 'Suporte VIP 24h' }),
          BinaryProtocol.createNode('remove', {}, [
            BinaryProtocol.createNode('participant', {
              jid: '5511777777777@s.whatsapp.net',
              lid: '44556677@lid',
            }),
          ]),
        ]
      )
    )

    // 3. Contatos (`contacts` add/update + `picture` set)
    sock.socket.emit(
      'node',
      BinaryProtocol.createNode('notification', { type: 'contacts' }, [
        BinaryProtocol.createNode('add', {}, [
          BinaryProtocol.createNode('contact', {
            jid: userJid,
            name: 'João da Agenda',
            notify: 'João',
          }),
        ]),
      ])
    )
    sock.socket.emit(
      'node',
      BinaryProtocol.createNode('notification', { type: 'picture', from: userJid }, [
        BinaryProtocol.createNode('set', { id: 'pic-2' }),
      ])
    )

    // 4. Conversas (`chat` archive + delete)
    sock.socket.emit(
      'node',
      BinaryProtocol.createNode('notification', { type: 'chat' }, [
        BinaryProtocol.createNode('archive', { jid: userJid, archived: 'true' }),
        BinaryProtocol.createNode('delete', { jid: '5511666666666@s.whatsapp.net' }),
      ])
    )

    await waitEvents

    expect(groupsUpserts).toHaveLength(1)
    expect(groupsUpserts[0]![0]!.subject).toBe('Suporte VIP')
    expect(groupsUpdates).toHaveLength(1)
    expect(groupsUpdates[0]![0]!.subject).toBe('Suporte VIP 24h')
    expect(participantEvents).toEqual([
      {
        id: groupJid,
        author: userJid,
        participants: ['5511777777777@s.whatsapp.net'],
        action: 'remove',
      },
    ])
    expect(await sock.signalRepository!.lidMapping.getPNForLID('44556677@lid')).toBe(
      '5511777777777@s.whatsapp.net'
    )

    expect(contactsUpserts[0]).toEqual([
      { id: userJid, name: 'João da Agenda', notify: 'João' },
    ])
    expect(contactsUpdates).toContainEqual([{ id: userJid, imgUrl: 'changed' }])

    expect(chatsUpserts[0]![0]!.id).toBe(groupJid)
    expect(chatsUpdates).toContainEqual([{ id: userJid, archived: true }])
    expect(chatsDeletes).toEqual([['5511666666666@s.whatsapp.net']])
  })

  it('processHistorySyncNotification deve recuperar chunk após falhas transitórias e via fallback de media_conn', async () => {
    const dir = await createTempDir()
    const auth = await useSecureAuthState(dir)
    const sock = makeWASocket({ auth, syncFullHistory: true })

    const rawHistory = encodeHistorySync({
      syncType: HistorySyncType.RECENT,
      progress: 100,
      conversations: [
        {
          id: '5511988887777@s.whatsapp.net',
          name: 'Recuperado',
          messages: [
            {
              key: { remoteJid: '5511988887777@s.whatsapp.net', fromMe: false, id: 'REC-1' },
              message: { conversation: 'Chunk recuperado com retry + media_conn' },
              messageTimestamp: 1733030000,
            },
          ],
        },
      ],
      pushnames: [],
      phoneNumberToLidMappings: [],
    })
    const encryptedHist = MediaCrypto.encryptMedia(new Uint8Array(deflateSync(rawHistory)), 'md-msg-hist')

    // 1. Recuperação via retry após falhas transitórias (erro de rede + HTTP 503)
    let transientCalls = 0
    const transientFetch = vi.fn(async () => {
      transientCalls++
      if (transientCalls === 1) {
        throw new TypeError('network reset during reconnect')
      }
      if (transientCalls === 2) {
        return { ok: false, status: 503, arrayBuffer: async () => new ArrayBuffer(0) } as Response
      }
      return {
        ok: true,
        status: 200,
        arrayBuffer: async () =>
          encryptedHist.ciphertext.buffer.slice(
            encryptedHist.ciphertext.byteOffset,
            encryptedHist.ciphertext.byteOffset + encryptedHist.ciphertext.byteLength
          ),
      } as Response
    }) as unknown as typeof fetch

    const ev1 = await sock.processHistorySyncNotification(
      {
        syncType: HistorySyncType.RECENT,
        mediaKey: encryptedHist.mediaKey,
        directPath: '/v/t62.7118-24/transient.enc',
        fileSha256: encryptedHist.fileSha256,
        fileEncSha256: encryptedHist.fileEncSha256,
        progress: 100,
      },
      { fetchImpl: transientFetch, retryDelayMs: 5 }
    )

    expect(transientCalls).toBe(3)
    expect(ev1?.messages[0]!.key.id).toBe('REC-1')

    // 2. Recuperação via fallback automático para host retornado por sock.refreshMediaConn()
    const refreshSpy = vi.spyOn(sock, 'refreshMediaConn').mockResolvedValue({
      auth: 'media-auth-token',
      ttl: 3600,
      fetchDate: new Date(),
      hosts: [{ hostname: 'mmg-alt-cdn.whatsapp.net' }],
    })

    const fallbackUrls: string[] = []
    const fallbackFetch = vi.fn(async (url: string | URL) => {
      const urlStr = String(url)
      fallbackUrls.push(urlStr)
      const parsedUrl = new URL(urlStr)
      if (parsedUrl.hostname === 'mmg-alt-cdn.whatsapp.net') {
        return {
          ok: true,
          status: 200,
          arrayBuffer: async () =>
            encryptedHist.ciphertext.buffer.slice(
              encryptedHist.ciphertext.byteOffset,
              encryptedHist.ciphertext.byteOffset + encryptedHist.ciphertext.byteLength
            ),
        } as Response
      }
      return { ok: false, status: 403, arrayBuffer: async () => new ArrayBuffer(0) } as Response
    }) as unknown as typeof fetch

    const ev2 = await sock.processHistorySyncNotification(
      {
        syncType: HistorySyncType.RECENT,
        mediaKey: encryptedHist.mediaKey,
        directPath: '/v/t62.7118-24/fallback-cdn.enc',
        fileSha256: encryptedHist.fileSha256,
        fileEncSha256: encryptedHist.fileEncSha256,
        progress: 100,
      },
      { fetchImpl: fallbackFetch, retryDelayMs: 5 }
    )

    expect(refreshSpy).toHaveBeenCalledWith(false)
    expect(fallbackUrls).toEqual([
      'https://mmg.whatsapp.net/v/t62.7118-24/fallback-cdn.enc',
      'https://mmg-alt-cdn.whatsapp.net/v/t62.7118-24/fallback-cdn.enc',
    ])
    expect(ev2?.messages[0]!.key.id).toBe('REC-1')
  })

  it('deve emitir messaging-history.complete com reason completed quando chunk isLatest=true concluir', async () => {
    const dir = await createTempDir()
    const auth = await useSecureAuthState(dir)
    const sock = makeWASocket({
      auth,
      syncFullHistory: true,
      historySyncIdleTimeoutMs: 5000,
    })

    const completeEvents: MessagingHistoryCompleteEvent[] = []
    sock.ev.on('messaging-history.complete', (ev) => completeEvents.push(ev))

    const rawHistory = encodeHistorySync({
      syncType: HistorySyncType.FULL,
      progress: 100,
      conversations: [
        {
          id: '5511999999999@s.whatsapp.net',
          name: 'Contato Completo',
          messages: [
            {
              key: { remoteJid: '5511999999999@s.whatsapp.net', fromMe: false, id: 'FULL-1' },
              message: { conversation: 'Oi' },
              messageTimestamp: 1733005000,
            },
          ],
        },
      ],
      pushnames: [{ id: '5511999999999@s.whatsapp.net', pushname: 'Contato Completo' }],
      phoneNumberToLidMappings: [],
    })

    await sock.processHistorySyncNotification({
      syncType: HistorySyncType.FULL,
      progress: 100,
      isLatest: true,
      initialHistBootstrapInlinePayload: new Uint8Array(deflateSync(rawHistory)),
    })

    expect(completeEvents).toHaveLength(1)
    expect(completeEvents[0]).toEqual({
      reason: 'completed',
      chunksProcessed: 1,
      totalChats: 1,
      totalContacts: 1,
      totalMessages: 1,
      lastSyncType: HistorySyncType.FULL,
    })

    sock.disconnect()
  })

  it('deve emitir messaging-history.complete com reason idle_timeout_without_full quando timer de inatividade expirar sem FULL', async () => {
    const dir = await createTempDir()
    const auth = await useSecureAuthState(dir)
    const sock = makeWASocket({
      auth,
      syncFullHistory: false,
      historySyncIdleTimeoutMs: 40,
    })

    const completeEvents: MessagingHistoryCompleteEvent[] = []
    sock.ev.on('messaging-history.complete', (ev) => completeEvents.push(ev))

    const rawRecent = encodeHistorySync({
      syncType: HistorySyncType.RECENT,
      progress: 50,
      conversations: [
        {
          id: '5511888888888@s.whatsapp.net',
          name: 'Recente',
          messages: [
            {
              key: { remoteJid: '5511888888888@s.whatsapp.net', fromMe: true, id: 'REC-IDLE-1' },
              message: { conversation: 'Mensagem recente' },
              messageTimestamp: 1733005001,
            },
          ],
        },
      ],
      pushnames: [],
      phoneNumberToLidMappings: [],
    })

    await sock.processHistorySyncNotification({
      syncType: HistorySyncType.RECENT,
      progress: 50,
      isLatest: false,
      initialHistBootstrapInlinePayload: new Uint8Array(deflateSync(rawRecent)),
    })

    expect(completeEvents).toHaveLength(0)

    await new Promise((resolve) => setTimeout(resolve, 90))

    expect(completeEvents).toHaveLength(1)
    expect(completeEvents[0]).toEqual({
      reason: 'idle_timeout_without_full',
      chunksProcessed: 1,
      totalChats: 1,
      totalContacts: 1,
      totalMessages: 1,
      lastSyncType: HistorySyncType.RECENT,
    })

    sock.disconnect()
  })

  it('deve cruzar duas Conversations irmãs (@lid + @s.whatsapp.net) no decodeHistorySync e buildHistorySyncEvent propagando pnJid, lidJid e remoteJidAlt para todas as mensagens', () => {
    const raw = encodeHistorySync({
      syncType: HistorySyncType.RECENT,
      progress: 100,
      conversations: [
        // Conversa @lid SEM pnJid e SEM lidJid explícito, aparecendo antes da irmã PN
        {
          id: '123450999@lid',
          name: 'Contato Irmão LID',
          messages: [
            {
              key: { remoteJid: '123450999@lid', fromMe: false, id: 'SIBLING-LID-1' },
              message: { conversation: 'Msg na conv LID 1' },
              messageTimestamp: 1733040001,
            },
            {
              key: { remoteJid: '123450999@lid', fromMe: true, id: 'SIBLING-LID-2' },
              message: { conversation: 'Msg na conv LID 2' },
              messageTimestamp: 1733040002,
            },
          ],
        },
        // Conversa @s.whatsapp.net irmã com lidJid
        {
          id: '5511912340999@s.whatsapp.net',
          name: 'Contato Irmão PN',
          lidJid: '123450999@lid',
          messages: [
            {
              key: { remoteJid: '5511912340999@s.whatsapp.net', fromMe: false, id: 'SIBLING-PN-1' },
              message: { conversation: 'Msg na conv PN' },
              messageTimestamp: 1733040003,
            },
          ],
        },
        // Conversa @lid sem pnJid cuja irmã PN não tem lidJid, mas tem msg com remoteJid @lid
        {
          id: '987650111@lid',
          messages: [
            {
              key: { remoteJid: '987650111@lid', fromMe: false, id: 'MSG-CROSS-CONV-LID' },
              message: { conversation: 'Msg LID sem pnJid' },
              messageTimestamp: 1733040004,
            },
          ],
        },
        {
          id: '5511987650111@s.whatsapp.net',
          messages: [
            {
              key: { remoteJid: '987650111@lid', fromMe: true, id: 'MSG-CROSS-CONV-PN' },
              message: { conversation: 'Msg em conv PN com remoteJid LID' },
              messageTimestamp: 1733040005,
            },
          ],
        },
      ],
      pushnames: [],
      phoneNumberToLidMappings: [],
    })

    const decoded = decodeHistorySync(raw)
    const decLid1 = decoded.conversations.find((c) => c.id === '123450999@lid')!
    const decPn1 = decoded.conversations.find((c) => c.id === '5511912340999@s.whatsapp.net')!
    const decLid2 = decoded.conversations.find((c) => c.id === '987650111@lid')!
    const decPn2 = decoded.conversations.find((c) => c.id === '5511987650111@s.whatsapp.net')!

    expect(decLid1.lidJid).toBe('123450999@lid')
    expect(decLid1.pnJid).toBe('5511912340999@s.whatsapp.net')
    expect(decPn1.lidJid).toBe('123450999@lid')
    expect(decLid2.lidJid).toBe('987650111@lid')
    expect(decLid2.pnJid).toBe('5511987650111@s.whatsapp.net')
    expect(decPn2.lidJid).toBe('987650111@lid')

    const { event, lidMappings } = buildHistorySyncEvent(decoded)

    const chatLid1 = event.chats.find((c) => c.id === '123450999@lid')!
    const chatPn1 = event.chats.find((c) => c.id === '5511912340999@s.whatsapp.net')!
    const chatLid2 = event.chats.find((c) => c.id === '987650111@lid')!
    const chatPn2 = event.chats.find((c) => c.id === '5511987650111@s.whatsapp.net')!

    expect(chatLid1.pnJid).toBe('5511912340999@s.whatsapp.net')
    expect(chatLid1.lidJid).toBe('123450999@lid')
    expect(chatPn1.lidJid).toBe('123450999@lid')
    expect(chatLid2.pnJid).toBe('5511987650111@s.whatsapp.net')
    expect(chatLid2.lidJid).toBe('987650111@lid')
    expect(chatPn2.lidJid).toBe('987650111@lid')

    const byId = new Map(event.messages.map((m) => [m.key.id, m]))
    expect(byId.get('SIBLING-LID-1')?.key.remoteJidAlt).toBe('5511912340999@s.whatsapp.net')
    expect(byId.get('SIBLING-LID-2')?.key.remoteJidAlt).toBe('5511912340999@s.whatsapp.net')
    expect(byId.get('SIBLING-PN-1')?.key.remoteJidAlt).toBe('123450999@lid')
    expect(byId.get('MSG-CROSS-CONV-LID')?.key.remoteJidAlt).toBe('5511987650111@s.whatsapp.net')
    expect(byId.get('MSG-CROSS-CONV-PN')?.key.remoteJidAlt).toBe('5511987650111@s.whatsapp.net')

    expect(lidMappings).toContainEqual({
      lid: '123450999@lid',
      pn: '5511912340999@s.whatsapp.net',
    })
    expect(lidMappings).toContainEqual({
      lid: '987650111@lid',
      pn: '5511987650111@s.whatsapp.net',
    })
  })

  it('deve resolver @lid pendente via USync no HistorySync (com deduplicação e fallback seguro) e atualizar lidMapping em chunk posterior', async () => {
    const dir = await createTempDir()
    const auth = await useSecureAuthState(dir)
    const sock = makeWASocket({ auth, syncFullHistory: false })

    const lidUpdates: LIDPNPair[] = []
    sock.ev.on('lid-mapping.update', (pair) => lidUpdates.push(pair))

    vi.spyOn(sock, 'isTransportReady').mockReturnValue(true)
    const querySpy = vi.spyOn(sock.socket, 'query').mockImplementation(async (iqNode) => {
      const usyncNode = BinaryProtocol.getChildNode(iqNode, 'usync')
      const listNode = usyncNode ? BinaryProtocol.getChildNode(usyncNode, 'list') : undefined
      const users = listNode ? BinaryProtocol.getChildrenNodes(listNode, 'user') : []
      const responseUsers = users.map((u) => {
        const jid = String(u.attrs.jid ?? '')
        if (jid === '444111222@lid') {
          return BinaryProtocol.createNode('user', { jid }, [
            BinaryProtocol.createNode('pn', { val: '5511944411122@s.whatsapp.net' }),
          ])
        }
        return BinaryProtocol.createNode('user', { jid }, [
          BinaryProtocol.createNode('error', { code: '404' }),
        ])
      })
      return BinaryProtocol.createNode('iq', { type: 'result', id: String(iqNode.attrs.id ?? '') }, [
        BinaryProtocol.createNode('usync', {}, [
          BinaryProtocol.createNode('list', {}, responseUsers),
        ]),
      ])
    })

    // Chunk 1: traz 444111222@lid (resolvido via USync) e 555111222@lid (não resolvido via USync)
    const chunk1Raw = encodeHistorySync({
      syncType: HistorySyncType.INITIAL_BOOTSTRAP,
      progress: 50,
      conversations: [
        {
          id: '444111222@lid',
          name: 'Resolvido USync',
          messages: [
            {
              key: { remoteJid: '444111222@lid', fromMe: false, id: 'USYNC-MSG-1' },
              message: { conversation: 'Oi USync' },
              messageTimestamp: 1733050001,
            },
          ],
        },
        {
          id: '555111222@lid',
          name: 'Pendente Chunk Posterior',
          messages: [
            {
              key: { remoteJid: '555111222@lid', fromMe: false, id: 'PENDING-MSG-1' },
              message: { conversation: 'Oi pendente' },
              messageTimestamp: 1733050002,
            },
          ],
        },
      ],
      pushnames: [],
      phoneNumberToLidMappings: [],
    })

    const ev1 = await sock.processHistorySyncNotification({
      syncType: HistorySyncType.INITIAL_BOOTSTRAP,
      progress: 50,
      initialHistBootstrapInlinePayload: new Uint8Array(deflateSync(chunk1Raw)),
    })

    expect(querySpy).toHaveBeenCalledTimes(1)
    expect(ev1?.chats.find((c) => c.id === '444111222@lid')?.pnJid).toBe(
      '5511944411122@s.whatsapp.net'
    )
    expect(ev1?.messages.find((m) => m.key.id === 'USYNC-MSG-1')?.key.remoteJidAlt).toBe(
      '5511944411122@s.whatsapp.net'
    )
    expect(ev1?.chats.find((c) => c.id === '555111222@lid')?.pnJid).toBeUndefined()
    expect(lidUpdates).toEqual([
      { lid: '444111222@lid', pn: '5511944411122@s.whatsapp.net' },
    ])

    // Chunk 2: repete 555111222@lid (não deve reconsultar USync por deduplicação) e traz phoneNumberToLidMappings
    const chunk2Raw = encodeHistorySync({
      syncType: HistorySyncType.RECENT,
      progress: 100,
      conversations: [
        {
          id: '555111222@lid',
          messages: [
            {
              key: { remoteJid: '555111222@lid', fromMe: true, id: 'PENDING-MSG-2' },
              message: { conversation: 'Agora mapeado' },
              messageTimestamp: 1733050003,
            },
          ],
        },
      ],
      pushnames: [],
      phoneNumberToLidMappings: [
        { lidJid: '555111222@lid', pnJid: '5511955511122@s.whatsapp.net' },
        // Repete o par já resolvido via USync -> não deve emitir lid-mapping.update duplicado
        { lidJid: '444111222@lid', pnJid: '5511944411122@s.whatsapp.net' },
      ],
    })

    const ev2 = await sock.processHistorySyncNotification({
      syncType: HistorySyncType.RECENT,
      progress: 100,
      initialHistBootstrapInlinePayload: new Uint8Array(deflateSync(chunk2Raw)),
    })

    expect(querySpy).toHaveBeenCalledTimes(1)
    expect(ev2?.chats.find((c) => c.id === '555111222@lid')?.pnJid).toBe(
      '5511955511122@s.whatsapp.net'
    )
    expect(ev2?.messages.find((m) => m.key.id === 'PENDING-MSG-2')?.key.remoteJidAlt).toBe(
      '5511955511122@s.whatsapp.net'
    )
    expect(await sock.signal!.lidMapping.getPNForLID('555111222@lid')).toBe(
      '5511955511122@s.whatsapp.net'
    )
    expect(lidUpdates).toEqual([
      { lid: '444111222@lid', pn: '5511944411122@s.whatsapp.net' },
      { lid: '555111222@lid', pn: '5511955511122@s.whatsapp.net' },
    ])

    // Chunk 3: falha na consulta USync para novo @lid não deve interromper o HistorySync
    querySpy.mockRejectedValueOnce(new Error('USync timeout'))
    const chunk3Raw = encodeHistorySync({
      syncType: HistorySyncType.ON_DEMAND,
      progress: 100,
      conversations: [
        {
          id: '666111222@lid',
          messages: [
            {
              key: { remoteJid: '666111222@lid', fromMe: false, id: 'USYNC-FAIL-MSG' },
              message: { conversation: 'Sync continua mesmo com falha USync' },
              messageTimestamp: 1733050004,
            },
          ],
        },
      ],
      pushnames: [],
      phoneNumberToLidMappings: [],
    })

    const ev3 = await sock.processHistorySyncNotification({
      syncType: HistorySyncType.ON_DEMAND,
      progress: 100,
      initialHistBootstrapInlinePayload: new Uint8Array(deflateSync(chunk3Raw)),
    })

    expect(querySpy).toHaveBeenCalledTimes(2)
    expect(ev3?.messages[0]?.key.id).toBe('USYNC-FAIL-MSG')

    sock.disconnect()
  })
})
