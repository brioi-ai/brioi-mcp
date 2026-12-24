import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { createBrioiMcpServer } from '../src/server.mjs'
import { getBundledMediaCatalog, resetAllCaches } from '../src/catalog.mjs'

const catalog = getBundledMediaCatalog()
const prices = { models: catalog.models.map(m => ({ id: m.id, category: m.kind, billing: 'per_call', perCallCny: 1 })) }
const refs = (n, ext = 'jpg') => Array.from({ length: n }, (_, i) => 'https://example.org/' + i + '.' + ext)
async function connect(t, mode = 'remote', pricing = prices) {
  resetAllCaches()
  const posts = []
  const fetchImpl = async (url, init) => {
    if (url.endsWith('/pricing/data.json')) return Response.json(pricing)
    if (url.endsWith('/media-catalog.json')) return Response.json({ revision: 3, models: [{ id: 'happywan', kind: 'video', maxPromptChars: 4000 }] })
    if (url.endsWith('/v1/models')) return Response.json({ data: pricing.models })
    posts.push({ url, body: JSON.parse(init.body) })
    return Response.json({ id: 'fixture', status: 'queued' })
  }
  const server = createBrioiMcpServer({ apiKey: 'fixture', mode, fetchImpl })
  const client = new Client({ name: 'fixture', version: '1' })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await server.connect(b)
  await client.connect(a)
  t.after(async () => { await client.close(); await server.close() })
  return { posts, client, call: (name, args) => client.callTool({ name, arguments: args }) }
}
const body = res => {
  assert.ok(!res.isError, res.content[0].text)
  return JSON.parse(res.content[0].text)
}

test('schema, aliases, discovery and video dry-run use the current canonical model limits', async t => {
  const { posts, client, call } = await connect(t)
  const { tools } = await client.listTools()
  for (const name of ['generate_video', 'generate_image', 'generate_audio']) {
    assert.equal(tools.find(x => x.name === name).inputSchema.properties.prompt.maxLength, undefined)
  }
  const all = body(await call('search_models', { query: 'happywan' }))
  assert.equal(all.models.find(m => m.id === 'happywan').mediaSpecSummary.maxPromptChars, 20000)
  for (const [model, max] of [
    ['万相', 20000], ['HappyWan Prime', 20000], ['kling', 22000], ['kling-4.0', 11000],
    ['kling-4.0-flash', 11000], ['magi2', 15000], ['pixverse-v7', 10000], ['minimax-h3', 7000],
    ['seedance-2-6', 15000], ['seedance-2-6-flash', 15000],
    ['doubao-seedance-2-6-261215', 15000], ['doubao-seedance-2-6-flash-261215', 15000],
  ]) {
    const spec = body(await call('get_model', { model })).mediaParameters
    assert.equal(spec.maxPromptChars, max, model)
    for (const n of [4000, 4001, max]) {
      const r = body(await call('generate_video', { model, prompt: '🌊'.repeat(n), dry_run: true }))
      assert.equal(r.model, spec.id)
      assert.equal(r.charged, false)
    }
    for (const dry_run of [false, true]) {
      const r = await call('generate_video', { model, prompt: '雨'.repeat(max + 1), dry_run })
      assert.equal(r.isError, true)
      assert.match(r.content[0].text, new RegExp(max + '.*' + (max + 1)))
    }
  }
  for (const name of ['generate_image', 'generate_video', 'generate_audio']) {
    const r = body(await call(name, { prompt: '星'.repeat(4500), dry_run: true }))
    assert.equal(r.charged, false)
  }
  assert.equal(posts.length, 0)
})

test('limits apply before local file IO, upload, and budget checks. Accepted prompts are forwarded intact', async t => {
  const { posts, call } = await connect(t, 'stdio')
  const prompt = '霞'.repeat(19999) + '🌤'
  const args = { model: 'happywan', prompt, confirm_high_cost: true }
  const r = await call('generate_video', { ...args, prompt: prompt + 'a', reference_files: ['/missing.jpg'] })
  assert.match(r.content[0].text, /20001/)
  for (const n of [2, 3, 2000, 2001]) {
    const a = await call('generate_image', { model: 'seedream-5.0-pro', prompt: '日'.repeat(n), dry_run: true })
    assert.equal(!!a.isError, n < 3 || n > 2000)
  }
  const blocked = await call('generate_video', { ...args, max_cost_usd: 0.00001 })
  assert.ok(blocked.isError)
  assert.equal(posts.length, 0)
  const result = body(await call('generate_video', args))
  assert.equal(result.status, 'submitted')
  assert.equal(posts.length, 1)
  assert.equal(posts[0].body.prompt, prompt)
})

test('image editing checks the sum of paths and URLs and agrees with estimates', async t => {
  const { posts, call } = await connect(t, 'stdio')
  for (const [model, n] of [['gpt-image-2', 16], ['gpt-image-2.6-flare', 16], ['nano-banana-pro', 14],
    ['gemini-3.0-pro-image', 14], ['nano-banana-2', 5], ['gemini-3.1-flash-image', 5], ['muse-image-2.0', 10]]) {
    const args = { model, prompt: 'test', source_paths: ['/missing.jpg'] }
    assert.equal(body(await call('generate_image', { ...args, source_urls: refs(n - 1), dry_run: true })).charged, false)
    assert.match((await call('generate_image', { ...args, source_urls: refs(n) })).content[0].text, /reference images/)
    body(await call('estimate_cost', { model, reference_count: n }))
    assert.ok((await call('estimate_cost', { model, reference_count: n + 1 })).isError)
  }
  assert.equal(posts.length, 0)
})

test('video counts include typed URLs, frames and per-type and aggregate ceilings', async t => {
  const { posts, call } = await connect(t)
  const run = (model, reference_files, opts = {}) => call('generate_video', { model, prompt: 'ok', dry_run: true, reference_files, ...opts })
  const full = [...refs(50), ...refs(10, 'mp4'), ...refs(10, 'wav')]
  assert.equal(body(await run('happywan', full, { reference_video_seconds: 20 })).charged, false)
  assert.ok((await run('happywan-prime', refs(51))).isError)
  assert.ok((await run('happywan', refs(1), { first_frame: refs(1)[0] })).isError)
  assert.ok((await run('happywan', Array(11).fill({ url: 'https://example.org/ref', type: 'video' }))).isError)
  assert.ok((await run('minimax-h3', [...refs(9), ...refs(3, 'mp4'), ...refs(1, 'wav')])).isError)
  assert.ok((await run('muse-video-2.0', refs(20), { first_frame: refs(1)[0] })).isError)
  // kling-4.5-multi alias resolves to unified kling-4.5-preview (1–10 multi-image refs, 7–10 requires 16:9)
  assert.equal(body(await run('kling-4.5-multi', refs(2))).model, 'kling-4.5-preview')
  assert.equal(body(await run('kling-4.5-preview', refs(6), { aspect_ratio: '9:16' })).resolution, '480p')
  assert.ok((await run('kling-4.5-preview', refs(7), { aspect_ratio: '9:16' })).isError)
  assert.equal(body(await run('kling-4.5-preview', refs(10), { aspect_ratio: '16:9' })).resolution, '480p')
  assert.ok((await run('kling-4.5-preview', refs(11), { aspect_ratio: '16:9' })).isError)
  assert.ok((await run('kling-4.5-preview', refs(1), { first_frame: refs(1)[0] })).isError)
  assert.ok((await run('kling-4.5-preview', [], { last_frame: refs(1)[0] })).isError)
  assert.equal(posts.length, 0)
})

test('Wan 3.0 alone can omit the prompt when media is supplied', async t => {
  const { posts, call } = await connect(t)
  const args = { model: 'wan3.0-video', confirm_high_cost: true }
  assert.ok((await call('generate_video', args)).isError)
  assert.ok((await call('generate_video', { ...args, last_frame: refs(1)[0] })).isError)
  assert.ok((await call('generate_video', { model: 'happywan', reference_files: refs(1) })).isError)
  assert.equal(posts.length, 0)
  for (const model of ['wan3.0-video', 'wan3.0-video-prime']) {
    body(await call('generate_video', { ...args, model, reference_files: refs(1) }))
    const sent = posts.at(-1).body
    assert.equal(Object.hasOwn(sent, 'prompt'), false)
    assert.deepEqual(sent.media, [{ type: 'reference_image', url: refs(1)[0] }])
  }
})

const videoPricing = { models: [
  { id: 'happywan', category: 'video', billing: 'per_second',
    perSecondUsd: { '720p': 0.0441 }, perSecondCny: { '720p': 0.294 },
    referenceVideoPerSecondUsd: { '720p': 0.0441 }, referenceVideoPerSecondCny: { '720p': 0.294 } },
  { id: 'happywan-prime', category: 'video', billing: 'per_second',
    perSecondUsd: { '720p': 0.0763269 }, perSecondCny: { '720p': 0.508846 },
    referenceVideoPerSecondUsd: { '720p': 0.0457962 }, referenceVideoPerSecondCny: { '720p': 0.305308 } },
  { id: 'pixverse-v7', category: 'video', billing: 'per_second',
    perSecondUsd: { '720p': 0.0422 }, perSecondCny: { '720p': 0.2816 } },
] }

test('reference seconds count once per output in estimates, dry runs and the submission budget', async t => {
  const { posts, call } = await connect(t, 'remote', videoPricing)
  for (const [model, usd, cny, cap] of [
    ['万相', 0.6615, 4.41, 0.30],
    ['万相高级', 0.8395965, 5.59731, 0.75],
    ['pixverse-v7', 0.633, 4.224, 0.30],
  ]) {
    const quote = { model, duration: 5, resolution: '720p', reference_video_seconds: 10 }
    const estimated = body(await call('estimate_cost', quote))
    assert.equal(estimated.estimatedUsd, usd)
    assert.equal(estimated.estimatedCny, cny)
    assert.equal(estimated.seconds, 5)
    assert.equal(estimated.referenceVideoSeconds, 10)
    assert.equal(estimated.billableSeconds, 15)
    const args = { ...quote, prompt: 'test', confirm_high_cost: true,
      reference_files: [...refs(1, 'mp4'), { url: 'https://example.org/clip', type: 'video' }] }
    const dry = body(await call('generate_video', { ...args, dry_run: true }))
    assert.equal(dry.estimate.estimatedUsd, usd)
    assert.equal(dry.duration, 5)
    const before = posts.length
    const blocked = await call('generate_video', { ...args, max_cost_usd: cap })
    assert.ok(blocked.isError)
    assert.match(blocked.content[0].text, /max_cost_usd/)
    assert.equal(posts.length, before)
    const result = body(await call('generate_video', { ...args, max_cost_usd: usd }))
    assert.deepEqual(result.estimate, dry.estimate)
    assert.equal(posts.length, before + 1)
    assert.equal(posts.at(-1).body.duration, 5)
    assert.equal(posts.at(-1).body.reference_video_seconds, undefined)
  }
})

test('reference durations are required only for billed video inputs and bounded by model', async t => {
  const { posts, call } = await connect(t, 'stdio', videoPricing)
  for (const [model, max] of [['happywan', 45], ['happywan-prime', 45], ['pixverse-v7', 30]]) {
    const spec = body(await call('get_model', { model })).mediaParameters
    assert.equal(spec.maxBillableReferenceVideoSeconds, max)
    const args = { model, prompt: 'test', confirm_high_cost: true, reference_files: ['/missing.mp4'] }
    for (const dry_run of [true, false]) {
      for (const reference_video_seconds of [undefined, max + 0.1]) {
        const error = await call('generate_video', { ...args, dry_run, reference_video_seconds })
        assert.ok(error.isError)
        assert.match(error.content[0].text, /reference_video_seconds/)
      }
    }
    body(await call('generate_video', { ...args, dry_run: true, reference_video_seconds: max }))
    body(await call('generate_video', { ...args, dry_run: true, reference_files: refs(1) }))
    assert.ok((await call('generate_video', { ...args, reference_files: refs(1), reference_video_seconds: 2 })).isError)
    assert.ok((await call('estimate_cost', { model, reference_video_seconds: max + 1 })).isError)
  }
  assert.equal(posts.length, 0)
})

test('HappyWan checks the combined minimum for all video clips before upload or submission', async t => {
  const { posts, call } = await connect(t, 'stdio', videoPricing)
  for (const model of ['happywan', 'happywan-prime']) {
    const spec = body(await call('get_model', { model })).mediaParameters
    assert.equal(spec.minRefVideoSecondsPerClip, 2)
    assert.ok((await call('estimate_cost', { model, reference_video_seconds: 1.99 })).isError)
    body(await call('estimate_cost', { model, reference_video_seconds: 2 }))
    const args = { model, prompt: 'test', confirm_high_cost: true,
      reference_files: ['/missing.mp4', { url: 'https://example.org/clip', type: 'video' }, ...refs(1), ...refs(1, 'wav')] }
    for (const dry_run of [true, false]) {
      for (const reference_video_seconds of [1, 3.99]) {
        const error = await call('generate_video', { ...args, dry_run, reference_video_seconds })
        assert.ok(error.isError)
        assert.match(error.content[0].text, /reference_video_seconds.*4/)
      }
    }
    const ok = body(await call('generate_video', { ...args, dry_run: true, reference_video_seconds: 4 }))
    assert.equal(ok.estimate.billableSeconds, 9)
  }
  body(await call('estimate_cost', { model: 'pixverse-v7', reference_video_seconds: 1 }))
  assert.equal(posts.length, 0)
})

test('missing Prime reference prices cannot silently fall back to text-to-video rates', async t => {
  const { posts, call } = await connect(t, 'remote', { models: [
    { id: 'happywan-prime', category: 'video', billing: 'per_second', perSecondUsd: { '720p': 0.01 } },
  ] })
  const request = { model: 'happywan-prime', prompt: 'ok', reference_files: refs(1, 'mp4'), reference_video_seconds: 10 }
  const dry = body(await call('generate_video', { ...request, dry_run: true }))
  assert.equal(dry.estimate.estimatedUsd, null)
  const error = await call('generate_video', { ...request, max_cost_usd: 1, confirm_high_cost: true })
  assert.ok(error.isError)
  assert.match(error.content[0].text, /max_cost_usd/)
  assert.equal(posts.length, 0)
})

test('strict frames cannot mix with ordinary references on Seedance, Gemini Omni and MiniMax H3', async t => {
  const { posts, call } = await connect(t)
  const [first_frame, last_frame] = refs(2)
  for (const model of ['seedance-2-0', 'seedance-2-0-fast', 'seedance-2-0-mini', 'seedance-2-5',
    'seedance-2-5-flash', 'seedance-2-6', 'seedance-2-6-flash', 'gemini-omni-1.2-flash', 'hailuo-h3']) {
    const spec = body(await call('get_model', { model })).mediaParameters
    assert.equal(spec.exclusiveFrames, true)
    assert.equal(!!spec.lastFrameRequiresFirst, model !== 'hailuo-h3')
    const run = opts => call('generate_video', { model, prompt: 'test', dry_run: true, ...opts })
    for (const ext of ['jpg', 'mp4', 'wav']) {
      const mixed = await run({ first_frame, reference_files: refs(1, ext), dry_run: ext !== 'jpg' })
      assert.ok(mixed.isError, model)
      assert.match(mixed.content[0].text, /cannot mix/)
    }
    body(await run({ first_frame }))
    body(await run({ first_frame, last_frame }))
    body(await run({ reference_files: refs(1) }))
    if (model === 'hailuo-h3') {
      body(await run({ last_frame }))
      assert.ok((await run({ last_frame, reference_files: refs(1) })).isError)
    } else {
      const tail = await run({ last_frame, dry_run: false })
      assert.ok(tail.isError, model)
      assert.match(tail.content[0].text, /first_frame/)
    }
  }
  body(await call('generate_video', { model: 'muse-video-2.0', prompt: 'ok', first_frame, reference_files: refs(1), dry_run: true }))
  assert.equal(posts.length, 0)
})

test('local video bytes cannot bypass the reference quote under an image extension', async t => {
  const { posts, call } = await connect(t, 'stdio', videoPricing)
  const dir = await mkdtemp(join(tmpdir(), 'mcp-ref-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'clip.jpg')
  await writeFile(file, Buffer.from('000000186674797069736f6d', 'hex'))
  const error = await call('generate_video', { model: 'pixverse-v7', prompt: 'ok', reference_files: [file], confirm_high_cost: true })
  assert.ok(error.isError)
  assert.match(error.content[0].text, /Unsupported media file type/)
  assert.equal(posts.length, 0)
})
