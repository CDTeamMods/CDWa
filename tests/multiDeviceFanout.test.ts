import { describe, it, expect, vi, afterEach } from 'vitest'
import { promises as fs } from 'fs'
import os from 'os'
import path from 'path'
import protobuf from 'protobufjs'
import makeWASocket, {
  useSecureAuthState,
  BinaryProtocol,
  CryptoEngine,
  encodeBigEndian,
  normalizeDeviceJid,
  normalizeUserJid,
  parseUSyncDevicesResponse,
  type AuthenticationState,
  type BinaryNode,
  type MessagesUpsertEvent,
  type WhatsAppClient,
} from '../src/index.js'

const tempDirs: string[] = []

async function createTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cdwa-md-fanout-test-'))
  tempDirs.push(dir)
  return dir
}

async function createDeviceClient(
  deviceJid: string,
  withAccount = false
): Promise<{ sock: WhatsAppClient; auth: AuthenticationState; jid: string }> {
  const dir = await createTempDir()
  const auth = await useSecureAuthState(dir)
  const sock = makeWASocket({
    auth,
    safety: { rateLimit: false, simulateHumanBehavior: false },
  })

  let account: AuthenticationState['creds']['account']
  if (withAccount) {
    const primaryKey = CryptoEngine.generateKeyPair()
    const devWriter = protobuf.Writer.create()
    devWriter.uint32(8).uint32(100)
    devWriter.uint32(16).uint64(1733000000)
    devWriter.uint32(24).uint32(7)
    const details = devWriter.finish()
    const accountSignature = CryptoEngine.signCurve25519(
      primaryKey.private,
      Buffer.concat([Buffer.from([6, 0]), Buffer.from(details), Buffer.from(auth.creds.signedIdentityKey.public)])
    )
    const deviceSignature = CryptoEngine.signCurve25519(
      auth.creds.signedIdentityKey.private,
      Buffer.concat([
        Buffer.from([6, 1]),
        Buffer.from(details),
        Buffer.from(auth.creds.signedIdentityKey.public),
        Buffer.from(primaryKey.public),
      ])
    )
    account = {
      details,
      accountSignatureKey: primaryKey.public,
      accountSignature,
      deviceSignature,
    }
  }

  await sock.updateCreds({
    registered: true,
    me: { id: deviceJid },
    ...(account ? { account } : {}),
  })
  return { sock, auth, jid: deviceJid }
}

function buildPreKeyUserNode(jid: string, auth: AuthenticationState): BinaryNode {
  return BinaryProtocol.createNode('user', { jid }, [
    BinaryProtocol.createNode('registration', {}, encodeBigEndian(auth.creds.registrationId, 4)),
    BinaryProtocol.createNode('identity', {}, auth.creds.signedIdentityKey.public),
    BinaryProtocol.createNode('skey', {}, [
      BinaryProtocol.createNode('id', {}, encodeBigEndian(auth.creds.signedPreKey.keyId, 3)),
      BinaryProtocol.createNode('value', {}, auth.creds.signedPreKey.public),
    ]),
  ])
}

function waitForUpsert(sock: WhatsAppClient): Promise<MessagesUpsertEvent> {
  return new Promise((resolve) => {
    sock.once('messages.upsert', resolve)
  })
}

afterEach(async () => {
  vi.restoreAllMocks()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true })
  }
})

describe('Multi-Device Fan-out with <participants> (1:1 & Groups)', () => {
  it('deve consultar USync <devices version="2"/>, cifrar em <participants> para todos os dispositivos do destinatário e deviceSentMessage para outros dispositivos próprios', async () => {
    const aliceWebJid = '5511999999999:7@s.whatsapp.net'
    const alicePhoneJid = '5511999999999@s.whatsapp.net'
    const aliceDesktopJid = '5511999999999:15@s.whatsapp.net'
    const bobPhoneJid = '5511888888888@s.whatsapp.net'
    const bobWebJid = '5511888888888:12@s.whatsapp.net'

    const aliceWeb = await createDeviceClient(aliceWebJid, true)
    const alicePhone = await createDeviceClient(alicePhoneJid)
    const aliceDesktop = await createDeviceClient(aliceDesktopJid)
    const bobPhone = await createDeviceClient(bobPhoneJid)
    const bobWeb = await createDeviceClient(bobWebJid)

    const deviceAuthByJid: Record<string, AuthenticationState> = {
      [alicePhoneJid]: alicePhone.auth,
      [aliceDesktopJid]: aliceDesktop.auth,
      [bobPhoneJid]: bobPhone.auth,
      [bobWebJid]: bobWeb.auth,
    }

    const deviceMap: Record<string, number[]> = {
      [bobPhoneJid]: [0, 12],
      [alicePhoneJid]: [0, 7, 15],
    }

    let usyncQueries = 0
    let encryptQueries = 0
    const queriedUsyncJids: string[][] = []
    const queriedPreKeyJids: string[][] = []
    const sentMessages: BinaryNode[] = []

    vi.spyOn(aliceWeb.sock.socket, 'sendNode').mockImplementation((node: BinaryNode) => {
      if (node.tag === 'iq' && node.attrs.xmlns === 'usync') {
        const usyncNode = BinaryProtocol.getChildNode(node, 'usync')!
        const queryNode = BinaryProtocol.getChildNode(usyncNode, 'query')!
        if (!BinaryProtocol.getChildNode(queryNode, 'devices')) {
          // Consulta onWhatsApp (contact + lid): neste teste de fallback PN, retorna sem LID
          queueMicrotask(() => {
            aliceWeb.sock.socket.emit(
              'node',
              BinaryProtocol.createNode('iq', { id: String(node.attrs.id), type: 'result' }, [
                BinaryProtocol.createNode('usync', { mode: 'query', last: 'true' }, [
                  BinaryProtocol.createNode('list', {}, [
                    BinaryProtocol.createNode('user', { jid: bobPhoneJid }, [
                      BinaryProtocol.createNode('contact', { type: 'in' }),
                    ]),
                  ]),
                ]),
              ])
            )
          })
          return
        }

        usyncQueries++
        expect(BinaryProtocol.getChildNode(queryNode, 'devices')?.attrs.version).toBe('2')

        const listNode = BinaryProtocol.getChildNode(usyncNode, 'list')!
        const requestedUsers = BinaryProtocol.getChildrenNodes(listNode, 'user').map((u) =>
          String(u.attrs.jid)
        )
        queriedUsyncJids.push(requestedUsers)

        queueMicrotask(() => {
          aliceWeb.sock.socket.emit(
            'node',
            BinaryProtocol.createNode('iq', { id: String(node.attrs.id), type: 'result' }, [
              BinaryProtocol.createNode('usync', { mode: 'query', last: 'true' }, [
                BinaryProtocol.createNode(
                  'list',
                  {},
                  requestedUsers.map((uJid) =>
                    BinaryProtocol.createNode('user', { jid: uJid }, [
                      BinaryProtocol.createNode('devices', {}, [
                        BinaryProtocol.createNode(
                          'device-list',
                          {},
                          (deviceMap[uJid] ?? [0]).map((id) =>
                            BinaryProtocol.createNode('device', {
                              id: String(id),
                              ...(id > 0 ? { 'key-index': String(id) } : {}),
                            })
                          )
                        ),
                      ]),
                    ])
                  )
                ),
              ]),
            ])
          )
        })
        return
      }

      if (node.tag === 'iq' && node.attrs.xmlns === 'encrypt') {
        encryptQueries++
        const keyNode = BinaryProtocol.getChildNode(node, 'key')!
        const requested = BinaryProtocol.getChildrenNodes(keyNode, 'user').map((u) =>
          String(u.attrs.jid)
        )
        queriedPreKeyJids.push(requested)

        queueMicrotask(() => {
          aliceWeb.sock.socket.emit(
            'node',
            BinaryProtocol.createNode('iq', { id: String(node.attrs.id), type: 'result' }, [
              BinaryProtocol.createNode(
                'list',
                {},
                requested
                  .filter((jid) => Boolean(deviceAuthByJid[jid]))
                  .map((jid) => buildPreKeyUserNode(jid, deviceAuthByJid[jid]!))
              ),
            ])
          )
        })
        return
      }

      if (node.tag === 'message') {
        sentMessages.push(node)
      }
    })

    // 1ª mensagem 1:1 de Alice Web para Bob
    await aliceWeb.sock.sendMessage(bobPhoneJid, 'Olá multi-device!', { timestamp: 1733020000 })

    expect(usyncQueries).toBe(1)
    expect(queriedUsyncJids[0]).toEqual([bobPhoneJid, alicePhoneJid])
    expect(encryptQueries).toBe(1)
    // Deve buscar PreKeys em lote para os 2 dispositivos de Bob + 2 outros dispositivos de Alice (excluindo alice:7!)
    expect(queriedPreKeyJids[0]).toEqual([
      bobPhoneJid,
      bobWebJid,
      alicePhoneJid,
      aliceDesktopJid,
    ])

    expect(sentMessages).toHaveLength(1)
    const stanza1 = sentMessages[0]!
    expect(BinaryProtocol.decode(BinaryProtocol.encode(stanza1))).toEqual(stanza1)

    const participants1 = BinaryProtocol.getChildNode(stanza1, 'participants')
    expect(participants1).toBeDefined()
    const toNodes1 = BinaryProtocol.getChildrenNodes(participants1!, 'to')
    expect(toNodes1.map((t) => t.attrs.jid)).toEqual([
      bobPhoneJid,
      bobWebJid,
      alicePhoneJid,
      aliceDesktopJid,
    ])
    for (const toNode of toNodes1) {
      const enc = BinaryProtocol.getChildNode(toNode, 'enc')
      expect(enc?.attrs.v).toBe('2')
      expect(enc?.attrs.type).toBe('pkmsg')
    }
    // Como houve `pkmsg`, `<device-identity>` precisa estar presente na stanza raiz
    expect(BinaryProtocol.getChildNode(stanza1, 'device-identity')).toBeDefined()

    // Decriptação ponta-a-ponta real nos 2 dispositivos de Bob (payload direto, fromMe: false)
    for (const bobDevice of [bobPhone, bobWeb]) {
      const toNode = toNodes1.find((t) => t.attrs.jid === bobDevice.jid)!
      const encNode = BinaryProtocol.getChildNode(toNode, 'enc')!
      const p = waitForUpsert(bobDevice.sock)
      bobDevice.sock.socket.emit(
        'node',
        BinaryProtocol.createNode(
          'message',
          { id: stanza1.attrs.id, from: aliceWebJid, type: 'text', t: 1733020000 },
          [encNode]
        )
      )
      const ev = await p
      expect(ev.messages[0]!.key.fromMe).toBe(false)
      expect(ev.messages[0]!.message?.conversation).toBe('Olá multi-device!')
    }

    // Decriptação ponta-a-ponta real nos 2 outros dispositivos próprios de Alice (`deviceSentMessage`, fromMe: true, remoteJid: bobPhoneJid)
    for (const ownDevice of [alicePhone, aliceDesktop]) {
      const toNode = toNodes1.find((t) => t.attrs.jid === ownDevice.jid)!
      const encNode = BinaryProtocol.getChildNode(toNode, 'enc')!
      const p = waitForUpsert(ownDevice.sock)
      ownDevice.sock.socket.emit(
        'node',
        BinaryProtocol.createNode(
          'message',
          {
            id: stanza1.attrs.id,
            from: aliceWebJid,
            recipient: bobPhoneJid,
            type: 'text',
            t: 1733020000,
          },
          [encNode]
        )
      )
      const ev = await p
      expect(ev.messages[0]!.key.fromMe).toBe(true)
      expect(ev.messages[0]!.key.remoteJid).toBe(bobPhoneJid)
      expect(ev.messages[0]!.message?.conversation).toBe('Olá multi-device!')
    }

    // 2ª mensagem 1:1: reutiliza cache USync + sessões Double Ratchet (`msg`), sem novos IQs e sem `<device-identity>`
    await aliceWeb.sock.sendMessage(bobPhoneJid, 'Segunda mensagem sincronizada!')
    expect(usyncQueries).toBe(1)
    expect(encryptQueries).toBe(1)

    const stanza2 = sentMessages[1]!
    const toNodes2 = BinaryProtocol.getChildrenNodes(
      BinaryProtocol.getChildNode(stanza2, 'participants')!,
      'to'
    )
    expect(toNodes2).toHaveLength(4)
    for (const toNode of toNodes2) {
      expect(BinaryProtocol.getChildNode(toNode, 'enc')?.attrs.type).toBe('msg')
    }
    expect(BinaryProtocol.getChildNode(stanza2, 'device-identity')).toBeUndefined()

    // Valida decriptação da 2ª mensagem tanto em Bob Web quanto no celular próprio de Alice
    const bobWebEnc2 = BinaryProtocol.getChildNode(
      toNodes2.find((t) => t.attrs.jid === bobWebJid)!,
      'enc'
    )!
    const pBobWeb2 = waitForUpsert(bobWeb.sock)
    bobWeb.sock.socket.emit(
      'node',
      BinaryProtocol.createNode('message', { id: stanza2.attrs.id, from: aliceWebJid, type: 'text' }, [
        bobWebEnc2,
      ])
    )
    expect((await pBobWeb2).messages[0]!.message?.conversation).toBe('Segunda mensagem sincronizada!')

    const alicePhoneEnc2 = BinaryProtocol.getChildNode(
      toNodes2.find((t) => t.attrs.jid === alicePhoneJid)!,
      'enc'
    )!
    const pAlicePhone2 = waitForUpsert(alicePhone.sock)
    alicePhone.sock.socket.emit(
      'node',
      BinaryProtocol.createNode(
        'message',
        { id: stanza2.attrs.id, from: aliceWebJid, recipient: bobPhoneJid, type: 'text' },
        [alicePhoneEnc2]
      )
    )
    const evAlicePhone2 = await pAlicePhone2
    expect(evAlicePhone2.messages[0]!.key.fromMe).toBe(true)
    expect(evAlicePhone2.messages[0]!.key.remoteJid).toBe(bobPhoneJid)
    expect(evAlicePhone2.messages[0]!.message?.conversation).toBe('Segunda mensagem sincronizada!')
  })

  it('deve distribuir senderKeyDistributionMessage via <participants> para todos os dispositivos dos membros do grupo e só reenviar para novos membros', async () => {
    const groupId = '120363042000000000@g.us'
    const aliceWebJid = '5511999999999:7@s.whatsapp.net'
    const alicePhoneJid = '5511999999999@s.whatsapp.net'
    const bobPhoneJid = '5511888888888@s.whatsapp.net'
    const bobWebJid = '5511888888888:12@s.whatsapp.net'
    const carolJid = '5511777777777@s.whatsapp.net'
    const daveJid = '5511666666666@s.whatsapp.net'

    const aliceWeb = await createDeviceClient(aliceWebJid, true)
    const alicePhone = await createDeviceClient(alicePhoneJid)
    const bobPhone = await createDeviceClient(bobPhoneJid)
    const bobWeb = await createDeviceClient(bobWebJid)
    const carol = await createDeviceClient(carolJid)
    const dave = await createDeviceClient(daveJid)

    const deviceAuthByJid: Record<string, AuthenticationState> = {
      [alicePhoneJid]: alicePhone.auth,
      [bobPhoneJid]: bobPhone.auth,
      [bobWebJid]: bobWeb.auth,
      [carolJid]: carol.auth,
      [daveJid]: dave.auth,
    }

    let currentGroupParticipants = [alicePhoneJid, bobPhoneJid, carolJid]
    const deviceMap: Record<string, number[]> = {
      [alicePhoneJid]: [0, 7],
      [bobPhoneJid]: [0, 12],
      [carolJid]: [0],
      [daveJid]: [0],
    }

    const sentMessages: BinaryNode[] = []
    vi.spyOn(aliceWeb.sock.socket, 'sendNode').mockImplementation((node: BinaryNode) => {
      if (node.tag === 'iq' && node.attrs.xmlns === 'w:g2') {
        queueMicrotask(() => {
          aliceWeb.sock.socket.emit(
            'node',
            BinaryProtocol.createNode('iq', { id: String(node.attrs.id), type: 'result' }, [
              BinaryProtocol.createNode(
                'group',
                { id: groupId, subject: 'Grupo Multi-Device' },
                currentGroupParticipants.map((pid) =>
                  BinaryProtocol.createNode('participant', { jid: pid })
                )
              ),
            ])
          )
        })
        return
      }

      if (node.tag === 'iq' && node.attrs.xmlns === 'usync') {
        const listNode = BinaryProtocol.getChildNode(
          BinaryProtocol.getChildNode(node, 'usync')!,
          'list'
        )!
        const requestedUsers = BinaryProtocol.getChildrenNodes(listNode, 'user').map((u) =>
          String(u.attrs.jid)
        )
        queueMicrotask(() => {
          aliceWeb.sock.socket.emit(
            'node',
            BinaryProtocol.createNode('iq', { id: String(node.attrs.id), type: 'result' }, [
              BinaryProtocol.createNode('usync', { mode: 'query', last: 'true' }, [
                BinaryProtocol.createNode(
                  'list',
                  {},
                  requestedUsers.map((uJid) =>
                    BinaryProtocol.createNode('user', { jid: uJid }, [
                      BinaryProtocol.createNode('devices', {}, [
                        BinaryProtocol.createNode(
                          'device-list',
                          {},
                          (deviceMap[uJid] ?? [0]).map((id) =>
                            BinaryProtocol.createNode('device', { id: String(id) })
                          )
                        ),
                      ]),
                    ])
                  )
                ),
              ]),
            ])
          )
        })
        return
      }

      if (node.tag === 'iq' && node.attrs.xmlns === 'encrypt') {
        const keyNode = BinaryProtocol.getChildNode(node, 'key')!
        const requested = BinaryProtocol.getChildrenNodes(keyNode, 'user').map((u) =>
          String(u.attrs.jid)
        )
        queueMicrotask(() => {
          aliceWeb.sock.socket.emit(
            'node',
            BinaryProtocol.createNode('iq', { id: String(node.attrs.id), type: 'result' }, [
              BinaryProtocol.createNode(
                'list',
                {},
                requested
                  .filter((jid) => Boolean(deviceAuthByJid[jid]))
                  .map((jid) => buildPreKeyUserNode(jid, deviceAuthByJid[jid]!))
              ),
            ])
          )
        })
        return
      }

      if (node.tag === 'message') {
        sentMessages.push(node)
      }
    })

    // 1ª mensagem no grupo -> DEVE enviar `<participants>` com SKDM para alicePhone, bobPhone, bobWeb e carol + `<enc type="skmsg">` + `<device-identity>`
    await aliceWeb.sock.sendMessage(groupId, 'Olá grupo multi-device!', { timestamp: 1733030001 })
    expect(sentMessages).toHaveLength(1)

    const grpStanza1 = sentMessages[0]!
    expect(BinaryProtocol.decode(BinaryProtocol.encode(grpStanza1))).toEqual(grpStanza1)

    const skEnc1 = BinaryProtocol.getChildNode(grpStanza1, 'enc')!
    expect(skEnc1.attrs.type).toBe('skmsg')
    expect(skEnc1.attrs.v).toBe('2')

    const participants1 = BinaryProtocol.getChildNode(grpStanza1, 'participants')!
    expect(participants1).toBeDefined()
    const toNodes1 = BinaryProtocol.getChildrenNodes(participants1, 'to')
    expect(toNodes1.map((t) => t.attrs.jid)).toEqual([
      alicePhoneJid,
      bobPhoneJid,
      bobWebJid,
      carolJid,
    ])
    expect(BinaryProtocol.getChildNode(grpStanza1, 'device-identity')).toBeDefined()

    // Entrega a stanza (SKDM <enc> individual + <enc type="skmsg">) para TODOS os 4 dispositivos
    for (const dev of [alicePhone, bobPhone, bobWeb, carol]) {
      const skdmEnc = BinaryProtocol.getChildNode(
        toNodes1.find((t) => t.attrs.jid === dev.jid)!,
        'enc'
      )!
      const p = waitForUpsert(dev.sock)
      dev.sock.socket.emit(
        'node',
        BinaryProtocol.createNode(
          'message',
          { id: grpStanza1.attrs.id, from: groupId, participant: aliceWebJid, type: 'text' },
          [skdmEnc, skEnc1]
        )
      )
      const ev = await p
      expect(ev.messages[0]!.messageStubType).toBeUndefined()
      expect(ev.messages[0]!.message?.conversation).toBe('Olá grupo multi-device!')
    }

    // 2ª mensagem no grupo -> todos já receberam a SenderKey, então envia APENAS `<enc type="skmsg">` (sem `<participants>` e sem `<device-identity>`)
    await aliceWeb.sock.sendMessage(groupId, 'Segunda no grupo!')
    expect(sentMessages).toHaveLength(2)
    const grpStanza2 = sentMessages[1]!
    expect(BinaryProtocol.getChildNode(grpStanza2, 'participants')).toBeUndefined()
    expect(BinaryProtocol.getChildNode(grpStanza2, 'device-identity')).toBeUndefined()
    const skEnc2 = BinaryProtocol.getChildNode(grpStanza2, 'enc')!
    expect(skEnc2.attrs.type).toBe('skmsg')

    for (const dev of [bobPhone, bobWeb, carol, alicePhone]) {
      const p = waitForUpsert(dev.sock)
      dev.sock.socket.emit(
        'node',
        BinaryProtocol.createNode(
          'message',
          { id: grpStanza2.attrs.id, from: groupId, participant: aliceWebJid, type: 'text' },
          [skEnc2]
        )
      )
      const ev = await p
      expect(ev.messages[0]!.message?.conversation).toBe('Segunda no grupo!')
    }

    // 3. Novo membro Dave entra no grupo -> notificação w:gp2 invalida cache de grupo
    currentGroupParticipants = [alicePhoneJid, bobPhoneJid, carolJid, daveJid]
    const partUpdatePromise = new Promise<void>((resolve) =>
      aliceWeb.sock.once('group-participants.update', () => resolve())
    )
    aliceWeb.sock.socket.emit(
      'node',
      BinaryProtocol.createNode(
        'notification',
        { id: 'GP-ADD-DAVE', from: groupId, type: 'w:gp2', participant: alicePhoneJid },
        [
          BinaryProtocol.createNode('add', {}, [
            BinaryProtocol.createNode('participant', { jid: daveJid }),
          ]),
        ]
      )
    )
    await partUpdatePromise

    // 3ª mensagem no grupo -> envia SKDM em `<participants>` SOMENTE para Dave (na iteração 2!) + `<enc type="skmsg">` (iteração 2)
    await aliceWeb.sock.sendMessage(groupId, 'Bem-vindo Dave!')
    expect(sentMessages).toHaveLength(3)
    const grpStanza3 = sentMessages[2]!
    const toNodes3 = BinaryProtocol.getChildrenNodes(
      BinaryProtocol.getChildNode(grpStanza3, 'participants')!,
      'to'
    )
    expect(toNodes3.map((t) => t.attrs.jid)).toEqual([daveJid])
    const skEnc3 = BinaryProtocol.getChildNode(grpStanza3, 'enc')!

    // Dave recebe SKDM (iter 2) + skmsg (iter 2) e decifra imediatamente!
    const daveSkdmEnc = BinaryProtocol.getChildNode(toNodes3[0]!, 'enc')!
    const pDave = waitForUpsert(dave.sock)
    dave.sock.socket.emit(
      'node',
      BinaryProtocol.createNode(
        'message',
        { id: grpStanza3.attrs.id, from: groupId, participant: aliceWebJid, type: 'text' },
        [daveSkdmEnc, skEnc3]
      )
    )
    expect((await pDave).messages[0]!.message?.conversation).toBe('Bem-vindo Dave!')

    // Bob também continua decifrando normalmente com sua SenderKey existente
    const pBob3 = waitForUpsert(bobPhone.sock)
    bobPhone.sock.socket.emit(
      'node',
      BinaryProtocol.createNode(
        'message',
        { id: grpStanza3.attrs.id, from: groupId, participant: aliceWebJid, type: 'text' },
        [skEnc3]
      )
    )
    expect((await pBob3).messages[0]!.message?.conversation).toBe('Bem-vindo Dave!')
  })

  it('deve invalidar cache de dispositivos ao receber <notification type="devices"> e normalizar JIDs de dispositivo corretamente', async () => {
    expect(normalizeDeviceJid('5511999999999:0@s.whatsapp.net')).toBe('5511999999999@s.whatsapp.net')
    expect(normalizeDeviceJid('5511999999999:12@s.whatsapp.net')).toBe('5511999999999:12@s.whatsapp.net')
    expect(normalizeUserJid('5511999999999:12@s.whatsapp.net')).toBe('5511999999999@s.whatsapp.net')

    const alice = await createDeviceClient('5511999999999:7@s.whatsapp.net')
    const bobJid = '5511888888888@s.whatsapp.net'

    let usyncCalls = 0
    let bobDevices = [0]

    vi.spyOn(alice.sock.socket, 'sendNode').mockImplementation((node: BinaryNode) => {
      if (node.tag === 'iq' && node.attrs.xmlns === 'usync') {
        usyncCalls++
        queueMicrotask(() => {
          alice.sock.socket.emit(
            'node',
            BinaryProtocol.createNode('iq', { id: String(node.attrs.id), type: 'result' }, [
              BinaryProtocol.createNode('usync', { mode: 'query', last: 'true' }, [
                BinaryProtocol.createNode('list', {}, [
                  BinaryProtocol.createNode('user', { jid: bobJid }, [
                    BinaryProtocol.createNode('devices', {}, [
                      BinaryProtocol.createNode(
                        'device-list',
                        {},
                        bobDevices.map((id) => BinaryProtocol.createNode('device', { id: String(id) }))
                      ),
                    ]),
                  ]),
                ]),
              ]),
            ])
          )
        })
      }
    })

    const d1 = await alice.sock.getUSyncDevices([bobJid])
    expect(d1).toEqual([bobJid])
    expect(usyncCalls).toBe(1)

    // 2ª consulta usa cache
    const d2 = await alice.sock.getUSyncDevices([bobJid])
    expect(d2).toEqual([bobJid])
    expect(usyncCalls).toBe(1)

    // Notificação de novo dispositivo vinculado invalida o cache
    bobDevices = [0, 19]
    alice.sock.socket.emit(
      'node',
      BinaryProtocol.createNode('notification', { id: 'DEV-NOTIF-1', from: bobJid, type: 'devices' }, [
        BinaryProtocol.createNode('add', {}, [
          BinaryProtocol.createNode('device', { jid: '5511888888888:19@s.whatsapp.net' }),
        ]),
      ])
    )
    await new Promise((r) => setTimeout(r, 10))

    const d3 = await alice.sock.getUSyncDevices([bobJid])
    expect(d3).toEqual([bobJid, '5511888888888:19@s.whatsapp.net'])
    expect(usyncCalls).toBe(2)
  })

  it('deve priorizar meLidBaseJid e resolver destinatário @s.whatsapp.net para @lid (via lidMapping e onWhatsApp) em getUSyncDevices e fetchPreKeyBundles', async () => {
    const aliceWebPn = '5511999999999:7@s.whatsapp.net'
    const aliceLidWithDevice = '11111111111111:7@lid'
    const aliceLidBase = '11111111111111@lid'
    const aliceLidDesktop = '11111111111111:15@lid'

    const bobPn = '5511888888888@s.whatsapp.net'
    const bobLidBase = '22222222222222@lid'
    const bobLidWeb = '22222222222222:12@lid'

    const carolPn = '5511777777777@s.whatsapp.net'
    const carolLidBase = '33333333333333@lid'

    const aliceWeb = await createDeviceClient(aliceWebPn, true)
    await aliceWeb.sock.updateCreds({
      registered: true,
      me: { id: aliceWebPn, lid: aliceLidWithDevice },
    })

    const alicePhone = await createDeviceClient(aliceLidBase)
    const aliceDesktop = await createDeviceClient(aliceLidDesktop)
    const bobPhone = await createDeviceClient(bobLidBase)
    const bobWeb = await createDeviceClient(bobLidWeb)
    const carolPhone = await createDeviceClient(carolLidBase)

    // Pré-popula apenas Carol no lidMapping; Bob NÃO está no cache (deve consultar onWhatsApp)
    await aliceWeb.sock.signalRepository!.lidMapping.storeLIDPNMapping(carolLidBase, carolPn)

    const deviceAuthByJid: Record<string, AuthenticationState> = {
      [aliceLidBase]: alicePhone.auth,
      [aliceLidDesktop]: aliceDesktop.auth,
      [bobLidBase]: bobPhone.auth,
      [bobLidWeb]: bobWeb.auth,
      [carolLidBase]: carolPhone.auth,
    }

    const deviceMap: Record<string, number[]> = {
      [aliceLidBase]: [0, 7, 15],
      [bobLidBase]: [0, 12],
      [carolLidBase]: [0],
    }

    let onWhatsAppQueries = 0
    const queriedUsyncJids: string[][] = []
    const queriedPreKeyJids: string[][] = []
    const sentMessages: BinaryNode[] = []

    vi.spyOn(aliceWeb.sock.socket, 'sendNode').mockImplementation((node: BinaryNode) => {
      if (node.tag === 'iq' && node.attrs.xmlns === 'usync') {
        const usyncNode = BinaryProtocol.getChildNode(node, 'usync')!
        const queryNode = BinaryProtocol.getChildNode(usyncNode, 'query')!

        if (BinaryProtocol.getChildNode(queryNode, 'contact')) {
          onWhatsAppQueries++
          queueMicrotask(() => {
            aliceWeb.sock.socket.emit(
              'node',
              BinaryProtocol.createNode('iq', { id: String(node.attrs.id), type: 'result' }, [
                BinaryProtocol.createNode('usync', { mode: 'query', last: 'true' }, [
                  BinaryProtocol.createNode('list', {}, [
                    BinaryProtocol.createNode('user', { jid: bobPn }, [
                      BinaryProtocol.createNode('contact', { type: 'in' }),
                      BinaryProtocol.createNode('lid', { val: bobLidBase }),
                    ]),
                  ]),
                ]),
              ])
            )
          })
          return
        }

        const listNode = BinaryProtocol.getChildNode(usyncNode, 'list')!
        const requestedUsers = BinaryProtocol.getChildrenNodes(listNode, 'user').map((u) =>
          String(u.attrs.jid)
        )
        queriedUsyncJids.push(requestedUsers)

        queueMicrotask(() => {
          aliceWeb.sock.socket.emit(
            'node',
            BinaryProtocol.createNode('iq', { id: String(node.attrs.id), type: 'result' }, [
              BinaryProtocol.createNode('usync', { mode: 'query', last: 'true' }, [
                BinaryProtocol.createNode(
                  'list',
                  {},
                  requestedUsers.map((uJid) =>
                    BinaryProtocol.createNode('user', { jid: uJid }, [
                      BinaryProtocol.createNode('devices', {}, [
                        BinaryProtocol.createNode(
                          'device-list',
                          {},
                          (deviceMap[uJid] ?? [0]).map((id) =>
                            BinaryProtocol.createNode('device', { id: String(id) })
                          )
                        ),
                      ]),
                    ])
                  )
                ),
              ]),
            ])
          )
        })
        return
      }

      if (node.tag === 'iq' && node.attrs.xmlns === 'encrypt') {
        const keyNode = BinaryProtocol.getChildNode(node, 'key')!
        const requested = BinaryProtocol.getChildrenNodes(keyNode, 'user').map((u) =>
          String(u.attrs.jid)
        )
        queriedPreKeyJids.push(requested)

        queueMicrotask(() => {
          aliceWeb.sock.socket.emit(
            'node',
            BinaryProtocol.createNode('iq', { id: String(node.attrs.id), type: 'result' }, [
              BinaryProtocol.createNode(
                'list',
                {},
                requested
                  .filter((jid) => Boolean(deviceAuthByJid[jid]))
                  .map((jid) => buildPreKeyUserNode(jid, deviceAuthByJid[jid]!))
              ),
            ])
          )
        })
        return
      }

      if (node.tag === 'message') {
        sentMessages.push(node)
      }
    })

    // 1. Envio para Bob (PN sem cache): deve consultar onWhatsApp, popular lidMapping e usar @lid em getUSyncDevices e fetchPreKeyBundles
    await aliceWeb.sock.sendMessage(bobPn, 'Olá Bob via LID!')
    expect(onWhatsAppQueries).toBe(1)
    expect(await aliceWeb.sock.signalRepository!.lidMapping.getLIDForPN(bobPn)).toBe(bobLidBase)
    expect(queriedUsyncJids[0]).toEqual([bobLidBase, aliceLidBase])
    expect(queriedPreKeyJids[0]).toEqual([
      bobLidBase,
      bobLidWeb,
      aliceLidBase,
      aliceLidDesktop,
    ])

    const toNodesBob = BinaryProtocol.getChildrenNodes(
      BinaryProtocol.getChildNode(sentMessages[0]!, 'participants')!,
      'to'
    )
    expect(toNodesBob.map((t) => t.attrs.jid)).toEqual([
      bobLidBase,
      bobLidWeb,
      aliceLidBase,
      aliceLidDesktop,
    ])

    // 2. Segunda mensagem para Bob: reutiliza cache lidMapping sem chamar onWhatsApp novamente
    await aliceWeb.sock.sendMessage(bobPn, 'Segunda para Bob!')
    expect(onWhatsAppQueries).toBe(1)

    // 3. Envio para Carol (já presente em lidMapping): NÃO chama onWhatsApp e consulta @lid direto
    await aliceWeb.sock.sendMessage(carolPn, 'Olá Carol!')
    expect(onWhatsAppQueries).toBe(1)
    expect(queriedUsyncJids[1]).toEqual([carolLidBase])
    expect(queriedPreKeyJids[1]).toEqual([carolLidBase])

    // 4. Self-chat usando próprio PN: deve priorizar meLidBaseJid (já em cache de dispositivos) sem chamar onWhatsApp
    await aliceWeb.sock.sendMessage('5511999999999@s.whatsapp.net', 'Nota para mim mesmo!')
    expect(onWhatsAppQueries).toBe(1)
    const toNodesSelf = BinaryProtocol.getChildrenNodes(
      BinaryProtocol.getChildNode(sentMessages[3]!, 'participants')!,
      'to'
    )
    expect(toNodesSelf.map((t) => t.attrs.jid)).toEqual([aliceLidBase, aliceLidDesktop])
  })

  it('deve preferir p.lid, lidMapping.getLIDForPN(p.id) e meLidBaseJid ao montar participantUserJids em grupos', async () => {
    const groupId = '120363042000000999@g.us'
    const aliceWebPn = '5511999999999:7@s.whatsapp.net'
    const alicePnBase = '5511999999999@s.whatsapp.net'
    const aliceLidBase = '11111111111111@lid'
    const bobPn = '5511888888888@s.whatsapp.net'
    const bobLidBase = '22222222222222@lid'
    const carolPn = '5511777777777@s.whatsapp.net'
    const carolLidBase = '33333333333333@lid'
    const davePn = '5511666666666@s.whatsapp.net'

    const aliceWeb = await createDeviceClient(aliceWebPn, true)
    // Simula creds.me.lid sem sufixo :device enquanto me.id tem :7
    await aliceWeb.sock.updateCreds({
      registered: true,
      me: { id: aliceWebPn, lid: aliceLidBase },
    })
    const alicePhone = await createDeviceClient(aliceLidBase)
    const bobPhone = await createDeviceClient(bobLidBase)
    const carolPhone = await createDeviceClient(carolLidBase)
    const davePhone = await createDeviceClient(davePn)

    // Carol só está no lidMapping (não veio com atributo lid no metadata do grupo)
    await aliceWeb.sock.signalRepository!.lidMapping.storeLIDPNMapping(carolLidBase, carolPn)

    const deviceAuthByJid: Record<string, AuthenticationState> = {
      [aliceLidBase]: alicePhone.auth,
      [bobLidBase]: bobPhone.auth,
      [carolLidBase]: carolPhone.auth,
      [davePn]: davePhone.auth,
    }

    const deviceMap: Record<string, number[]> = {
      [aliceLidBase]: [0, 7],
      [bobLidBase]: [0],
      [carolLidBase]: [0],
      [davePn]: [0],
    }

    const queriedUsyncJids: string[][] = []
    const queriedPreKeyJids: string[][] = []
    const sentMessages: BinaryNode[] = []

    vi.spyOn(aliceWeb.sock.socket, 'sendNode').mockImplementation((node: BinaryNode) => {
      if (node.tag === 'iq' && node.attrs.xmlns === 'w:g2') {
        queueMicrotask(() => {
          aliceWeb.sock.socket.emit(
            'node',
            BinaryProtocol.createNode('iq', { id: String(node.attrs.id), type: 'result' }, [
              BinaryProtocol.createNode('group', { id: groupId, subject: 'Grupo LID' }, [
                // Alice aparece como PN sem atributo lid -> deve virar meLidBaseJid sem duplicar!
                BinaryProtocol.createNode('participant', { jid: alicePnBase }),
                // Bob traz atributo lid no metadata -> deve preferir p.lid
                BinaryProtocol.createNode('participant', { jid: bobPn, lid: bobLidBase }),
                // Carol vem só como PN -> deve resolver via lidMapping.getLIDForPN
                BinaryProtocol.createNode('participant', { jid: carolPn }),
                // Dave sem lid e sem lidMapping -> fallback para PN
                BinaryProtocol.createNode('participant', { jid: davePn }),
              ]),
            ])
          )
        })
        return
      }

      if (node.tag === 'iq' && node.attrs.xmlns === 'usync') {
        const listNode = BinaryProtocol.getChildNode(
          BinaryProtocol.getChildNode(node, 'usync')!,
          'list'
        )!
        const requestedUsers = BinaryProtocol.getChildrenNodes(listNode, 'user').map((u) =>
          String(u.attrs.jid)
        )
        queriedUsyncJids.push(requestedUsers)
        queueMicrotask(() => {
          aliceWeb.sock.socket.emit(
            'node',
            BinaryProtocol.createNode('iq', { id: String(node.attrs.id), type: 'result' }, [
              BinaryProtocol.createNode('usync', { mode: 'query', last: 'true' }, [
                BinaryProtocol.createNode(
                  'list',
                  {},
                  requestedUsers.map((uJid) =>
                    BinaryProtocol.createNode('user', { jid: uJid }, [
                      BinaryProtocol.createNode('devices', {}, [
                        BinaryProtocol.createNode(
                          'device-list',
                          {},
                          (deviceMap[uJid] ?? [0]).map((id) =>
                            BinaryProtocol.createNode('device', { id: String(id) })
                          )
                        ),
                      ]),
                    ])
                  )
                ),
              ]),
            ])
          )
        })
        return
      }

      if (node.tag === 'iq' && node.attrs.xmlns === 'encrypt') {
        const keyNode = BinaryProtocol.getChildNode(node, 'key')!
        const requested = BinaryProtocol.getChildrenNodes(keyNode, 'user').map((u) =>
          String(u.attrs.jid)
        )
        queriedPreKeyJids.push(requested)
        queueMicrotask(() => {
          aliceWeb.sock.socket.emit(
            'node',
            BinaryProtocol.createNode('iq', { id: String(node.attrs.id), type: 'result' }, [
              BinaryProtocol.createNode(
                'list',
                {},
                requested
                  .filter((jid) => Boolean(deviceAuthByJid[jid]))
                  .map((jid) => buildPreKeyUserNode(jid, deviceAuthByJid[jid]!))
              ),
            ])
          )
        })
        return
      }

      if (node.tag === 'message') {
        sentMessages.push(node)
      }
    })

    await aliceWeb.sock.sendMessage(groupId, 'Olá grupo com LID!')

    expect(queriedUsyncJids[0]).toEqual([aliceLidBase, bobLidBase, carolLidBase, davePn])
    // Alice:7 (próprio dispositivo atual via me.id :7 + me.lid) deve ser excluída; Alice:0 (celular) deve ser incluída!
    expect(queriedPreKeyJids[0]).toEqual([aliceLidBase, bobLidBase, carolLidBase, davePn])

    const toNodes = BinaryProtocol.getChildrenNodes(
      BinaryProtocol.getChildNode(sentMessages[0]!, 'participants')!,
      'to'
    )
    expect(toNodes.map((t) => t.attrs.jid)).toEqual([
      aliceLidBase,
      bobLidBase,
      carolLidBase,
      davePn,
    ])
  })

  it('fetchPreKeyBundles deve traduzir @s.whatsapp.net para @lid preservando :device, indexar por ambos os JIDs e fazer fallback individual em IQ 400', async () => {
    const meWebPn = '5527999999999:7@s.whatsapp.net'
    const meOtherDevicePn = '5527999999999:33@s.whatsapp.net'
    const meLid = '11111111111111:7@lid'
    const meOtherDeviceLid = '11111111111111:33@lid'

    const bobPrimaryPn = '5511888888888@s.whatsapp.net'
    const bobPrimaryLid = '22222222222222@lid'
    const bobStaleDevicePn = '5511888888888:99@s.whatsapp.net'
    const bobStaleDeviceLid = '22222222222222:99@lid'

    const alice = await createDeviceClient(meWebPn, true)
    await alice.sock.updateCreds({
      registered: true,
      me: { id: meWebPn, lid: meLid },
    })

    const aliceOtherDevice = await createDeviceClient(meOtherDeviceLid)
    const bobPrimary = await createDeviceClient(bobPrimaryLid)

    // Popula mapeamento LID <-> PN apenas para Bob; o próprio usuário usa creds.me.lid
    await alice.sock.signalRepository!.lidMapping.storeLIDPNMapping(bobPrimaryLid, bobPrimaryPn)

    const validAuthByLid: Record<string, AuthenticationState> = {
      [meOtherDeviceLid]: aliceOtherDevice.auth,
      [bobPrimaryLid]: bobPrimary.auth,
    }

    const queriedEncryptBatches: string[][] = []

    vi.spyOn(alice.sock.socket, 'sendNode').mockImplementation((node: BinaryNode) => {
      if (node.tag === 'iq' && node.attrs.xmlns === 'encrypt') {
        const keyNode = BinaryProtocol.getChildNode(node, 'key')!
        const requested = BinaryProtocol.getChildrenNodes(keyNode, 'user').map((u) =>
          String(u.attrs.jid)
        )
        queriedEncryptBatches.push(requested)

        queueMicrotask(() => {
          // Simula servidor WhatsApp retornando IQ 400 sempre que o dispositivo expirado (:99) está na consulta
          if (requested.includes(bobStaleDeviceLid)) {
            alice.sock.socket.emit(
              'node',
              BinaryProtocol.createNode('iq', { id: String(node.attrs.id), type: 'error' }, [
                BinaryProtocol.createNode('error', { code: '400', text: 'bad-request' }),
              ])
            )
            return
          }

          alice.sock.socket.emit(
            'node',
            BinaryProtocol.createNode('iq', { id: String(node.attrs.id), type: 'result' }, [
              BinaryProtocol.createNode(
                'list',
                {},
                requested
                  .filter((j) => Boolean(validAuthByLid[j]))
                  .map((j) => buildPreKeyUserNode(j, validAuthByLid[j]!))
              ),
            ])
          )
        })
      }
    })

    const bundles = await alice.sock.fetchPreKeyBundles([
      meOtherDevicePn,
      bobPrimaryPn,
      bobStaleDevicePn,
    ])

    // 1º lote com os 3 dispositivos já traduzidos para @lid preservando :device -> recebe IQ 400
    // Em seguida, fallback individual para cada um dos 3 dispositivos
    expect(queriedEncryptBatches).toEqual([
      [meOtherDeviceLid, bobPrimaryLid, bobStaleDeviceLid],
      [meOtherDeviceLid],
      [bobPrimaryLid],
      [bobStaleDeviceLid],
    ])

    // Bundles válidos devem estar indexados tanto pelo @lid quanto pelo JID original solicitado
    expect(bundles[meOtherDeviceLid]).toBeDefined()
    expect(bundles[meOtherDevicePn]).toBe(bundles[meOtherDeviceLid])
    expect(bundles[bobPrimaryLid]).toBeDefined()
    expect(bundles[bobPrimaryPn]).toBe(bundles[bobPrimaryLid])

    // Dispositivo inválido/expirado (:99) é ignorado sem derrubar os válidos
    expect(bundles[bobStaleDeviceLid]).toBeUndefined()
    expect(bundles[bobStaleDevicePn]).toBeUndefined()

    // Quando há apenas 1 dispositivo e retorna IQ 400, deve propagar o erro sem retry redundante
    queriedEncryptBatches.length = 0
    await expect(alice.sock.fetchPreKeyBundles([bobStaleDevicePn])).rejects.toThrow('(400)')
    expect(queriedEncryptBatches).toEqual([[bobStaleDeviceLid]])
  })

  it('parseUSyncDevicesResponse deve filtrar dispositivos hospedados (is_hosted="true" ou id="99")', () => {
    const iqNode = BinaryProtocol.createNode('iq', { id: 'usync-hosted', type: 'result' }, [
      BinaryProtocol.createNode('usync', { mode: 'query', last: 'true' }, [
        BinaryProtocol.createNode('list', {}, [
          BinaryProtocol.createNode('user', { jid: '5511888888888@s.whatsapp.net' }, [
            BinaryProtocol.createNode('devices', {}, [
              BinaryProtocol.createNode('device-list', {}, [
                BinaryProtocol.createNode('device', { id: '0' }),
                BinaryProtocol.createNode('device', { id: '12', 'key-index': '2' }),
                BinaryProtocol.createNode('device', { id: '99', 'key-index': '3' }),
                BinaryProtocol.createNode('device', { id: '42', is_hosted: 'true' }),
              ]),
            ]),
          ]),
          BinaryProtocol.createNode('user', { jid: '22222222222222@lid' }, [
            BinaryProtocol.createNode('devices', {}, [
              BinaryProtocol.createNode('device-list', {}, [
                BinaryProtocol.createNode('device', { id: '0' }),
                BinaryProtocol.createNode('device', { id: '99', is_hosted: 'true' }),
              ]),
            ]),
          ]),
        ]),
      ]),
    ])

    const parsed = parseUSyncDevicesResponse(iqNode)
    expect(parsed).toEqual({
      '5511888888888@s.whatsapp.net': [
        '5511888888888@s.whatsapp.net',
        '5511888888888:12@s.whatsapp.net',
      ],
      '22222222222222@lid': ['22222222222222@lid'],
    })
  })

  it('deve usar @lid consistente para SenderKey em grupos, invalidar sender-key-memory seletivamente em <notification type="devices"> e limpar @lid e PN em w:gp2 remove', async () => {
    const groupId = '120363042000001234@g.us'
    const aliceWebPn = '5511999999999:7@s.whatsapp.net'
    const alicePnBase = '5511999999999@s.whatsapp.net'
    const aliceLidBase = '11111111111111@lid'
    const aliceLidWeb = '11111111111111:7@lid'

    const bobPn = '5511888888888@s.whatsapp.net'
    const bobLidBase = '22222222222222@lid'
    const bobLidDevice2 = '22222222222222:2@lid'
    const carolLidBase = '33333333333333@lid'

    const aliceWeb = await createDeviceClient(aliceWebPn, true)
    await aliceWeb.sock.updateCreds({
      registered: true,
      me: { id: aliceWebPn, lid: aliceLidBase },
    })
    const bobPhone = await createDeviceClient(bobLidBase)
    const bobTablet = await createDeviceClient(bobLidDevice2)
    const carolPhone = await createDeviceClient(carolLidBase)

    await aliceWeb.sock.signalRepository!.lidMapping.storeLIDPNMapping(bobLidBase, bobPn)

    const deviceAuthByJid: Record<string, AuthenticationState> = {
      [bobLidBase]: bobPhone.auth,
      [bobLidDevice2]: bobTablet.auth,
      [carolLidBase]: carolPhone.auth,
    }

    let bobDevices = [0]
    const sentMessages: BinaryNode[] = []

    vi.spyOn(aliceWeb.sock.socket, 'sendNode').mockImplementation((node: BinaryNode) => {
      if (node.tag === 'iq' && node.attrs.xmlns === 'w:g2') {
        queueMicrotask(() => {
          aliceWeb.sock.socket.emit(
            'node',
            BinaryProtocol.createNode('iq', { id: String(node.attrs.id), type: 'result' }, [
              BinaryProtocol.createNode('group', { id: groupId, subject: 'Grupo SK LID' }, [
                BinaryProtocol.createNode('participant', { jid: alicePnBase, lid: aliceLidBase }),
                BinaryProtocol.createNode('participant', { jid: bobPn, lid: bobLidBase }),
                BinaryProtocol.createNode('participant', { jid: carolLidBase, lid: carolLidBase }),
              ]),
            ])
          )
        })
        return
      }

      if (node.tag === 'iq' && node.attrs.xmlns === 'usync') {
        const listNode = BinaryProtocol.getChildNode(
          BinaryProtocol.getChildNode(node, 'usync')!,
          'list'
        )!
        const requestedUsers = BinaryProtocol.getChildrenNodes(listNode, 'user').map((u) =>
          String(u.attrs.jid)
        )
        queueMicrotask(() => {
          aliceWeb.sock.socket.emit(
            'node',
            BinaryProtocol.createNode('iq', { id: String(node.attrs.id), type: 'result' }, [
              BinaryProtocol.createNode('usync', { mode: 'query', last: 'true' }, [
                BinaryProtocol.createNode(
                  'list',
                  {},
                  requestedUsers.map((uJid) => {
                    const devs = uJid === bobLidBase ? bobDevices : uJid === aliceLidBase ? [7] : [0]
                    return BinaryProtocol.createNode('user', { jid: uJid }, [
                      BinaryProtocol.createNode('devices', {}, [
                        BinaryProtocol.createNode(
                          'device-list',
                          {},
                          devs.map((id) => BinaryProtocol.createNode('device', { id: String(id) }))
                        ),
                      ]),
                    ])
                  })
                ),
              ]),
            ])
          )
        })
        return
      }

      if (node.tag === 'iq' && node.attrs.xmlns === 'encrypt') {
        const keyNode = BinaryProtocol.getChildNode(node, 'key')!
        const requested = BinaryProtocol.getChildrenNodes(keyNode, 'user').map((u) =>
          String(u.attrs.jid)
        )
        queueMicrotask(() => {
          aliceWeb.sock.socket.emit(
            'node',
            BinaryProtocol.createNode('iq', { id: String(node.attrs.id), type: 'result' }, [
              BinaryProtocol.createNode(
                'list',
                {},
                requested
                  .filter((jid) => Boolean(deviceAuthByJid[jid]))
                  .map((jid) => buildPreKeyUserNode(jid, deviceAuthByJid[jid]!))
              ),
            ])
          )
        })
        return
      }

      if (node.tag === 'message') {
        sentMessages.push(node)
      }
    })

    // 1. Primeira mensagem: cria SenderKey sob `11111111111111:7@lid` e distribui para Bob:0 e Carol:0
    await aliceWeb.sock.sendMessage(groupId, 'Msg 1')
    const lidAddr = aliceWeb.sock.signalRepository!.jidToSignalAddress(aliceLidWeb)
    const pnAddr = aliceWeb.sock.signalRepository!.jidToSignalAddress(aliceWebPn)
    const skRecords = await aliceWeb.auth.keys.get('sender-key', [`${groupId}::${lidAddr}`])
    expect(skRecords[`${groupId}::${lidAddr}`]).toBeDefined()

    const toNodes1 = BinaryProtocol.getChildrenNodes(
      BinaryProtocol.getChildNode(sentMessages[0]!, 'participants')!,
      'to'
    )
    expect(toNodes1.map((t) => t.attrs.jid)).toEqual([bobLidBase, carolLidBase])

    // 2. Notificação `devices` para Bob (informado via PN) -> deve limpar apenas Bob de sender-key-memory, mantendo Carol
    bobDevices = [0, 2]
    aliceWeb.sock.socket.emit(
      'node',
      BinaryProtocol.createNode('notification', {
        id: 'NOTIF-DEV-BOB',
        from: bobPn,
        type: 'devices',
      })
    )
    await new Promise((r) => setTimeout(r, 30))

    const memAfterDevices = await aliceWeb.auth.keys.get<Record<string, boolean>>(
      'sender-key-memory',
      [groupId]
    )
    expect(memAfterDevices[groupId]).toEqual({ [carolLidBase]: true })

    // 3. Segunda mensagem: deve reenviar SKDM para Bob:0 e Bob:2, sem reenviar para Carol:0
    await aliceWeb.sock.sendMessage(groupId, 'Msg 2')
    const toNodes2 = BinaryProtocol.getChildrenNodes(
      BinaryProtocol.getChildNode(sentMessages[1]!, 'participants')!,
      'to'
    )
    expect(toNodes2.map((t) => t.attrs.jid)).toEqual([bobLidBase, bobLidDevice2])

    // 4. Evento `w:gp2` action="remove": deve invalidar sender-key tanto para @lid quanto para PN e limpar sender-key-memory
    await aliceWeb.auth.keys.set({
      'sender-key': { [`${groupId}::${pnAddr}`]: { dummy: true } },
    })
    aliceWeb.sock.socket.emit(
      'node',
      BinaryProtocol.createNode(
        'notification',
        { id: 'NOTIF-GP2-RM', from: groupId, type: 'w:gp2', participant: alicePnBase },
        [
          BinaryProtocol.createNode('remove', {}, [
            BinaryProtocol.createNode('participant', { jid: bobPn }),
          ]),
        ]
      )
    )
    await new Promise((r) => setTimeout(r, 30))

    const afterRemoveSk = await aliceWeb.auth.keys.get('sender-key', [
      `${groupId}::${lidAddr}`,
      `${groupId}::${pnAddr}`,
    ])
    const afterRemoveMem = await aliceWeb.auth.keys.get('sender-key-memory', [groupId])
    expect(afterRemoveSk[`${groupId}::${lidAddr}`]).toBeUndefined()
    expect(afterRemoveSk[`${groupId}::${pnAddr}`]).toBeUndefined()
    expect(afterRemoveMem[groupId]).toBeUndefined()
  })
})
