(() => {
  const STORAGE_KEY = 'cdwa-docs-lang'
  const SUPPORTED_LOCALES = {
    pt: 'pt-BR',
    'pt-BR': 'pt-BR',
    en: 'en-US',
    'en-US': 'en-US',
  }

  const localeCache = new Map()
  const originalPt = new Map()
  let originalTitle = ''

  const COPY_ICON_SVG =
    '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>'
  const CHECK_ICON_SVG =
    '<svg viewBox="0 0 24 24" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>'
  const PLAY_ICON_SVG =
    '<svg viewBox="0 0 24 24" aria-hidden="true"><polygon points="6 4 20 12 6 20 6 4"/></svg>'
  const FORWARD_ICON_SVG =
    '<svg viewBox="0 0 24 24" aria-hidden="true"><polyline points="15 14 20 9 15 4"/><path d="M4 20v-7a4 4 0 0 1 4-4h12"/></svg>'

  const COPY_TEXT = {
    'pt-BR': {
      copy: 'Copiar',
      copied: 'Copiado!',
      aria: 'Copiar código',
      sim: 'Simular resultado',
      simHide: 'Ocultar simulação',
      simAria: 'Simular resultado no WhatsApp',
      online: 'online',
      previewBadge: 'Pré-visualização WhatsApp',
      forwarded: 'Encaminhada',
      forwardedMany: 'Encaminhada com frequência',
      linkTitle: 'CDWA - Documentação Oficial',
      linkDesc: 'Motor WhatsApp Web Multi-Device em Node.js e TypeScript',
      textMsg: 'Confira a documentação: <span style="color:#79c0ff;text-decoration:underline">https://cdwa.cdteambr.com/</span>',
      imgCaption: 'Legenda da foto!',
      vidCaption: 'Confira este vídeo!',
      docSub: '1 página • PDF • application/pdf',
      locName: 'Praça da Sé',
      locAddr: 'São Paulo - SP (-23.55052, -46.633308)',
      reactOriginal: 'Mensagem recebida no chat',
      fwdText: 'Mensagem encaminhada pelo CDWA',
      fwdImgCaption: 'Confira',
      starredMsg: 'Mensagem importante marcada com estrela no App State (regular_high)',
      audioStickerLabel: 'Figurinha com Áudio',
      stickerLabel: 'Figurinha WebP 512x512',
      editedText: 'Texto atualizado com sucesso!',
      editedLabel: 'Editada',
      deletedText: 'Você apagou esta mensagem',
    },
    'en-US': {
      copy: 'Copy',
      copied: 'Copied!',
      aria: 'Copy code',
      sim: 'Simulate result',
      simHide: 'Hide preview',
      simAria: 'Simulate WhatsApp result',
      online: 'online',
      previewBadge: 'WhatsApp Preview',
      forwarded: 'Forwarded',
      forwardedMany: 'Forwarded many times',
      linkTitle: 'CDWA - Official Documentation',
      linkDesc: 'WhatsApp Web Multi-Device Engine in Node.js & TypeScript',
      textMsg: 'Check out the docs: <span style="color:#79c0ff;text-decoration:underline">https://cdwa.cdteambr.com/</span>',
      imgCaption: 'Photo caption!',
      vidCaption: 'Check out this video!',
      docSub: '1 page • PDF • application/pdf',
      locName: 'Praça da Sé',
      locAddr: 'São Paulo - SP (-23.55052, -46.633308)',
      reactOriginal: 'Message received in chat',
      fwdText: 'Message forwarded via CDWA',
      fwdImgCaption: 'Check it out',
      starredMsg: 'Important message starred via App State (regular_high)',
      audioStickerLabel: 'Audio Sticker',
      stickerLabel: 'WebP Sticker 512x512',
      editedText: 'Message updated successfully!',
      editedLabel: 'Edited',
      deletedText: 'You deleted this message',
    },
  }

  let currentLocale = 'en-US'

  function getCopyStrings(locale) {
    return COPY_TEXT[normalizeLocale(locale)] || COPY_TEXT['en-US']
  }

  async function copyToClipboard(text) {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text)
      return
    }
    const textarea = document.createElement('textarea')
    textarea.value = text
    textarea.setAttribute('readonly', '')
    textarea.style.position = 'fixed'
    textarea.style.left = '-9999px'
    document.body.appendChild(textarea)
    textarea.select()
    const ok = document.execCommand('copy')
    document.body.removeChild(textarea)
    if (!ok) {
      throw new Error('Copy command failed')
    }
  }

  function renderWhatsAppPreviewHtml(type, locale) {
    const t = getCopyStrings(locale)
    const meta = '<div class="wa-meta"><span>10:42</span><span class="wa-checks">&#10003;&#10003;</span></div>'
    let body = ''

    if (type === 'text-link') {
      body = `
        <div class="wa-msg-row">
          <div class="wa-bubble">
            <div class="wa-link-card">
              <div class="wa-link-title">${t.linkTitle}</div>
              <div class="wa-link-desc">${t.linkDesc}</div>
              <div class="wa-link-domain">cdwa.cdteambr.com</div>
            </div>
            <div>${t.textMsg}</div>
            ${meta}
          </div>
        </div>`
    } else if (type === 'image') {
      body = `
        <div class="wa-msg-row">
          <div class="wa-bubble">
            <div class="wa-media-box">
              <svg width="42" height="42" viewBox="0 0 24 24" fill="none" stroke="#8ed8cb" stroke-width="1.6"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>
              <span class="wa-media-tag">JPG</span>
            </div>
            <div>${t.imgCaption}</div>
            ${meta}
          </div>
        </div>`
    } else if (type === 'video-gif') {
      body = `
        <div class="wa-msg-row">
          <div class="wa-bubble">
            <div class="wa-media-box">
              <div class="wa-media-play">${PLAY_ICON_SVG}</div>
              <span class="wa-media-tag">MP4 • 0:12</span>
            </div>
            <div>${t.vidCaption}</div>
            ${meta}
          </div>
        </div>`
    } else if (type === 'audio-ptt') {
      const bars = [8, 14, 20, 11, 18, 22, 13, 9, 17, 21, 15, 10, 19, 14, 8, 16, 20, 12, 9, 13]
        .map((h) => `<span style="height:${h}px"></span>`)
        .join('')
      body = `
        <div class="wa-msg-row">
          <div class="wa-bubble">
            <div class="wa-audio-row">
              <div class="wa-audio-play">${PLAY_ICON_SVG}</div>
              <div style="flex:1">
                <div class="wa-audio-wave">${bars}</div>
                <div class="wa-audio-meta"><span>0:15</span><span>PTT • Opus</span></div>
              </div>
            </div>
            ${meta}
          </div>
        </div>`
    } else if (type === 'sticker') {
      body = `
        <div class="wa-msg-row">
          <div class="wa-bubble wa-sticker-wrap">
            <div class="wa-sticker-card">
              <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="#00a884" stroke-width="1.8"><circle cx="12" cy="12" r="10"/><path d="M8 14s1.5 2 4 2 4-2 4-2"/><line x1="9" y1="9" x2="9.01" y2="9"/><line x1="15" y1="9" x2="15.01" y2="9"/></svg>
              <span style="font-size:0.7rem;color:#8696a0">${t.stickerLabel}</span>
            </div>
            ${meta}
          </div>
        </div>`
    } else if (type === 'audio-sticker') {
      body = `
        <div class="wa-msg-row">
          <div class="wa-bubble wa-sticker-wrap">
            <div class="wa-sticker-card">
              <svg width="46" height="46" viewBox="0 0 24 24" fill="none" stroke="#00a884" stroke-width="1.8"><circle cx="12" cy="12" r="10"/><path d="M8 14s1.5 2 4 2 4-2 4-2"/><line x1="9" y1="9" x2="9.01" y2="9"/><line x1="15" y1="9" x2="15.01" y2="9"/></svg>
              <span style="font-size:0.68rem;color:#8696a0">${t.audioStickerLabel}</span>
              <span class="wa-sticker-sound-badge">
                <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/></svg>
                0:04
              </span>
            </div>
            ${meta}
          </div>
        </div>`
    } else if (type === 'document') {
      body = `
        <div class="wa-msg-row">
          <div class="wa-bubble">
            <div class="wa-doc-card">
              <div class="wa-doc-icon">PDF</div>
              <div>
                <div class="wa-doc-name">documento.pdf</div>
                <div class="wa-doc-sub">${t.docSub}</div>
              </div>
            </div>
            ${meta}
          </div>
        </div>`
    } else if (type === 'location') {
      body = `
        <div class="wa-msg-row">
          <div class="wa-bubble">
            <div class="wa-loc-map">
              <svg width="34" height="34" viewBox="0 0 24 24" fill="#ea4335" stroke="#ffffff" stroke-width="1.5"><path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"/><circle cx="12" cy="10" r="3" fill="#ffffff"/></svg>
            </div>
            <div class="wa-loc-title">${t.locName}</div>
            <div class="wa-loc-addr">${t.locAddr}</div>
            ${meta}
          </div>
        </div>`
    } else if (type === 'reaction') {
      body = `
        <div class="wa-msg-row">
          <div class="wa-bubble">
            <div>${t.reactOriginal}</div>
            ${meta}
          </div>
          <div class="wa-reaction-pill">&#128077;</div>
        </div>`
    } else if (type === 'forwarded') {
      body = `
        <div class="wa-msg-row">
          <div class="wa-bubble">
            <div class="wa-forwarded">${FORWARD_ICON_SVG}<span>${t.forwarded}</span></div>
            <div>${t.fwdText}</div>
            ${meta}
          </div>
        </div>
        <div class="wa-msg-row">
          <div class="wa-bubble">
            <div class="wa-forwarded">${FORWARD_ICON_SVG}<span>${t.forwardedMany}</span></div>
            <div class="wa-media-box" style="height:110px">
              <svg width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="#8ed8cb" stroke-width="1.6"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>
              <span class="wa-media-tag">JPG</span>
            </div>
            <div>${t.fwdImgCaption}</div>
            ${meta}
          </div>
        </div>`
    } else if (type === 'starred') {
      body = `
        <div class="wa-msg-row">
          <div class="wa-bubble">
            <div>${t.starredMsg}</div>
            <div class="wa-meta"><span class="wa-star">&#9733;</span><span>10:42</span><span class="wa-checks">&#10003;&#10003;</span></div>
          </div>
        </div>`
    } else if (type === 'edited') {
      body = `
        <div class="wa-msg-row">
          <div class="wa-bubble">
            <div>${t.editedText}</div>
            <div class="wa-meta"><span>${t.editedLabel}</span><span>10:43</span><span class="wa-checks">&#10003;&#10003;</span></div>
          </div>
        </div>`
    } else if (type === 'deleted') {
      body = `
        <div class="wa-msg-row">
          <div class="wa-bubble">
            <div style="font-style:italic;color:#a6d5cc">&#8856; ${t.deletedText}</div>
            <div class="wa-meta"><span>10:44</span></div>
          </div>
        </div>`
    }

    return `
      <div class="wa-chat-header">
        <div class="wa-chat-contact">
          <div class="wa-avatar">CW</div>
          <div>
            <div class="wa-contact-name">Contato CDWA</div>
            <div class="wa-contact-status">${t.online}</div>
          </div>
        </div>
        <span class="wa-sim-badge">${t.previewBadge}</span>
      </div>
      <div class="wa-chat-body">${body}</div>`
  }

  function updateCopyButtonsLanguage(locale) {
    const labels = getCopyStrings(locale)
    document.querySelectorAll('.code-copy-btn').forEach((btn) => {
      btn.setAttribute('aria-label', labels.aria)
      if (!btn.classList.contains('copied')) {
        const labelEl = btn.querySelector('.code-copy-label')
        if (labelEl) labelEl.textContent = labels.copy
      }
    })
    document.querySelectorAll('.code-sim-btn').forEach((btn) => {
      btn.setAttribute('aria-label', labels.simAria)
      const labelEl = btn.querySelector('.code-sim-label')
      if (labelEl) {
        labelEl.textContent = btn.classList.contains('active') ? labels.simHide : labels.sim
      }
    })
    document.querySelectorAll('.wa-preview-panel[data-wa-type]').forEach((panel) => {
      const type = panel.getAttribute('data-wa-type')
      if (type) {
        panel.innerHTML = renderWhatsAppPreviewHtml(type, locale)
      }
    })
  }

  function setupCodeCopyButtons() {
    const labels = getCopyStrings(currentLocale)
    document.querySelectorAll('pre').forEach((pre) => {
      if (pre.parentElement && pre.parentElement.classList.contains('code-block')) {
        return
      }
      const wrapper = document.createElement('div')
      wrapper.className = 'code-block'
      pre.parentNode.insertBefore(wrapper, pre)
      wrapper.appendChild(pre)

      const actions = document.createElement('div')
      actions.className = 'code-actions'

      const previewType = pre.getAttribute('data-wa-preview')
      if (previewType) {
        const simBtn = document.createElement('button')
        simBtn.type = 'button'
        simBtn.className = 'code-sim-btn'
        simBtn.setAttribute('aria-label', labels.simAria)
        simBtn.setAttribute('aria-expanded', 'false')
        simBtn.innerHTML = `${PLAY_ICON_SVG}<span class="code-sim-label">${labels.sim}</span>`

        const panel = document.createElement('div')
        panel.className = 'wa-preview-panel'
        panel.setAttribute('data-wa-type', previewType)
        panel.innerHTML = renderWhatsAppPreviewHtml(previewType, currentLocale)

        simBtn.addEventListener('click', () => {
          const isOpen = panel.classList.toggle('open')
          simBtn.classList.toggle('active', isOpen)
          simBtn.setAttribute('aria-expanded', isOpen ? 'true' : 'false')
          const activeLabels = getCopyStrings(currentLocale)
          const labelEl = simBtn.querySelector('.code-sim-label')
          if (labelEl) {
            labelEl.textContent = isOpen ? activeLabels.simHide : activeLabels.sim
          }
        })

        actions.appendChild(simBtn)
        wrapper.appendChild(panel)
      }

      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'code-copy-btn'
      btn.setAttribute('aria-label', labels.aria)
      btn.innerHTML = `${COPY_ICON_SVG}<span class="code-copy-label">${labels.copy}</span>`

      let resetTimer = null
      btn.addEventListener('click', async () => {
        const codeEl = pre.querySelector('code')
        const rawText = (codeEl ? codeEl.textContent : pre.textContent) || ''
        try {
          await copyToClipboard(rawText.replace(/\n$/, ''))
          const activeLabels = getCopyStrings(currentLocale)
          btn.classList.add('copied')
          btn.innerHTML = `${CHECK_ICON_SVG}<span class="code-copy-label">${activeLabels.copied}</span>`
          if (resetTimer) clearTimeout(resetTimer)
          resetTimer = setTimeout(() => {
            const currentLabels = getCopyStrings(currentLocale)
            btn.classList.remove('copied')
            btn.innerHTML = `${COPY_ICON_SVG}<span class="code-copy-label">${currentLabels.copy}</span>`
          }, 2000)
        } catch {
          // Ignore clipboard permission errors silently
        }
      })

      actions.appendChild(btn)
      wrapper.appendChild(actions)
    })
  }

  function normalizeLocale(lang) {
    return SUPPORTED_LOCALES[lang] || 'en-US'
  }

  function getCurrentPageName() {
    const path = window.location.pathname
    const file = path.substring(path.lastIndexOf('/') + 1)
    return file || 'index.html'
  }

  function getBaseI18nPath() {
    const script = document.currentScript || document.querySelector('script[src*="i18n.js"]')
    if (script && script.src) {
      return script.src.substring(0, script.src.lastIndexOf('/') + 1)
    }
    return 'i18n/'
  }

  const baseI18nPath = getBaseI18nPath()

  async function loadLocale(locale) {
    if (localeCache.has(locale)) {
      return localeCache.get(locale)
    }
    const res = await fetch(`${baseI18nPath}${locale}.json`)
    if (!res.ok) {
      throw new Error(`Failed to load locale ${locale}: HTTP ${res.status}`)
    }
    const data = await res.json()
    localeCache.set(locale, data)
    return data
  }

  async function applyLanguage(lang) {
    const locale = normalizeLocale(lang)
    currentLocale = locale
    const isPt = locale === 'pt-BR'
    document.documentElement.lang = locale

    let dict = null
    try {
      dict = await loadLocale(locale)
    } catch {
      // Fallback gracefully when opened via file:// without a local HTTP server
      dict = null
    }

    const page = getCurrentPageName()
    if (dict && dict.titles && dict.titles[page]) {
      document.title = dict.titles[page]
    } else if (isPt && originalTitle) {
      document.title = originalTitle
    }

    const strings = dict && dict.strings ? dict.strings : null
    document.querySelectorAll('[data-i18n]').forEach((el) => {
      const key = el.getAttribute('data-i18n')
      if (!key) return
      if (strings && Object.prototype.hasOwnProperty.call(strings, key)) {
        el.innerHTML = strings[key]
      } else if (isPt && originalPt.has(el)) {
        el.innerHTML = originalPt.get(el)
      }
    })

    document.querySelectorAll('[data-lang-select]').forEach((select) => {
      if (select.value !== locale) {
        select.value = locale
      }
    })

    updateCopyButtonsLanguage(locale)

    try {
      localStorage.setItem(STORAGE_KEY, locale)
    } catch {
      // Ignore storage errors in restricted environments
    }
  }

  document.addEventListener('DOMContentLoaded', () => {
    originalTitle = document.title
    document.querySelectorAll('[data-i18n]').forEach((el) => {
      originalPt.set(el, el.innerHTML)
    })

    document.querySelectorAll('[data-lang-select]').forEach((select) => {
      select.addEventListener('change', (event) => {
        void applyLanguage(event.target.value)
      })
    })

    let savedLang = 'en-US'
    try {
      savedLang = localStorage.getItem(STORAGE_KEY) || 'en-US'
    } catch {
      savedLang = 'en-US'
    }

    const initialLocale = normalizeLocale(savedLang)
    currentLocale = initialLocale
    document.documentElement.lang = initialLocale
    document.querySelectorAll('[data-lang-select]').forEach((select) => {
      if (select.value !== initialLocale) {
        select.value = initialLocale
      }
    })

    if (initialLocale === 'en-US') {
      void applyLanguage('en-US')
    }

    setupCodeCopyButtons()
  })
})()
