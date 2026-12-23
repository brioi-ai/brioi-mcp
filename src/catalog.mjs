import { supplementPricing } from './public-pricing.mjs'
import bundledMediaCatalog from '../catalog/media-catalog.json' with { type: 'json' }

const DEFAULT_PRICING_URL = 'https://brioi.com/pricing/data.json'
const DEFAULT_MEDIA_CATALOG_URL = 'https://brioi.com/tools/media-catalog.json'
const DEFAULT_DOCS_BASE_URL = 'https://brioi.com'
const DEFAULT_STATUS_URL = 'https://vip.brioi.com/vip-status/summary.json'

const PRICING_TTL_MS = 5 * 60 * 1000
const MEDIA_TTL_MS = 10 * 60 * 1000
const DOCS_TTL_MS = 30 * 60 * 1000
const STATUS_TTL_MS = 30 * 1000

const cache = {
  pricing: { value: null, expiresAt: 0 },
  mediaCatalog: { value: null, expiresAt: 0 },
  docsIndex: { zh: { value: null, expiresAt: 0 }, en: { value: null, expiresAt: 0 } },
  docsMarkdown: new Map(),
  status: { value: null, expiresAt: 0 },
}

export function resetAllCaches() {
  cache.pricing = { value: null, expiresAt: 0 }
  cache.mediaCatalog = { value: null, expiresAt: 0 }
  cache.docsIndex.zh = { value: null, expiresAt: 0 }
  cache.docsIndex.en = { value: null, expiresAt: 0 }
  cache.docsMarkdown.clear()
  cache.status = { value: null, expiresAt: 0 }
}

export function getBundledMediaCatalog() {
  return bundledMediaCatalog
}

export function normalizeToken(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, '')
}

async function fetchJsonCached(slot, url, ttlMs, { fetchImpl = fetch, timeoutMs = 10_000, skipRemote = false, fallback = null } = {}) {
  const now = Date.now()
  if (slot.value && now < slot.expiresAt) return slot.value
  if (!skipRemote && url) {
    try {
      const res = await fetchImpl(url, {
        headers: { Accept: 'application/json', 'User-Agent': 'brioi-mcp/1.0' },
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (res.ok) {
        let json = await res.json()
        if (slot === cache.pricing && url === DEFAULT_PRICING_URL) {
          json = await supplementPricing(json, bundledMediaCatalog, fetchImpl)
        }
        slot.value = json
        slot.expiresAt = now + ttlMs
        return json
      }
    } catch {
      // Fallback to stale cache or bundled snapshot below
    }
  }
  if (slot.value) return slot === cache.pricing ? { ...slot.value, stale: true } : slot.value
  if (fallback !== null) {
    slot.value = fallback
    slot.expiresAt = now + Math.min(ttlMs, 60_000)
    return fallback
  }
  return null
}

export async function loadPricing({
  pricingUrl = process.env.BRIOI_PRICING_URL || DEFAULT_PRICING_URL,
  fetchImpl = fetch,
  skipRemote = process.env.BRIOI_OFFLINE === '1',
} = {}) {
  return fetchJsonCached(cache.pricing, pricingUrl, PRICING_TTL_MS, {
    fetchImpl,
    skipRemote,
    fallback: { schemaVersion: '1.1', currency: 'CNY', usdExchangeRate: 6.6667, models: [] },
  })
}

export async function loadMediaCatalog({
  catalogUrl = process.env.BRIOI_MEDIA_CATALOG_URL || DEFAULT_MEDIA_CATALOG_URL,
  fetchImpl = fetch,
  skipRemote = process.env.BRIOI_OFFLINE === '1',
} = {}) {
  const loaded = await fetchJsonCached(cache.mediaCatalog, catalogUrl, MEDIA_TTL_MS, {
    fetchImpl,
    skipRemote,
    fallback: bundledMediaCatalog,
  })
  if (!loaded || !Array.isArray(loaded.models)) return bundledMediaCatalog
  // During a rolling release keep corrected contracts until the site catches up.
  if ((loaded.revision || 0) < bundledMediaCatalog.revision) {
    const byId = new Map(bundledMediaCatalog.models.map(m => [m.id, m]))
    return { ...loaded, models: [...bundledMediaCatalog.models, ...loaded.models.filter(m => !byId.has(m.id))] }
  }
  const seen = new Set(loaded.models.map((m) => String(m?.id || '').toLowerCase()))
  const extraBundled = (bundledMediaCatalog.models || []).filter((m) => !seen.has(String(m?.id || '').toLowerCase()))
  if (extraBundled.length === 0) return loaded
  return { ...loaded, models: [...loaded.models, ...extraBundled] }
}

export async function loadDocsIndex(lang = 'zh', {
  docsBaseUrl = process.env.BRIOI_DOCS_BASE_URL || DEFAULT_DOCS_BASE_URL,
  fetchImpl = fetch,
  skipRemote = process.env.BRIOI_OFFLINE === '1',
} = {}) {
  const key = lang === 'en' ? 'en' : 'zh'
  const url = key === 'en'
    ? `${docsBaseUrl.replace(/\/+$/, '')}/en/docs/search-index.json`
    : `${docsBaseUrl.replace(/\/+$/, '')}/docs/search-index.json`
  const loaded = await fetchJsonCached(cache.docsIndex[key], url, DOCS_TTL_MS, {
    fetchImpl,
    skipRemote,
    fallback: [],
  })
  return Array.isArray(loaded) ? loaded : []
}

export async function loadDocMarkdown(slug, lang = 'zh', {
  docsBaseUrl = process.env.BRIOI_DOCS_BASE_URL || DEFAULT_DOCS_BASE_URL,
  fetchImpl = fetch,
} = {}) {
  const cleanSlug = String(slug || '').trim().replace(/^\/+|\/+$/g, '').replace(/\.md$/i, '')
  if (!cleanSlug || !/^[a-z0-9][a-z0-9/_-]{0,120}$/i.test(cleanSlug)) {
    throw new Error(`Invalid documentation slug: ${slug}`)
  }
  const key = `${lang === 'en' ? 'en' : 'zh'}:${cleanSlug}`
  const cached = cache.docsMarkdown.get(key)
  const now = Date.now()
  if (cached && now < cached.expiresAt) return cached.value

  const base = docsBaseUrl.replace(/\/+$/, '')
  const url = lang === 'en' ? `${base}/en/docs/${cleanSlug}.md` : `${base}/docs/${cleanSlug}.md`
  const res = await fetchImpl(url, {
    headers: { Accept: 'text/markdown, text/plain, */*', 'User-Agent': 'brioi-mcp/1.0' },
    signal: AbortSignal.timeout(12_000),
  })
  if (!res.ok) {
    throw new Error(`Documentation page "${cleanSlug}" (${lang}) not found (HTTP ${res.status})`)
  }
  const markdown = await res.text()
  const value = {
    slug: cleanSlug,
    lang: lang === 'en' ? 'en' : 'zh',
    url: url.slice(0, -3).replace(/\/quickstart$/, '') + '/',
    markdownUrl: url,
    markdown,
  }
  cache.docsMarkdown.set(key, { value, expiresAt: now + DOCS_TTL_MS })
  return value
}

export async function loadServiceStatus({
  statusUrl = process.env.BRIOI_STATUS_URL || DEFAULT_STATUS_URL,
  fetchImpl = fetch,
  skipRemote = process.env.BRIOI_OFFLINE === '1',
} = {}) {
  return fetchJsonCached(cache.status, statusUrl, STATUS_TTL_MS, {
    fetchImpl,
    skipRemote,
    timeoutMs: 8_000,
    fallback: null,
  })
}

export function findPricingModel(pricingData, query) {
  const models = Array.isArray(pricingData?.models) ? pricingData.models : []
  const raw = String(query || '').trim().toLowerCase()
  if (!raw) return null
  const exact = models.find((m) => String(m.id || '').toLowerCase() === raw)
  if (exact) return exact
  const norm = normalizeToken(raw)
  const candidates = models.filter(m => normalizeToken(m.id) === norm || normalizeToken(m.name) === norm)
  return candidates.length === 1 ? candidates[0] : null
}

export function resolveQuote(pricingData, catalog, query, kind) {
  const spec = resolveMediaSpec(catalog, query, kind, pricingData)
  const model = spec
    ? pricingData?.models?.find(m => m.id === spec.id)
    : findPricingModel(pricingData, query)
  return { spec, model: model || null }
}

export function searchPricingModels(pricingData, { query = '', category = 'all', vendor = '', limit = 20 } = {}, mediaCatalog = null) {
  const models = Array.isArray(pricingData?.models) ? pricingData.models : []
  const cat = String(category || 'all').toLowerCase()
  const ven = String(vendor || '').trim().toLowerCase()
  const terms = String(query || '').trim().toLowerCase().split(/\s+/).filter(Boolean)

  const scored = []
  for (const m of models) {
    const spec = mediaCatalog?.models?.find(spec => spec.id === m.id)
    const kind = spec?.kind
    const mCat = kind || (m.supportedProtocols?.includes('openai-video') ? 'video' : m.category)
    if (cat !== 'all') {
      if (cat === 'audio' || cat === 'tts') {
        const isAudio = mCat === 'audio' || (mCat !== 'video' && (m.supportedProtocols?.includes('audio-generation') || /audio|tts|speech/i.test(`${m.id} ${m.name}`)))
        if (!isAudio) continue
      } else if (cat === 'llm' || cat === 'chat' || cat === 'text') {
        if (mCat !== 'language') continue
      } else if (mCat !== cat) {
        continue
      }
    }
    if (ven && !String(m.vendor || '').toLowerCase().includes(ven)) continue

    let score = 1
    if (terms.length > 0) {
      const idLow = String(m.id || '').toLowerCase()
      const nameLow = String(m.name || '').toLowerCase()
      const hay = `${idLow} ${nameLow} ${(spec?.aliases || []).join(' ')} ${m.vendor || ''} ${m.noteZh || ''} ${m.noteEn || ''} ${(m.supportedProtocols || []).join(' ')}`.toLowerCase()
      if (!terms.every((t) => hay.includes(t) || normalizeToken(hay).includes(normalizeToken(t)))) {
        continue
      }
      score = 0
      for (const t of terms) {
        if (idLow === t || nameLow === t) score += 20
        else if (idLow.includes(t)) score += 10
        else if (nameLow.includes(t)) score += 8
        else score += 3
      }
    }
    scored.push({ model: m, score })
  }

  scored.sort((a, b) => b.score - a.score)
  const max = Math.max(1, Math.min(50, Number(limit) || 20))
  return {
    total: scored.length,
    models: scored.slice(0, max).map((s) => s.model),
  }
}

export function resolveMediaSpec(mediaCatalog, modelInput, kind, pricingData = null) {
  const list = (mediaCatalog?.models || []).filter((m) => !kind || m.kind === kind)
  const raw = String(modelInput || '').trim()
  if (!raw) {
    const defaultId = kind === 'video' ? mediaCatalog?.defaultVideoModel : mediaCatalog?.defaultImageModel
    return list.find((m) => m.id === defaultId) || list[0] || null
  }

  // 1. Exact ID match in media-catalog.json always wins
  const exact = list.find((m) => m.id.toLowerCase() === raw.toLowerCase())
  if (exact) return exact

  // 2. Day-0 dynamic synthesis from live pricing/data.json (prevents "Unknown model" when new models launch)
  // Native MJ actions never use the generic OpenAI route, even if a price row suggests it.
  if (!/^mj[_-]/i.test(raw) && pricingData && Array.isArray(pricingData.models)) {
    const pExact = pricingData.models.find((m) => String(m.id || '').toLowerCase() === raw.toLowerCase())
    if (pExact) {
      const protos = Array.isArray(pExact.supportedProtocols) ? pExact.supportedProtocols : []
      if ((!kind || kind === 'video') && pExact.category === 'video' && protos.includes('openai-video')) {
        return {
          id: pExact.id,
          kind: 'video',
          protocol: 'video_v1_ref',
          title: pExact.name || pExact.id,
          defaultResolution: '720p',
          defaultAspectRatio: '16:9',
          defaultDuration: 5,
          minDuration: 2,
          maxDuration: 60,
          highCostResolutions: ['4k', '2k'],
        }
      }
      if ((!kind || kind === 'image') && pExact.category === 'image' && protos.includes('image-generation')) {
        return {
          id: pExact.id,
          kind: 'image',
          protocol: 'openai_async_image',
          title: pExact.name || pExact.id,
          defaultSize: 'auto',
          highCostSizes: ['8K'],
        }
      }
    }
  }

  // Resolve titles across the entire catalog before considering any aliases.
  const norm = normalizeToken(raw)
  const unique = matches => {
    if (matches.length > 1) throw new Error('Ambiguous model. Specify one of: ' + matches.map(m => m.id).join(', '))
    return matches[0]
  }
  return unique(list.filter(m => normalizeToken(m.id) === norm))
    || unique(list.filter(m => normalizeToken(m.title) === norm))
    || unique(list.filter(m => m.aliases?.some(alias => normalizeToken(alias) === norm)))
    || null
}

export function searchDocsEntries(entries, query, { limit = 8 } = {}) {
  const list = Array.isArray(entries) ? entries : []
  const terms = String(query || '').trim().toLowerCase().split(/\s+/).filter(Boolean)
  const scored = []
  for (const item of list) {
    const title = String(item.t || '')
    const slug = String(item.s || '')
    const desc = String(item.d || '')
    const headings = Array.isArray(item.h) ? item.h.join(' ') : ''
    const keywords = String(item.k || '')
    const hay = `${slug} ${title} ${item.c || ''} ${desc} ${headings} ${keywords}`.toLowerCase()
    if (terms.length > 0 && !terms.every((t) => hay.includes(t))) continue
    let score = terms.length === 0 ? 1 : 0
    for (const t of terms) {
      if (slug.toLowerCase().includes(t)) score += 12
      if (title.toLowerCase().includes(t)) score += 10
      if (headings.toLowerCase().includes(t)) score += 5
      if (desc.toLowerCase().includes(t)) score += 4
      if (keywords.toLowerCase().includes(t)) score += 2
    }
    scored.push({ item, score })
  }
  scored.sort((a, b) => b.score - a.score)
  const max = Math.max(1, Math.min(20, Number(limit) || 8))
  return {
    total: scored.length,
    results: scored.slice(0, max).map(({ item }) => ({
      slug: item.s,
      title: item.t,
      category: item.c,
      url: `https://brioi.com${item.u}`,
      description: item.d,
      headings: Array.isArray(item.h) ? item.h.slice(0, 8) : [],
    })),
  }
}
