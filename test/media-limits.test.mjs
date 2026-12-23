import assert from 'node:assert/strict'
import test from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { createBrioiMcpServer } from '../src/server.mjs'
import { getBundledMediaCatalog, resetAllCaches } from '../src/catalog.mjs'

const catalog = getBundledMediaCatalog()
const prices = { models: catalog.models.map(m => ({ id: m.id, category: m.kind, billing: 'per_call', perCallCny: 1 })) }
const refs = (n, ext = 'jpg') => Array.from({ length: n }, (_, i) => 'https://example.org/' + i + '.' + ext)
async function connect(t, mode = 'remote') {
  resetAllCaches()
  const posts = []
  const fetchImpl = async (url, init) => {
    if (url.endsWith('/pricing/data.json')) return Response.json(prices)
    if (url.endsWith('/media-catalog.json')) return Response.json({ revision: 3, models: [{ id: 'happywan', kind: 'video', maxPromptChars: 4000 }] })
    if (url.endsWith('/v1/models')) return Response.json({ data: prices.models })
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
  assert.equal(body(await run('happywan', full)).charged, false)
  assert.ok((await run('happywan-prime', refs(51))).isError)
  assert.ok((await run('happywan', refs(1), { first_frame: refs(1)[0] })).isError)
  assert.ok((await run('happywan', Array(11).fill({ url: 'https://example.org/ref', type: 'video' }))).isError)
  assert.ok((await run('minimax-h3', [...refs(9), ...refs(3, 'mp4'), ...refs(1, 'wav')])).isError)
  assert.ok((await run('muse-video-2.0', refs(20), { first_frame: refs(1)[0] })).isError)
  assert.ok((await run('kling-4.5-multi', refs(1))).isError)
  assert.equal(body(await run('kling-4.5-multi', refs(2))).resolution, '480p')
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
