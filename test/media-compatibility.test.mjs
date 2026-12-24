import { getBundledMediaCatalog as getCatalog, resolveMediaSpec as resolve } from '../src/catalog.mjs'
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildImageSubmission, buildVideoSubmission, queryMediaTask } from '../src/brioi-client.mjs'
import { quoteForRequest } from '../src/estimator.mjs'
import { checkVideoReferences } from '../src/media-limits.mjs'
import { saveImageBytes } from '../src/media-store.mjs'
import { mergeGatewayPricing } from '../src/public-pricing.mjs'

const catalog = getCatalog()
const native = ['2-0-260128', '2-0-fast-260128', '2-0-mini-260615', '2-5-260628', '2-5-flash-261115']
  .map(s => 'doubao-seedance-' + s)
const pick = (id, kind = 'video') => resolve(catalog, id, kind)

test('exact IDs and titles never fall through to a different paid model', async () => {
  for (const spec of catalog.models) {
    for (const input of [spec.id, spec.title, ...(spec.aliases || [])]) {
      assert.equal(pick(input, spec.kind)?.id, spec.id, input)
    }
  }
  for (const [title, id] of [['Wan 3.0 Video', 'wan3.0-video'], ['Wan 3.0 Video Prime', 'wan3.0-video-prime'],
    ['muse-video', 'muse-video'], ['seedance-2-6-flash', 'seedance-2-6-flash']]) {
    assert.equal(buildVideoSubmission(pick(title), { prompt: 'A bird over the water' }).body.model, id)
  }
  for (const text of ['wan3.0-video-prime-extra', 'doubao-seedance-2-0-unknown', 'seedance-2-5-old']) {
    assert.equal(pick(text), null)
  }
  for (const id of native) {
    const spec = pick(id)
    const post = buildVideoSubmission(spec, { prompt: 'A bird over the water' })
    assert.equal(post.body.model, id)
    assert.equal(post.taskPrefix, 'vid_volc')
    assert.equal(post.body.watermark, false)
    assert.equal(post.body.content[0].type, 'text')
    assert.equal(new URL(post.url).pathname, '/api/v3/contents/generations/tasks')
    assert.throws(() => buildVideoSubmission(spec, { prompt: 'clip', duration: 31 }))
    assert.throws(() => checkVideoReferences(spec, { last_frame: 'a.jpg' }, []))
    assert.throws(() => checkVideoReferences(spec, { first_frame: 'a.jpg' }, ['image']))
    if (id.startsWith('doubao-seedance-2-0-')) assert.throws(() => checkVideoReferences(spec, {}, ['audio']))
  }
  const result = await queryMediaTask('vid_volc:task_123', { apiKey: 'fixture', fetchImpl: async url => {
    assert.equal(new URL(url).pathname, '/api/v3/contents/generations/tasks/task_123')
    return Response.json({ status: 'succeeded', content: { video_url: 'https://example.org/test.mp4' } })
  } })
  assert.equal(result.items[0].url, 'https://example.org/test.mp4')
})

test('Recraft respects aspect ratio, rejects edits and saves static SVG without a preview', async t => {
  const spec = pick('Recraft V4.1 Vector', 'image')
  const opts = { prompt: 'a pear', aspect_ratio: '1:1' }
  const submission = buildImageSubmission(spec, opts)
  assert.deepEqual(submission.body, { model: 'recraftv4_1_vector', n: 1, ...opts })
  assert.throws(() => buildImageSubmission(spec, { ...opts, aspect_ratio: '16:9' }), /1:1/)
  const expanded = { ...spec, aspectRatios: ['1:1', '16:9'] }
  assert.equal(buildImageSubmission(expanded, { ...opts, aspect_ratio: '16:9' }).body.aspect_ratio, '16:9')
  assert.throws(() => buildImageSubmission(spec, opts, { refUrls: ['https://example.org/ref.jpg'] }))
  const outputDir = await mkdtemp(join(tmpdir(), 'brioi-svg-'))
  t.after(() => rm(outputDir, { recursive: true, force: true }))
  const save = svg => saveImageBytes(Buffer.from(svg), { outputDir, mimeHint: 'image/svg+xml' })
  const svg = '<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" style="display: block;" viewBox="0 0 10 20"><g fill="#fff"><path d="M0 0 L10 20 Z" /></g></svg>'
  const file = await save(svg)
  assert.match(file.path, /\.svg$/)
  assert.equal(file.preview, null)
  assert.equal(await readFile(file.path, 'utf8'), svg)
  for (const content of ['<html></html>', '<svg onload="run()"/>', '<svg><script/></svg>',
    '<svg><image href="https://example.org/x"/></svg>', '<svg><path fill="url(https://example.org)"/></svg>',
    '<svg><foreignObject/></svg>', '<!DOCTYPE svg><svg/>', '<svg><rect></svg>']) {
    await assert.rejects(save(content), content)
  }
})

test('gateway fallback uses exact tiers and highest enabled group, never a missing or unrelated price', () => {
  const pricing = { usdExchangeRate: 6, models: [] }
  const id = 'gemini-3.1-flash-image'
  const data = [id, 'gemini-3.0-pro-image', native[0]].map(model_name => ({
    model_name, billing_mode: 'tiered_expr', enable_groups: ['a', 'b'],
    billing_expr: model_name === native[0] ? 'tier("480p-720p-none", u("tokens") * 10 / 1000000)' :
      'tier("4K", fixed(0.5)) : tier("2K", fixed(0.4)) : tier("1K（默认）", fixed(0.3))',
    billing_usage_examples: [{ label: '720p · 5s', facts: { resolution: '720p', tokens: 100000, video_input: 'none' } }],
  }))
  const gateway = { data, group_ratio: { a: 0.2, b: 0.5 } }
  const result = mergeGatewayPricing(pricing, gateway, catalog)
  assert.equal(result.models.length, 3)
  for (const row of result.models.filter(m => m.category === 'image')) {
    assert.deepEqual(row.perCallTiersUsd.map(t => t.priceUsd), [0.15, 0.2, 0.25])
  }
  assert.equal(result.models.find(m => m.id === native[0]).exampleClips[0].estimatedUsd, 0.5)
  assert.equal(mergeGatewayPricing(pricing, { data, group_ratio: { a: 1 } }, catalog).models.length, 0)
  const original = { id, name: 'Website' }
  assert.equal(mergeGatewayPricing({ ...pricing, models: [original] }, gateway, catalog).models[0], original)
})

test('kling-4.5-preview absorbs kling-4.5-multi alias, emits role=reference_image, and enforces 7-10 image 16:9 rule', () => {
  assert.equal(pick('kling-4.5-multi')?.id, 'kling-4.5-preview')
  assert.equal(pick('可灵4.5多图')?.id, 'kling-4.5-preview')
  const spec = pick('kling-4.5-preview')
  assert.equal(spec.maxRefImages, 10)
  const sub = buildVideoSubmission(spec, { prompt: 'three characters', aspect_ratio: '9:16' }, {
    uploadedRefs: [
      { type: 'image', url: 'https://example.org/a.png' },
      { type: 'image', url: 'https://example.org/b.png' },
    ],
  })
  assert.deepEqual(sub.body.ref, [
    { type: 'image', url: 'https://example.org/a.png', role: 'reference_image' },
    { type: 'image', url: 'https://example.org/b.png', role: 'reference_image' },
  ])
  const kf = buildVideoSubmission(spec, { prompt: 'keyframe' }, {
    uploadedRefs: [{ type: 'image', url: 'https://example.org/a.png', role: 'first_frame' }],
  })
  assert.deepEqual(kf.body.ref, [{ type: 'image', url: 'https://example.org/a.png', role: 'first_frame' }])
  assert.throws(() => checkVideoReferences(spec, { aspect_ratio: '9:16' }, Array(7).fill('image')), /16:9/)
  assert.doesNotThrow(() => checkVideoReferences(spec, { aspect_ratio: '16:9' }, Array(10).fill('image')))
  assert.throws(
    () => checkVideoReferences(spec, { reference_files: ['https://example.org/a.png', 'https://example.org/a.png'] }, ['image', 'image']),
    /duplicate/i,
  )

  const basePricing = {
    usdExchangeRate: 20 / 3,
    models: [{
      id: 'kling-4.5-preview',
      name: 'Kling 4.5 Preview',
      billing: 'per_second',
      perSecondUsd: { '480p': 0.0297, '1080p': 0.1107 },
      perSecondCny: { '480p': 0.198, '1080p': 0.738 },
      officialRates: {
        group: 'Kling | Official',
        perSecondUsd: { '480p': 0.0429, '1080p': 0.1599 },
        perSecondCny: { '480p': 0.286, '1080p': 1.066 },
      },
    }],
  }
  const gateway = {
    group_ratio: { Kling: 0.45, 'Kling | Official': 0.65 },
    data: [{
      model_name: 'kling-4.5-preview',
      billing_plugin_variants: [
        { plugin_key: 'kling-d', billing_expr: 'u("resolution") == "1080p" ? tier("1080p", u("seconds") * 0.246) : tier("480p", u("seconds") * 0.066)' },
        { plugin_key: 'kling-y', billing_expr: 'u("resolution") == "1080p" ? tier("1080p", u("seconds") * 0.246) : tier("480p", u("seconds") * 0.11)' },
      ],
    }],
  }
  const merged = mergeGatewayPricing(basePricing, gateway, catalog)
  const kModel = merged.models[0]
  assert.equal(kModel.multiImagePerSecondUsd['480p'], 0.0495)
  assert.equal(kModel.multiImagePerSecondCny['480p'], 0.33)

  const qMulti = quoteForRequest(merged, kModel, spec, { resolution: '480p', duration: 5, reference_count: 3 })
  assert.equal(qMulti.mode, 'multi_image')
  assert.equal(qMulti.estimatedUsd, 0.2475)
  assert.equal(qMulti.estimatedCny, 1.65)
  assert.equal(qMulti.officialEstimate, undefined)

  const qRefFiles = quoteForRequest(merged, kModel, spec, { resolution: '480p', duration: 5, reference_files: ['https://example.org/a.png'] })
  assert.equal(qRefFiles.mode, 'multi_image')
  assert.equal(qRefFiles.estimatedCny, 1.65)

  const qDual = quoteForRequest(merged, kModel, spec, { resolution: '480p', duration: 5, reference_count: 2 })
  assert.equal(qDual.estimatedCny, 0.99)
  assert.equal(qDual.officialEstimate.cny, 1.43)
  assert.equal(qDual.multiImageEstimate.cny, 1.65)

  const qKf = quoteForRequest(merged, kModel, spec, { resolution: '480p', duration: 5, first_frame: 'https://example.org/a.png' })
  assert.equal(qKf.estimatedCny, 0.99)
  assert.equal(qKf.mode, undefined)
})
