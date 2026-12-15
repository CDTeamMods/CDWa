import { describe, it, expect, vi, afterEach } from 'vitest'
import { promises as fs } from 'fs'
import os from 'os'
import path from 'path'
import makeWASocket, {
  useSecureAuthState,
  BinaryProtocol,
  decodeWAMessage,
  encodeBigEndian,
  unpadRandomMax16,
  type AuthenticationState,
  type BinaryNode,
  type LIDPNPair,
} from '../src/index.js'

const tempDirs: string[] = []

async function createTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cdwa-queries-test-'))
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

describe('WhatsAppClient Query & Group Methods', () => {
  it('deve verificar números via onWhatsApp(), resolver JID oficial e persistir mapeamento LID <-> PN', async () => {
    const dir = await createTempDir()
    const auth = await useSecureAuthState(dir)
    const sock = makeWASocket({ auth })

    const sentNodes: BinaryNode[] = []
    vi.spyOn(sock.socket, 'sendNode').mockImplementation((node: BinaryNode) => {
      sentNodes.push(node)
      queueMicrotask(() => {
        sock.socket.emit(
          'node',
          BinaryProtocol.createNode('iq', { id: String(node.attrs.id), type: 'result' }, [
            BinaryProtocol.createNode('usync', {}, [
              BinaryProtocol.createNode('list', {}, [
                BinaryProtocol.createNode('user', { jid: '5511999999999@s.whatsapp.net' }, [
                  BinaryProtocol.createNode('contact', { type: 'in' }),
                  BinaryProtocol.createNode('lid', { val: '1010202030@lid' }),
                ]),
                BinaryProtocol.createNode('user', { jid: '5511000000000@s.whatsapp.net' }, [
                  BinaryProtocol.createNode('contact', { type: 'out' }),
                ]),
              ]),
            ]),
          ])
        )
      })
    })

    const mappings: LIDPNPair[] = []
    sock.on('lid-mapping.update', (m: LIDPNPair) => mappings.push(m))

    const results = await sock.onWhatsApp('+55 (11) 99999-9999', '5511000000000')

    expect(sentNodes).toHaveLength(1)
    expect(sentNodes[0]!.attrs.xmlns).toBe('usync')
    expect(results).toEqual([
      { exists: true, jid: '5511999999999@s.whatsapp.net', lid: '1010202030@lid' },
      { exists: false, jid: '5511000000000@s.whatsapp.net' },
    ])

    // Mapeamento LID descoberto deve estar salvo e emitido
    expect(await sock.signalRepository!.lidMapping.getPNForLID('1010202030@lid')).toBe(
      '5511999999999@s.whatsapp.net'
    )
    expect(mappings).toContainEqual({
      lid: '1010202030@lid',
      pn: '5511999999999@s.whatsapp.net',
    })
  })

  it('deve obter URL da foto em profilePictureUrl() e retornar undefined quando privado/inexistente (404/401)', async () => {
    const dir = await createTempDir()
    const auth = await useSecureAuthState(dir)
    const sock = makeWASocket({ auth })

    let mode: 'ok' | 'not-found' = 'ok'
    const sentNodes: BinaryNode[] = []

    vi.spyOn(sock.socket, 'sendNode').mockImplementation((node: BinaryNode) => {
      sentNodes.push(node)
      queueMicrotask(() => {
        if (mode === 'ok') {
          sock.socket.emit(
            'node',
            BinaryProtocol.createNode('iq', { id: String(node.attrs.id), type: 'result' }, [
              BinaryProtocol.createNode('picture', {
                id: 'pic-1',
                type: 'image',
                url: 'https://pps.whatsapp.net/v/t61.24694-24/avatar.jpg',
              }),
            ])
          )
        } else {
          sock.socket.emit(
            'node',
            BinaryProtocol.createNode('iq', { id: String(node.attrs.id), type: 'error' }, [
              BinaryProtocol.createNode('error', { code: '404', text: 'item-not-found' }),
            ])
          )
        }
      })
    })

    const url = await sock.profilePictureUrl('5511999999999:12@s.whatsapp.net', 'image')
    expect(url).toBe('https://pps.whatsapp.net/v/t61.24694-24/avatar.jpg')
    expect(sentNodes[0]!.attrs.xmlns).toBe('w:profile:picture')
    expect(sentNodes[0]!.attrs.target).toBe('5511999999999@s.whatsapp.net')

    mode = 'not-found'
    const missing = await sock.profilePictureUrl('5511888888888@s.whatsapp.net', 'image')
    expect(missing).toBeUndefined()
  })

  it('deve consultar groupMetadata() com participantes, descrição, flags e mapeamentos LID', async () => {
    const dir = await createTempDir()
    const auth = await useSecureAuthState(dir)
    const sock = makeWASocket({ auth })

    const groupJid = '120363042000000000@g.us'
    vi.spyOn(sock.socket, 'sendNode').mockImplementation((node: BinaryNode) => {
      expect(node.attrs.to).toBe(groupJid)
      expect(node.attrs.xmlns).toBe('w:g2')
      queueMicrotask(() => {
        sock.socket.emit(
          'node',
          BinaryProtocol.createNode('iq', { id: String(node.attrs.id), type: 'result' }, [
            BinaryProtocol.createNode(
              'group',
              {
                id: '120363042000000000',
                subject: 'Equipe Comercial CRM',
                s_o: '5511999999999@s.whatsapp.net',
                s_t: '1733000100',
                creation: '1730000000',
                creator: '5511999999999@s.whatsapp.net',
                size: '2',
              },
              [
                BinaryProtocol.createNode('locked'),
                BinaryProtocol.createNode('announcement'),
                BinaryProtocol.createNode('ephemeral', { expiration: '86400' }),
                BinaryProtocol.createNode(
                  'description',
                  { id: 'desc-1', participant: '5511999999999@s.whatsapp.net' },
                  [BinaryProtocol.createNode('body', {}, 'Canal interno de atendimento')]
                ),
                BinaryProtocol.createNode('participant', {
                  jid: '5511999999999@s.whatsapp.net',
                  type: 'superadmin',
                  lid: '777000111@lid',
                }),
                BinaryProtocol.createNode('participant', {
                  jid: '888000222@lid',
                  type: 'admin',
                  phone_number: '5511888888888@s.whatsapp.net',
                }),
              ]
            ),
          ])
        )
      })
    })

    const meta = await sock.groupMetadata(groupJid)
    expect(meta.id).toBe(groupJid)
    expect(meta.subject).toBe('Equipe Comercial CRM')
    expect(meta.desc).toBe('Canal interno de atendimento')
    expect(meta.descId).toBe('desc-1')
    expect(meta.restrict).toBe(true)
    expect(meta.announce).toBe(true)
    expect(meta.ephemeralDuration).toBe(86400)
    expect(meta.size).toBe(2)
    expect(meta.participants).toEqual([
      {
        id: '5511999999999@s.whatsapp.net',
        admin: 'superadmin',
        lid: '777000111@lid',
      },
      {
        id: '888000222@lid',
        admin: 'admin',
        phoneNumber: '5511888888888@s.whatsapp.net',
      },
    ])

    // Participantes com LID <-> PN devem ter sido registrados automaticamente
    expect(await sock.signalRepository!.lidMapping.getPNForLID('888000222@lid')).toBe(
      '5511888888888@s.whatsapp.net'
    )
    expect(await sock.signalRepository!.lidMapping.getLIDForPN('5511999999999@s.whatsapp.net')).toBe(
      '777000111@lid'
    )
  })

  it('deve listar todos os grupos via groupFetchAllParticipating() e permitir sair via groupLeave()', async () => {
    const dir = await createTempDir()
    const auth = await useSecureAuthState(dir)
    const sock = makeWASocket({ auth })

    const sentNodes: BinaryNode[] = []
    vi.spyOn(sock.socket, 'sendNode').mockImplementation((node: BinaryNode) => {
      sentNodes.push(node)
      queueMicrotask(() => {
        if (BinaryProtocol.getChildNode(node, 'participating')) {
          sock.socket.emit(
            'node',
            BinaryProtocol.createNode('iq', { id: String(node.attrs.id), type: 'result' }, [
              BinaryProtocol.createNode('groups', {}, [
                BinaryProtocol.createNode('group', { id: '111111@g.us', subject: 'Grupo A' }, [
                  BinaryProtocol.createNode('participant', { jid: '5511999999999@s.whatsapp.net' }),
                ]),
                BinaryProtocol.createNode('group', { id: '222222', subject: 'Grupo B' }, []),
              ]),
            ])
          )
        } else {
          sock.socket.emit(
            'node',
            BinaryProtocol.createNode('iq', { id: String(node.attrs.id), type: 'result' })
          )
        }
      })
    })

    const groups = await sock.groupFetchAllParticipating()
    expect(Object.keys(groups)).toEqual(['111111@g.us', '222222@g.us'])
    expect(groups['111111@g.us']!.subject).toBe('Grupo A')
    expect(groups['222222@g.us']!.subject).toBe('Grupo B')

    await sock.groupLeave('111111@g.us')
    const leaveIq = sentNodes[1]!
    expect(leaveIq.attrs.to).toBe('@g.us')
    expect(leaveIq.attrs.type).toBe('set')
    expect(leaveIq.attrs.xmlns).toBe('w:g2')
    const leaveChild = BinaryProtocol.getChildNode(leaveIq, 'leave')
    expect(BinaryProtocol.getChildNode(leaveChild!, 'group')?.attrs.id).toBe('111111@g.us')

    await expect(sock.groupLeave('5511999999999@s.whatsapp.net')).rejects.toThrow('Invalid group JID')
  })

  it('deve respeitar defaultQueryTimeoutMs configurável e timeoutMs opcional em groupFetchAllParticipating()', async () => {
    const dir = await createTempDir()
    const auth = await useSecureAuthState(dir)
    const sock = makeWASocket({ auth, defaultQueryTimeoutMs: 120 })

    vi.spyOn(sock.socket, 'sendNode').mockImplementation(() => {
      // Sem resposta simulada -> deve disparar timeout configurado
    })

    await expect(sock.groupFetchAllParticipating()).rejects.toThrow(/timed out after 120ms/)
    await expect(sock.groupFetchAllParticipating(50)).rejects.toThrow(/timed out after 50ms/)
  })

  it('deve aguardar stanza <success> e enviar passive/active IQ antes de emitir connection: open', async () => {
    const dir = await createTempDir()
    const auth = await useSecureAuthState(dir)
    const sock = makeWASocket({ auth })
    await sock.updateCreds({
      registered: true,
      me: { id: '5511999999999:5@s.whatsapp.net' },
    })

    const sentNodes: BinaryNode[] = []
    vi.spyOn(sock.socket, 'sendNode').mockImplementation((node: BinaryNode) => {
      sentNodes.push(node)
      queueMicrotask(() => {
        if (node.attrs.xmlns === 'encrypt' && BinaryProtocol.getChildNode(node, 'count')) {
          sock.socket.emit(
            'node',
            BinaryProtocol.createNode('iq', { id: String(node.attrs.id), type: 'result' }, [
              BinaryProtocol.createNode('count', { value: '30' }),
            ])
          )
        } else if (node.attrs.xmlns === 'passive') {
          sock.socket.emit(
            'node',
            BinaryProtocol.createNode('iq', { id: String(node.attrs.id), type: 'result' })
          )
        }
      })
    })

    const updates: Array<{ connection?: string; isNewLogin?: boolean }> = []
    const opened = new Promise<void>((resolve) => {
      sock.on('connection.update', (u) => {
        updates.push(u)
        if (u.connection === 'open') resolve()
      })
    })

    // handshake.complete NÃO deve emitir connection: 'open' prematuramente antes de <success>
    sock.socket.emit('handshake.complete')
    await new Promise((r) => setTimeout(r, 20))
    expect(updates).toEqual([])

    // Quando o servidor envia <success>, o cliente verifica prekeys, envia passive/active e só então abre
    sock.socket.emit('node', BinaryProtocol.createNode('success', { lid: '999888777@lid' }))
    await opened

    expect(sentNodes.some((n) => n.attrs.xmlns === 'passive' && Boolean(BinaryProtocol.getChildNode(n, 'active')))).toBe(true)
    expect(updates).toEqual([{ connection: 'open', isNewLogin: false }])
    expect(auth.creds.me?.lid).toBe('999888777@lid')
  })

  it('deve realizar retry com log de debug quando sendPassiveIq(active) falhar inicialmente antes de ter sucesso', async () => {
    const dir = await createTempDir()
    const auth = await useSecureAuthState(dir)
    const sock = makeWASocket({ auth })
    await sock.updateCreds({
      registered: true,
      me: { id: '5511999999999:5@s.whatsapp.net' },
    })

    let passiveAttempts = 0
    vi.spyOn(sock.socket, 'sendNode').mockImplementation((node: BinaryNode) => {
      queueMicrotask(() => {
        if (node.attrs.xmlns === 'encrypt' && BinaryProtocol.getChildNode(node, 'count')) {
          sock.socket.emit(
            'node',
            BinaryProtocol.createNode('iq', { id: String(node.attrs.id), type: 'result' }, [
              BinaryProtocol.createNode('count', { value: '30' }),
            ])
          )
        } else if (node.attrs.xmlns === 'passive') {
          passiveAttempts += 1
          if (passiveAttempts === 1) {
            sock.socket.emit(
              'node',
              BinaryProtocol.createNode('iq', { id: String(node.attrs.id), type: 'error' }, [
                BinaryProtocol.createNode('error', { code: '500', text: 'internal-server-error' }),
              ])
            )
          } else {
            sock.socket.emit(
              'node',
              BinaryProtocol.createNode('iq', { id: String(node.attrs.id), type: 'result' })
            )
          }
        }
      })
    })

    const debugLogs: string[] = []
    sock.on('debug', (msg: string) => debugLogs.push(msg))

    const opened = new Promise<void>((resolve) => {
      sock.on('connection.update', (u) => {
        if (u.connection === 'open') resolve()
      })
    })

    sock.socket.emit('node', BinaryProtocol.createNode('success'))
    await opened

    expect(passiveAttempts).toBe(2)
    expect(debugLogs.some((m) => m.includes("sendPassiveIq('active') attempt 1/3 failed"))).toBe(true)
    expect(debugLogs.some((m) => m.includes("sendPassiveIq('active') succeeded on attempt 2/3"))).toBe(true)
  })

  it('deve agendar reenvio em background se todas as tentativas iniciais de sendPassiveIq(active) falharem', async () => {
    vi.useFakeTimers()
    try {
      const dir = await createTempDir()
      const auth = await useSecureAuthState(dir)
      const sock = makeWASocket({ auth })
      await sock.updateCreds({
        registered: true,
        me: { id: '5511999999999:5@s.whatsapp.net' },
      })

      ;(sock.socket as unknown as { state: string }).state = 'open'

      let passiveAttempts = 0
      vi.spyOn(sock.socket, 'sendNode').mockImplementation((node: BinaryNode) => {
        queueMicrotask(() => {
          if (node.attrs.xmlns === 'encrypt' && BinaryProtocol.getChildNode(node, 'count')) {
            sock.socket.emit(
              'node',
              BinaryProtocol.createNode('iq', { id: String(node.attrs.id), type: 'result' }, [
                BinaryProtocol.createNode('count', { value: '30' }),
              ])
            )
          } else if (node.attrs.xmlns === 'passive') {
            passiveAttempts += 1
            if (passiveAttempts <= 3) {
              sock.socket.emit(
                'node',
                BinaryProtocol.createNode('iq', { id: String(node.attrs.id), type: 'error' }, [
                  BinaryProtocol.createNode('error', { code: '503', text: 'service-unavailable' }),
                ])
              )
            } else {
              sock.socket.emit(
                'node',
                BinaryProtocol.createNode('iq', { id: String(node.attrs.id), type: 'result' })
              )
            }
          }
        })
      })

      const debugLogs: string[] = []
      const errors: Error[] = []
      const updates: Array<{ connection?: string }> = []
      sock.on('debug', (msg: string) => debugLogs.push(msg))
      sock.on('error', (err: Error) => errors.push(err))
      sock.on('connection.update', (u) => updates.push(u))

      sock.socket.emit('node', BinaryProtocol.createNode('success'))

      await vi.advanceTimersByTimeAsync(700)

      expect(passiveAttempts).toBe(3)
      expect(updates).toEqual([{ connection: 'open', isNewLogin: false }])
      expect(errors).toHaveLength(1)
      expect(
        debugLogs.some((m) => m.includes("All 3 initial sendPassiveIq('active') attempts failed"))
      ).toBe(true)
      expect(
        debugLogs.some((m) => m.includes("Scheduling background sendPassiveIq('active') retry 1/5"))
      ).toBe(true)

      await vi.advanceTimersByTimeAsync(5000)

      expect(passiveAttempts).toBe(4)
      expect(
        debugLogs.some((m) => m.includes("Background sendPassiveIq('active') retry 1/5 succeeded"))
      ).toBe(true)

      sock.disconnect()
    } finally {
      vi.useRealTimers()
    }
  })

  it('deve enviar <presence type="available"/> global ao conectar por padrão e omitir quando markOnlineOnConnect: false', async () => {
    const dirDefault = await createTempDir()
    const authDefault = await useSecureAuthState(dirDefault)
    const sockDefault = makeWASocket({ auth: authDefault })
    await sockDefault.updateCreds({
      registered: true,
      me: { id: '5511999999999:5@s.whatsapp.net' },
    })

    const sentDefault: BinaryNode[] = []
    vi.spyOn(sockDefault.socket, 'sendNode').mockImplementation((node: BinaryNode) => {
      sentDefault.push(node)
      queueMicrotask(() => {
        if (node.attrs.xmlns === 'encrypt' && BinaryProtocol.getChildNode(node, 'count')) {
          sockDefault.socket.emit(
            'node',
            BinaryProtocol.createNode('iq', { id: String(node.attrs.id), type: 'result' }, [
              BinaryProtocol.createNode('count', { value: '30' }),
            ])
          )
        } else if (node.attrs.xmlns === 'passive') {
          sockDefault.socket.emit(
            'node',
            BinaryProtocol.createNode('iq', { id: String(node.attrs.id), type: 'result' })
          )
        }
      })
    })

    const openedDefault = new Promise<void>((resolve) => {
      sockDefault.on('connection.update', (u) => {
        if (u.connection === 'open') resolve()
      })
    })
    sockDefault.socket.emit('node', BinaryProtocol.createNode('success'))
    await openedDefault

    const presenceDefault = sentDefault.find((n) => n.tag === 'presence')
    expect(presenceDefault).toBeDefined()
    expect(presenceDefault?.attrs).toEqual({ type: 'available' })

    const dirOffline = await createTempDir()
    const authOffline = await useSecureAuthState(dirOffline)
    const sockOffline = makeWASocket({ auth: authOffline, markOnlineOnConnect: false })
    await sockOffline.updateCreds({
      registered: true,
      me: { id: '5511999999999:5@s.whatsapp.net' },
    })

    const sentOffline: BinaryNode[] = []
    vi.spyOn(sockOffline.socket, 'sendNode').mockImplementation((node: BinaryNode) => {
      sentOffline.push(node)
      queueMicrotask(() => {
        if (node.attrs.xmlns === 'encrypt' && BinaryProtocol.getChildNode(node, 'count')) {
          sockOffline.socket.emit(
            'node',
            BinaryProtocol.createNode('iq', { id: String(node.attrs.id), type: 'result' }, [
              BinaryProtocol.createNode('count', { value: '30' }),
            ])
          )
        } else if (node.attrs.xmlns === 'passive') {
          sockOffline.socket.emit(
            'node',
            BinaryProtocol.createNode('iq', { id: String(node.attrs.id), type: 'result' })
          )
        }
      })
    })

    const openedOffline = new Promise<void>((resolve) => {
      sockOffline.on('connection.update', (u) => {
        if (u.connection === 'open') resolve()
      })
    })
    sockOffline.socket.emit('node', BinaryProtocol.createNode('success'))
    await openedOffline

    expect(sentOffline.some((n) => n.tag === 'presence')).toBe(false)
  })

  it('deve buscar PreKeyBundle, cifrar como pkmsg e enviar solicitação HISTORY_SYNC_ON_DEMAND válida em fetchMessageHistory()', async () => {
    const buildPreKeyUserNode = (jid: string, deviceAuth: AuthenticationState): BinaryNode =>
      BinaryProtocol.createNode('user', { jid }, [
        BinaryProtocol.createNode(
          'registration',
          {},
          encodeBigEndian(deviceAuth.creds.registrationId, 4)
        ),
        BinaryProtocol.createNode('identity', {}, deviceAuth.creds.signedIdentityKey.public),
        BinaryProtocol.createNode('skey', {}, [
          BinaryProtocol.createNode(
            'id',
            {},
            encodeBigEndian(deviceAuth.creds.signedPreKey.keyId, 3)
          ),
          BinaryProtocol.createNode('value', {}, deviceAuth.creds.signedPreKey.public),
        ]),
      ])

    const dir = await createTempDir()
    const auth = await useSecureAuthState(dir)
    const sock = makeWASocket({ auth })
    await sock.updateCreds({
      registered: true,
      me: {
        id: '5511999999999:5@s.whatsapp.net',
        lid: '1010202030:5@lid',
      },
    })

    const primaryDir = await createTempDir()
    const primaryAuth = await useSecureAuthState(primaryDir)
    const primarySock = makeWASocket({ auth: primaryAuth })
    await primarySock.updateCreds({
      registered: true,
      me: {
        id: '5511999999999@s.whatsapp.net',
        lid: '1010202030@lid',
      },
    })

    const sentNodes: BinaryNode[] = []
    vi.spyOn(sock.socket, 'sendNode').mockImplementation((node: BinaryNode) => {
      sentNodes.push(node)
      if (node.tag === 'iq' && node.attrs.xmlns === 'encrypt') {
        const keyNode = BinaryProtocol.getChildNode(node, 'key')
        const requestedUsers = keyNode ? BinaryProtocol.getChildrenNodes(keyNode, 'user') : []
        const requestedJid = String(requestedUsers[0]?.attrs.jid ?? '')
        queueMicrotask(() => {
          sock.socket.emit(
            'node',
            BinaryProtocol.createNode('iq', { id: String(node.attrs.id), type: 'result' }, [
              BinaryProtocol.createNode('list', {}, [
                buildPreKeyUserNode(requestedJid, primaryAuth),
              ]),
            ])
          )
        })
      }
    })

    const reqId = await sock.fetchMessageHistory(
      80, // Deve limitar automaticamente a 50
      {
        remoteJid: '5511777777777@s.whatsapp.net',
        id: 'OLD-MSG-99',
        fromMe: false,
      },
      1733000000 // Em segundos -> deve converter para ms
    )

    expect(reqId).toMatch(/^3EB0/)
    const preKeyIq = sentNodes.find((n) => n.tag === 'iq' && n.attrs.xmlns === 'encrypt')
    expect(preKeyIq).toBeDefined()
    const preKeyUser = BinaryProtocol.getChildNode(
      BinaryProtocol.getChildNode(preKeyIq!, 'key')!,
      'user'
    )
    expect(preKeyUser?.attrs.jid).toBe('1010202030@lid')

    const messageNodes = sentNodes.filter((n) => n.tag === 'message')
    expect(messageNodes).toHaveLength(1)
    const peerNode = messageNodes[0]!
    expect(peerNode.attrs.id).toBe(reqId)
    expect(peerNode.attrs.to).toBe('5511999999999@s.whatsapp.net')
    expect(peerNode.attrs.type).toBe('text')
    expect(peerNode.attrs.category).toBe('peer')
    expect(peerNode.attrs.push_priority).toBe('high_force')
    expect(BinaryProtocol.getChildNode(peerNode, 'plaintext')).toBeUndefined()

    const encNode = BinaryProtocol.getChildNode(peerNode, 'enc')
    expect(encNode?.attrs.v).toBe('2')
    expect(encNode?.attrs.type).toBe('pkmsg')
    expect(encNode?.content).toBeInstanceOf(Uint8Array)

    const decryptedPadded = await primarySock.signalRepository!.decryptPreKeyWhisperMessage(
      '1010202030:5@lid',
      encNode!.content as Uint8Array,
      primaryAuth.creds
    )
    const decoded = decodeWAMessage(unpadRandomMax16(decryptedPadded))
    expect(decoded.protocolMessage?.type).toBe(16)
    expect(
      decoded.protocolMessage?.peerDataOperationRequestMessage?.peerDataOperationRequestType
    ).toBe(1)
    expect(
      decoded.protocolMessage?.peerDataOperationRequestMessage?.historySyncOnDemandRequest
    ).toEqual({
      chatJid: '5511777777777@s.whatsapp.net',
      oldestMsgId: 'OLD-MSG-99',
      oldestMsgFromMe: false,
      onDemandMsgCount: 50,
      oldestMsgTimestampMs: 1733000000000,
    })
  })

  it('deve reutilizar sessão Signal existente apenas em creds.me.lid (@lid) e enviar <enc v="2" type="msg"> sem buscar PreKeyBundle', async () => {
    const dir = await createTempDir()
    const auth = await useSecureAuthState(dir)
    const sock = makeWASocket({ auth })
    await sock.updateCreds({
      registered: true,
      me: {
        id: '5511999999999:5@s.whatsapp.net',
        lid: '1010202030:5@lid',
      },
    })

    const primaryDir = await createTempDir()
    const primaryAuth = await useSecureAuthState(primaryDir)
    const primarySock = makeWASocket({ auth: primaryAuth })
    await primarySock.updateCreds({
      registered: true,
      me: {
        id: '5511999999999@s.whatsapp.net',
        lid: '1010202030@lid',
      },
    })

    // Estabelece sessão Signal apenas no endereço @lid (sem sessão em @s.whatsapp.net)
    const bootstrap = await sock.signalRepository!.encryptMessage(
      '1010202030@lid',
      new Uint8Array([1, 2, 3, 4]),
      {
        registrationId: primaryAuth.creds.registrationId,
        identityKey: primaryAuth.creds.signedIdentityKey.public,
        signedPreKey: {
          keyId: primaryAuth.creds.signedPreKey.keyId,
          public: primaryAuth.creds.signedPreKey.public,
        },
      },
      auth.creds
    )
    expect(bootstrap.type).toBe('pkmsg')
    await primarySock.signalRepository!.decryptPreKeyWhisperMessage(
      '1010202030:5@lid',
      bootstrap.ciphertext,
      primaryAuth.creds
    )

    expect(
      await sock.signalRepository!.getSession(
        sock.signalRepository!.jidToSignalAddress('5511999999999@s.whatsapp.net')
      )
    ).toBeNull()
    expect(
      await sock.signalRepository!.getSession(
        sock.signalRepository!.jidToSignalAddress('1010202030@lid')
      )
    ).not.toBeNull()

    const fetchPreKeyBundlesSpy = vi.spyOn(sock, 'fetchPreKeyBundles')
    const sentNodes: BinaryNode[] = []
    vi.spyOn(sock.socket, 'sendNode').mockImplementation((node: BinaryNode) => {
      sentNodes.push(node)
    })

    const reqId = await sock.fetchMessageHistory(
      25,
      {
        remoteJid: '5511777777777@s.whatsapp.net',
        id: 'OLD-MSG-LID-1',
        fromMe: true,
      },
      1733000500000
    )

    expect(reqId).toMatch(/^3EB0/)
    expect(fetchPreKeyBundlesSpy).not.toHaveBeenCalled()
    expect(sentNodes).toHaveLength(1)

    const peerNode = sentNodes[0]!
    expect(peerNode.tag).toBe('message')
    expect(peerNode.attrs.to).toBe('5511999999999@s.whatsapp.net')
    expect(peerNode.attrs.category).toBe('peer')
    expect(BinaryProtocol.getChildNode(peerNode, 'plaintext')).toBeUndefined()

    const encNode = BinaryProtocol.getChildNode(peerNode, 'enc')
    expect(encNode?.attrs.v).toBe('2')
    expect(encNode?.attrs.type).toBe('msg')
    expect(encNode?.content).toBeInstanceOf(Uint8Array)

    const decryptedPadded = await primarySock.signalRepository!.decryptWhisperMessage(
      '1010202030:5@lid',
      encNode!.content as Uint8Array
    )
    const decoded = decodeWAMessage(unpadRandomMax16(decryptedPadded))
    expect(decoded.protocolMessage?.type).toBe(16)
    expect(
      decoded.protocolMessage?.peerDataOperationRequestMessage?.historySyncOnDemandRequest
    ).toEqual({
      chatJid: '5511777777777@s.whatsapp.net',
      oldestMsgId: 'OLD-MSG-LID-1',
      oldestMsgFromMe: true,
      onDemandMsgCount: 25,
      oldestMsgTimestampMs: 1733000500000,
    })
  })

  it('deve lançar erro e não enviar <plaintext> quando não houver PreKeyBundle para o aparelho principal em fetchMessageHistory()', async () => {
    const dir = await createTempDir()
    const auth = await useSecureAuthState(dir)
    const sock = makeWASocket({ auth })
    await sock.updateCreds({
      registered: true,
      me: { id: '5511999999999:5@s.whatsapp.net' },
    })

    const sentNodes: BinaryNode[] = []
    vi.spyOn(sock.socket, 'sendNode').mockImplementation((node: BinaryNode) => {
      sentNodes.push(node)
      if (node.tag === 'iq' && node.attrs.xmlns === 'encrypt') {
        queueMicrotask(() => {
          sock.socket.emit(
            'node',
            BinaryProtocol.createNode('iq', { id: String(node.attrs.id), type: 'result' }, [
              BinaryProtocol.createNode('list', {}),
            ])
          )
        })
      }
    })

    await expect(
      sock.fetchMessageHistory(
        20,
        {
          remoteJid: '5511777777777@s.whatsapp.net',
          id: 'OLD-MSG-ERR',
          fromMe: false,
        },
        1733000000
      )
    ).rejects.toThrow(/PreKeyBundle/i)

    expect(sentNodes.filter((n) => n.tag === 'message')).toHaveLength(0)
  })

  it('deve cifrar via Signal e enviar PLACEHOLDER_MESSAGE_RESEND (type 0) em requestPlaceholderResend() e disparar automaticamente ao receber <unavailable/>', async () => {
    const dir = await createTempDir()
    const auth = await useSecureAuthState(dir)
    const sock = makeWASocket({ auth })
    await sock.updateCreds({
      registered: true,
      me: { id: '5511999999999:5@s.whatsapp.net', lid: '1010202030:5@lid' },
    })

    const primaryDir = await createTempDir()
    const primaryAuth = await useSecureAuthState(primaryDir)
    const primarySock = makeWASocket({ auth: primaryAuth })
    await primarySock.updateCreds({
      registered: true,
      me: { id: '5511999999999@s.whatsapp.net', lid: '1010202030@lid' },
    })

    const bootstrap = await sock.signalRepository!.encryptMessage(
      '1010202030@lid',
      new Uint8Array([1, 2, 3]),
      {
        registrationId: primaryAuth.creds.registrationId,
        identityKey: primaryAuth.creds.signedIdentityKey.public,
        signedPreKey: {
          keyId: primaryAuth.creds.signedPreKey.keyId,
          public: primaryAuth.creds.signedPreKey.public,
        },
      },
      auth.creds
    )
    await primarySock.signalRepository!.decryptPreKeyWhisperMessage(
      '1010202030:5@lid',
      bootstrap.ciphertext,
      primaryAuth.creds
    )

    const sentNodes: BinaryNode[] = []
    vi.spyOn(sock.socket, 'sendNode').mockImplementation((node: BinaryNode) => {
      sentNodes.push(node)
    })

    // 1. Chamada explícita a requestPlaceholderResend()
    const reqId = await sock.requestPlaceholderResend({
      remoteJid: '120363000000000000@g.us',
      id: 'UNAVAIL-EXPLICIT-1',
      fromMe: false,
      participant: '22222222222222@lid',
    })
    expect(reqId).toMatch(/^3EB0/)

    const sentPeerMessages = sentNodes.filter(
      (n) => n.tag === 'message' && n.attrs.category === 'peer'
    )
    expect(sentPeerMessages).toHaveLength(1)
    const encNode1 = BinaryProtocol.getChildNode(sentPeerMessages[0]!, 'enc')!
    expect(encNode1.attrs.type).toBe('msg')
    const decrypted1 = await primarySock.signalRepository!.decryptWhisperMessage(
      '1010202030:5@lid',
      encNode1.content as Uint8Array
    )
    const decoded1 = decodeWAMessage(unpadRandomMax16(decrypted1))
    expect(decoded1.protocolMessage).toEqual({
      type: 16,
      peerDataOperationRequestMessage: {
        peerDataOperationRequestType: 0,
        placeholderMessageResendRequest: [
          {
            messageKey: {
              remoteJid: '120363000000000000@g.us',
              id: 'UNAVAIL-EXPLICIT-1',
              fromMe: false,
              participant: '22222222222222@lid',
            },
          },
        ],
      },
    })

    // 2. Disparo automático ao receber <message><unavailable/></message>
    const upsertPromise = new Promise<any>((resolve) => sock.once('messages.upsert', resolve))
    sock.socket.emit(
      'node',
      BinaryProtocol.createNode(
        'message',
        {
          id: 'UNAVAIL-AUTO-2',
          from: '5511888888888@s.whatsapp.net',
          type: 'text',
          t: '1733000600',
        },
        [BinaryProtocol.createNode('unavailable', {})]
      )
    )

    const upsertEv = await upsertPromise
    expect(upsertEv.messages[0].key.id).toBe('UNAVAIL-AUTO-2')

    // Aguarda envio assíncrono do requestPlaceholderResend automático
    await vi.waitFor(
      () => {
        const peers = sentNodes.filter(
          (n) => n.tag === 'message' && n.attrs.category === 'peer'
        )
        expect(peers).toHaveLength(2)
      },
      { timeout: 2000 }
    )

    const allPeerMessages = sentNodes.filter(
      (n) => n.tag === 'message' && n.attrs.category === 'peer'
    )
    const encNode2 = BinaryProtocol.getChildNode(allPeerMessages[1]!, 'enc')!
    const decrypted2 = await primarySock.signalRepository!.decryptWhisperMessage(
      '1010202030:5@lid',
      encNode2.content as Uint8Array
    )
    const decoded2 = decodeWAMessage(unpadRandomMax16(decrypted2))
    expect(decoded2.protocolMessage).toEqual({
      type: 16,
      peerDataOperationRequestMessage: {
        peerDataOperationRequestType: 0,
        placeholderMessageResendRequest: [
          {
            messageKey: {
              remoteJid: '5511888888888@s.whatsapp.net',
              id: 'UNAVAIL-AUTO-2',
              fromMe: false,
            },
          },
        ],
      },
    })
  })
})
