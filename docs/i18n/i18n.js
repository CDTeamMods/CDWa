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

  function normalizeLocale(lang) {
    return SUPPORTED_LOCALES[lang] || 'pt-BR'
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

    let savedLang = 'pt-BR'
    try {
      savedLang = localStorage.getItem(STORAGE_KEY) || 'pt-BR'
    } catch {
      savedLang = 'pt-BR'
    }

    if (normalizeLocale(savedLang) === 'en-US') {
      void applyLanguage('en-US')
    }
  })
})()
