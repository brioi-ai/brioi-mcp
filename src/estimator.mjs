const DEFAULT_USD_EXCHANGE_RATE = 6.6667

function roundMoney(value, digits = 4) {
  if (!Number.isFinite(value)) return null
  const scale = 10 ** digits
  return Math.round(value * scale) / scale
}

function pickRateFromMap(rateMap, keyHint) {
  if (!rateMap || typeof rateMap !== 'object') return null
  if (keyHint) {
    const exact = Object.entries(rateMap).find(([k]) => k.toLowerCase() === String(keyHint).toLowerCase())
    if (exact && Number.isFinite(Number(exact[1]))) return { tier: exact[0], rate: Number(exact[1]) }
    const partial = Object.entries(rateMap).find(([k]) => k.toLowerCase().includes(String(keyHint).toLowerCase()))
    if (partial && Number.isFinite(Number(partial[1]))) return { tier: partial[0], rate: Number(partial[1]) }
  }
  if (rateMap['*'] !== undefined && Number.isFinite(Number(rateMap['*']))) {
    return { tier: '*', rate: Number(rateMap['*']) }
  }
  const entries = Object.entries(rateMap).filter(([, v]) => Number.isFinite(Number(v)))
  if (entries.length === 0) return null
  entries.sort((a, b) => Number(a[1]) - Number(b[1]))
  return { tier: entries[0][0], rate: Number(entries[0][1]) }
}

export function estimateModelCost(model, params = {}, exchangeRate = DEFAULT_USD_EXCHANGE_RATE) {
  if (!model || typeof model !== 'object') {
    return null
  }
  const rate = Number(exchangeRate) > 0 ? Number(exchangeRate) : DEFAULT_USD_EXCHANGE_RATE
  const billing = String(model.billing || '')

  if (billing === 'per_million_tokens') {
    const inputTokens = Math.max(0, Number(params.input_tokens ?? 10000))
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
      estimatedUsd: roundMoney(usd, 6),
      estimatedCny: roundMoney(cny, 5),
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
    const tierHint = params.resolution || params.mode || ''
    const usdPick = pickRateFromMap(model.perSecondUsd, tierHint)
    const cnyPick = pickRateFromMap(model.perSecondCny, tierHint)

    const unitUsd = usdPick ? usdPick.rate : Number(model.startingRateUsd ?? (Number(model.startingRateCny || 0) / rate))
    const unitCny = cnyPick ? cnyPick.rate : Number(model.startingRateCny ?? unitUsd * rate)

    return {
      model: model.id,
      name: model.name,
      billing,
      tier: usdPick?.tier || cnyPick?.tier || 'default',
      seconds,
      unitUsd: roundMoney(unitUsd, 5),
      unitCny: roundMoney(unitCny, 4),
      estimatedUsd: roundMoney(unitUsd * seconds, 4),
      estimatedCny: roundMoney(unitCny * seconds, 4),
      officialReference: model.officialReference || null,
    }
  }

  if (billing === 'per_million_video_tokens') {
    const seconds = Math.max(1, Number(params.duration ?? params.seconds ?? 5))
    const resolution = String(params.resolution || '720p').toLowerCase()
    const clips = Array.isArray(model.exampleClips) ? model.exampleClips : []
    const matched = clips.find((c) => String(c.resolution || '').toLowerCase() === resolution && c.videoInput !== 'with_video')
      || clips.find((c) => String(c.resolution || '').toLowerCase() === resolution)
      || clips[0]

    if (matched && Number(matched.estimatedCny) > 0) {
      const baseSecMatch = /(\d+)\s*s/i.exec(String(matched.label || '5s'))
      const baseSec = baseSecMatch ? Math.max(1, Number(baseSecMatch[1])) : 5
      const factor = seconds / baseSec
      const estCny = Number(matched.estimatedCny) * factor
      const estUsd = Number(matched.estimatedUsd || (Number(matched.estimatedCny) / rate)) * factor
      return {
        model: model.id,
        name: model.name,
        billing,
        resolution: matched.resolution || resolution,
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
    const count = Math.max(1, Number(params.count ?? params.n ?? 1))
    const sizeHint = params.size || params.resolution || ''
    let unitUsd
    let unitCny
    let tier = 'default'

    if (typeof model.perCallUsd === 'object' && model.perCallUsd !== null) {
      const pUsd = pickRateFromMap(model.perCallUsd, sizeHint)
      const pCny = pickRateFromMap(model.perCallCny, sizeHint)
      tier = pUsd?.tier || pCny?.tier || 'default'
      unitUsd = pUsd ? pUsd.rate : Number(model.startingRateUsd || 0)
      unitCny = pCny ? pCny.rate : unitUsd * rate
    } else {
      unitUsd = Number(model.perCallUsd ?? (Number(model.perCallCny || 0) / rate))
      unitCny = Number(model.perCallCny ?? unitUsd * rate)
    }

    return {
      model: model.id,
      name: model.name,
      billing,
      tier,
      count,
      unitUsd: roundMoney(unitUsd, 5),
      unitCny: roundMoney(unitCny, 4),
      estimatedUsd: roundMoney(unitUsd * count, 4),
      estimatedCny: roundMoney(unitCny * count, 4),
      officialReference: model.officialReference || null,
    }
  }

  if (billing === 'capped_image_tokens') {
    const count = Math.max(1, Number(params.count ?? params.n ?? 1))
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
