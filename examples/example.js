// Exemplo de Envio e Recebimento em JavaScript Puro (.js)
// Execute com: node examples/example.js
import makeWASocket, {
  useSecureAuthState,
  makeCacheableSignalKeyStore,
  fetchLatestWaWebVersion,
  shouldReconnect,
  isLoggedOut,
  normalizeMessageContent,
  downloadAudioStickerMedia,
  MessageStubType,
} from '../dist/index.js'

const messageStore = new Map()

async function startBot() {
  console.log('Iniciando bot em JavaScript puro (Node.js)...')

  // 1. Armazenamento seguro de credenciais com senha mestra
  const auth = await useSecureAuthState('./auth_info', 'minha-chave-secreta-js')

  // 2. Obtém a versão mais recente do WhatsApp Web (com fallback automático)
  const { version } = await fetchLatestWaWebVersion()

  // 3. Criação do cliente com cache em memória e getMessage para <receipt type="retry">
  const sock = makeWASocket({
    auth: {
      creds: auth.creds,
      keys: makeCacheableSignalKeyStore(auth.keys),
      saveCreds: auth.saveCreds,
    },
    version,
    printQRInTerminal: true,
    getMessage: async (key) => {
      if (!key.id) return undefined
      return messageStore.get(`${key.remoteJid}:${key.id}`)
    },
  })

  sock.on('error', (err) => {
    console.error('Erro no cliente WhatsApp:', err.message)
  })

  // 4. Monitoramento da conexão e reconexão
  sock.on('connection.update', async (update) => {
    const { connection, qr, lastDisconnect } = update

    if (qr) {
      console.log('QR Code gerado! Escaneie no WhatsApp.')
    }

    if (connection === 'open') {
      console.log('Bot conectado com sucesso!')
      await testarEnvioDeMensagens(sock)
    }

    if (connection === 'close') {
      const error = lastDisconnect?.error
      console.log('Conexão encerrada:', error?.message)
      if (shouldReconnect(error)) {
        await startBot()
      } else if (isLoggedOut(error)) {
        console.log('Sessão desvinculada. Remova ./auth_info e gere novo QR.')
      }
    }
  })

  // 5. Recebimento de mensagens e figurinhas com áudio
  sock.on('messages.upsert', async ({ messages, type }) => {
    for (const msg of messages) {
      if (msg.messageStubType === MessageStubType.CIPHERTEXT) continue
      if (msg.key.id && msg.message) {
        messageStore.set(`${msg.key.remoteJid}:${msg.key.id}`, msg.message)
      }
      const content = normalizeMessageContent(msg.message)
      const text = content?.conversation || content?.extendedTextMessage?.text
      if (text) console.log(`[${type}] ${msg.pushName || msg.key.remoteJid}:`, text)

      if (msg.message?.audioStickerMessage) {
        const { sticker, audio } = await downloadAudioStickerMedia(msg)
        console.log('Sound sticker recebido:', sticker.length, audio.length)
      }
    }
  })

  // 6. Sincronização de histórico e App State
  sock.on('messaging-history.set', ({ chats, contacts, messages, progress, isLatest }) => {
    console.log(
      `Histórico (${progress}%, isLatest=${Boolean(isLatest)}): ${chats.length} chats, ${contacts.length} contatos, ${messages.length} msgs`
    )
  })

  // 7. Conectar
  await sock.connect()
}

/**
 * Demonstração de envio em JavaScript puro
 */
async function testarEnvioDeMensagens(sock) {
  const jid = '5511999999999@s.whatsapp.net'

  console.log('Enviando mensagens de teste...')

  // 1. Texto simples
  const res = await sock.sendMessage(jid, { text: 'Olá do Node.js com JavaScript puro!' })
  if (res.key.id && res.message) {
    messageStore.set(`${jid}:${res.key.id}`, res.message)
  }

  // 2. Imagem (via URL ou Buffer)
  await sock.sendMessage(jid, {
    image: { url: 'https://placehold.co/600x400/png' },
    caption: 'Foto enviada em JS puro!',
  })

  // 3. Vídeo ou GIF
  await sock.sendMessage(jid, {
    video: { url: 'https://www.w3schools.com/html/mov_bbb.mp4' },
    caption: 'Vídeo em JavaScript puro!',
    gifPlayback: false,
  })

  // 4. Áudio / Nota de voz (PTT azul)
  await sock.sendMessage(jid, {
    audio: { url: 'https://www.soundhelix.com/examples/mp3/SoundHelix-Song-1.mp3' },
    ptt: true,
  })

  // 5. Localização GPS
  await sock.sendMessage(jid, {
    location: {
      degreesLatitude: -23.55052,
      degreesLongitude: -46.633308,
      name: 'Praça da Sé',
      address: 'São Paulo, SP',
    },
  })

  // 6. Contato com vCard
  const vcard =
    'BEGIN:VCARD\n' +
    'VERSION:3.0\n' +
    'FN:Suporte CDWA\n' +
    'TEL;type=CELL;waid=5511999999999:+55 11 99999-9999\n' +
    'END:VCARD'

  await sock.sendMessage(jid, {
    contact: {
      displayName: 'Suporte CDWA',
      vcard,
    },
  })

  // 7. Reação com emoji
  await sock.sendMessage(jid, {
    react: {
      text: '🔥',
      key: {
        remoteJid: jid,
        id: 'MESSAGE_ID_ALVO',
      },
    },
  })

  // 8. Figurinha com áudio (Sound Sticker)
  // await sock.sendAudioSticker(jid, {
  //   sticker: { url: 'https://exemplo.com/figurinha.webp' },
  //   audio: { url: 'https://exemplo.com/som.ogg' },
  //   seconds: 4,
  // })

  console.log('Todas as mensagens foram despachadas com sucesso!')
}

startBot().catch(console.error)
