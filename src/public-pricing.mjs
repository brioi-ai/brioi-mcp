// The website curates featured models. Supplement missing media IDs only
// from the gateway's own public prices, without sending the caller's key.
// Never evaluate billing expressions or borrow a sibling model's price.
const gatewayUrl = 'https://vip.brioi.com/api/pricing'
const money = x => Number(x.toFixed(8))
const positive = n => Number.isFinite(n) && n > 0

function imageTiers(expr, ratio, fx) {
  const fixed = new Map()
  for (const [, size, price] of expr.matchAll(/tier\(\s*"([124]K)(?:（默认）)?"\s*,\s*fixed\(\s*([\d.]+)\s*\)\s*\)/g)) {
    if (fixed.has(size) || !positive(Number(price))) return null
    fixed.set(size, Number(price) * ratio)
  }
  const sizes = ['1K', '2K', '4K']
  if (sizes.some(size => !fixed.has(size)) || expr.match(/\btier\(/g)?.length !== sizes.length) return null
  return {
    vendor: 'Google', billing: 'per_call', supportedProtocols: ['image-generation', 'gemini'],
    perCallTiersUsd: sizes.map(label => ({ label, priceUsd: money(fixed.get(label)) })),
    perCallTiersCny: sizes.map(label => ({ label, priceCny: money(fixed.get(label) * fx) })),
    displayEn: sizes.map(k => k + ' $' + money(fixed.get(k))).join(' / '),
    displayZh: sizes.map(k => k + ' ¥' + money(fixed.get(k) * fx)).join(' / '),
  }
}

function videoTiers(row, ratio, fx) {
  const rates = new Map()
  for (const [, ranges, input, raw] of row.billing_expr.matchAll(/tier\(\s*"([\dpk-]+)-(none|video)"\s*,\s*u\("tokens"\)\s*\*\s*([\d.]+)\s*\/\s*1000000\s*\)/g)) {
    for (const res of ranges.split('-')) {
      const key = res + '-' + input
      if (rates.has(key) || !positive(Number(raw))) return null
      rates.set(key, Number(raw) * ratio)
    }
  }
  const exampleClips = []
  for (const { label, facts } of row.billing_usage_examples || []) {
    const resolution = String(facts?.resolution).toLowerCase()
    const videoInput = facts?.video_input
    const tokens = Number(facts?.tokens)
    const usd = rates.get(resolution + '-' + videoInput)
    if (!positive(usd) || !positive(tokens) || !/\d+\s*s/i.test(label)) continue
    const cost = tokens * usd / 1e6
    exampleClips.push({ label, resolution, videoInput, tokens, per1MTokensUsd: money(usd),
      per1MTokensCny: money(usd * fx), estimatedUsd: money(cost), estimatedCny: money(cost * fx) })
  }
  if (!exampleClips.length) return null
  return {
    vendor: 'ByteDance', billing: 'per_million_video_tokens', supportedProtocols: ['volcengine-video'],
    exampleClips, displayZh: '按视频 Token 计费，按公开分组较高倍率估算',
    displayEn: 'Video tokens, estimated at the highest listed group multiplier',
  }
}

function klingMultiRates(row, groupRatio, fx) {
  const klingRatio = Number(groupRatio?.Kling)
  if (!positive(klingRatio) || !Array.isArray(row?.billing_plugin_variants)) return null
  const multiVar = row.billing_plugin_variants.find(v => v?.plugin_key === 'kling-y' && typeof v.billing_expr === 'string')
  if (!multiVar) return null
  const usd = {}
  const cny = {}
  for (const [, res, raw] of multiVar.billing_expr.matchAll(/tier\(\s*"([^"]+)"\s*,\s*u\(\s*"(?:output_)?seconds"\s*\)\s*\*\s*([\d.]+)\s*\)/g)) {
    const rate = Number(raw)
    if (!positive(rate)) continue
    const key = res.toLowerCase()
    const u = rate * klingRatio
    usd[key] = money(u)
    cny[key] = money(u * fx)
  }
  return Object.keys(usd).length ? { multiImagePerSecondUsd: usd, multiImagePerSecondCny: cny } : null
}

function needsPrice(spec, pricing) {
  if (spec.id === 'kling-4.5-preview') {
    const existing = pricing.models.find(m => m.id === 'kling-4.5-preview')
    return Boolean(existing && !existing.multiImagePerSecondUsd)
  }
  return (spec.protocol === 'video_volcengine' || spec.id === 'gemini-3.1-flash-image' || spec.id === 'gemini-3.0-pro-image') &&
    !pricing.models.some(m => m.id === spec.id)
}

export function mergeGatewayPricing(pricing, gateway, catalog) {
  const fx = Number(pricing.usdExchangeRate)
  if (!positive(fx) || !Array.isArray(gateway?.data) || !gateway.group_ratio) return pricing
  const models = [...pricing.models]
  for (let i = 0; i < models.length; i++) {
    if (models[i]?.id !== 'kling-4.5-preview' || models[i].multiImagePerSecondUsd) continue
    const row = gateway.data.find(m => m.model_name === 'kling-4.5-preview')
    const multi = klingMultiRates(row, gateway.group_ratio, fx)
    if (multi) models[i] = { ...models[i], ...multi }
  }
  for (const spec of catalog.models) {
    const id = spec.id
    if (id === 'kling-4.5-preview' || !needsPrice(spec, pricing)) continue
    const image = spec.kind === 'image'
    const row = gateway.data.find(m => m.model_name === id)
    if (row?.billing_mode !== 'tiered_expr' || !row.billing_expr || !row.enable_groups?.length) continue
    const ratios = row.enable_groups.map(g => gateway.group_ratio[g])
    if (!ratios.every(positive)) continue
    const ratio = Math.max(...ratios)
    const fields = image ? imageTiers(row.billing_expr, ratio, fx) : videoTiers(row, ratio, fx)
    if (fields) models.push({ id, name: spec.title, category: spec.kind, pricingSource: gatewayUrl,
      groupMultiplier: ratio, ...fields })
  }
  return { ...pricing, models }
}

export async function supplementPricing(pricing, catalog, fetchImpl) {
  if (pricing?.provider !== 'Brioi' || !Array.isArray(pricing.models)) return pricing
  if (!catalog.models.some(spec => needsPrice(spec, pricing))) return pricing
  try {
    const res = await fetchImpl(gatewayUrl, {
      headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(4500), redirect: 'error',
    })
    if (res.ok && !res.headers.has('retry-after')) return mergeGatewayPricing(pricing, await res.json(), catalog)
  } catch { /* Keep the website prices. Missing quotes remain unavailable. */ }
  return pricing
}
