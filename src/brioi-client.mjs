import { buildImagine, buildUpscale, mjId, mjResult, mjSubmission, validateImageOptions } from './midjourney.mjs'
import { checkVideoReferences } from './media-limits.mjs'
import { setTimeout as sleep } from 'node:timers/promises'
import { lookup } from 'node:dns/promises'
import { existsSync, readFileSync } from 'node:fs'
import { isIP } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { detectMimeFromBuffer, readLocalMediaFile, inferReferenceMime } from './media-store.mjs'

const MAX_REMOTE_DOWNLOAD_BYTES = 25 * 1024 * 1024 // 25 MiB cap for SSRF-guarded downloads

function isPrivateIpAddress(ip) {
  const s = String(ip || '').trim().toLowerCase()
  if (!s) return true
  if (s.startsWith('::ffff:')) return isPrivateIpAddress(s.slice(7))
  if (isIP(s) === 4) {
    const parts = s.split('.').map(Number)
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true
    const [a, b] = parts
    if (a === 0 || a === 10 || a === 127) return true
    if (a === 169 && b === 254) return true
    if (a === 172 && b >= 16 && b <= 31) return true
    if (a === 192 && b === 168) return true
    if (a === 100 && b >= 64 && b <= 127) return true // CGNAT
    if (a >= 224) return true // multicast / reserved
    return false
  }
  if (isIP(s) === 6) {
    if (s === '::' || s === '::1') return true
    if (s.startsWith('fc') || s.startsWith('fd')) return true // ULA
    if (s.startsWith('fe8') || s.startsWith('fe9') || s.startsWith('fea') || s.startsWith('feb')) return true // link-local
    if (s.startsWith('ff')) return true // multicast
    return false
  }
  return true
}

export async function assertSafeRemoteUrl(rawUrl) {
  const parsed = new URL(String(rawUrl || '').trim())
  if (parsed.protocol !== 'https:') {
    throw new Error('Only public HTTPS URLs are allowed in remote mode')
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error(`Blocked non-public host: ${host}`)
  }
  if (isIP(host)) {
    if (isPrivateIpAddress(host)) throw new Error('Blocked private or loopback IP address')
    return parsed
  }
  const records = await lookup(host, { all: true })
  if (!records || records.length === 0) {
    throw new Error(`Could not resolve host: ${host}`)
  }
  for (const rec of records) {
    if (isPrivateIpAddress(rec.address)) {
      throw new Error('Blocked URL resolving to private or loopback address')
    }
  }
  return parsed
}

export const DEFAULT_BASE_URL = 'https://vip.brioi.com'
export const DEFAULT_SYNC_IMAGE_TIMEOUT_MS = 300_000
export const DEFAULT_ASYNC_SUBMIT_TIMEOUT_MS = 135_000
const MEDIA_VIEW_ALLOWED_HOSTS = new Set(['dl.brioi.com', 'media.brioi.com'])

export function getSyncImageTimeoutMs() {
  const raw = Number(process.env.BRIOI_SYNC_IMAGE_TIMEOUT_MS)
  if (Number.isFinite(raw) && raw >= 10_000 && raw <= 600_000) return Math.floor(raw)
  return DEFAULT_SYNC_IMAGE_TIMEOUT_MS
}

export function getAsyncSubmitTimeoutMs() {
  const raw = Number(process.env.BRIOI_ASYNC_SUBMIT_TIMEOUT_MS)
  if (Number.isFinite(raw) && raw >= 10_000 && raw <= 300_000) return Math.floor(raw)
  return DEFAULT_ASYNC_SUBMIT_TIMEOUT_MS
}

function isTransientNetworkError(err) {
  if (!err || err.name === 'AbortError') return false
  const msg = String(err?.message || err)
  const code = String(err?.cause?.code || err?.code || '')
  return /fetch failed|ECONNRESET|ETIMEDOUT|EPIPE|UND_ERR_|Premature close|other side closed|socket hang up|network/i.test(`${msg} ${code}`)
}

export function sanitizeErrorText(text) {
  return String(text || '')
    .replace(/Bearer\s+[A-Za-z0-9._-]{8,}/gi, 'Bearer ***')
    .replace(/\bsk-[A-Za-z0-9._-]{8,}\b/g, 'sk-***')
    .replace(/\bbrioi_(?:at|rt)_[A-Za-z0-9._-]{8,}\b/g, 'brioi_***')
    .slice(0, 600)
}

export function getBaseUrl() {
  return String(process.env.BRIOI_BASE_URL || DEFAULT_BASE_URL).trim().replace(/\/+$/, '')
}

function normalizeForwardedClientIp(raw) {
  let s = String(raw || '').trim()
  if (!s) return ''
  if (s.toLowerCase().startsWith('::ffff:')) s = s.slice(7)
  if (isIP(s) === 0) return ''
  const lower = s.toLowerCase()
  if (lower === '::' || lower === '::1' || lower === '0.0.0.0' || lower.startsWith('127.')) return ''
  return s
}

function parseRetryAfterSeconds(raw) {
  const s = String(raw || '').trim()
  if (!s) return null
  if (/^\d+$/.test(s)) {
    const n = Number(s)
    return Number.isFinite(n) && n > 0 ? Math.ceil(n) : null
  }
  const dateMs = Date.parse(s)
  if (Number.isFinite(dateMs)) {
    const diffSec = Math.ceil((dateMs - Date.now()) / 1000)
    return diffSec > 0 ? diffSec : null
  }
  return null
}

export function getGatewayHeaders(apiKey, extra = {}, clientIp = '') {
  const headers = {
    Accept: 'application/json',
    ...extra,
  }
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`
  // When talking over VPC intranet (e.g. http://172.27.143.230:3000), preserve Host: vip.brioi.com if configured.
  const hostHeader = String(process.env.BRIOI_GATEWAY_HOST || '').trim()
  if (hostHeader) headers.Host = hostHeader
  // Preserve end-user client IP over trusted VPC hops so upstream per-IP rate limits never lump all MCP users together.
  const forwardedIp = normalizeForwardedClientIp(clientIp)
  if (forwardedIp) {
    if (!headers['X-Forwarded-For'] && !headers['x-forwarded-for']) headers['X-Forwarded-For'] = forwardedIp
    if (!headers['X-Real-IP'] && !headers['x-real-ip']) headers['X-Real-IP'] = forwardedIp
  }
  return headers
}

export function loadLocalApiKey() {
  const fromEnv = String(process.env.BRIOI_API_KEY || '').trim()
  if (fromEnv) return fromEnv
  for (const filename of ['mcp.env', 'media.env']) {
    const envFile = join(homedir(), '.brioi', filename)
    if (!existsSync(envFile)) continue
    try {
      const content = readFileSync(envFile, 'utf8')
      for (const line of content.split(/\r?\n/)) {
        const trimmed = line.trim()
        if (!trimmed || trimmed.startsWith('#')) continue
        const match = /^BRIOI_API_KEY\s*=\s*(.+)$/.exec(trimmed)
        if (match) {
          const val = match[1].trim().replace(/^["']|["']$/g, '')
          if (val) return val
        }
      }
    } catch {
      // Ignore unreadable env file
    }
  }
  return ''
}

export function encodeTaskId(prefix, rawId) {
  const id = String(rawId || '').trim()
  if (!id) throw new Error('Gateway did not return a valid task_id')
  if (/^(mj|img_gen|img_edit|vid|vid_volc|aud|mcp_sync):/.test(id)) return id
  return `${prefix}:${id}`
}

export function parseTaskId(input, fallbackKind = '') {
  const raw = String(input || '').trim()
  if (!raw) throw new Error('task_id cannot be empty')
  const match = /^(mj|img_gen|img_edit|vid|vid_volc|aud|mcp_sync):(.+)$/.exec(raw)
  if (match) {
    return { prefix: match[1], rawId: match[2].trim() }
  }
  if (fallbackKind === 'audio') return { prefix: 'aud', rawId: raw }
  if (fallbackKind === 'video_volcengine') return { prefix: 'vid_volc', rawId: raw }
  if (fallbackKind === 'midjourney') return { prefix: 'mj', rawId: raw }
  if (fallbackKind === 'video') return { prefix: 'vid', rawId: raw }
  if (fallbackKind === 'image_edit') return { prefix: 'img_edit', rawId: raw }
  return { prefix: 'img_gen', rawId: raw }
}

export function buildMediaViewUrl(rawUrl, mediaViewBaseUrl = 'https://brioi.com/tools/media-view/') {
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol !== 'https:') return null
    if (!MEDIA_VIEW_ALLOWED_HOSTS.has(parsed.hostname.toLowerCase())) return null
    const base = new URL(mediaViewBaseUrl)
    base.searchParams.set('src', rawUrl)
    return base.toString()
  } catch {
    return null
  }
}

async function parseJsonResponse(res, contextLabel) {
  const text = await res.text()
  const retryAfter = res.status === 429 ? parseRetryAfterSeconds(res.headers?.get?.('retry-after')) : null
  let parsed = null
  try {
    parsed = text ? JSON.parse(text) : {}
  } catch {
    if (!res.ok) {
      const suffix = retryAfter ? ` Retry after ${retryAfter}s.` : ''
      const err = new Error(`${contextLabel} failed (HTTP ${res.status}): ${sanitizeErrorText(text)}${suffix}`)
      err.status = res.status
      if (retryAfter) err.retryAfterSeconds = retryAfter
      throw err
    }
    throw new Error(`${contextLabel} returned non-JSON response (HTTP ${res.status})`)
  }
  if (!res.ok) {
    const msg = parsed?.error?.message || parsed?.message || parsed?.fail_reason || parsed?.description || text
    if (res.status === 401) {
      const err = new Error(`Brioi API key invalid, expired, or revoked (HTTP 401): ${sanitizeErrorText(msg)}. Reconnect via OAuth or manage keys at https://vip.brioi.com/keys`)
      err.status = 401
      throw err
    }
    const isQuotaError = res.status === 402 || res.status === 403 ||
      ((res.status === 400 || res.status === 429) && /insufficient[\s_]+(?:user[\s_]+)?quota|余额不足|额度不足/i.test(String(msg || '')))
    if (isQuotaError) {
      const err = new Error(`Insufficient balance or key group lacks access to this model (HTTP ${res.status}): ${sanitizeErrorText(msg)}. Top up at https://vip.brioi.com/wallet, or open the bottom-right Support chat on https://vip.brioi.com/wallet to claim the $1 new-user trial credit (Google sign-in eligible — enough for ~60 Nano Banana 3 images or ~20 5s Muse Video clips), or check your key group at https://vip.brioi.com/keys`)
      err.status = res.status
      throw err
    }
    if (res.status === 429) {
      const detail = sanitizeErrorText(msg).trim()
      const suffix = retryAfter ? ` Retry after ${retryAfter}s.` : ''
      const err = new Error(`${contextLabel} rate-limited (HTTP 429)${detail ? `: ${detail}` : '.'}${suffix}`)
      err.status = 429
      if (retryAfter) err.retryAfterSeconds = retryAfter
      throw err
    }
    const err = new Error(`${contextLabel} failed (HTTP ${res.status}): ${sanitizeErrorText(msg)}`)
    err.status = res.status
    throw err
  }
  return parsed
}

export async function fetchAvailableModelIds({
  apiKey,
  baseUrl = getBaseUrl(),
  fetchImpl = fetch,
  clientIp = '',
  signal,
}) {
  const res = await fetchImpl(`${baseUrl}/v1/models`, {
    method: 'GET',
    headers: getGatewayHeaders(apiKey, {}, clientIp),
    signal: requestSignal(signal, 15_000),
  })
  const json = await parseJsonResponse(res, 'List available models')
  const ids = new Set()
  for (const item of Array.isArray(json?.data) ? json.data : []) {
    if (item && typeof item.id === 'string' && item.id.trim()) {
      ids.add(item.id.trim())
    }
  }
  return ids
}

export async function fetchTokenUsage({
  apiKey,
  baseUrl = getBaseUrl(),
  fetchImpl = fetch,
  exchangeRate = 6.6667,
  clientIp = '',
  signal,
}) {
  const res = await fetchImpl(`${baseUrl}/api/usage/token/`, {
    method: 'GET',
    headers: getGatewayHeaders(apiKey, {}, clientIp),
    signal: requestSignal(signal, 12_000),
  })
  const json = await parseJsonResponse(res, 'Check token usage and balance')
  const data = json?.data || json
  const QUOTA_PER_USD = 500_000
  const toUsd = (q) => (Number.isFinite(Number(q)) ? Math.round((Number(q) / QUOTA_PER_USD) * 10000) / 10000 : null)
  const toCny = (q) => (Number.isFinite(Number(q)) ? Math.round(((Number(q) / QUOTA_PER_USD) * exchangeRate) * 10000) / 10000 : null)

  const out = {
    keyName: data?.name || null,
    unlimitedQuota: Boolean(data?.unlimited_quota),
    tokenRemainingUsd: data?.unlimited_quota ? null : toUsd(data?.total_available),
    tokenRemainingCny: data?.unlimited_quota ? null : toCny(data?.total_available),
    tokenUsedUsd: toUsd(data?.total_used),
    tokenUsedCny: toCny(data?.total_used),
    tokenGrantedUsd: data?.unlimited_quota ? null : toUsd(data?.total_granted),
    expiresAt: data?.expires_at ? new Date(Number(data.expires_at) * 1000).toISOString() : null,
    modelLimitsEnabled: Boolean(data?.model_limits_enabled),
    topUpUrl: 'https://vip.brioi.com/wallet',
    keysManageUrl: 'https://vip.brioi.com/keys',
  }
  if (data?.user_quota !== undefined && data?.user_quota !== null) {
    if (typeof data.user_quota === 'object') {
      if (data.user_quota.total_available !== undefined) {
        out.accountBalanceUsd = toUsd(data.user_quota.total_available)
        out.accountBalanceCny = toCny(data.user_quota.total_available)
      }
      if (data.user_quota.total_used !== undefined) {
        out.accountUsedUsd = toUsd(data.user_quota.total_used)
        out.accountUsedCny = toCny(data.user_quota.total_used)
      }
    } else {
      out.accountBalanceUsd = toUsd(data.user_quota)
      out.accountBalanceCny = toCny(data.user_quota)
    }
  }
  return out
}

export async function prepareMediaUpload({
  contentType,
  size,
  filename,
  apiKey,
  baseUrl = getBaseUrl(),
  fetchImpl = fetch,
  signal,
}) {
  const res = await fetchImpl(`${baseUrl}/v1/media/upload`, {
    method: 'POST',
    headers: getGatewayHeaders(apiKey, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      content_type: contentType,
      size: Number(size),
      ...(filename ? { filename: String(filename) } : {}),
    }),
    signal: requestSignal(signal, 20_000),
  })
  const json = await parseJsonResponse(res, 'Request presigned media upload URL')
  const data = json?.data || json
  if (!data?.upload_url || !data?.url) {
    throw new Error('Media upload endpoint did not return upload_url or url')
  }
  return {
    uploadUrl: data.upload_url,
    uploadMethod: data.upload_method || 'PUT',
    uploadHeaders: data.upload_headers || { 'Content-Type': data.content_type || contentType },
    publicUrl: data.url,
    mediaType: data.media_type || contentType.split('/')[0],
    contentType: data.content_type || contentType,
    uploadExpiresInSeconds: data.upload_expires_in ?? (contentType.startsWith('video/') ? 1800 : 300),
    publicExpiresInSeconds: data.expires_in ?? 72000,
    expiresInSeconds: data.expires_in ?? 72000,
  }
}

export async function uploadLocalMediaFile(filePath, {
  apiKey,
  baseUrl = getBaseUrl(),
  fetchImpl = fetch,
  allowedCategories = ['image', 'video', 'audio'],
  signal,
}) {
  const file = await readLocalMediaFile(filePath, { allowedCategories })
  const presigned = await prepareMediaUpload({
    contentType: file.mimeType,
    size: file.size,
    filename: file.filename,
    apiKey,
    baseUrl,
    fetchImpl,
    signal,
  })
  const putHeaders = { ...(presigned.uploadHeaders || {}) }
  if (!Object.keys(putHeaders).some((k) => k.toLowerCase() === 'content-type')) {
    putHeaders['Content-Type'] = presigned.contentType || file.mimeType
  }
  const putRes = await fetchImpl(presigned.uploadUrl, {
    method: presigned.uploadMethod,
    headers: putHeaders,
    body: file.bytes,
    signal: requestSignal(signal, file.category === 'video' ? 180_000 : 60_000),
  })
  if (!putRes.ok) {
    const errText = await putRes.text().catch(() => '')
    throw new Error(`Direct upload failed (HTTP ${putRes.status}, ${file.filename}): ${sanitizeErrorText(errText)}`)
  }
  return {
    url: presigned.publicUrl,
    mimeType: presigned.contentType || file.mimeType,
    category: presigned.mediaType || file.category,
    filename: file.filename,
    size: file.size,
    expiresIn: presigned.expiresInSeconds,
  }
}

export async function uploadBufferToBrioiMedia(bytes, {
  mimeType = 'image/png',
  filename = 'generated.png',
  apiKey,
  baseUrl = getBaseUrl(),
  fetchImpl = fetch,
  signal,
}) {
  let lastErr = null
  for (let attempt = 0; attempt < 2; attempt++) {
    signal?.throwIfAborted()
    try {
      const presigned = await prepareMediaUpload({
        contentType: mimeType,
        size: bytes.length,
        filename,
        apiKey,
        baseUrl,
        fetchImpl,
        signal,
      })
      const putHeaders = { ...(presigned.uploadHeaders || {}) }
      if (!Object.keys(putHeaders).some((k) => k.toLowerCase() === 'content-type')) {
        putHeaders['Content-Type'] = presigned.contentType || mimeType
      }
      const putRes = await fetchImpl(presigned.uploadUrl, {
        method: presigned.uploadMethod,
        headers: putHeaders,
        body: bytes,
        signal: requestSignal(signal, 90_000),
      })
      if (!putRes.ok) {
        const errText = await putRes.text().catch(() => '')
        const err = new Error(`Upload generated media failed (HTTP ${putRes.status}): ${sanitizeErrorText(errText)}`)
        err.status = putRes.status
        throw err
      }
      return {
        url: presigned.publicUrl,
        mimeType: presigned.contentType || mimeType,
        expiresInSeconds: presigned.expiresInSeconds,
      }
    } catch (err) {
      lastErr = err
      const retryable = err?.status === 502 || err?.status === 503 || err?.status === 504 || isTransientNetworkError(err)
      if (attempt === 0 && retryable && !signal?.aborted) {
        await sleep(500, undefined, { signal }).catch(() => {})
        continue
      }
      throw err
    }
  }
  throw lastErr
}

export async function downloadMediaUrl(rawUrl, {
  apiKey,
  baseUrl = getBaseUrl(),
  fetchImpl = fetch,
  timeoutMs = 120_000,
  enforcePublicHttps = false,
  signal,
} = {}) {
  const target = enforcePublicHttps ? await assertSafeRemoteUrl(rawUrl) : new URL(rawUrl)
  if (target.protocol !== 'https:' && target.protocol !== 'http:') {
    throw new Error(`Unsupported download protocol: ${target.protocol}`)
  }
  const headers = {}
  if (!enforcePublicHttps) {
    try {
      const gatewayOrigin = new URL(baseUrl).origin
      if (apiKey && target.origin === gatewayOrigin) {
        Object.assign(headers, getGatewayHeaders(apiKey))
      }
    } catch {
      // Ignore malformed baseUrl
    }
  }
  let lastErr = null
  for (let attempt = 0; attempt < 2; attempt++) {
    signal?.throwIfAborted()
    try {
      const res = await fetchImpl(target.toString(), {
        method: 'GET',
        headers,
        redirect: enforcePublicHttps ? 'manual' : 'follow',
        signal: requestSignal(signal, timeoutMs),
      })
      if (enforcePublicHttps && res.status >= 300 && res.status < 400) {
        throw new Error('Redirects are not allowed for remote reference URLs; pass the direct HTTPS image URL')
      }
      if (!res.ok) {
        const errText = await res.text().catch(() => '')
        const err = new Error(`Media download failed (HTTP ${res.status}): ${sanitizeErrorText(errText)}`)
        err.status = res.status
        throw err
      }
      const cl = Number(res.headers.get('content-length') || 0)
      if (enforcePublicHttps && cl > MAX_REMOTE_DOWNLOAD_BYTES) {
        throw new Error('Remote reference file exceeds 25 MiB limit')
      }
      const bytes = Buffer.from(await res.arrayBuffer())
      if (enforcePublicHttps && bytes.length > MAX_REMOTE_DOWNLOAD_BYTES) {
        throw new Error('Remote reference file exceeds 25 MiB limit')
      }
      const contentType = res.headers.get('content-type') || ''
      return { bytes, contentType }
    } catch (err) {
      lastErr = err
      const retryable = err?.status === 502 || err?.status === 503 || err?.status === 504 || isTransientNetworkError(err)
      if (attempt === 0 && retryable && !signal?.aborted) {
        await sleep(600, undefined, { signal }).catch(() => {})
        continue
      }
      throw err
    }
  }
  throw lastErr
}

export function extractGeminiImages(responseJson) {
  const results = []
  const seenUrls = new Set()
  const candidates = Array.isArray(responseJson?.candidates) ? responseJson.candidates : []
  for (const cand of candidates) {
    const parts = Array.isArray(cand?.content?.parts) ? cand.content.parts : []
    for (const part of parts) {
      const inline = part?.inlineData || part?.inline_data
      if (inline && typeof inline.data === 'string' && inline.data.trim()) {
        results.push({
          kind: 'inline',
          mimeType: inline.mimeType || inline.mime_type || 'image/png',
          data: inline.data.trim(),
        })
      }
    }
    for (const part of parts) {
      const fd = part?.fileData || part?.file_data
      const uri = typeof fd?.fileUri === 'string' ? fd.fileUri.trim() : typeof fd?.file_uri === 'string' ? fd.file_uri.trim() : ''
      if (uri && /^https?:\/\//i.test(uri) && !seenUrls.has(uri)) {
        seenUrls.add(uri)
        results.push({ kind: 'url', mimeType: fd.mimeType || fd.mime_type || '', url: uri })
      }
    }
    for (const part of parts) {
      if (typeof part?.text !== 'string') continue
      const re = /!\[[^\]]*\]\((https?:\/\/[^\s)]+)\)/g
      let match
      while ((match = re.exec(part.text)) !== null) {
        const uri = match[1].trim()
        if (uri && !seenUrls.has(uri)) {
          seenUrls.add(uri)
          results.push({ kind: 'url', mimeType: '', url: uri })
        }
      }
    }
  }
  return results
}

export function buildImageSubmission(spec, params, { refUrls = [], inlineRefs = [], baseUrl = getBaseUrl() } = {}) {
  validateImageOptions(spec, params)
  if (spec.id === 'mj_upscale') throw new Error('Resolve the parent task before submitting mj_upscale.')
  const prompt = String(params.prompt || '').trim()
  if (!prompt) throw new Error('prompt cannot be empty')
  if (spec.protocol === 'midjourney') return buildImagine(params, refUrls, baseUrl)
  const hasRefs = refUrls.length > 0 || inlineRefs.length > 0
  if (spec.protocol === 'recraft_svg') {
    if (hasRefs) throw new Error('Recraft Vector is text-only')
    return {
      mode: 'async_image', taskPrefix: 'img_gen',
      url: `${baseUrl}/v1/images/async/generations`,
      body: { model: spec.id, prompt, n: 1, aspect_ratio: params.aspect_ratio || spec.defaultAspectRatio },
    }
  }

  if (spec.protocol === 'gemini_sync') {
    const imageSize = String(params.size || spec.defaultSize || '1K').toUpperCase()
    const aspectRatio = String(params.aspect_ratio || spec.defaultAspectRatio || '1:1')
    const parts = [{ text: prompt }]
    for (const item of inlineRefs) {
      parts.push({ inlineData: { mimeType: item.mimeType, data: item.base64 } })
    }
    for (const ref of refUrls) {
      const fileUri = typeof ref === 'string' ? ref : ref.url
      const mimeType = ref.mimeType || inferReferenceMime(fileUri)
      if (!mimeType?.startsWith('image/')) throw new Error('Provide {url, mimeType} for image URLs without a known image extension.')
      parts.push({ fileData: { mimeType, fileUri } })
    }
    return {
      mode: 'gemini_sync',
      url: `${baseUrl}/v1beta/models/${encodeURIComponent(spec.id)}:generateContent`,
      body: {
        contents: [{ role: 'user', parts }],
        generationConfig: {
          responseModalities: ['IMAGE'],
          imageConfig: { imageSize, aspectRatio },
        },
      },
    }
  }

  if (spec.protocol === 'openai_async_image') {
    const isEdit = hasRefs
    const body = { model: spec.id, prompt, n: 1 }
    if (params.size) body.size = String(params.size)
    if (params.quality) body.quality = String(params.quality)
    if (params.output_format) body.output_format = String(params.output_format)
    if (params.output_format === 'gif') {
      if (params.frame_count) body.frame_count = Number(params.frame_count)
      if (params.frame_duration_ms) body.frame_duration_ms = Number(params.frame_duration_ms)
    }
    if (isEdit) body.images = refUrls
    return {
      mode: 'async_image',
      taskPrefix: isEdit ? 'img_edit' : 'img_gen',
      url: `${baseUrl}/v1/images/async/${isEdit ? 'edits' : 'generations'}`,
      body,
    }
  }

  if (spec.protocol === 'muse_async_image') {
    const body = {
      model: spec.id,
      prompt,
      aspect_ratio: String(params.aspect_ratio || spec.defaultAspectRatio || '1:1'),
      n: 1,
    }
    if (hasRefs) body.images = refUrls
    if (params.style) body.style = String(params.style)
    if (params.negative_prompt) body.negative_prompt = String(params.negative_prompt)
    if (params.output_format) body.output_format = String(params.output_format)
    return {
      mode: 'async_image',
      taskPrefix: 'img_gen',
      url: `${baseUrl}/v1/images/async/generations`,
      body,
    }
  }

  if (spec.protocol === 'seedream_async') {
    const SEEDREAM_1K = {
      '1:1': '1024x1024', '16:9': '1376x768', '9:16': '768x1376',
      '3:2': '1264x848', '2:3': '848x1264', '4:3': '1200x896', '3:4': '896x1200',
      '4:5': '928x1152', '5:4': '1152x928', '21:9': '1792x768', '9:21': '768x1792',
    }
    const SEEDREAM_2K = {
      '1:1': '2048x2048', '16:9': '1920x1080', '9:16': '1080x1920',
      '3:2': '1536x1024', '2:3': '1024x1536', '4:3': '1536x1152', '3:4': '1152x1536',
      '4:5': '1536x1920', '5:4': '1920x1536', '21:9': '2016x864', '9:21': '864x2016',
    }
    const body = { model: spec.id, prompt, n: 1 }
    const ratio = String(params.aspect_ratio || spec.defaultAspectRatio || '1:1')
    const rawSize = String(params.size || '').trim()
    if (rawSize && /^\d+x\d+$/i.test(rawSize)) {
      body.size = rawSize.toLowerCase()
    } else if (/^1k$/i.test(rawSize)) {
      body.size = SEEDREAM_1K[ratio] || '1024x1024'
    } else if (/^2k$/i.test(rawSize) || ratio === '4:5' || ratio === '5:4') {
      body.size = SEEDREAM_2K[ratio] || '2048x2048'
    } else {
      body.aspect_ratio = ratio
    }
    if (spec.id === 'seedream-5.5') body.watermark = false
    if (hasRefs) body.image_urls = refUrls
    return {
      mode: 'async_image',
      taskPrefix: 'img_gen',
      url: `${baseUrl}/v1/images/async/generations`,
      body,
    }
  }

  const body = {
    model: spec.id,
    prompt,
    image_size: String(params.size || spec.defaultSize || '1K').toUpperCase(),
    aspect_ratio: String(params.aspect_ratio || spec.defaultAspectRatio || '1:1'),
    n: 1,
  }
  if (hasRefs) body.image_urls = refUrls
  return {
    mode: 'async_image',
    taskPrefix: 'img_gen',
    url: `${baseUrl}/v1/images/async/generations`,
    body,
  }
}

export function referenceType(input) {
  if (typeof input === 'object' && input.type) return input.type
  const type = inferReferenceMime(input)?.split('/')[0]
  if (!type) throw new Error('Reference type unknown. Provide {url, type} with image, video or audio.')
  return type
}

export function videoParams(spec, params) {
  const duration = params.duration ?? spec.defaultDuration ?? 5
  const raw = params.resolution || spec.defaultResolution || '720p'
  const resolution = spec.resolutions?.find(r => r.toLowerCase() === raw.toLowerCase()) || raw
  const aspect_ratio = params.aspect_ratio || spec.defaultAspectRatio || '16:9'
  const refs = params.reference_files || []
  const types = refs.map(referenceType)
  const frames = params.first_frame || params.last_frame
  if (duration < spec.minDuration || duration > spec.maxDuration) {
    throw new Error(spec.id + ' requires ' + spec.minDuration + '–' + spec.maxDuration + ' seconds')
  }
  if (spec.resolutions && !spec.resolutions.includes(resolution)) throw new Error('Supported resolutions: ' + spec.resolutions.join(', '))
  if (spec.aspectRatios && !spec.aspectRatios.includes(aspect_ratio)) throw new Error('Supported ratios: ' + spec.aspectRatios.join(', '))
  if (spec.id === 'minimax-h3' && resolution === '2k' && (duration < 4 || aspect_ratio === 'adaptive')) throw new Error('MiniMax H3 2K requires >=4s and a fixed ratio')
  if (aspect_ratio === 'adaptive' && !frames && !types.some(t => t !== 'audio')) throw new Error('Adaptive ratio requires a visual reference')
  checkVideoReferences(spec, params, types)
  return { ...params, duration, resolution, aspect_ratio, has_reference_video: types.includes('video') }
}

export function buildVideoSubmission(spec, params, { uploadedRefs = [], baseUrl = getBaseUrl() } = {}) {
  const prompt = String(params.prompt || '').trim()
  if (!prompt && !(spec.promptOptionalWithMedia && uploadedRefs.length)) throw new Error('prompt cannot be empty')

  if (spec.protocol === 'video_volcengine') {
    const duration = Number(params.duration ?? spec.defaultDuration ?? 5)
    if (spec.minDuration && duration < spec.minDuration) throw new Error(`${spec.id} min duration is ${spec.minDuration}s`)
    if (spec.maxDuration && duration > spec.maxDuration) throw new Error(`${spec.id} max duration is ${spec.maxDuration}s`)
    const resolution = String(params.resolution || spec.defaultResolution || '720p').toLowerCase()
    if (Array.isArray(spec.resolutions) && !spec.resolutions.map((r) => r.toLowerCase()).includes(resolution)) {
      throw new Error(`${spec.id} does not support resolution ${resolution}. Allowed: ${spec.resolutions.join(', ')}`)
    }
    const content = [{ type: 'text', text: prompt }]
    for (const item of uploadedRefs) {
      if (item.role === 'first_frame' || item.role === 'last_frame') {
        if (spec.supportsFirstLastFrame === false) {
          throw new Error(`${spec.id} does not support strict ${item.role}; use reference_files instead`)
        }
        content.push({ type: 'image_url', image_url: { url: item.url }, role: item.role })
      } else if (item.type === 'video') {
        content.push({ type: 'video_url', video_url: { url: item.url }, role: 'reference_video' })
      } else if (item.type === 'audio') {
        content.push({ type: 'audio_url', audio_url: { url: item.url }, role: 'reference_audio' })
      } else {
        content.push({ type: 'image_url', image_url: { url: item.url }, role: 'reference_image' })
      }
    }
    const body = {
      model: spec.id,
      content,
      resolution,
      ratio: String(params.aspect_ratio || spec.defaultAspectRatio || '16:9'),
      watermark: false,
      duration,
    }
    if (typeof params.generate_audio === 'boolean') body.generate_audio = params.generate_audio
    return { url: `${baseUrl}/api/v3/contents/generations/tasks`, taskPrefix: 'vid_volc', body }
  }

  if (spec.protocol === 'video_v1_omni') {
    const aspect = String(params.aspect_ratio || spec.defaultAspectRatio || '16:9')
    const size = aspect === '9:16' ? '720x1280' : '1280x720'
    const body = { model: spec.id, prompt, size }
    const images = uploadedRefs.filter((r) => r.type === 'image').map((r) => r.url)
    const videos = uploadedRefs.filter((r) => r.type === 'video').map((r) => r.url)
    if (images.length > 0) body.images = images
    if (videos.length > 0) body.videos = videos
    return { url: `${baseUrl}/v1/videos`, taskPrefix: 'vid', body }
  }

  const duration = Number(params.duration ?? spec.defaultDuration ?? 5)
  if (spec.minDuration && duration < spec.minDuration) throw new Error(`${spec.id} min duration is ${spec.minDuration}s`)
  if (spec.maxDuration && duration > spec.maxDuration) throw new Error(`${spec.id} max duration is ${spec.maxDuration}s`)

  const body = {
    model: spec.id,
    ...(prompt ? { prompt } : {}),
    duration,
    aspect_ratio: String(params.aspect_ratio || spec.defaultAspectRatio || '16:9'),
  }
  const resolution = params.resolution || spec.defaultResolution
  if (resolution && spec.id !== 'muse-video-2.0') body.resolution = String(resolution)

  if (uploadedRefs.length > 0) {
    const allowRoles = spec.supportsRefRoles !== false
    body.ref = uploadedRefs.map((item) => {
      const entry = { type: item.type, url: item.url }
      if (allowRoles && item.role) {
        if (item.role === 'last_frame' && spec.supportsFirstFrameOnly) {
          throw new Error(`${spec.id} only supports first_frame, not last_frame`)
        }
        entry.role = item.role
      } else if (spec.id === 'kling-4.5-preview' && item.type === 'image') {
        entry.role = 'reference_image'
      }
      return entry
    })
  }
  if (spec.id.startsWith('wan3.0-') || spec.id === 'minimax-h3') {
    body.ratio = body.aspect_ratio
    delete body.aspect_ratio
    body.resolution = resolution.toUpperCase()
    if (spec.id.startsWith('wan3.0-') && body.ref) {
      body.media = body.ref.map(r => ({ type: r.role || 'reference_' + r.type, url: r.url }))
      delete body.ref
    }
  }
  if (spec.id === 'minimax-h3-max-turbo' && uploadedRefs.some(r => r.role)) delete body.aspect_ratio
  if (spec.id === 'pixverse-v7' && typeof params.generate_audio === 'boolean') body.generate_audio = params.generate_audio
  if ((spec.id === 'happywan' || spec.id === 'happywan-prime') && typeof params.generate_audio === 'boolean') body.audio = params.generate_audio
  if (spec.id === 'muse-video-2.0') {
    if (typeof params.mute_voice === 'boolean') body.mute_voice = params.mute_voice
    if (params.camera_motion) body.camera_motion = String(params.camera_motion)
    if (params.style_preset) body.style_preset = String(params.style_preset)
  }
  return { url: `${baseUrl}/v1/videos`, taskPrefix: 'vid', body }
}

function requestSignal(signal, timeoutMs) {
  const timeout = AbortSignal.timeout(timeoutMs)
  return signal ? AbortSignal.any([signal, timeout]) : timeout
}

export async function submitAndPollImage(spec, params, {
  apiKey,
  baseUrl = getBaseUrl(),
  fetchImpl = fetch,
  allowLocalFiles = false,
  pollTimeoutMs = 90_000,
  pollIntervalMs = 2500,
  syncTimeoutMs = getSyncImageTimeoutMs(),
  signal,
}) {
  if (spec.id === 'mj_upscale') validateImageOptions(spec, params)
  const sourcePaths = Array.isArray(params.source_paths) ? params.source_paths : []
  const sourceUrls = Array.isArray(params.source_urls) ? params.source_urls : []
  if (sourcePaths.length > 0 && !allowLocalFiles) {
    throw new Error('Remote MCP server cannot read local file paths directly. First call prepare_upload to get a free presigned PUT upload URL, upload your file, and pass the resulting HTTPS url in source_urls (or use local npx -y @brioi-ai/mcp@latest stdio mode).')
  }

  const sizeUpper = String(params.size || spec.defaultSize || '1K').toUpperCase()
  const mustInlineForGemini = spec.protocol === 'gemini_sync' &&
    Array.isArray(spec.requiresInlineRefForSizes) &&
    spec.requiresInlineRefForSizes.map((s) => s.toUpperCase()).includes(sizeUpper)

  const refUrls = sourceUrls.map(ref => spec.protocol === 'gemini_sync' ? ref : ref.url || ref)
  const inlineRefs = []

  if (spec.protocol === 'gemini_sync') {
    for (const p of sourcePaths) {
      const local = await readLocalMediaFile(p, { allowedCategories: ['image'] })
      if (mustInlineForGemini) {
        inlineRefs.push({ mimeType: local.mimeType, base64: local.bytes.toString('base64') })
      } else {
        // Upload local references via free /v1/media/upload (HK direct upload) for 1K/2K/4K instead of pushing multi-MB base64 POST bodies through ALB.
        try {
          const uploaded = await uploadBufferToBrioiMedia(local.bytes, {
            mimeType: local.mimeType,
            filename: local.filename,
            apiKey,
            baseUrl,
            fetchImpl,
            signal,
          })
          refUrls.push({ url: uploaded.url, mimeType: uploaded.mimeType || local.mimeType })
        } catch (err) {
          if (signal?.aborted) throw err
          // Graceful fallback to inlineData if /v1/media/upload is temporarily unavailable.
          inlineRefs.push({ mimeType: local.mimeType, base64: local.bytes.toString('base64') })
        }
      }
    }
    if (mustInlineForGemini && refUrls.length > 0) {
      const converted = refUrls.splice(0, refUrls.length)
      for (const u of converted) {
        const dl = await downloadMediaUrl(u.url || u, { apiKey, baseUrl, fetchImpl, enforcePublicHttps: !allowLocalFiles, signal })
        const mime = detectMimeFromBuffer(dl.bytes) || dl.contentType.split(';')[0].trim() || 'image/png'
        inlineRefs.push({ mimeType: mime, base64: dl.bytes.toString('base64') })
      }
    }
  } else {
    for (const p of sourcePaths) {
      const uploaded = await uploadLocalMediaFile(p, { apiKey, baseUrl, fetchImpl, allowedCategories: ['image'], signal })
      refUrls.push(uploaded.url)
    }
  }

  const sub = spec.id === 'mj_upscale'
    ? buildUpscale(await queryMediaTask(params.parent_task_id, {
        apiKey, baseUrl, fetchImpl, signal, fallbackKind: 'midjourney',
      }), params.button, baseUrl)
    : buildImageSubmission(spec, params, { refUrls, inlineRefs, baseUrl })
  signal?.throwIfAborted()
  const reqHeaders = getGatewayHeaders(apiKey, {
    'Content-Type': 'application/json',
    // Preserve exact Content-Length & avoid proxy gzip buffering on incompressible 8-18 MB base64 JSON responses.
    ...(sub.mode === 'gemini_sync' ? { 'Accept-Encoding': 'identity' } : {}),
  })
  const res = await fetchImpl(sub.url, {
    method: 'POST',
    headers: reqHeaders,
    body: JSON.stringify(sub.body),
    signal: requestSignal(signal, sub.mode === 'gemini_sync' ? syncTimeoutMs : 35_000),
  })
  const json = await parseJsonResponse(res, `Submit image generation (${spec.id})`)

  // Return the receipt immediately. Poll via get_task even for a single grid.
  if (sub.taskPrefix === 'mj') return mjSubmission(json, sanitizeErrorText)
  if (sub.mode === 'gemini_sync') {
    const items = extractGeminiImages(json)
    if (items.length === 0) {
      const textHint = json?.candidates?.[0]?.content?.parts?.find((p) => typeof p?.text === 'string')?.text || ''
      throw new Error(`Model did not return an image${textHint ? `: ${sanitizeErrorText(textHint)}` : ''}`)
    }
    return { status: 'completed', taskId: null, items }
  }

  const rawTaskId = json?.task_id || json?.id || json?.data?.task_id
  if (!rawTaskId) {
    throw new Error(`Async image response missing task_id: ${sanitizeErrorText(JSON.stringify(json))}`)
  }
  const fullTaskId = encodeTaskId(sub.taskPrefix, rawTaskId)

  const deadline = Date.now() + pollTimeoutMs
  while (Date.now() < deadline) {
    if (signal?.aborted) return { status: 'pending', taskId: fullTaskId, items: [] }
    try {
      await sleep(Math.min(pollIntervalMs, deadline - Date.now()), undefined, { signal })
    } catch { break }
    if (signal?.aborted) break
    // Never lose an accepted ID just because its status endpoint is slow.
    try {
      const polled = await queryMediaTask(fullTaskId, { apiKey, baseUrl, fetchImpl, signal: requestSignal(signal, 3000) })
      if (polled.status !== 'pending') return polled
    } catch { break }
  }
  return { status: 'pending', taskId: fullTaskId, items: [] }
}

export async function submitVideoTask(spec, params, {
  apiKey,
  baseUrl = getBaseUrl(),
  fetchImpl = fetch,
  allowLocalFiles = false,
  submitTimeoutMs = getAsyncSubmitTimeoutMs(),
  signal,
}) {
  const uploadedRefs = []
  async function addRef(input, role = '') {
    const raw = String(input?.url || input || '').trim()
    if (!raw) return
    const type = role ? 'image' : referenceType(input)
    if (/^https?:\/\//i.test(raw)) {
      uploadedRefs.push({ type, url: raw, ...(role ? { role } : {}) })
      return
    }
    if (!allowLocalFiles) {
      throw new Error(`Remote MCP server cannot read local path "${raw}". Call prepare_upload first to upload the file and pass its HTTPS publicUrl.`)
    }
    // Keep local file contents consistent with the type used for validation and pricing.
    const uploaded = await uploadLocalMediaFile(raw, { apiKey, baseUrl, fetchImpl, signal, allowedCategories: [type] })
    uploadedRefs.push({ type: uploaded.category, url: uploaded.url, ...(role ? { role } : {}) })
  }

  if (params.first_frame) await addRef(params.first_frame, 'first_frame')
  if (params.last_frame) await addRef(params.last_frame, 'last_frame')
  for (const item of Array.isArray(params.reference_files) ? params.reference_files : []) {
    await addRef(item)
  }

  const sub = buildVideoSubmission(spec, params, { uploadedRefs, baseUrl })
  signal?.throwIfAborted()
  const res = await fetchImpl(sub.url, {
    method: 'POST',
    headers: getGatewayHeaders(apiKey, { 'Content-Type': 'application/json' }),
    body: JSON.stringify(sub.body),
    signal: requestSignal(signal, submitTimeoutMs),
  })
  const json = await parseJsonResponse(res, `Submit video task (${spec.id})`)
  const rawTaskId = json?.id || json?.task_id || json?.data?.id
  if (!rawTaskId) {
    throw new Error(`Video endpoint did not return task_id: ${sanitizeErrorText(JSON.stringify(json))}`)
  }
  return {
    taskId: encodeTaskId(sub.taskPrefix || 'vid', rawTaskId),
    rawStatus: json?.status || 'queued',
    model: spec.id,
  }
}

export async function finalizeVideoTask(taskIdInput, {
  apiKey,
  baseUrl = getBaseUrl(),
  fetchImpl = fetch,
  signal,
}) {
  const { rawId } = parseTaskId(taskIdInput, 'video')
  const res = await fetchImpl(`${baseUrl}/v1/videos/${encodeURIComponent(rawId)}/finalize`, {
    method: 'POST',
    headers: getGatewayHeaders(apiKey, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({ resolution: '1080p' }),
    signal: requestSignal(signal, 30_000),
  })
  const json = await parseJsonResponse(res, 'Finalize 480p draft to 1080p')
  const newRawId = json?.id || json?.task_id
  if (!newRawId) {
    throw new Error(`finalize did not return a new task_id: ${sanitizeErrorText(JSON.stringify(json))}`)
  }
  return { taskId: encodeTaskId('vid', newRawId), rawStatus: json?.status || 'queued' }
}

export async function submitAudioGeneration(params, {
  apiKey,
  baseUrl = getBaseUrl(),
  fetchImpl = fetch,
  allowLocalFiles = false,
  submitTimeoutMs = getAsyncSubmitTimeoutMs(),
  signal,
}) {
  const model = String(params.model || 'seed-audio-1.5').trim()
  const prompt = String(params.prompt || '').trim()
  if (!prompt && !params.video_url) throw new Error('prompt cannot be empty')

  if (model.includes('tts') || model.startsWith('gemini-')) {
    const voiceName = String(params.voice || 'Kore').trim()
    const part = { text: prompt }
    if (params.style) part.speech_metadata = { style: String(params.style) }
    const body = {
      contents: [{ role: 'user', parts: [part] }],
      generationConfig: {
        responseModalities: ['AUDIO'],
        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName } } },
      },
    }
    const res = await fetchImpl(`${baseUrl}/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
      method: 'POST',
      headers: getGatewayHeaders(apiKey, { 'Content-Type': 'application/json' }),
      body: JSON.stringify(body),
      signal: requestSignal(signal, 60_000),
    })
    const json = await parseJsonResponse(res, `Synthesize speech (${model})`)
    const parts = json?.candidates?.[0]?.content?.parts || []
    const items = []
    for (const p of parts) {
      const inline = p?.inlineData || p?.inline_data
      if (inline?.data) {
        items.push({ kind: 'inline_audio', mimeType: inline.mimeType || inline.mime_type || 'audio/wav', data: inline.data })
      }
      const fd = p?.fileData || p?.file_data
      const uri = fd?.fileUri || fd?.file_uri
      if (uri) items.push({ kind: 'audio_url', url: uri, mimeType: fd.mimeType || 'audio/wav' })
    }
    if (items.length === 0) throw new Error('Gemini TTS did not return audio data')
    return { mode: 'sync', status: 'completed', model, taskId: null, items }
  }

  // Seed Audio 1.5 async endpoint
  const resolveRefUrl = async (raw) => {
    if (!raw) return ''
    if (/^https?:\/\//i.test(raw)) return raw
    if (!allowLocalFiles) throw new Error(`Remote MCP server cannot read local path "${raw}". Use prepare_upload first.`)
    const up = await uploadLocalMediaFile(raw, { apiKey, baseUrl, fetchImpl, signal })
    return up.url
  }

  const body = { model: 'seed-audio-1.5', output_format: String(params.output_format || 'mp3') }
  if (prompt) body.prompt = prompt
  if (params.mode) body.mode = String(params.mode)
  if (params.mode === 'dubbing_video') body.dubbing_config = params.dubbing_config
  if (params.duration) body.duration = Number(params.duration)
  if (Array.isArray(params.audio_urls) && params.audio_urls.length > 0) {
    body.audio_urls = await Promise.all(params.audio_urls.map(resolveRefUrl))
  }
  if (params.image_url) body.image_url = await resolveRefUrl(params.image_url)
  if (params.mode === 'dubbing_video') {
    body.content = [{ type: 'video_url', role: 'dubbing_video', video_url: { url: await resolveRefUrl(params.video_url) } }]
    delete body.prompt
  } else if (params.video_url) body.video_url = await resolveRefUrl(params.video_url)
  signal?.throwIfAborted()

  const res = await fetchImpl(`${baseUrl}/v1/audios/generations`, {
    method: 'POST',
    headers: getGatewayHeaders(apiKey, { 'Content-Type': 'application/json' }),
    body: JSON.stringify(body),
    signal: requestSignal(signal, submitTimeoutMs),
  })
  const json = await parseJsonResponse(res, 'Submit Seed Audio 1.5 task')
  const rawTaskId = json?.id || json?.task_id || json?.data?.id
  if (!rawTaskId) {
    throw new Error(`Audio endpoint did not return task_id: ${sanitizeErrorText(JSON.stringify(json))}`)
  }
  return {
    mode: 'async',
    status: 'pending',
    model: 'seed-audio-1.5',
    taskId: encodeTaskId('aud', rawTaskId),
    rawStatus: json?.status || 'queued',
    items: [],
  }
}

export async function sendChatMessage(params, {
  apiKey,
  baseUrl = getBaseUrl(),
  fetchImpl = fetch,
  signal,
}) {
  const model = String(params.model || '').trim()
  if (!model) throw new Error('model is required')
  const messages = Array.isArray(params.messages) && params.messages.length > 0
    ? params.messages
    : [
        ...(params.system ? [{ role: 'system', content: String(params.system) }] : []),
        { role: 'user', content: String(params.prompt || '').trim() },
      ]
  if (!messages.some((m) => m.content)) throw new Error('prompt or messages cannot be empty')

  const body = {
    model,
    messages,
    stream: false,
    max_tokens: Math.min(4096, Math.max(16, Number(params.max_tokens ?? 1024))),
  }
  if (params.temperature !== undefined) body.temperature = Number(params.temperature)

  const startedAt = Date.now()
  const res = await fetchImpl(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: getGatewayHeaders(apiKey, { 'Content-Type': 'application/json' }),
    body: JSON.stringify(body),
    signal: requestSignal(signal, 90_000),
  })
  const json = await parseJsonResponse(res, `Test chat (${model})`)
  const latencyMs = Date.now() - startedAt
  const choice = json?.choices?.[0] || {}
  const msg = choice?.message || {}
  return {
    model: json?.model || model,
    content: typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content ?? ''),
    reasoning: typeof msg.reasoning_content === 'string' ? msg.reasoning_content : null,
    finishReason: choice?.finish_reason || null,
    usage: json?.usage || null,
    latencyMs,
  }
}

export async function queryMediaTask(taskIdInput, {
  apiKey,
  baseUrl = getBaseUrl(),
  fetchImpl = fetch,
  fallbackKind = '',
  signal,
}) {
  const { prefix, rawId } = parseTaskId(taskIdInput, fallbackKind)
  const fullTaskId = `${prefix}:${rawId}`

  if (prefix === 'mj') {
    const res = await fetchImpl(baseUrl + '/mj/task/' + mjId(rawId) + '/fetch', {
      method: 'GET', headers: getGatewayHeaders(apiKey), signal: requestSignal(signal, 30_000),
    })
    return mjResult(rawId, await parseJsonResponse(res, 'Query Midjourney task'), sanitizeErrorText)
  }

  if (prefix === 'aud') {
    const res = await fetchImpl(`${baseUrl}/v1/audios/generations/${encodeURIComponent(rawId)}`, {
      method: 'GET',
      headers: getGatewayHeaders(apiKey),
      signal: requestSignal(signal, 30_000),
    })
    const json = await parseJsonResponse(res, `Query audio task (${fullTaskId})`)
    const statusLower = String(json?.status || '').toLowerCase()
    if (statusLower === 'succeeded' || statusLower === 'completed' || statusLower === 'success') {
      const audios = Array.isArray(json?.result?.audios) ? json.result.audios : Array.isArray(json?.audios) ? json.audios : []
      const items = audios.map((a) => ({ kind: 'audio_url', url: typeof a === 'string' ? a : a?.url, duration: a?.duration ?? null })).filter((i) => i.url)
      if (!items.length) return { status: 'delivery_failed', kind: 'audio', rawStatus: json.status, taskId: fullTaskId, error: 'No audio URL returned', items: [] }
      return { status: 'completed', kind: 'audio', taskId: fullTaskId, rawStatus: json?.status, cost: json?.cost ?? null, items }
    }
    if (statusLower === 'failed' || statusLower === 'failure' || statusLower === 'error' || statusLower === 'cancelled') {
      const reason = json?.error?.message || json?.fail_reason || json?.message || 'Audio task failed'
      return { status: 'failed', kind: 'audio', taskId: fullTaskId, rawStatus: json?.status, error: sanitizeErrorText(reason), items: [] }
    }
    return { status: 'pending', kind: 'audio', taskId: fullTaskId, rawStatus: json?.status || 'running', progress: json?.progress ?? null, items: [] }
  }

  if (prefix === 'vid_volc') {
    const res = await fetchImpl(`${baseUrl}/api/v3/contents/generations/tasks/${encodeURIComponent(rawId)}`, {
      method: 'GET',
      headers: getGatewayHeaders(apiKey),
      signal: requestSignal(signal, 30_000),
    })
    const json = await parseJsonResponse(res, `Query Seedance task (${fullTaskId})`)
    const statusLower = String(json?.status || '').toLowerCase()
    if (statusLower === 'succeeded' || statusLower === 'completed' || statusLower === 'success') {
      const videoUrl = json?.content?.video_url || json?.metadata?.url || json?.result_url || ''
      if (!videoUrl) {
        return { status: 'delivery_failed', kind: 'video', taskId: fullTaskId, rawStatus: json?.status, error: 'Task succeeded but video_url missing', items: [] }
      }
      return { status: 'completed', kind: 'video', taskId: fullTaskId, rawStatus: json?.status, cost: json?.cost ?? null, draft: null, items: [{ kind: 'video_url', url: videoUrl }] }
    }
    if (statusLower === 'failed' || statusLower === 'cancelled' || statusLower === 'expired' || statusLower === 'error') {
      const reason = json?.error?.message || json?.message || `Video task status: ${json?.status || statusLower}`
      return { status: 'failed', kind: 'video', taskId: fullTaskId, rawStatus: json?.status, error: sanitizeErrorText(reason), items: [] }
    }
    return { status: 'pending', kind: 'video', taskId: fullTaskId, rawStatus: json?.status || 'running', progress: json?.progress ?? null, items: [] }
  }

  if (prefix === 'vid') {
    const res = await fetchImpl(`${baseUrl}/v1/videos/${encodeURIComponent(rawId)}`, {
      method: 'GET',
      headers: getGatewayHeaders(apiKey),
      signal: requestSignal(signal, 30_000),
    })
    const json = await parseJsonResponse(res, `Query video task (${fullTaskId})`)
    const statusLower = String(json?.status || '').toLowerCase()
    if (statusLower === 'completed' || statusLower === 'succeeded' || statusLower === 'success') {
      const videoUrl = json?.metadata?.url || json?.result_url || json?.url || `https://vip.brioi.com/v1/videos/${encodeURIComponent(rawId)}/content`
      return { status: 'completed', kind: 'video', taskId: fullTaskId, rawStatus: json?.status, cost: json?.cost ?? null, draft: json?.metadata?.draft || null, model: json.model, duration: Number(json.duration ?? json.seconds ?? json.metadata?.duration ?? json.metadata?.draft?.duration), items: [{ kind: 'video_url', url: videoUrl }] }
    }
    if (statusLower === 'failed' || statusLower === 'failure' || statusLower === 'error' || statusLower === 'cancelled' || statusLower === 'expired') {
      const reason = json?.error?.message || json?.fail_reason || json?.message || 'Video task failed'
      return { status: 'failed', kind: 'video', taskId: fullTaskId, rawStatus: json?.status, error: sanitizeErrorText(reason), items: [] }
    }
    return { status: 'pending', kind: 'video', taskId: fullTaskId, rawStatus: json?.status || 'in_progress', progress: json?.progress ?? null, items: [] }
  }

  const route = prefix === 'img_edit' ? 'edits' : 'generations'
  const res = await fetchImpl(`${baseUrl}/v1/images/async/${route}/${encodeURIComponent(rawId)}`, {
    method: 'GET',
    headers: getGatewayHeaders(apiKey),
    signal: requestSignal(signal, 30_000),
  })
  const json = await parseJsonResponse(res, `Query image task (${fullTaskId})`)
  const statusUpper = String(json?.status || '').toUpperCase()
  if (statusUpper === 'SUCCESS' || statusUpper === 'SUCCEEDED' || statusUpper === 'COMPLETED') {
    const rawImages = Array.isArray(json?.images) ? json.images : Array.isArray(json?.data) ? json.data : []
    const items = []
    for (const img of rawImages) {
      if (typeof img === 'string' && img.trim()) items.push({ kind: 'url', url: img.trim(), mimeType: '' })
      else if (img && typeof img.url === 'string' && img.url.trim()) items.push({ kind: 'url', url: img.url.trim(), mimeType: '' })
      else if (img && typeof img.b64_json === 'string' && img.b64_json.trim()) items.push({ kind: 'inline', data: img.b64_json.trim(), mimeType: 'image/png' })
    }
    if (items.length === 0) {
      return { status: 'delivery_failed', kind: 'image', taskId: fullTaskId, rawStatus: json.status, error: 'Task succeeded but no image URL returned', items: [] }
    }
    return { status: 'completed', kind: 'image', taskId: fullTaskId, items }
  }
  if (statusUpper === 'FAILURE' || statusUpper === 'FAILED' || statusUpper === 'ERROR') {
    const reason = json?.fail_reason || json?.error?.message || json?.message || 'Image task failed'
    return { status: 'failed', kind: 'image', taskId: fullTaskId, error: sanitizeErrorText(reason), items: [] }
  }
  return { status: 'pending', kind: 'image', taskId: fullTaskId, rawStatus: json?.status || 'IN_PROGRESS', items: [] }
}
