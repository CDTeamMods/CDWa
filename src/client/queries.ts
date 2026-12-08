import { BinaryProtocol } from '../binary/index.js'
import type { BinaryNode } from '../types/index.js'

/**
 * Resultado da verificação de existência de um número no WhatsApp via `sock.onWhatsApp(...)`.
 */
export interface OnWhatsAppResult {
  /** Indica se o número possui conta ativa no WhatsApp */
  exists: boolean
  /** JID oficial retornado pela Meta (ex: `5511999999999@s.whatsapp.net`) */
  jid: string
  /** Identificador vinculado (LID) opcional retornado na consulta USync */
  lid?: string
}

/**
 * Representação de um participante de grupo do WhatsApp.
 */
export interface GroupParticipant {
  /** JID do participante (`@s.whatsapp.net` ou `@lid`) */
  id: string
  /** Papel administrativo do participante no grupo (`'admin'`, `'superadmin'` ou `null`) */
  admin?: 'admin' | 'superadmin' | null
  /** Número de telefone associado quando `id` for LID (opcional) */
  phoneNumber?: string
  /** Identificador LID associado quando `id` for PN (opcional) */
  lid?: string
}

/**
 * Metadados completos de um grupo do WhatsApp retornados por `groupMetadata()` e `groupFetchAllParticipating()`.
 */
export interface GroupMetadata {
  /** JID do grupo (ex: `120363042000000000@g.us`) */
  id: string
  /** Nome / título atual do grupo */
  subject: string
  /** JID de quem definiu o nome atual do grupo */
  subjectOwner?: string
  /** Timestamp Unix da última alteração do nome */
  subjectTime?: number
  /** Quantidade de participantes no grupo */
  size?: number
  /** Timestamp Unix de criação do grupo */
  creation?: number
  /** JID do criador/dono do grupo */
  owner?: string
  /** Número de telefone do criador quando `owner` for LID */
  ownerPn?: string
  /** Descrição textual do grupo */
  desc?: string
  /** Identificador da descrição atual */
  descId?: string
  /** JID de quem editou a descrição */
  descOwner?: string
  /** Se somente admins podem editar configurações do grupo (`<locked/>`) */
  restrict?: boolean
  /** Se somente admins podem enviar mensagens (`<announcement/>`) */
  announce?: boolean
  /** Se o grupo é uma comunidade (`<parent/>`) */
  isCommunity?: boolean
  /** Se o grupo é o canal de avisos padrão de uma comunidade (`<default_sub_group/>`) */
  isCommunityAnnounce?: boolean
  /** Duração de mensagens temporárias em segundos (quando habilitado) */
  ephemeralDuration?: number
  /** Lista de participantes do grupo */
  participants: GroupParticipant[]
}

/**
 * Normaliza um JID de usuário removendo o sufixo `:device` (ex: `5511999999999:12@s.whatsapp.net` -> `5511999999999@s.whatsapp.net`).
 */
export function normalizeUserJid(jid: string): string {
  const trimmed = jid.trim()
  if (!trimmed.includes('@')) {
    const digits = trimmed.replace(/\D/g, '')
    return digits ? `${digits}@s.whatsapp.net` : trimmed
  }
  const [userPart = '', server = ''] = trimmed.split('@')
  if (server === 'g.us' || server === 'broadcast' || server === 'newsletter') {
    return `${userPart}@${server}`
  }
  const [user = ''] = userPart.split(':')
  const normalizedServer = server === 'c.us' ? 's.whatsapp.net' : server
  return `${user}@${normalizedServer}`
}

/**
 * Normaliza um JID de dispositivo preservando o índice `:device` quando > 0 e removendo `:0`
 * (ex.: `5511999999999:0@s.whatsapp.net` -> `5511999999999@s.whatsapp.net`,
 * `5511999999999:12@s.whatsapp.net` -> `5511999999999:12@s.whatsapp.net`).
 */
export function normalizeDeviceJid(jid: string): string {
  const trimmed = jid.trim()
  if (!trimmed.includes('@')) {
    return normalizeUserJid(trimmed)
  }
  const [userPart = '', rawServer = ''] = trimmed.split('@')
  if (rawServer === 'g.us' || rawServer === 'broadcast' || rawServer === 'newsletter') {
    return `${userPart}@${rawServer}`
  }
  const [user = '', deviceStr] = userPart.split(':')
  const server = rawServer === 'c.us' ? 's.whatsapp.net' : rawServer
  const deviceNum = deviceStr !== undefined && deviceStr.length > 0 ? Number.parseInt(deviceStr, 10) : 0
  if (!Number.isFinite(deviceNum) || deviceNum <= 0) {
    return `${user}@${server}`
  }
  return `${user}:${deviceNum}@${server}`
}

/**
 * Constrói a stanza USync `<iq xmlns="usync">` com `<devices version="2"/>` para descobrir
 * todos os dispositivos vinculados (celular principal + Web/Desktop) de uma lista de usuários.
 */
export function createUSyncDevicesQueryNode(jids: string[], id?: string): BinaryNode {
  const uniqueUsers = Array.from(
    new Set(
      jids
        .filter((j) => typeof j === 'string' && j.trim().length > 0)
        .map((j) => normalizeUserJid(j))
        .filter((j) => !j.endsWith('@g.us') && !j.endsWith('@broadcast') && !j.endsWith('@newsletter'))
    )
  )

  return BinaryProtocol.createNode(
    'iq',
    {
      to: 's.whatsapp.net',
      type: 'get',
      xmlns: 'usync',
      id: id ?? `usync-dev-${Date.now()}-${Math.floor(Math.random() * 10000)}`,
    },
    [
      BinaryProtocol.createNode(
        'usync',
        {
          sid: `${Date.now()}`,
          mode: 'query',
          last: 'true',
          index: '0',
          context: 'message',
        },
        [
          BinaryProtocol.createNode('query', {}, [
            BinaryProtocol.createNode('devices', { version: '2' }),
          ]),
          BinaryProtocol.createNode(
            'list',
            {},
            uniqueUsers.map((jid) => BinaryProtocol.createNode('user', { jid }))
          ),
        ]
      ),
    ]
  )
}

/**
 * Extrai o mapa `{ [normalizedUserJid]: deviceJids[] }` da resposta IQ `usync` `<devices version="2"/>`.
 */
export function parseUSyncDevicesResponse(iqNode: BinaryNode): Record<string, string[]> {
  const result: Record<string, string[]> = {}
  const usyncNode = BinaryProtocol.getChildNode(iqNode, 'usync')
  const listNode = usyncNode ? BinaryProtocol.getChildNode(usyncNode, 'list') : undefined
  if (!listNode) return result

  const users = BinaryProtocol.getChildrenNodes(listNode, 'user')
  for (const userNode of users) {
    const rawJid = typeof userNode.attrs.jid === 'string' ? userNode.attrs.jid : ''
    if (!rawJid) continue

    const userJid = normalizeUserJid(rawJid)
    const [user = '', server = 's.whatsapp.net'] = userJid.split('@')
    if (!user) continue

    const devicesNode = BinaryProtocol.getChildNode(userNode, 'devices')
    const deviceListNode = devicesNode ? BinaryProtocol.getChildNode(devicesNode, 'device-list') : undefined

    const deviceJids: string[] = []
    if (deviceListNode) {
      const deviceNodes = BinaryProtocol.getChildrenNodes(deviceListNode, 'device')
      for (const dev of deviceNodes) {
        const rawDevId = dev.attrs.id
        const devId = rawDevId !== undefined ? Number.parseInt(String(rawDevId), 10) : Number.NaN
        if (!Number.isFinite(devId) || devId < 0) continue

        // Ignora dispositivos hospedados (Cloud API / Hosted: is_hosted="true" ou id="99"),
        // que causam 400 bad-request quando consultados como :99@s.whatsapp.net em <iq xmlns="encrypt">
        if (String(dev.attrs.is_hosted) === 'true' || devId === 99) {
          continue
        }

        const fullJid = devId === 0 ? `${user}@${server}` : `${user}:${devId}@${server}`
        if (!deviceJids.includes(fullJid)) {
          deviceJids.push(fullJid)
        }
      }
    } else if (!BinaryProtocol.getChildNode(userNode, 'error')) {
      deviceJids.push(userJid)
    }

    result[userJid] = deviceJids
  }

  return result
}

/**
 * Constrói a stanza USync `<iq xmlns="usync">` para verificar se números existem no WhatsApp.
 */
export function createOnWhatsAppQueryNode(
  jidsOrPhones: string[],
  id?: string
): BinaryNode {
  const userNodes: BinaryNode[] = []

  for (const raw of jidsOrPhones) {
    if (!raw || typeof raw !== 'string') continue
    const trimmed = raw.trim()
    if (!trimmed) continue

    if (trimmed.endsWith('@lid')) {
      userNodes.push(BinaryProtocol.createNode('user', { jid: normalizeUserJid(trimmed) }))
      continue
    }

    const digits = trimmed.split('@')[0]!.split(':')[0]!.replace(/\D/g, '')
    if (!digits) continue
    userNodes.push(
      BinaryProtocol.createNode('user', {}, [
        BinaryProtocol.createNode('contact', {}, `+${digits}`),
      ])
    )
  }

  return BinaryProtocol.createNode(
    'iq',
    {
      to: 's.whatsapp.net',
      type: 'get',
      xmlns: 'usync',
      id: id ?? `usync-${Date.now()}-${Math.floor(Math.random() * 10000)}`,
    },
    [
      BinaryProtocol.createNode(
        'usync',
        {
          sid: `${Date.now()}`,
          mode: 'query',
          last: 'true',
          index: '0',
          context: 'interactive',
        },
        [
          BinaryProtocol.createNode('query', {}, [
            BinaryProtocol.createNode('contact'),
            BinaryProtocol.createNode('lid'),
          ]),
          BinaryProtocol.createNode('list', {}, userNodes),
        ]
      ),
    ]
  )
}

/**
 * Extrai a lista `OnWhatsAppResult[]` a partir da resposta IQ `usync`.
 */
export function parseOnWhatsAppResponse(iqNode: BinaryNode): OnWhatsAppResult[] {
  const usyncNode = BinaryProtocol.getChildNode(iqNode, 'usync')
  const listNode = usyncNode ? BinaryProtocol.getChildNode(usyncNode, 'list') : undefined
  if (!listNode) return []

  const users = BinaryProtocol.getChildrenNodes(listNode, 'user')
  const results: OnWhatsAppResult[] = []

  for (const userNode of users) {
    const jid = typeof userNode.attrs.jid === 'string' ? userNode.attrs.jid : ''
    if (!jid) continue

    const contactNode = BinaryProtocol.getChildNode(userNode, 'contact')
    const lidNode = BinaryProtocol.getChildNode(userNode, 'lid')
    const exists = contactNode?.attrs.type === 'in'
    const lid =
      typeof lidNode?.attrs.val === 'string' && lidNode.attrs.val.length > 0
        ? lidNode.attrs.val
        : undefined

    results.push({
      exists,
      jid,
      ...(lid ? { lid } : {}),
    })
  }

  return results
}

/**
 * Constrói a stanza IQ `w:profile:picture` para obter a URL da foto de perfil de um contato ou grupo.
 */
export function createProfilePictureQueryNode(
  jid: string,
  type: 'preview' | 'image' = 'preview',
  id?: string
): BinaryNode {
  return BinaryProtocol.createNode(
    'iq',
    {
      to: 's.whatsapp.net',
      target: normalizeUserJid(jid),
      type: 'get',
      xmlns: 'w:profile:picture',
      id: id ?? `ppic-${Date.now()}-${Math.floor(Math.random() * 10000)}`,
    },
    [BinaryProtocol.createNode('picture', { type, query: 'url' })]
  )
}

/**
 * Extrai a URL da foto de perfil retornada pela resposta IQ `w:profile:picture`.
 */
export function parseProfilePictureResponse(iqNode: BinaryNode): string | undefined {
  const pictureNode = BinaryProtocol.getChildNode(iqNode, 'picture')
  const url = pictureNode?.attrs.url
  return typeof url === 'string' && url.length > 0 ? url : undefined
}

function readNodeText(node: BinaryNode | undefined): string | undefined {
  if (!node || node.content === undefined) return undefined
  if (typeof node.content === 'string') return node.content
  if (node.content instanceof Uint8Array) return new TextDecoder().decode(node.content)
  return undefined
}

function asOptionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function asOptionalNumber(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined
  const num = Number(value)
  return Number.isFinite(num) ? num : undefined
}

/**
 * Extrai a estrutura `GroupMetadata` a partir de um nó `<group>` retornado por `w:g2`.
 */
export function extractGroupMetadata(groupNode: BinaryNode): GroupMetadata {
  const rawId = String(groupNode.attrs.id ?? '')
  const id = rawId.includes('@') ? rawId : `${rawId}@g.us`

  const descNode = BinaryProtocol.getChildNode(groupNode, 'description')
  const bodyNode = descNode ? BinaryProtocol.getChildNode(descNode, 'body') : undefined
  const desc = readNodeText(bodyNode)

  const ephemeralNode = BinaryProtocol.getChildNode(groupNode, 'ephemeral')
  const participantNodes = BinaryProtocol.getChildrenNodes(groupNode, 'participant')

  const participants: GroupParticipant[] = participantNodes
    .map((p): GroupParticipant | null => {
      const pid = asOptionalString(p.attrs.jid)
      if (!pid) return null

      const rawType = asOptionalString(p.attrs.type)
      const admin: GroupParticipant['admin'] =
        rawType === 'superadmin' ? 'superadmin' : rawType === 'admin' ? 'admin' : null
      const phoneNumber = asOptionalString(p.attrs.phone_number)
      const lid = asOptionalString(p.attrs.lid)

      return {
        id: pid,
        admin,
        ...(phoneNumber ? { phoneNumber } : {}),
        ...(lid ? { lid } : {}),
      }
    })
    .filter((p): p is GroupParticipant => p !== null)

  const subject = String(groupNode.attrs.subject ?? '')
  const subjectOwner = asOptionalString(groupNode.attrs.s_o)
  const subjectTime = asOptionalNumber(groupNode.attrs.s_t)
  const size = asOptionalNumber(groupNode.attrs.size) ?? participants.length
  const creation = asOptionalNumber(groupNode.attrs.creation)
  const owner = asOptionalString(groupNode.attrs.creator)
  const ownerPn = asOptionalString(groupNode.attrs.creator_pn)
  const descId = asOptionalString(descNode?.attrs.id)
  const descOwner = asOptionalString(descNode?.attrs.participant)
  const ephemeralDuration = asOptionalNumber(ephemeralNode?.attrs.expiration)

  return {
    id,
    subject,
    ...(subjectOwner ? { subjectOwner } : {}),
    ...(subjectTime !== undefined ? { subjectTime } : {}),
    size,
    ...(creation !== undefined ? { creation } : {}),
    ...(owner ? { owner } : {}),
    ...(ownerPn ? { ownerPn } : {}),
    ...(desc !== undefined ? { desc } : {}),
    ...(descId ? { descId } : {}),
    ...(descOwner ? { descOwner } : {}),
    restrict: Boolean(BinaryProtocol.getChildNode(groupNode, 'locked')),
    announce: Boolean(BinaryProtocol.getChildNode(groupNode, 'announcement')),
    isCommunity: Boolean(BinaryProtocol.getChildNode(groupNode, 'parent')),
    isCommunityAnnounce: Boolean(BinaryProtocol.getChildNode(groupNode, 'default_sub_group')),
    ...(ephemeralDuration !== undefined ? { ephemeralDuration } : {}),
    participants,
  }
}

/**
 * Constrói a stanza IQ `w:g2` para consultar metadados de um grupo específico.
 */
export function createGroupMetadataQueryNode(groupJid: string, id?: string): BinaryNode {
  return BinaryProtocol.createNode(
    'iq',
    {
      to: groupJid,
      type: 'get',
      xmlns: 'w:g2',
      id: id ?? `gmeta-${Date.now()}-${Math.floor(Math.random() * 10000)}`,
    },
    [BinaryProtocol.createNode('query', { request: 'interactive' })]
  )
}

/**
 * Constrói a stanza IQ `w:g2` para listar todos os grupos em que a conta participa.
 */
export function createGroupFetchAllParticipatingQueryNode(id?: string): BinaryNode {
  return BinaryProtocol.createNode(
    'iq',
    {
      to: '@g.us',
      type: 'get',
      xmlns: 'w:g2',
      id: id ?? `gall-${Date.now()}-${Math.floor(Math.random() * 10000)}`,
    },
    [
      BinaryProtocol.createNode('participating', {}, [
        BinaryProtocol.createNode('participants'),
        BinaryProtocol.createNode('description'),
      ]),
    ]
  )
}

/**
 * Constrói a stanza IQ `w:g2` para sair de um grupo do WhatsApp.
 */
export function createGroupLeaveQueryNode(groupJid: string, id?: string): BinaryNode {
  return BinaryProtocol.createNode(
    'iq',
    {
      to: '@g.us',
      type: 'set',
      xmlns: 'w:g2',
      id: id ?? `gleave-${Date.now()}-${Math.floor(Math.random() * 10000)}`,
    },
    [
      BinaryProtocol.createNode('leave', {}, [
        BinaryProtocol.createNode('group', { id: groupJid }),
      ]),
    ]
  )
}
