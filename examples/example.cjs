// Exemplo de Envio e Recebimento em CommonJS Puro (.cjs)
// Execute com: node examples/example.cjs
const {
  default: makeWASocket,
  useSecureAuthState,
  makeCacheableSignalKeyStore,
  fetchLatestWaWebVersion,
  shouldReconnect,
  isLoggedOut,
  normalizeMessageContent,
} = require('../dist/index.cjs')

const messageStore = new Map()

async function startBot() {
  console.log('Iniciando bot em CommonJS puro (require)...')

  // 1. Armazenamento seguro de credenciais
  const auth = await useSecureAuthState('./auth_info', 'minha-chave-secreta-cjs')

  // 2. Obtém a versão mais recente do WhatsApp Web (com fallback automático)
  const { version } = await fetchLatestWaWebVersion()

  // 3. Inicializa o cliente WhatsApp com cache em memória e getMessage para retry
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

  // 4. Monitora conexão e reconexão
  sock.on('connection.update', async (update) => {
    const { connection, qr, lastDisconnect } = update

    if (qr) {
      console.log('QR Code gerado! Escaneie no WhatsApp.')
    }

    if (connection === 'open') {
      console.log('Bot conectado via CommonJS puro!')
      await testarEnvios(sock)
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

  // 5. Recebimento de mensagens
  sock.on('messages.upsert', ({ messages, type }) => {
    for (const msg of messages) {
      if (msg.key.id && msg.message) {
        messageStore.set(`${msg.key.remoteJid}:${msg.key.id}`, msg.message)
      }
      const content = normalizeMessageContent(msg.message)
      const text = content?.conversation || content?.extendedTextMessage?.text
      if (text) console.log(`[${type}] ${msg.pushName || msg.key.remoteJid}:`, text)
    }
  })

  // 6. Conectar
  await sock.connect()
}

async function testarEnvios(sock) {
  const jid = '5511999999999@s.whatsapp.net'

  // Texto (salvo para eventual <receipt type="retry">)
  const res = await sock.sendMessage(jid, { text: 'Mensagem enviada com CommonJS puro (require)!' })
  if (res.key.id && res.message) {
    messageStore.set(`${jid}:${res.key.id}`, res.message)
  }

  // Imagem
  await sock.sendMessage(jid, {
    image: { url: 'https://placehold.co/600x400/png' },
    caption: 'Foto enviada via CommonJS!',
  })

  // Áudio PTT (nota de voz azul)
  await sock.sendMessage(jid, {
    audio: { url: 'https://www.soundhelix.com/examples/mp3/SoundHelix-Song-1.mp3' },
    ptt: true,
  })

  // Localização GPS
  await sock.sendMessage(jid, {
    location: {
      degreesLatitude: -23.55052,
      degreesLongitude: -46.633308,
      name: 'Praça da Sé',
    },
  })
}

startBot().catch(console.error)
