import { billableReferenceSeconds } from './media-limits.mjs'

const DEFAULT_USD_EXCHANGE_RATE = 6.6667

function roundMoney(value, digits = 4) {
  if (!Number.isFinite(value)) return null
  const scale = 10 ** digits
  return Math.round(value * scale) / scale
}

function pickRateFromMap(map, hint) {
  if (!map) return null
  const hints = Array.isArray(hint) ? hint : [hint]
  let key = null
  for (const h of hints) {
    const found = Object.keys(map).find(k => k.toLowerCase() === String(h).toLowerCase())
    if (found && Number(map[found]) > 0) {
      key = found
      break
    }
  }
  if (!key && Object.hasOwn(map, '*')) key = '*'
  return key && Number(map[key]) > 0 ? { tier: key, rate: Number(map[key]) } : null
}

function secondRate(model, tier, exchange, reference) {
  const prefix = reference ? 'referenceVideoPerSecond' : 'perSecond'
  const usd = pickRateFromMap(model[prefix + 'Usd'], tier)
  const cny = pickRateFromMap(model[prefix + 'Cny'], tier)
  if (!usd && !cny) return null
  return { tier: usd?.tier ?? cny.tier, usd: usd?.rate ?? cny.rate / exchange, cny: cny?.rate ?? usd.rate * exchange }
}

function unknown(model, note) {
  return { model: model.id, billing: model.billing, estimatedUsd: null, estimatedCny: null, note }
}

const audioRates = {
  separate_audio: ['音频分轨'],
  video_reference_to_audio: ['含视频参考', '含视频参考/翻配'],
  dubbing_video: ['视频翻配', '含视频参考/翻配'],
  text_to_audio: ['文生/多模态配音'],
  reference_to_audio: ['文生/多模态配音'],
}

function imageTier(model, params, rateMap) {
  const seedream = model.id.startsWith('seedream-')
  const explicitSize = params.size || params.resolution
  let size = String(explicitSize || (seedream ? '2K' : '1K')).toUpperCase()
  const pixels = /^(\d+)X(\d+)$/.exec(size)
  if (pixels) {
    const max = Math.max(+pixels[1], +pixels[2])
    if (seedream) size = max <= 1792 ? '1K' : '2K'
    else size = max <= 1536 ? '1K' : max <= 3072 ? '2K' : '4K'
  }
  const isDefaultTier = !explicitSize || size === 'AUTO'
  if (size === 'AUTO') size = '1K'
  if (isDefaultTier && rateMap && typeof rateMap === 'object' && !pickRateFromMap(rateMap, size)) {
    const firstKey = Object.keys(rateMap).find(k => Number(rateMap[k]) > 0)
    if (firstKey) size = firstKey.toUpperCase()
  }
  const refs = params.reference_count ?? ((params.source_urls?.length || 0) + (params.source_paths?.length || 0))
  if (model.id === 'seedream-5.5' && refs) size += '·' + Math.min(refs, 10) + '图' + (refs >= 10 ? '+' : '')
  return size
}

function tierRates(model, suffix) {
  const tiers = model['perCallTiers' + suffix]
  if (!tiers?.length) {
    const value = model['perCall' + suffix]
    // A scalar next to a tier array is the starting price, never a missing tier.
    if ((model.perCallTiersCny?.length || model.perCallTiersUsd?.length) && typeof value !== 'object') return undefined
    return value
  }
  return Object.fromEntries(tiers.map(t => [t.label.replace(/（默认）/g, ''), t['price' + suffix]]))
}

export function quoteForRequest(pricing, model, spec, params) {
  if (!model || pricing?.stale) return null
  const effective = {
    ...params,
    duration: params.duration ?? spec?.defaultDuration ?? (model.id === 'seed-audio-1.5' ? 10 : undefined),
    resolution: params.resolution || spec?.defaultResolution,
    size: params.size || spec?.defaultSize,
  }
  const multiRates = model.id === 'kling-4.5-preview' && model.multiImagePerSecondUsd
    ? { perSecondUsd: model.multiImagePerSecondUsd, perSecondCny: model.multiImagePerSecondCny }
    : null
  const hasExplicitMultiRef = Boolean(
    multiRates
    && !params.first_frame
    && !params.last_frame
    && ((Array.isArray(params.reference_files) && params.reference_files.length > 0)
      || Number(params.reference_count) >= 3)
  )
  const estimate = estimateModelCost(
    hasExplicitMultiRef ? { ...model, ...multiRates } : model,
    effective,
    pricing?.usdExchangeRate,
  )
  if (model.pricingSource && estimate.estimatedUsd > 0) {
    estimate.pricingSource = model.pricingSource
    estimate.groupMultiplier = model.groupMultiplier
    estimate.note = 'Estimate uses the highest published group multiplier. Final cost depends on the actual group and usage.'
  }
  if (hasExplicitMultiRef) {
    estimate.mode = 'multi_image'
    estimate.note = 'Multi-image reference rate (Kling group; Kling | Official does not support multi-image).'
  } else if (model.id === 'kling-4.5-preview' && model.officialRates && model.group !== 'Kling | Official') {
    // Public quotes retain the starting rate. Check the budget against both
    // published groups when the tool cannot determine the caller's group.
    const official = estimateModelCost({ ...model, ...model.officialRates }, effective, pricing.usdExchangeRate)
    estimate.officialEstimate = { group: model.officialRates.group, usd: official.estimatedUsd, cny: official.estimatedCny }
    if (multiRates && Number(params.reference_count) >= 1 && Number(params.reference_count) <= 2) {
      const multi = estimateModelCost({ ...model, ...multiRates }, effective, pricing.usdExchangeRate)
      estimate.multiImageEstimate = { group: 'Kling', usd: multi.estimatedUsd, cny: multi.estimatedCny }
      estimate.note = 'Keyframes/T2V quote shown (Official & Kling); if passing 1–2 multi-image reference_files in Kling group, see multiImageEstimate.'
    } else {
      estimate.note = 'Check your key group. Budget checks use the higher published quote.'
    }
  }
  return estimate
}

export function estimateModelCost(model, params = {}, exchangeRate = DEFAULT_USD_EXCHANGE_RATE) {
  if (!model || typeof model !== 'object') {
    return null
  }
  const rate = Number(exchangeRate) > 0 ? Number(exchangeRate) : DEFAULT_USD_EXCHANGE_RATE
  const count = Math.max(1, Number(params.count ?? params.n ?? 1))
  const billing = String(model.billing || '')

  if (billing === 'per_million_tokens') {
    const inputTokens = Math.max(0, Number(params.input_tokens ?? 10000))
    if (model.longContext && inputTokens > model.longContext.aboveInputTokens) model = { ...model, ...model.longContext }
    const cachedInputTokens = Math.max(0, Math.min(inputTokens, Number(params.cached_input_tokens ?? 0)))
    const uncachedInputTokens = Math.max(0, inputTokens - cachedInputTokens)
    const outputTokens = Math.max(0, Number(params.output_tokens ?? 2000))

    const inUsdRate = Number(model.inputPer1MTokensUsd ?? (Number(model.inputPer1MTokensCny || 0) / rate))
    const outUsdRate = Number(model.outputPer1MTokensUsd ?? (Number(model.outputPer1MTokensCny || 0) / rate))
    const cacheUsdRate = model.cacheReadPer1MTokensUsd !== undefined
      ? Number(model.cacheReadPer1MTokensUsd)
      : model.cacheReadPer1MTokensCny !== undefined
        ? Number(model.cacheReadPer1MTokensCny) / rate
        : inUsdRate

    const inCnyRate = Number(model.inputPer1MTokensCny ?? inUsdRate * rate)
    const outCnyRate = Number(model.outputPer1MTokensCny ?? outUsdRate * rate)
    const cacheCnyRate = model.cacheReadPer1MTokensCny !== undefined
      ? Number(model.cacheReadPer1MTokensCny)
      : cacheUsdRate * rate

    const usd = (uncachedInputTokens / 1e6) * inUsdRate + (cachedInputTokens / 1e6) * cacheUsdRate + (outputTokens / 1e6) * outUsdRate
    const cny = (uncachedInputTokens / 1e6) * inCnyRate + (cachedInputTokens / 1e6) * cacheCnyRate + (outputTokens / 1e6) * outCnyRate

    return {
      model: model.id,
      name: model.name,
      billing,
      estimatedUsd: roundMoney(usd * count, 6),
      estimatedCny: roundMoney(cny * count, 5),
      breakdown: {
        inputTokens,
        cachedInputTokens,
        uncachedInputTokens,
        outputTokens,
        inputPer1MUsd: inUsdRate,
        cacheReadPer1MUsd: cacheUsdRate,
        outputPer1MUsd: outUsdRate,
      },
      officialReference: model.officialReference || null,
    }
  }

  if (billing === 'per_second') {
    const seconds = Math.max(1, Number(params.duration ?? params.seconds ?? 5))
    const hasVideo = !!(params.has_reference_video || params.reference_video_seconds)
    const audio = model.id === 'seed-audio-1.5'
    const mode = params.mode
      || (params.video_url
        ? (params.dubbing_config ? 'dubbing_video' : 'video_reference_to_audio')
        : (params.resolution || 'text_to_audio'))
    const tierHint = audio ? (audioRates[mode] || mode) : params.resolution
    const referenceVideoSeconds = billableReferenceSeconds(model.id, hasVideo, params.reference_video_seconds)
    if (referenceVideoSeconds === null) return unknown(model, 'Provide valid total reference_video_seconds for this model.')
    // Seedance and MAGI select an output tier. HappyWan prices the input separately.
    const hasRefRate = !!(model.referenceVideoPerSecondCny || model.referenceVideoPerSecondUsd)
    const output = secondRate(model, tierHint, rate, hasVideo && !referenceVideoSeconds && hasRefRate)
    if (!output) return unknown(model, 'No matching rate. Choose an explicit supported resolution or audio mode.')
    const input = referenceVideoSeconds && (hasRefRate || model.id === 'happywan-prime')
      ? secondRate(model, tierHint, rate, true) : output
    if (!input) return unknown(model, 'Missing reference video price for this resolution.')
    if (hasVideo && model.id === 'muse-video-2.0') {
      return unknown(model, 'Muse reference video charges depend on group and input duration. Check the key group before submitting.')
    }
    return {
      model: model.id,
      name: model.name,
      billing,
      tier: output.tier,
      seconds, count,
      ...(referenceVideoSeconds ? {
        referenceVideoSeconds, billableSeconds: seconds + referenceVideoSeconds,
        referenceUnitUsd: roundMoney(input.usd, 8), referenceUnitCny: roundMoney(input.cny, 8),
      } : {}),
      unitUsd: roundMoney(output.usd, 8),
      unitCny: roundMoney(output.cny, 8),
      estimatedUsd: roundMoney((output.usd * seconds + input.usd * referenceVideoSeconds) * count, 8),
      estimatedCny: roundMoney((output.cny * seconds + input.cny * referenceVideoSeconds) * count, 8),
      officialReference: model.officialReference || null,
    }
  }

  if (billing === 'per_million_video_tokens') {
    const seconds = Math.max(1, Number(params.duration ?? params.seconds ?? 5))
    const resolution = String(params.resolution || '720p').toLowerCase()
    const clips = Array.isArray(model.exampleClips) ? model.exampleClips : []
    const input = Number(params.reference_video_seconds || 0)
    if (params.has_reference_video && !input) return unknown(model, 'Provide reference_video_seconds for a video input quote.')
    const matched = clips.find(c => String(c.resolution).toLowerCase() === resolution &&
      (input ? ['video', 'with_video'].includes(c.videoInput) : !c.videoInput || c.videoInput === 'none'))
    if (matched && Number(matched.estimatedCny) > 0) {
      const baseSecMatch = /(\d+)\s*s/i.exec(String(matched.label || '5s'))
      const baseSec = baseSecMatch ? Math.max(1, Number(baseSecMatch[1])) : 5
      const baseInput = input ? Number(/\+(\d+)\s*s/i.exec(matched.label)?.[1]) : 0
      if (input && !baseInput) return unknown(model, 'No matching reference clip rate.')
      const factor = (seconds + input) * count / (baseSec + baseInput)
      const estCny = Number(matched.estimatedCny) * factor
      const estUsd = Number(matched.estimatedUsd || (Number(matched.estimatedCny) / rate)) * factor
      return {
        model: model.id,
        name: model.name,
        billing,
        resolution, count, referenceVideoSeconds: input,
        seconds,
        estimatedUsd: roundMoney(estUsd, 4),
        estimatedCny: roundMoney(estCny, 4),
        estimatedTokens: Math.round(Number(matched.tokens || 0) * factor),
        officialReference: model.officialReference || null,
      }
    }
    return {
      model: model.id,
      name: model.name,
      billing,
      resolution,
      seconds,
      estimatedUsd: null,
      estimatedCny: null,
      note: 'Token-billed video model; exact charge depends on final output video tokens.',
      officialReference: model.officialReference || null,
    }
  }

  if (billing === 'per_call') {
    const usdRates = tierRates(model, 'Usd')
    const cnyRates = tierRates(model, 'Cny')
    const rateMap = typeof usdRates === 'object' ? usdRates : (typeof cnyRates === 'object' ? cnyRates : null)
    const tier = rateMap ? imageTier(model, params, rateMap) : 'default'
    const usd = typeof usdRates === 'object' ? pickRateFromMap(usdRates, tier)?.rate : usdRates
    const cny = typeof cnyRates === 'object' ? pickRateFromMap(cnyRates, tier)?.rate : cnyRates
    if (!(usd > 0 || cny > 0)) return unknown(model, 'No price for image tier ' + tier)
    const unitUsd = usd > 0 ? usd : cny / rate
    const unitCny = cny > 0 ? cny : unitUsd * rate
    const refCount = Math.max(0, Number(params.reference_count ?? ((params.source_urls?.length || 0) + (params.source_paths?.length || 0))))
    const refUsdRate = Number(model.refImagePriceUsd || 0) || (Number(model.refImagePriceCny || 0) > 0 ? Number(model.refImagePriceCny) / rate : 0)
    const refCnyRate = Number(model.refImagePriceCny || 0) || (refUsdRate > 0 ? refUsdRate * rate : 0)
    const hasRefFee = refCount > 0 && refUsdRate > 0
    const totalUsd = unitUsd * count + (hasRefFee ? refUsdRate * refCount : 0)
    const totalCny = unitCny * count + (hasRefFee ? refCnyRate * refCount : 0)

    return {
      model: model.id,
      name: model.name,
      billing,
      tier,
      count,
      unitUsd: roundMoney(unitUsd, 5),
      unitCny: roundMoney(unitCny, 4),
      ...(hasRefFee ? { referenceImages: refCount, refUnitUsd: roundMoney(refUsdRate, 5), refUnitCny: roundMoney(refCnyRate, 4) } : {}),
      estimatedUsd: roundMoney(totalUsd, 4),
      estimatedCny: roundMoney(totalCny, 4),
      officialReference: model.officialReference || null,
    }
  }

  if (billing === 'capped_image_tokens') {
    const floorUsd = Number(model.outputFloorPerRequestUsd ?? (Number(model.outputFloorPerRequestCny || 0) / rate))
    const floorCny = Number(model.outputFloorPerRequestCny ?? floorUsd * rate)
    const capUsd = Number(model.capPerImageUsd ?? (Number(model.capPerImageCny || 0) / rate))
    const capCny = Number(model.capPerImageCny ?? capUsd * rate)

    return {
      model: model.id,
      name: model.name,
      billing,
      count,
      minEstimatedUsd: roundMoney(floorUsd * count, 4),
      maxEstimatedUsd: roundMoney(capUsd * count, 4),
      estimatedUsd: roundMoney(capUsd * count, 4),
      minEstimatedCny: roundMoney(floorCny * count, 4),
      maxEstimatedCny: roundMoney(capCny * count, 4),
      estimatedCny: roundMoney(capCny * count, 4),
      note: 'Token-billed image model with a strict per-image cap; estimatedUsd reflects the worst-case cap.',
      officialReference: model.officialReference || null,
    }
  }

  return {
    model: model.id,
    name: model.name,
    billing: billing || 'unknown',
    estimatedUsd: null,
    estimatedCny: null,
    displayEn: model.displayEn || null,
    displayZh: model.displayZh || null,
    officialReference: model.officialReference || null,
  }
}

export function checkWalletGuardrail({
  spec,
  params = {},
  estimate = null,
}) {
  const maxCostUsd = params.max_cost_usd !== undefined && params.max_cost_usd !== null
    ? Number(params.max_cost_usd)
    : null

  if (!(estimate?.estimatedUsd > 0) || !Number.isFinite(estimate.estimatedUsd)) {
    if (maxCostUsd !== null || !params.confirm_high_cost) {
      return { blocked: true, reason: 'Reliable price unavailable. Cannot verify max_cost_usd or submit automatically. ' + (estimate?.note || 'Refresh pricing before retrying.') }
    }
  }
  if (estimate?.officialEstimate?.usd > estimate?.estimatedUsd) {
    estimate = { ...estimate, estimatedUsd: estimate.officialEstimate.usd, estimatedCny: estimate.officialEstimate.cny }
  }
  if (maxCostUsd !== null && Number.isFinite(maxCostUsd) && estimate && Number.isFinite(estimate.estimatedUsd)) {
    if (estimate.estimatedUsd > maxCostUsd) {
      return {
        blocked: true,
        reason: `Estimated cost $${estimate.estimatedUsd} (¥${estimate.estimatedCny}) exceeds max_cost_usd ($${maxCostUsd}). Reduce duration/resolution or raise max_cost_usd.`,
      }
    }
  }

  if (params.confirm_high_cost === true) return { blocked: false, reason: '' }

  const reasons = []
  if (spec?.kind === 'image') {
    const size = String(params.size || spec.defaultSize || '').toUpperCase()
    const highSizes = (spec.highCostSizes || ['8K']).map((s) => String(s).toUpperCase())
    if (size && highSizes.includes(size)) {
      reasons.push(`high-resolution ${size} image`)
    }
    const count = Number(params.count ?? 1)
    if (count > 2 && size === '4K') {
      reasons.push(`${count} × 4K images in one batch`)
    }
  }

  if (spec?.kind === 'video') {
    const res = String(params.resolution || spec.defaultResolution || '').toLowerCase()
    const highRes = (spec.highCostResolutions || ['4k', '2k']).map((s) => String(s).toLowerCase())
    const duration = Number(params.duration ?? spec.defaultDuration ?? 5)
    if (res && highRes.includes(res)) {
      reasons.push(`high-resolution ${res} video`)
    }
    if (duration > 10) {
      reasons.push(`long video (${duration}s > 10s)`)
    }
  }

  if (estimate && Number.isFinite(estimate.estimatedUsd) && estimate.estimatedUsd >= 2.0) {
    reasons.push(`estimated cost $${estimate.estimatedUsd} (¥${estimate.estimatedCny}) >= $2.00`)
  }

  if (reasons.length > 0) {
    return {
      blocked: true,
      reason: `High-cost guardrail triggered (${reasons.join('; ')}). Confirm the estimated cost with the user first, then re-call with confirm_high_cost: true.`,
    }
  }

  return { blocked: false, reason: '' }
}
