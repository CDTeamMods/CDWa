import { describe, it, expect } from 'vitest'
import protobuf from 'protobufjs'
import {
  HistorySyncType,
  ProtocolMessageType,
  decodeHistorySync,
  decodeWAMessage,
  encodeHistorySync,
  encodeWAMessage,
  type WAMessageContent,
  type WAImageMessage,
  type WAVideoMessage,
  type WADocumentMessage,
  type WALocationMessage,
  type WAContextInfo,
} from '../src/index.js'

const sampleContextInfo: WAContextInfo = {
  stanzaId: 'QUOTED-MSG-1',
  participant: '5511999999999@s.whatsapp.net',
  remoteJid: '120363000000000000@g.us',
  mentionedJid: ['5511888888888@s.whatsapp.net'],
  quotedMessage: { conversation: 'Mensagem citada' },
}

const sampleImage: WAImageMessage = {
  url: 'https://mmg.whatsapp.net/img.enc',
  mimetype: 'image/jpeg',
  caption: 'Foto de exemplo',
  fileSha256: new Uint8Array([1, 2, 3, 4]),
  fileLength: 12345,
  height: 720,
  width: 1280,
  mediaKey: new Uint8Array([5, 6, 7, 8]),
  fileEncSha256: new Uint8Array([9, 10, 11, 12]),
  directPath: '/v/t62.7118-24/img.enc',
  mediaKeyTimestamp: 1733000000,
  jpegThumbnail: new Uint8Array([0xff, 0xd8, 0xff]),
}

const sampleVideo: WAVideoMessage = {
  url: 'https://mmg.whatsapp.net/vid.enc',
  mimetype: 'video/mp4',
  fileLength: 54321,
  seconds: 15,
  caption: 'Vídeo de exemplo',
  height: 1080,
  width: 1920,
}

const sampleDocument: WADocumentMessage = {
  url: 'https://mmg.whatsapp.net/doc.enc',
  mimetype: 'application/pdf',
  title: 'Contrato.pdf',
  fileName: 'Contrato.pdf',
  fileLength: 98765,
  pageCount: 4,
}

const sampleLocation: WALocationMessage = {
  degreesLatitude: -23.55052,
  degreesLongitude: -46.633308,
  name: 'Praça da Sé',
  address: 'São Paulo - SP',
  url: 'https://maps.example.com/se',
}

describe('WAProto.Message decodeWAMessage / encodeWAMessage extended types', () => {
  it('faz round-trip de liveLocationMessage (campo 18)', () => {
    const input: WAMessageContent = {
      liveLocationMessage: {
        degreesLatitude: -23.561414,
        degreesLongitude: -46.655881,
        accuracyInMeters: 12,
        speedInMps: 1.5,
        degreesClockwiseFromMagneticNorth: 180,
        caption: 'Estou a caminho',
        sequenceNumber: 42,
        timeOffset: 300,
        jpegThumbnail: new Uint8Array([0xaa, 0xbb, 0xcc]),
        contextInfo: sampleContextInfo,
      },
    }

    const decoded = decodeWAMessage(encodeWAMessage(input))
    expect(decoded).toEqual(input)
  })

  it('faz round-trip de templateMessage (campo 25) e templateButtonReplyMessage (campo 29)', () => {
    const templateInput: WAMessageContent = {
      templateMessage: {
        fourRowTemplate: {
          imageMessage: sampleImage,
        },
        hydratedFourRowTemplate: {
          hydratedTitleText: 'Promoção Relâmpago',
          hydratedContentText: 'Aproveite 20% OFF hoje.',
          hydratedFooterText: 'Loja CDWA',
          templateId: 'tpl-hydrated-4row',
          hydratedButtons: [
            { index: 0, quickReplyButton: { displayText: 'Quero!', id: 'qr-1' } },
            { index: 1, urlButton: { displayText: 'Abrir site', url: 'https://example.com' } },
            { index: 2, callButton: { displayText: 'Ligar', phoneNumber: '+5511999999999' } },
          ],
        },
        hydratedTemplate: {
          documentMessage: sampleDocument,
          hydratedTitleText: 'Fatura Disponível',
          hydratedContentText: 'Segue sua fatura mensal.',
          hydratedFooterText: 'Financeiro',
          templateId: 'tpl-hydrated',
          hydratedButtons: [
            { index: 0, quickReplyButton: { displayText: 'Confirmar recebimento', id: 'ack-1' } },
          ],
        },
        interactiveMessageTemplate: {
          body: { text: 'Template interativo' },
          footer: { text: 'Rodapé interativo' },
          nativeFlowMessage: {
            buttons: [{ name: 'quick_reply', buttonParamsJson: '{"id":"1"}' }],
            messageVersion: 1,
          },
        },
        contextInfo: sampleContextInfo,
        templateId: 'tpl-root-1',
      },
    }

    expect(decodeWAMessage(encodeWAMessage(templateInput))).toEqual(templateInput)

    const replyInput: WAMessageContent = {
      templateButtonReplyMessage: {
        selectedId: 'qr-1',
        selectedDisplayText: 'Quero!',
        selectedIndex: 0,
        contextInfo: sampleContextInfo,
      },
    }

    expect(decodeWAMessage(encodeWAMessage(replyInput))).toEqual(replyInput)
  })

  it('faz round-trip de groupInviteMessage (campo 28)', () => {
    const input: WAMessageContent = {
      groupInviteMessage: {
        groupJid: '120363012345678901@g.us',
        inviteCode: 'AbCdEfGhIjKlMnOpQrStUv',
        inviteExpiration: 1735689600,
        groupName: 'Equipe CDWA',
        jpegThumbnail: new Uint8Array([10, 20, 30]),
        caption: 'Entre no nosso grupo!',
        contextInfo: sampleContextInfo,
        groupType: 0,
      },
    }

    expect(decodeWAMessage(encodeWAMessage(input))).toEqual(input)
  })

  it('faz round-trip de productMessage (campo 30)', () => {
    const input: WAMessageContent = {
      productMessage: {
        product: {
          productImage: sampleImage,
          productId: 'prod-123',
          title: 'Camiseta CDWA',
          description: 'Algodão 100%',
          currencyCode: 'BRL',
          priceAmount1000: 79900,
          retailerId: 'SKU-001',
          url: 'https://shop.example.com/camiseta',
          productImageCount: 3,
          firstImageId: 'img-01',
          salePriceAmount1000: 59900,
        },
        businessOwnerJid: '5511988887777@s.whatsapp.net',
        catalog: {
          catalogImage: sampleImage,
          title: 'Catálogo Oficial',
          description: 'Produtos CDWA',
        },
        body: 'Confira este produto',
        footer: 'Estoque limitado',
        contextInfo: sampleContextInfo,
      },
    }

    expect(decodeWAMessage(encodeWAMessage(input))).toEqual(input)
  })

  it('faz round-trip de listMessage (campo 36) e listResponseMessage (campo 39)', () => {
    const listInput: WAMessageContent = {
      listMessage: {
        title: 'Menu Principal',
        description: 'Escolha uma opção abaixo',
        buttonText: 'Ver opções',
        listType: 1,
        sections: [
          {
            title: 'Atendimento',
            rows: [
              { title: 'Suporte', description: 'Falar com técnico', rowId: 'opt-suporte' },
              { title: 'Vendas', description: 'Orçamento', rowId: 'opt-vendas' },
            ],
          },
        ],
        footerText: 'Horário comercial',
        contextInfo: sampleContextInfo,
      },
    }

    expect(decodeWAMessage(encodeWAMessage(listInput))).toEqual(listInput)

    const listRespInput: WAMessageContent = {
      listResponseMessage: {
        title: 'Suporte',
        listType: 1,
        singleSelectReply: { selectedRowId: 'opt-suporte' },
        contextInfo: sampleContextInfo,
        description: 'Falar com técnico',
      },
    }

    expect(decodeWAMessage(encodeWAMessage(listRespInput))).toEqual(listRespInput)
  })

  it('faz round-trip de orderMessage (campo 38)', () => {
    const input: WAMessageContent = {
      orderMessage: {
        orderId: 'ORD-2026-001',
        thumbnail: new Uint8Array([0x01, 0x02, 0x03]),
        itemCount: 3,
        status: 1,
        surface: 1,
        message: 'Pedido realizado com sucesso',
        orderTitle: 'Pedido #001',
        sellerJid: '5511977776666@s.whatsapp.net',
        token: 'tok-order-abc',
        totalAmount1000: 159900,
        totalCurrencyCode: 'BRL',
        contextInfo: sampleContextInfo,
      },
    }

    expect(decodeWAMessage(encodeWAMessage(input))).toEqual(input)
  })

  it('faz round-trip de buttonsMessage (campo 42) e buttonsResponseMessage (campo 43)', () => {
    const buttonsInput: WAMessageContent = {
      buttonsMessage: {
        imageMessage: sampleImage,
        contentText: 'Deseja confirmar o agendamento?',
        footerText: 'Clínica Exemplo',
        headerType: 4,
        buttons: [
          {
            buttonId: 'btn-sim',
            buttonText: { displayText: 'Sim, confirmar' },
            type: 1,
          },
          {
            buttonId: 'btn-flow',
            buttonText: { displayText: 'Remarcar' },
            type: 2,
            nativeFlowInfo: {
              name: 'reschedule_flow',
              paramsJson: '{"slot":"morning"}',
            },
          },
        ],
        contextInfo: sampleContextInfo,
      },
    }

    expect(decodeWAMessage(encodeWAMessage(buttonsInput))).toEqual(buttonsInput)

    const buttonsRespInput: WAMessageContent = {
      buttonsResponseMessage: {
        selectedButtonId: 'btn-sim',
        selectedDisplayText: 'Sim, confirmar',
        type: 1,
        contextInfo: sampleContextInfo,
      },
    }

    expect(decodeWAMessage(encodeWAMessage(buttonsRespInput))).toEqual(buttonsRespInput)
  })

  it('faz round-trip de interactiveMessage (campo 45) com header, nativeFlow e carousel, e interactiveResponseMessage (campo 48)', () => {
    const interactiveInput: WAMessageContent = {
      interactiveMessage: {
        header: {
          title: 'Ofertas da Semana',
          subtitle: 'Selecione um cartão',
          imageMessage: sampleImage,
          hasMediaAttachment: true,
          jpegThumbnail: new Uint8Array([0x11, 0x22]),
        },
        body: { text: 'Deslize para ver os produtos' },
        footer: { text: 'CDWA Store' },
        nativeFlowMessage: {
          buttons: [
            { name: 'cta_url', buttonParamsJson: '{"display_text":"Ver loja","url":"https://example.com"}' },
          ],
          messageParamsJson: '{"source":"catalog"}',
          messageVersion: 1,
        },
        carouselMessage: {
          messageVersion: 1,
          cards: [
            {
              header: {
                title: 'Cartão 1',
                videoMessage: sampleVideo,
                hasMediaAttachment: true,
              },
              body: { text: 'Descrição do cartão 1' },
              footer: { text: 'R$ 49,90' },
              nativeFlowMessage: {
                buttons: [{ name: 'quick_reply', buttonParamsJson: '{"id":"card-1"}' }],
              },
            },
            {
              header: {
                title: 'Cartão 2',
                locationMessage: sampleLocation,
                hasMediaAttachment: false,
              },
              body: { text: 'Descrição do cartão 2' },
            },
          ],
        },
        contextInfo: sampleContextInfo,
      },
    }

    expect(decodeWAMessage(encodeWAMessage(interactiveInput))).toEqual(interactiveInput)

    const interactiveRespInput: WAMessageContent = {
      interactiveResponseMessage: {
        body: { text: 'Resposta selecionada', format: 1 },
        nativeFlowResponseMessage: {
          name: 'address_message',
          paramsJson: '{"city":"São Paulo"}',
          version: 2,
        },
        contextInfo: sampleContextInfo,
      },
    }

    expect(decodeWAMessage(encodeWAMessage(interactiveRespInput))).toEqual(interactiveRespInput)
  })

  it('faz round-trip de pollCreationMessage (49), pollCreationMessageV2 (60), pollCreationMessageV3 (64) e pollUpdateMessage (50)', () => {
    const pollBase = {
      encKey: new Uint8Array(32).fill(7),
      name: 'Qual linguagem você prefere?',
      options: [{ optionName: 'TypeScript' }, { optionName: 'Rust' }, { optionName: 'Go' }],
      selectableOptionsCount: 1,
      contextInfo: sampleContextInfo,
    }

    const pollV1: WAMessageContent = { pollCreationMessage: pollBase }
    const pollV2: WAMessageContent = { pollCreationMessageV2: pollBase }
    const pollV3: WAMessageContent = { pollCreationMessageV3: pollBase }

    expect(decodeWAMessage(encodeWAMessage(pollV1))).toEqual(pollV1)
    expect(decodeWAMessage(encodeWAMessage(pollV2))).toEqual(pollV2)
    expect(decodeWAMessage(encodeWAMessage(pollV3))).toEqual(pollV3)

    const pollUpdate: WAMessageContent = {
      pollUpdateMessage: {
        pollCreationMessageKey: {
          remoteJid: '120363000000000000@g.us',
          fromMe: false,
          id: 'POLL-MSG-1',
          participant: '5511999999999@s.whatsapp.net',
        },
        vote: {
          encPayload: new Uint8Array([1, 2, 3, 4, 5]),
          encIv: new Uint8Array([6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17]),
        },
        senderTimestampMs: 1733005555000,
      },
    }

    expect(decodeWAMessage(encodeWAMessage(pollUpdate))).toEqual(pollUpdate)
  })

  it('faz round-trip de albumMessage (campo 83)', () => {
    const input: WAMessageContent = {
      albumMessage: {
        expectedImageCount: 4,
        expectedVideoCount: 1,
        contextInfo: sampleContextInfo,
      },
    }

    expect(decodeWAMessage(encodeWAMessage(input))).toEqual(input)
  })

  it('ignora subcampos desconhecidos via skipType sem corromper campos conhecidos', () => {
    const subWriter = protobuf.Writer.create()
    subWriter.uint32(16).uint32(3) // expectedImageCount = 3
    subWriter.uint32((99 << 3) | 2).string('unknown-future-field')
    subWriter.uint32(24).uint32(2) // expectedVideoCount = 2

    const msgWriter = protobuf.Writer.create()
    msgWriter.uint32((83 << 3) | 2).bytes(subWriter.finish())

    const decoded = decodeWAMessage(msgWriter.finish())
    expect(decoded.albumMessage).toEqual({
      expectedImageCount: 3,
      expectedVideoCount: 2,
    })
  })

  it('preserva todos os tipos de mensagem dentro de HistorySync sem gerar buracos vazios', () => {
    const jid = '5511999999999@s.whatsapp.net'
    const contents: WAMessageContent[] = [
      { liveLocationMessage: { degreesLatitude: -23.5, degreesLongitude: -46.6, caption: 'Live' } },
      { templateMessage: { hydratedTemplate: { hydratedContentText: 'Template' }, templateId: 't1' } },
      { groupInviteMessage: { groupJid: '1203630001@g.us', inviteCode: 'CODE123', groupName: 'Grupo' } },
      { templateButtonReplyMessage: { selectedId: 'id-1', selectedDisplayText: 'Ok', selectedIndex: 0 } },
      { productMessage: { product: { productId: 'p1', title: 'Item', priceAmount1000: 10000 }, businessOwnerJid: jid } },
      { listMessage: { title: 'Lista', buttonText: 'Abrir', sections: [{ title: 'S1', rows: [{ title: 'R1', rowId: 'r1' }] }] } },
      { orderMessage: { orderId: 'o1', itemCount: 2, totalAmount1000: 25000, totalCurrencyCode: 'BRL' } },
      { listResponseMessage: { title: 'R1', singleSelectReply: { selectedRowId: 'r1' } } },
      { buttonsMessage: { contentText: 'Escolha', buttons: [{ buttonId: 'b1', buttonText: { displayText: 'B1' }, type: 1 }] } },
      { buttonsResponseMessage: { selectedButtonId: 'b1', selectedDisplayText: 'B1', type: 1 } },
      { interactiveMessage: { body: { text: 'Interativa' }, nativeFlowMessage: { buttons: [{ name: 'quick_reply', buttonParamsJson: '{}' }] } } },
      { interactiveResponseMessage: { body: { text: 'Resp' }, nativeFlowResponseMessage: { name: 'flow', paramsJson: '{}' } } },
      { pollCreationMessage: { name: 'Enquete V1', options: [{ optionName: 'A' }, { optionName: 'B' }], selectableOptionsCount: 1 } },
      { pollUpdateMessage: { pollCreationMessageKey: { remoteJid: jid, fromMe: false, id: 'P1' }, vote: { encPayload: new Uint8Array([1]), encIv: new Uint8Array([2]) }, senderTimestampMs: 1733006000000 } },
      { pollCreationMessageV2: { name: 'Enquete V2', options: [{ optionName: 'Sim' }], selectableOptionsCount: 1 } },
      { pollCreationMessageV3: { name: 'Enquete V3', options: [{ optionName: 'Não' }], selectableOptionsCount: 1 } },
      { albumMessage: { expectedImageCount: 5, expectedVideoCount: 0 } },
    ]

    const encodedHistory = encodeHistorySync({
      syncType: HistorySyncType.FULL,
      progress: 100,
      conversations: [
        {
          id: jid,
          name: 'Histórico Completo',
          messages: contents.map((message, idx) => ({
            key: { remoteJid: jid, fromMe: idx % 2 === 0, id: `HIST-MSG-${idx + 1}` },
            message,
            messageTimestamp: 1733000000 + idx,
          })),
        },
      ],
      pushnames: [],
      phoneNumberToLidMappings: [],
    })

    const decodedHistory = decodeHistorySync(encodedHistory)
    expect(decodedHistory.conversations).toHaveLength(1)
    const msgs = decodedHistory.conversations[0]!.messages
    expect(msgs).toHaveLength(contents.length)

    for (let i = 0; i < contents.length; i++) {
      expect(msgs[i]!.message).toBeDefined()
      expect(Object.keys(msgs[i]!.message!)).not.toHaveLength(0)
      expect(msgs[i]!.message).toEqual(contents[i])
    }
  })

  it('faz round-trip de protocolMessage com peerDataOperationRequestMessage PLACEHOLDER_MESSAGE_RESEND (type 0)', () => {
    const input: WAMessageContent = {
      protocolMessage: {
        type: 16,
        peerDataOperationRequestMessage: {
          peerDataOperationRequestType: 0,
          placeholderMessageResendRequest: [
            {
              messageKey: {
                remoteJid: '120363000000000000@g.us',
                fromMe: false,
                id: 'UNAVAILABLE-MSG-1',
                participant: '22222222222222@lid',
              },
            },
          ],
        },
      },
    }

    const encoded = encodeWAMessage(input)
    const decoded = decodeWAMessage(encoded)
    expect(decoded).toEqual(input)
  })

  it('faz round-trip de WAContextInfo com forwardingScore (campo 21) e isForwarded (campo 22)', () => {
    const input: WAMessageContent = {
      extendedTextMessage: {
        text: 'Mensagem encaminhada',
        contextInfo: {
          ...sampleContextInfo,
          forwardingScore: 5,
          isForwarded: true,
        },
      },
    }

    const encoded = encodeWAMessage(input)
    const decoded = decodeWAMessage(encoded)
    expect(decoded).toEqual(input)

    // Verifica que os wire tags 168 (field 21) e 176 (field 22) estão presentes no ContextInfo codificado
    const extBytes = (() => {
      const r = protobuf.Reader.create(encoded)
      while (r.pos < r.len) {
        const t = r.uint32()
        if (t >>> 3 === 6 && (t & 7) === 2) return r.bytes()
        r.skipType(t & 7)
      }
      return new Uint8Array()
    })()

    const ctxBytes = (() => {
      const r = protobuf.Reader.create(extBytes)
      while (r.pos < r.len) {
        const t = r.uint32()
        if (t >>> 3 === 17 && (t & 7) === 2) return r.bytes()
        r.skipType(t & 7)
      }
      return new Uint8Array()
    })()

    const fieldsSeen: Record<number, unknown> = {}
    const cr = protobuf.Reader.create(ctxBytes)
    while (cr.pos < cr.len) {
      const t = cr.uint32()
      const field = t >>> 3
      const wire = t & 7
      if (field === 21 && wire === 0) fieldsSeen[21] = cr.uint32()
      else if (field === 22 && wire === 0) fieldsSeen[22] = cr.bool()
      else cr.skipType(wire)
    }

    expect(fieldsSeen[21]).toBe(5)
    expect(fieldsSeen[22]).toBe(true)
  })

  it('faz round-trip de protocolMessage REVOKE (delete)', () => {
    const input: WAMessageContent = {
      protocolMessage: {
        key: {
          remoteJid: '5511999999999@s.whatsapp.net',
          fromMe: true,
          id: 'MSG-TO-REVOKE-1',
        },
        type: ProtocolMessageType.REVOKE,
      },
    }

    const decoded = decodeWAMessage(encodeWAMessage(input))
    expect(decoded).toEqual(input)
  })

  it('faz round-trip de protocolMessage MESSAGE_EDIT (edit) com editedMessage e timestampMs', () => {
    const input: WAMessageContent = {
      protocolMessage: {
        key: {
          remoteJid: '120363000000000000@g.us',
          fromMe: true,
          id: 'MSG-TO-EDIT-1',
          participant: '5511999999999@s.whatsapp.net',
        },
        type: ProtocolMessageType.MESSAGE_EDIT,
        editedMessage: {
          conversation: 'Texto editado com sucesso',
        },
        timestampMs: 1734000123456,
      },
    }

    const decoded = decodeWAMessage(encodeWAMessage(input))
    expect(decoded).toEqual(input)
  })
})
