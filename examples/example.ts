import makeWASocket, {
  useSecureAuthState,
  makeCacheableSignalKeyStore,
  fetchLatestWaWebVersion,
  shouldReconnect,
  isLoggedOut,
  normalizeMessageContent,
  downloadMediaMessage,
  downloadAudioStickerMedia,
  MessageStubType,
  type WAMessageContent,
  type WAMessageKey,
} from '../src/index.js'

// Store simples em memória para suportar reenvio automático em <receipt type="retry">
const messageStore = new Map<string, WAMessageContent>()

async function startBot() {
  // 1. Inicializa o estado de autenticação com armazenamento encriptado at-rest
  const auth = await useSecureAuthState('./auth_info', 'chave-mestra-ultra-segura-123')

  // 2. Obtém a versão mais recente do WhatsApp Web (com fallback automático)
  const { version } = await fetchLatestWaWebVersion()

  // 3. Instancia o cliente moderno com cache de chaves em RAM e getMessage para retry
  const sock = makeWASocket({
    auth: {
      creds: auth.creds,
      keys: makeCacheableSignalKeyStore(auth.keys),
      saveCreds: auth.saveCreds,
    },
    version,
    printQRInTerminal: true,
    getMessage: async (key: WAMessageKey) => {
      if (!key.id) return undefined
      return messageStore.get(`${key.remoteJid}:${key.id}`)
    },
  })

  sock.on('error', (err) => {
    console.error('Erro no cliente WhatsApp:', err.message)
  })

  // 4. Monitora status da conexão, QR Code e reconexão segura
  sock.on('connection.update', async (update) => {
    const { connection, qr, lastDisconnect } = update

    if (qr) {
      console.log('QR Code gerado! Escaneie no WhatsApp.')
    }

    if (connection === 'open') {
      console.log('Conexão estabelecida com sucesso!')
      await enviarExemplos(sock)
    }

    if (connection === 'close') {
      const error = lastDisconnect?.error
      console.log('Conexão encerrada:', error?.message)

      if (shouldReconnect(error)) {
        console.log('Reconectando...')
        await startBot()
      } else if (isLoggedOut(error)) {
        console.log('Sessão desvinculada no celular. Remova ./auth_info e gere novo QR.')
      }
    }
  })

  // 5. Recebimento de mensagens e download de mídias (incluindo figurinhas com áudio)
  sock.on('messages.upsert', async ({ messages, type }) => {
    for (const msg of messages) {
      if (msg.messageStubType === MessageStubType.CIPHERTEXT) {
        console.warn('Falha ao descriptografar mensagem:', msg.messageStubParameters)
        continue
      }

      if (msg.key.id && msg.message) {
        messageStore.set(`${msg.key.remoteJid}:${msg.key.id}`, msg.message)
      }

      const content = normalizeMessageContent(msg.message)
      const text = content?.conversation || content?.extendedTextMessage?.text
      if (text) {
        console.log(`[${type}] ${msg.pushName || msg.key.remoteJid}:`, text)
      }

      // Download automático caso receba figurinha com áudio
      if (msg.message?.audioStickerMessage) {
        const { sticker, audio } = await downloadAudioStickerMedia(msg)
        console.log('Figurinha com áudio recebida:', sticker.length, 'bytes / áudio:', audio.length, 'bytes')
      } else if (content?.imageMessage) {
        const imgBuffer = await downloadMediaMessage(msg, 'buffer')
        console.log('Imagem recebida:', imgBuffer.length, 'bytes')
      }
    }
  })

  // 6. Sincronização de histórico e App State (contatos da agenda e chats)
  sock.on('messaging-history.set', ({ chats, contacts, messages, syncType, progress, isLatest }) => {
    console.log(
      `Histórico [${syncType}] (${progress}%, isLatest=${Boolean(isLatest)}): ${chats.length} chats, ${contacts.length} contatos, ${messages.length} msgs`
    )
  })

  sock.on('contacts.upsert', (contacts) => {
    console.log('Contatos sincronizados (App State / Push):', contacts.length)
  })

  // 7. Conecta ao WebSocket do WhatsApp
  await sock.connect()
}

/**
 * Exemplos de envio de todos os tipos de mensagem
 */
async function enviarExemplos(sock: ReturnType<typeof makeWASocket>) {
  const targetJid = '5511999999999@s.whatsapp.net'

  // 1. Mensagem de Texto (armazenada para eventual <receipt type="retry">)
  const textRes = await sock.sendMessage(targetJid, { text: 'Olá! Mensagem enviada pelo CDWA.' })
  if (textRes.key.id && textRes.message) {
    messageStore.set(`${targetJid}:${textRes.key.id}`, textRes.message)
  }

  // 2. Mensagem de Imagem (Buffer ou URL)
  await sock.sendMessage(targetJid, {
    image: { url: 'https://placehold.co/600x400/png' },
    caption: 'Foto demonstrativa!',
  })

  // 3. Mensagem de Vídeo (com suporte a GIF / PTV)
  await sock.sendMessage(targetJid, {
    video: { url: 'https://www.w3schools.com/html/mov_bbb.mp4' },
    caption: 'Vídeo demonstrativo!',
    gifPlayback: false,
  })

  // 4. Mensagem de Áudio / Nota de Voz (PTT)
  await sock.sendMessage(targetJid, {
    audio: { url: 'https://www.soundhelix.com/examples/mp3/SoundHelix-Song-1.mp3' },
    ptt: true, // true envia como áudio gravado no microfone (nota de voz azul)
  })

  // 5. Mensagem de Localização GPS
  await sock.sendMessage(targetJid, {
    location: {
      degreesLatitude: -23.55052,
      degreesLongitude: -46.633308,
      name: 'Praça da Sé',
      address: 'São Paulo, SP, Brasil',
    },
  })

  // 6. Mensagem de Contato (vCard)
  const vcard =
    'BEGIN:VCARD\n' +
    'VERSION:3.0\n' +
    'FN:Suporte Técnico\n' +
    'TEL;type=CELL;waid=5511999999999:+55 11 99999-9999\n' +
    'END:VCARD'

  await sock.sendMessage(targetJid, {
    contact: {
      displayName: 'Suporte Técnico',
      vcard,
    },
  })

  // 7. Reação em mensagem
  await sock.sendMessage(targetJid, {
    react: {
      text: '🚀',
      key: {
        remoteJid: targetJid,
        id: 'MESSAGE_ID_ALVO',
      },
    },
  })

  // 8. Figurinha com áudio (Sound Sticker - WebP animado 512x512 + Ogg/Opus)
  // await sock.sendAudioSticker(targetJid, {
  //   sticker: fs.readFileSync('./figurinha-animada.webp'),
  //   audio: fs.readFileSync('./som.ogg'),
  //   seconds: 4,
  //   packName: 'Meus Sons',
  //   packPublisher: 'CDWA',
  // })
}

startBot().catch(console.error)
