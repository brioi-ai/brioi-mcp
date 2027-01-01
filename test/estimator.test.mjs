import assert from 'node:assert/strict'
import test from 'node:test'
import { checkWalletGuardrail, estimateModelCost } from '../src/estimator.mjs'

test('estimates LLM per_million_tokens with prompt cache read', () => {
  const model = {
    id: 'claude-sonnet-5-5',
    name: 'Claude Sonnet 5.5',
    billing: 'per_million_tokens',
    inputPer1MTokensUsd: 1.5,
    outputPer1MTokensUsd: 7.5,
    cacheReadPer1MTokensUsd: 0.15,
    inputPer1MTokensCny: 10,
    outputPer1MTokensCny: 50,
    cacheReadPer1MTokensCny: 1,
  }
  const res = estimateModelCost(model, {
    input_tokens: 100_000,
    cached_input_tokens: 80_000,
    output_tokens: 4_000,
  })
  // uncached 20k * 1.5/1M = 0.03; cached 80k * 0.15/1M = 0.012; output 4k * 7.5/1M = 0.03 -> total 0.072
  assert.equal(res.estimatedUsd, 0.072)
  assert.equal(res.breakdown.uncachedInputTokens, 20_000)
})

test('estimates per_second video and Seedance 2.6 Ark token-billed clip', () => {
  const perSec = estimateModelCost({
    id: 'seedance-2-6',
    name: 'Seedance 2.6',
    billing: 'per_second',
    perSecondUsd: { '*': 0.109 },
    perSecondCny: { '*': 0.7248 },
  }, { duration: 10 })
  assert.equal(perSec.estimatedUsd, 1.09)

  const ark = estimateModelCost({
    id: 'doubao-seedance-2-6-261215',
    name: 'Seedance 2.6 Ark',
    billing: 'per_million_video_tokens',
    exampleClips: [
      { label: '720p · 5s', resolution: '720p', videoInput: 'none', tokens: 108000, estimatedCny: 4.3848, estimatedUsd: 0.658 },
    ],
  }, { duration: 10, resolution: '720p' })
  assert.equal(ark.estimatedUsd, 1.316)
  assert.equal(ark.estimatedTokens, 216000)
})

test('estimates per_call and capped_image_tokens models', () => {
  const nb3 = estimateModelCost({
    id: 'nano-banana-3',
    name: 'Nano Banana 3',
    billing: 'per_call',
    perCallUsd: { '1K': 0.03, '4K': 0.12 },
    perCallCny: { '1K': 0.2, '4K': 0.8 },
  }, { size: '4K', count: 2 })
  assert.equal(nb3.estimatedUsd, 0.24)

  const gptImg = estimateModelCost({
    id: 'gpt-image-2.6-flare',
    name: 'GPT Image 2.6 Flare',
    billing: 'capped_image_tokens',
    outputFloorPerRequestUsd: 0.0135,
    capPerImageUsd: 0.0225,
    outputFloorPerRequestCny: 0.09,
    capPerImageCny: 0.15,
  }, { count: 3 })
  assert.equal(gptImg.minEstimatedUsd, 0.0405)
  assert.equal(gptImg.maxEstimatedUsd, 0.0675)
})

test('wallet guardrails enforce max_cost_usd and high-cost confirmations', () => {
  const overCap = checkWalletGuardrail({
    spec: { kind: 'video', defaultResolution: '720p', defaultDuration: 5 },
    params: { max_cost_usd: 0.5 },
    estimate: { estimatedUsd: 1.09, estimatedCny: 7.25 },
  })
  assert.equal(overCap.blocked, true)
  assert.match(overCap.reason, /max_cost_usd/)

  const highResBlocked = checkWalletGuardrail({
    spec: { kind: 'image', highCostSizes: ['8K'] },
    params: { size: '8K' },
    estimate: { estimatedUsd: 0.4, estimatedCny: 2.6 },
  })
  assert.equal(highResBlocked.blocked, true)

  const confirmed = checkWalletGuardrail({
    spec: { kind: 'image', highCostSizes: ['8K'] },
    params: { size: '8K', confirm_high_cost: true },
    estimate: { estimatedUsd: 0.4, estimatedCny: 2.6 },
  })
  assert.equal(confirmed.blocked, false)
})

test('input duration billing is independent of reference tier selection', () => {
  const rates = { billing: 'per_second', perSecondUsd: { '*': 0.2 }, referenceVideoPerSecondUsd: { '*': 0.1 } }
  const params = { duration: 5, count: 2, reference_video_seconds: 2.5 }
  const prime = { id: 'happywan-prime', ...rates }
  assert.equal(estimateModelCost(prime, params).estimatedUsd, 2.5)
  assert.equal(estimateModelCost({ ...prime, perSecondUsd: undefined }, params).estimatedUsd, null)
  assert.equal(estimateModelCost({ ...prime, referenceVideoPerSecondUsd: undefined }, params).estimatedUsd, null)
  const standard = { id: 'happywan', billing: 'per_second', perSecondCny: { '*': 0.3 } }
  assert.equal(estimateModelCost(standard, params).estimatedCny, 4.5)
  assert.equal(estimateModelCost(standard, { has_reference_video: true }).estimatedUsd, null)
  assert.equal(estimateModelCost(prime, { duration: 5 }).estimatedUsd, 1)
  assert.equal(estimateModelCost(prime, { has_reference_video: true }).estimatedUsd, null)
  for (const id of ['seedance-2-5', 'magi-2']) {
    assert.equal(estimateModelCost({ ...rates, id }, params).estimatedUsd, 1)
  }
})

test('2K-floor per_call image models fall back to first published tier and include per-request reference image fees', () => {
  const klingImg = {
    id: 'kling-image-4.0',
    name: 'Kling Image 4.0',
    billing: 'per_call',
    perCallUsd: 0.0377,
    perCallCny: 0.25128,
    perCallTiersUsd: [
      { label: '2K', priceUsd: 0.0377 },
      { label: '4K', priceUsd: 0.0565 },
      { label: '8K', priceUsd: 0.0942 },
    ],
    perCallTiersCny: [
      { label: '2K', priceCny: 0.25128 },
      { label: '4K', priceCny: 0.37692 },
      { label: '8K', priceCny: 0.6282 },
    ],
    refImagePriceUsd: 0.00188,
    refImagePriceCny: 0.01256,
  }
  const defQuote = estimateModelCost(klingImg, {})
  assert.equal(defQuote.tier, '2K')
  assert.equal(defQuote.estimatedUsd, 0.0377)

  const autoQuote = estimateModelCost(klingImg, { size: 'auto' })
  assert.equal(autoQuote.tier, '2K')

  const withRefs = estimateModelCost(klingImg, { size: '4K', count: 2, reference_count: 3 })
  assert.equal(withRefs.tier, '4K')
  assert.equal(withRefs.referenceImages, 3)
  assert.equal(withRefs.refUnitUsd, 0.00188)
  // 2 * 0.0565 + 3 * 0.00188 = 0.113 + 0.00564 = 0.11864 -> 0.1186
  assert.equal(withRefs.estimatedUsd, 0.1186)

  // Explicit nonexistent tier still fails closed
  const badTier = estimateModelCost(klingImg, { size: '1K' })
  assert.equal(badTier.estimatedUsd, null)
  assert.match(badTier.note, /No price for image tier 1K/)
})

test('seed-audio-1.5 supports both split video dubbing/ref keys and legacy merged key', () => {
  const splitSeedAudio = {
    id: 'seed-audio-1.5',
    name: 'Seed Audio 1.5',
    billing: 'per_second',
    perSecondUsd: {
      '音频分轨': 0.0007,
      '视频翻配': 0.009,
      '含视频参考': 0.0135,
      '文生/多模态配音': 0.0022,
    },
    perSecondCny: {
      '音频分轨': 0.004998,
      '视频翻配': 0.06,
      '含视频参考': 0.09,
      '文生/多模态配音': 0.015,
    },
  }

  const dub = estimateModelCost(splitSeedAudio, { mode: 'dubbing_video', seconds: 10 })
  assert.equal(dub.tier, '视频翻配')
  assert.equal(dub.estimatedUsd, 0.09)
  assert.equal(dub.estimatedCny, 0.6)

  // Explicit mode=dubbing_video must not be overridden when video_url is also provided
  const dubWithUrl = estimateModelCost(splitSeedAudio, {
    mode: 'dubbing_video',
    video_url: 'https://example.com/clip.mp4',
    seconds: 10,
  })
  assert.equal(dubWithUrl.tier, '视频翻配')
  assert.equal(dubWithUrl.estimatedUsd, 0.09)

  // Inferred dubbing when dubbing_config + video_url are provided without explicit mode
  const inferredDub = estimateModelCost(splitSeedAudio, {
    video_url: 'https://example.com/clip.mp4',
    dubbing_config: { target_language: 'en' },
    seconds: 10,
  })
  assert.equal(inferredDub.tier, '视频翻配')
  assert.equal(inferredDub.estimatedUsd, 0.09)

  const vidRef = estimateModelCost(splitSeedAudio, { mode: 'video_reference_to_audio', seconds: 10 })
  assert.equal(vidRef.tier, '含视频参考')
  assert.equal(vidRef.estimatedUsd, 0.135)
  assert.equal(vidRef.estimatedCny, 0.9)

  // Legacy merged key still works cleanly
  const legacySeedAudio = {
    id: 'seed-audio-1.5',
    billing: 'per_second',
    perSecondUsd: { '含视频参考/翻配': 0.015, '文生/多模态配音': 0.0037 },
  }
  assert.equal(estimateModelCost(legacySeedAudio, { mode: 'dubbing_video', seconds: 10 }).estimatedUsd, 0.15)
  assert.equal(estimateModelCost(legacySeedAudio, { mode: 'video_reference_to_audio', seconds: 10 }).estimatedUsd, 0.15)
})
