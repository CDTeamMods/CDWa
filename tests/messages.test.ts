import { describe, it, expect, vi, afterEach } from 'vitest'
import {
  MessageBuilder,
  ProtocolMessageType,
  generateLinkPreview,
} from '../src/messages/index.js'
import { BinaryProtocol } from '../src/binary/index.js'

describe('MessageBuilder', () => {
  const testJid = '5511999999999@s.whatsapp.net'

  it('deve construir mensagem de texto simples', async () => {
    const { node, messageId } = await MessageBuilder.buildMessageNode(testJid, {
      text: 'Olá mundo!',
    })

    expect(messageId).toBeDefined()
    expect(node.tag).toBe('message')
    expect(node.attrs.to).toBe(testJid)
    expect(node.attrs.type).toBe('text')
    expect(new TextDecoder().decode(node.content as Uint8Array)).toBe('Olá mundo!')
  })

  it('deve construir mensagem de imagem com encriptação de mídia', async () => {
    const mockImageBuffer = new Uint8Array([255, 216, 255, 224, 0, 16, 74, 70, 73, 70])
    const { node } = await MessageBuilder.buildMessageNode(testJid, {
      image: mockImageBuffer,
      caption: 'Olhe esta foto!',
      mimetype: 'image/jpeg',
    })

    expect(node.tag).toBe('message')
    expect(node.attrs.type).toBe('media')
    expect(node.attrs.mediatype).toBe('image')

    const imageNode = BinaryProtocol.getChildNode(node, 'image')
    expect(imageNode).toBeDefined()
    expect(imageNode?.attrs.caption).toBe('Olhe esta foto!')
    expect(imageNode?.attrs.mimetype).toBe('image/jpeg')
    expect(imageNode?.attrs.mediaKey).toBeDefined()
    expect(imageNode?.attrs.fileSha256).toBeDefined()
  })

  it('deve construir mensagem de áudio (PTT - nota de voz)', async () => {
    const mockAudioBuffer = new Uint8Array([1, 2, 3, 4, 5])
    const { node } = await MessageBuilder.buildMessageNode(testJid, {
      audio: mockAudioBuffer,
      ptt: true,
    })

    const audioNode = BinaryProtocol.getChildNode(node, 'audio')
    expect(audioNode).toBeDefined()
    expect(audioNode?.attrs.ptt).toBe('true')
  })

  it('deve construir mensagem de localização com coordenadas GPS', async () => {
    const { node } = await MessageBuilder.buildMessageNode(testJid, {
      location: {
        degreesLatitude: -23.55052,
        degreesLongitude: -46.633308,
        name: 'Praça da Sé',
        address: 'São Paulo - SP',
      },
    })

    expect(node.attrs.type).toBe('location')
    const locNode = BinaryProtocol.getChildNode(node, 'location')
    expect(locNode?.attrs.degreesLatitude).toBe(-23.55052)
    expect(locNode?.attrs.degreesLongitude).toBe(-46.633308)
    expect(locNode?.attrs.name).toBe('Praça da Sé')
  })

  it('deve construir mensagem de contato com vCard', async () => {
    const vcard =
      'BEGIN:VCARD\nVERSION:3.0\nFN:João Silva\nORG:Empresa;\nTEL;type=CELL;waid=5511988888888:+55 11 98888-8888\nEND:VCARD'

    const { node } = await MessageBuilder.buildMessageNode(testJid, {
      contact: {
        displayName: 'João Silva',
        vcard,
      },
    })

    expect(node.attrs.type).toBe('contact')
    const contactNode = BinaryProtocol.getChildNode(node, 'contact')
    expect(contactNode?.attrs.displayName).toBe('João Silva')
    expect(contactNode?.attrs.vcard).toBe(vcard)
  })

  it('deve construir mensagem de reação com emoji', async () => {
    const { node } = await MessageBuilder.buildMessageNode(testJid, {
      react: {
        text: '🔥',
        key: {
          remoteJid: testJid,
          id: 'ABC12345',
        },
      },
    })

    expect(node.attrs.type).toBe('reaction')
    const reactNode = BinaryProtocol.getChildNode(node, 'reaction')
    expect(reactNode?.attrs.text).toBe('🔥')
    expect(reactNode?.attrs.targetId).toBe('ABC12345')
  })

  it('deve usar extendedTextMessage com contextInfo ao enviar texto com isForwarded / forwardingScore', async () => {
    const built = await MessageBuilder.buildProtoMessage(
      { text: 'Texto encaminhado' },
      { isForwarded: true, forwardingScore: 3 }
    )

    expect(built.stanzaType).toBe('text')
    expect(built.protoMessage.conversation).toBeUndefined()
    expect(built.protoMessage.extendedTextMessage).toEqual({
      text: 'Texto encaminhado',
      contextInfo: {
        isForwarded: true,
        forwardingScore: 3,
      },
    })
  })

  it('deve incluir contextInfo com apenas forwardingScore em mensagem de texto', async () => {
    const built = await MessageBuilder.buildProtoMessage(
      { text: 'Encaminhada sem flag booleana' },
      { forwardingScore: 1 }
    )

    expect(built.protoMessage.conversation).toBeUndefined()
    expect(built.protoMessage.extendedTextMessage?.contextInfo).toEqual({
      forwardingScore: 1,
    })
  })

  it('deve repassar isForwarded e forwardingScore para contextInfo em mensagens de mídia', async () => {
    const mockImageBuffer = new Uint8Array([255, 216, 255, 224, 0, 16, 74, 70, 73, 70])
    const builtImage = await MessageBuilder.buildProtoMessage(
      { image: mockImageBuffer, caption: 'Imagem encaminhada' },
      { isForwarded: true, forwardingScore: 2 }
    )

    expect(builtImage.stanzaType).toBe('media')
    expect(builtImage.protoMessage.imageMessage?.contextInfo).toEqual({
      isForwarded: true,
      forwardingScore: 2,
    })

    const mockDocBuffer = new Uint8Array([1, 2, 3, 4])
    const builtDoc = await MessageBuilder.buildProtoMessage(
      { document: mockDocBuffer, mimetype: 'application/pdf', fileName: 'doc.pdf' },
      { isForwarded: true, forwardingScore: 7 }
    )

    expect(builtDoc.stanzaType).toBe('media')
    expect(builtDoc.protoMessage.documentMessage?.contextInfo).toEqual({
      isForwarded: true,
      forwardingScore: 7,
    })
  })

  it('deve construir protocolMessage REVOKE ao apagar mensagem para todos (delete)', async () => {
    const targetKey = {
      remoteJid: testJid,
      fromMe: true,
      id: '3EB0DELETE1234',
    }

    const built = await MessageBuilder.buildProtoMessage({ delete: targetKey })
    expect(built.stanzaType).toBe('text')
    expect(built.editAttr).toBe('7')
    expect(built.protoMessage.protocolMessage).toEqual({
      key: targetKey,
      type: ProtocolMessageType.REVOKE,
    })

    const groupJid = '120363000000000000@g.us'
    const builtGroupOwn = await MessageBuilder.buildProtoMessage(
      { delete: { remoteJid: groupJid, fromMe: true, id: '3EB0DELETEGRP1' } },
      {},
      groupJid
    )
    expect(builtGroupOwn.editAttr).toBe('7')

    const builtGroupAdmin = await MessageBuilder.buildProtoMessage(
      {
        delete: {
          remoteJid: groupJid,
          fromMe: false,
          id: '3EB0DELETEGRP2',
          participant: testJid,
        },
      },
      {},
      groupJid
    )
    expect(builtGroupAdmin.editAttr).toBe('8')

    const builtNormalText = await MessageBuilder.buildProtoMessage({ text: 'Oi' })
    expect(builtNormalText.editAttr).toBeUndefined()

    const { node } = await MessageBuilder.buildMessageNode(testJid, { delete: targetKey })
    expect(node.attrs.type).toBe('text')
    const protoNode = BinaryProtocol.getChildNode(node, 'protocol')
    expect(protoNode?.attrs.type).toBe('revoke')
    expect(protoNode?.attrs.targetId).toBe('3EB0DELETE1234')
  })

  it('deve construir protocolMessage MESSAGE_EDIT ao editar mensagem de texto (edit)', async () => {
    const targetKey = {
      remoteJid: testJid,
      fromMe: true,
      id: '3EB0EDIT5678',
    }

    const built = await MessageBuilder.buildProtoMessage(
      { edit: targetKey, text: 'Texto corrigido' },
      { timestamp: 1734000000 }
    )

    expect(built.stanzaType).toBe('text')
    expect(built.editAttr).toBe('1')
    expect(built.protoMessage.conversation).toBeUndefined()
    expect(built.protoMessage.protocolMessage).toEqual({
      key: targetKey,
      type: ProtocolMessageType.MESSAGE_EDIT,
      editedMessage: { conversation: 'Texto corrigido' },
      timestampMs: 1734000000 * 1000,
    })
  })
})

describe('generateLinkPreview & autoLinkPreview', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('deve extrair og:title, og:description, canonicalUrl e og:image de HTML válido', async () => {
    const html = `
      <!doctype html>
      <html>
        <head>
          <meta property="og:title" content="CDWA &amp; Docs" />
          <meta content="Biblioteca moderna de WhatsApp Web" property="og:description" />
          <meta property="og:url" content="https://example.com/canonical" />
          <meta property="og:image" content="https://example.com/cover.jpg" />
        </head>
        <body></body>
      </html>
    `
    const mockImageBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0])
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        url: 'https://example.com/post?utm_source=test',
        headers: new Headers({ 'content-type': 'text/html; charset=utf-8' }),
        text: async () => html,
      })
      .mockResolvedValueOnce({
        ok: true,
        headers: new Headers({ 'content-type': 'image/jpeg' }),
        arrayBuffer: async () => mockImageBytes.buffer,
      })

    vi.stubGlobal('fetch', fetchMock)

    const preview = await generateLinkPreview('Veja https://example.com/post?utm_source=test agora!')

    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(preview).toEqual({
      matchedText: 'https://example.com/post?utm_source=test',
      canonicalUrl: 'https://example.com/canonical',
      title: 'CDWA & Docs',
      description: 'Biblioteca moderna de WhatsApp Web',
      originalThumbnailUrl: 'https://example.com/cover.jpg',
      jpegThumbnail: mockImageBytes,
    })
  })

  it('deve usar fallback para <title>, meta description e link canonical', async () => {
    const html = `
      <html>
        <head>
          <title>  Página de Teste  </title>
          <meta name="description" content="Descrição padrão" />
          <link rel="canonical" href="/artigo" />
        </head>
      </html>
    `
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce({
        ok: true,
        url: 'https://site.test/artigo?ref=1',
        headers: new Headers({ 'content-type': 'application/xhtml+xml' }),
        text: async () => html,
      })
    )

    const preview = await generateLinkPreview('Acesse https://site.test/artigo?ref=1.')

    expect(preview).toEqual({
      matchedText: 'https://site.test/artigo?ref=1',
      canonicalUrl: 'https://site.test/artigo',
      title: 'Página de Teste',
      description: 'Descrição padrão',
    })
  })

  it('deve retornar undefined quando não houver URL no texto sem chamar fetch', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    const preview = await generateLinkPreview('Mensagem comum sem nenhum link')
    expect(preview).toBeUndefined()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('deve retornar undefined graciosamente em falha de rede, HTTP erro ou content-type não-HTML', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValueOnce(new Error('Network timeout')))
    expect(await generateLinkPreview('https://erro.test')).toBeUndefined()

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce({
        ok: false,
        status: 500,
        headers: new Headers({ 'content-type': 'text/html' }),
      })
    )
    expect(await generateLinkPreview('https://http500.test')).toBeUndefined()

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce({
        ok: true,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => '{"ok":true}',
      })
    )
    expect(await generateLinkPreview('https://api.test/data.json')).toBeUndefined()
  })

  it('deve gerar extendedTextMessage automaticamente quando autoLinkPreview: true', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce({
        ok: true,
        url: 'https://cdwa.dev',
        headers: new Headers({ 'content-type': 'text/html' }),
        text: async () => '<title>CDWA Dev</title><meta name="description" content="Docs">',
      })
    )

    const built = await MessageBuilder.buildProtoMessage(
      { text: 'Confira https://cdwa.dev' },
      { autoLinkPreview: true }
    )

    expect(built.protoMessage.extendedTextMessage).toEqual({
      text: 'Confira https://cdwa.dev',
      matchedText: 'https://cdwa.dev',
      canonicalUrl: 'https://cdwa.dev',
      title: 'CDWA Dev',
      description: 'Docs',
    })

    // Quando linkPreview: null é informado explicitamente, não chama fetch
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const suppressed = await MessageBuilder.buildProtoMessage(
      { text: 'Confira https://cdwa.dev', linkPreview: null },
      { autoLinkPreview: true }
    )
    expect(fetchMock).not.toHaveBeenCalled()
    expect(suppressed.protoMessage.conversation).toBe('Confira https://cdwa.dev')
  })

  it('não deve decodificar entidades HTML duplamente (ex.: &amp;lt; deve resultar em &lt;)', async () => {
    const html = `
      <html>
        <head>
          <meta property="og:title" content="&amp;lt;script&amp;gt; &amp;#39;test&amp;#x27; &quot;ok&quot; &#39;a&#39; &apos;b&apos; &nbsp;&#x41;&#66;" />
          <meta property="og:description" content="A &amp;amp; B &amp;lt; C" />
        </head>
      </html>
    `
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce({
        ok: true,
        url: 'https://example.com/entities',
        headers: new Headers({ 'content-type': 'text/html' }),
        text: async () => html,
      })
    )

    const preview = await generateLinkPreview('https://example.com/entities')

    expect(preview?.title).toBe('&lt;script&gt; &#39;test&#x27; "ok" \'a\' \'b\'  AB')
    expect(preview?.description).toBe('A &amp; B &lt; C')
  })
})
