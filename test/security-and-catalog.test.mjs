import assert from 'node:assert/strict'
import test from 'node:test'
import { assertSafeRemoteUrl, downloadMediaUrl } from '../src/brioi-client.mjs'
import { getBundledMediaCatalog, resolveMediaSpec } from '../src/catalog.mjs'

test('assertSafeRemoteUrl blocks non-HTTPS, loopback, private, link-local & internal hosts', async () => {
  const blocked = [
    'http://example.com/image.png',
    'file:///etc/passwd',
    'https://localhost/image.png',
    'https://127.0.0.1/image.png',
    'https://169.254.169.254/latest/meta-data/',
    'https://172.27.143.230:3000/v1/models',
    'https://10.0.0.1/secret',
    'https://192.168.1.1/admin',
    'https://100.64.0.1/cgnat',
    'https://[::1]/loopback',
    'https://service.internal/api',
    'https://printer.local/status',
  ]
  for (const url of blocked) {
    await assert.rejects(() => assertSafeRemoteUrl(url), `Expected SSRF guard to block ${url}`)
  }

  const ok = await assertSafeRemoteUrl('https://1.1.1.1/image.png')
  assert.equal(ok.hostname, '1.1.1.1')
})

test('downloadMediaUrl enforces redirect ban and 25 MiB limit in remote mode', async () => {
  const redirectFetch = async () => new Response('', { status: 302, headers: { Location: 'http://127.0.0.1/secret' } })
  await assert.rejects(
    () => downloadMediaUrl('https://1.1.1.1/redir.png', { fetchImpl: redirectFetch, enforcePublicHttps: true }),
    /Redirects are not allowed/,
  )

  const hugeFetch = async () => new Response('x', { status: 200, headers: { 'Content-Length': String(30 * 1024 * 1024) } })
  await assert.rejects(
    () => downloadMediaUrl('https://1.1.1.1/huge.png', { fetchImpl: hugeFetch, enforcePublicHttps: true }),
    /25 MiB/,
  )
})

test('resolveMediaSpec preserves exact IDs, never misroutes seedance-2-6, and synthesizes Day-0 models', () => {
  const catalog = getBundledMediaCatalog()

  // Critical regression: seedance-2-6 must NOT misroute to doubao-seedance-2-6-261215
  const s26 = resolveMediaSpec(catalog, 'seedance-2-6', 'video')
  assert.equal(s26?.id, 'seedance-2-6')
  assert.equal(s26?.protocol, 'video_v1_ref')

  const ark26 = resolveMediaSpec(catalog, 'doubao-seedance-2-6-261215', 'video')
  assert.equal(ark26?.id, 'doubao-seedance-2-6-261215')
  assert.equal(ark26?.protocol, 'video_volcengine')

  // All newly synced video models resolve exactly
  for (const id of [
    'seedance-2-6-flash',
    'minimax-h3-max-turbo',
    'minimax-h3',
    'minimax-h3-max',
    'wan3.0-video',
    'wan3.0-video-prime',
    'magi-2',
    'sora',
    'muse-video',
    'seedance-2-0',
    'seedance-2-0-fast',
    'seedance-2-0-mini',
  ]) {
    const spec = resolveMediaSpec(catalog, id, 'video')
    assert.equal(spec?.id, id, `Expected bundled media-catalog to contain ${id}`)
  }

  // Day-0 dynamic synthesis from live pricing/data.json
  const fakePricing = {
    models: [
      { id: 'brand-new-vid-9', name: 'Brand New Vid 9', category: 'video', supportedProtocols: ['openai-video'] },
      { id: 'brand-new-img-9', name: 'Brand New Img 9', category: 'image', supportedProtocols: ['image-generation'] },
    ],
  }
  const dynVid = resolveMediaSpec(catalog, 'brand-new-vid-9', 'video', fakePricing)
  assert.equal(dynVid?.id, 'brand-new-vid-9')
  assert.equal(dynVid?.protocol, 'video_v1_ref')

  const dynImg = resolveMediaSpec(catalog, 'brand-new-img-9', 'image', fakePricing)
  assert.equal(dynImg?.id, 'brand-new-img-9')
  assert.equal(dynImg?.protocol, 'openai_async_image')
})
