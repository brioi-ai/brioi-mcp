import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { isIP } from 'node:net'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { BalanceCache } from './balance-cache.mjs'
import {
  fetchTokenUsage,
  getBaseUrl,
  parseHostAllowlist,
  prepareMediaUpload,
  sanitizeErrorText,
  verifyUploadedObject,
} from './brioi-client.mjs'
import { OAuthStore } from './oauth.mjs'
import { createBrioiMcpServer, SERVER_VERSION } from './server.mjs'
import { SyncJobManager } from './sync-jobs.mjs'
import { McpTelemetry } from './telemetry.mjs'
import { UPLOAD_PAGE_HTML } from './upload-page.mjs'
import { UploadSessionStore } from './upload-sessions.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const PUBLIC_DIR = join(__dirname, '..', 'public')

const MAX_BODY_BYTES = 1_048_576 // 1 MiB

function readScriptAsset(name) {
  try {
    return readFileSync(join(PUBLIC_DIR, name), 'utf8')
  } catch {
    return null
  }
}

function sendJson(res, status, body, extraHeaders = {}) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  })
  res.end(payload)
}

async function readBody(req) {
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    total += chunk.length
    if (total > MAX_BODY_BYTES) {
      throw Object.assign(new Error('Request body too large'), { status: 413 })
    }
    chunks.push(chunk)
  }
  const raw = Buffer.concat(chunks).toString('utf8')
  const ct = String(req.headers['content-type'] || '').toLowerCase()
  if (ct.includes('application/x-www-form-urlencoded')) {
    return Object.fromEntries(new URLSearchParams(raw).entries())
  }
  if (!raw.trim()) return {}
  try {
    return JSON.parse(raw)
  } catch {
    throw Object.assign(new Error('Invalid JSON body'), { status: 400 })
  }
}

function getCorsHeaders(req, { restrictToConsentOrigin = false, consentOrigin = 'https://vip.brioi.com' } = {}) {
  const origin = String(req.headers.origin || '')
  if (restrictToConsentOrigin) {
    if (origin === consentOrigin) {
      return {
        'Access-Control-Allow-Origin': consentOrigin,
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
        Vary: 'Origin',
      }
    }
    return { Vary: 'Origin' }
  }
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version',
    'Access-Control-Expose-Headers': 'Mcp-Session-Id, WWW-Authenticate',
  }
}

function parseBearer(req) {
  const auth = String(req.headers.authorization || '').trim()
  const match = /^Bearer\s+(.+)$/i.exec(auth)
  return match ? match[1].trim() : ''
}

function parseBasicClientId(req) {
  const auth = String(req.headers.authorization || '').trim()
  const match = /^Basic\s+(.+)$/i.exec(auth)
  if (!match) return ''
  try {
    const decoded = Buffer.from(match[1].trim(), 'base64').toString('utf8')
    const idx = decoded.indexOf(':')
    const raw = idx === -1 ? decoded : decoded.slice(0, idx)
    return decodeURIComponent(raw)
  } catch {
    return ''
  }
}

function parseCookie(req, name) {
  const raw = String(req.headers.cookie || '')
  if (!raw) return ''
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=')
    if (idx === -1) continue
    const k = part.slice(0, idx).trim()
    if (k === name) return decodeURIComponent(part.slice(idx + 1).trim())
  }
  return ''
}

function formatUploadCookie(value, maxAgeSec, isSecure) {
  const parts = [
    `brioi_up=${encodeURIComponent(value)}`,
    'HttpOnly',
    'SameSite=Strict',
    'Path=/upload-api',
    `Max-Age=${Math.max(0, Math.floor(maxAgeSec))}`,
  ]
  if (isSecure) parts.push('Secure')
  return parts.join('; ')
}

function stripIpv4Mapped(raw) {
  const s = String(raw || '').trim()
  return s.toLowerCase().startsWith('::ffff:') ? s.slice(7) : s
}

function isLoopbackIp(ip) {
  const s = stripIpv4Mapped(ip).toLowerCase()
  return s === '::1' || s === '127.0.0.1' || s.startsWith('127.')
}

export function extractTrustedClientIp(req) {
  const peer = stripIpv4Mapped(req?.socket?.remoteAddress || '')
  if (isLoopbackIp(peer)) {
    const rawHeader = req?.headers?.['x-real-ip']
    const candidate = stripIpv4Mapped(Array.isArray(rawHeader) ? rawHeader[0] : String(rawHeader || '').split(',')[0])
    if (candidate && isIP(candidate) !== 0 && !isLoopbackIp(candidate) && candidate !== '0.0.0.0' && candidate !== '::') {
      return candidate
    }
    return ''
  }
  if (peer && isIP(peer) !== 0 && !isLoopbackIp(peer) && peer !== '0.0.0.0' && peer !== '::') {
    return peer
  }
  return ''
}

export function createBrioiHttpApp({
  publicOrigin = process.env.MCP_PUBLIC_ORIGIN || 'https://mcp.brioi.com',
  consentUrl = process.env.MCP_CONSENT_URL || 'https://vip.brioi.com/oauth/mcp',
  skillConsentUrl = process.env.SKILL_CONSENT_URL || 'https://vip.brioi.com/oauth/skill',
  consentOrigin = new URL(process.env.MCP_CONSENT_URL || 'https://vip.brioi.com/oauth/mcp').origin,
  dbPath = process.env.MCP_DB_PATH || ':memory:',
  oauthSecret = process.env.MCP_OAUTH_SECRET || 'dev-local-secret-change-in-prod-32bytes',
  baseUrl = getBaseUrl(),
  fetchImpl = fetch,
  lookupImpl,
  verifyKeyOnline = true,
  syncWaitMs,
  syncTimeoutMs,
  submitTimeoutMs,
  balanceCacheOptions,
  uploadPageEnabled = String(process.env.MCP_UPLOAD_PAGE || 'on').trim().toLowerCase() !== 'off',
  chatFileImportEnabled = String(process.env.MCP_CHAT_FILE_IMPORT || 'on').trim().toLowerCase() !== 'off',
  chatFileHostAllowlist = parseHostAllowlist(process.env.CHAT_FILE_HOST_ALLOWLIST),
  uploadConnectOrigins = [],
  uploadSessionOptions = {},
} = {}) {
  const cleanOrigin = publicOrigin.replace(/\/+$/, '')
  const store = new OAuthStore({ dbPath, secret: oauthSecret })
  const telemetry = new McpTelemetry(store.db)
  const balanceCache = new BalanceCache(balanceCacheOptions)
  const syncJobs = new SyncJobManager(store.db, {
    onEvent: (ev) => telemetry.record({ ...ev, endpoint: '/mcp' }),
  })
  const uploadSessions = new UploadSessionStore(store.db, {
    secret: oauthSecret,
    oauthStore: store,
    ...uploadSessionOptions,
  })
  const rawClose = store.close.bind(store)
  store.close = () => {
    telemetry.close()
    syncJobs.close()
    uploadSessions.close()
    balanceCache.clear()
    rawClose()
  }
  const cleanupTimer = setInterval(() => {
    try {
      store.cleanupExpired()
      syncJobs.cleanupExpired()
      uploadSessions.cleanupExpired()
      telemetry.cleanupExpired()
      balanceCache.cleanupExpired()
    } catch {}
  }, 15 * 60 * 1000)
  cleanupTimer.unref()

  const protectedResourceMeta = {
    resource: `${cleanOrigin}/mcp`,
    authorization_servers: [cleanOrigin],
    scopes_supported: ['mcp'],
    bearer_methods_supported: ['header'],
    resource_name: 'Brioi MCP',
    resource_documentation: 'https://brioi.com/mcp/',
  }

  const authServerMeta = {
    issuer: cleanOrigin,
    authorization_endpoint: `${cleanOrigin}/oauth/authorize`,
    token_endpoint: `${cleanOrigin}/oauth/token`,
    registration_endpoint: `${cleanOrigin}/oauth/register`,
    revocation_endpoint: `${cleanOrigin}/oauth/revoke`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    token_endpoint_auth_methods_supported: ['none'],
    code_challenge_methods_supported: ['S256'],
    scopes_supported: ['mcp'],
    service_documentation: 'https://brioi.com/mcp/',
  }

  const installSh = readScriptAsset('install.sh')
  const installPs1 = readScriptAsset('install.ps1')

  // Each POST owns a separate SDK transport. Route cancellation across requests
  // only within this worker and credential, without retaining bearer strings.
  const inFlight = new Map()
  let server = null

  function getEffectiveOrigin() {
    if (cleanOrigin.endsWith(':0') && server) {
      const addr = server.address()
      if (addr && typeof addr === 'object' && addr.port) {
        return cleanOrigin.replace(/:0$/, `:${addr.port}`)
      }
    }
    return cleanOrigin
  }

  function isSameUploadOrigin(req) {
    const origin = String(req.headers.origin || '').trim()
    return Boolean(origin) && origin === getEffectiveOrigin()
  }

  const uploadCspConnect = [
    "'self'",
    'https://up.brioi.com',
    'https://*.aliyuncs.com',
    ...uploadConnectOrigins.map((o) => String(o || '').trim()).filter(Boolean),
  ].join(' ')

  async function handleMcp(req, res, { mode, apiKey, auth = null }) {
    const cors = getCorsHeaders(req)
    for (const [k, v] of Object.entries(cors)) res.setHeader(k, v)

    if (req.method === 'GET' || req.method === 'DELETE') {
      // Stateless Streamable HTTP server returns 405 for standalone SSE stream or session delete per MCP spec.
      return sendJson(res, 405, {
        jsonrpc: '2.0',
        error: { code: -32000, message: 'Method not allowed on stateless MCP endpoint; use POST.' },
        id: null,
      }, { Allow: 'POST, OPTIONS', ...cors })
    }

    let parsedBody
    try {
      parsedBody = await readBody(req)
    } catch (err) {
      return sendJson(res, err.status || 400, {
        jsonrpc: '2.0',
        error: { code: -32700, message: err.message },
        id: null,
      }, cors)
    }

    let controller
    if (mode === 'remote' && parsedBody?.jsonrpc === '2.0') {
      const cancel = parsedBody.method === 'notifications/cancelled'
      const id = cancel ? parsedBody.params?.requestId : parsedBody.id
      if ((cancel || parsedBody.method === 'tools/call') && ['number', 'string'].includes(typeof id)) {
        const scope = createHash('sha256').update(parseBearer(req)).digest('hex')
        const key = JSON.stringify([scope, req.headers['mcp-session-id'] || '', id])
        if (cancel) {
          inFlight.get(key)?.abort()
          res.writeHead(202)
          return res.end()
        }
        if (inFlight.has(key)) {
          return sendJson(res, 409, { jsonrpc: '2.0', id, error: { code: -32600, message: 'Request ID already in use.' } }, cors)
        }
        controller = new AbortController()
        inFlight.set(key, controller)
        res.once('close', () => {
          inFlight.delete(key)
          if (!res.writableEnded) controller.abort()
        })
      }
    }

    const endpointPath = mode === 'public' ? '/public' : '/mcp'
    const isToolCall = parsedBody?.jsonrpc === '2.0' && parsedBody?.method === 'tools/call'
    const toolName = isToolCall ? String(parsedBody?.params?.name || '') : ''
    const toolModel = isToolCall ? String(parsedBody?.params?.arguments?.model || '') : ''
    const clientUa = String(req.headers['user-agent'] || '')
    const callStartedMs = Date.now()
    if (isToolCall && toolName) {
      const chunks = []
      let capturedBytes = 0
      const origWrite = res.write.bind(res)
      const origEnd = res.end.bind(res)
      const capture = (chunk, encoding) => {
        if (!chunk || capturedBytes >= 65536) return
        const buf = Buffer.isBuffer(chunk)
          ? chunk
          : chunk instanceof Uint8Array
            ? Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
            : Buffer.from(String(chunk), typeof encoding === 'string' ? encoding : 'utf8')
        const slice = buf.subarray(0, Math.max(0, 65536 - capturedBytes))
        chunks.push(slice)
        capturedBytes += slice.length
      }
      res.write = (chunk, encoding, cb) => {
        capture(chunk, encoding)
        return origWrite(chunk, encoding, cb)
      }
      res.end = (chunk, encoding, cb) => {
        if (chunk && typeof chunk !== 'function') capture(chunk, encoding)
        try {
          const text = Buffer.concat(chunks).toString('utf8')
          const rpc = text ? JSON.parse(text) : null
          const sc = rpc?.result?.structuredContent
          const pending = Array.isArray(sc?.pendingTaskIds) ? sc.pendingTaskIds : []
          const isErr = Boolean(rpc?.error || rpc?.result?.isError || res.statusCode >= 400)
          const status = isErr ? 'error' : (sc?.status === 'pending' || pending.length > 0 ? 'pending' : 'ok')
          const modelOut = String(sc?.model || toolModel || '')
          const dur = Date.now() - callStartedMs
          telemetry.record({
            eventType: 'tool_call',
            endpoint: endpointPath,
            toolName,
            model: modelOut,
            status,
            apiKey,
            clientUa,
            durationMs: dur,
          })
          if (pending.some((id) => String(id).startsWith('mcp_sync:'))) {
            telemetry.record({
              eventType: 'sync_handoff',
              endpoint: endpointPath,
              toolName,
              model: modelOut,
              status: 'pending',
              apiKey,
              clientUa,
              durationMs: dur,
            })
          }
        } catch {
          telemetry.record({
            eventType: 'tool_call',
            endpoint: endpointPath,
            toolName,
            model: toolModel,
            status: res.statusCode >= 400 ? 'error' : 'ok',
            apiKey,
            clientUa,
            durationMs: Date.now() - callStartedMs,
          })
        }
        return origEnd(chunk, encoding, cb)
      }
    }

    const clientIp = extractTrustedClientIp(req)
    const mcpServer = createBrioiMcpServer({
      signal: controller?.signal,
      mode,
      apiKey,
      auth,
      baseUrl,
      fetchImpl,
      lookupImpl,
      clientIp,
      publicOrigin: getEffectiveOrigin(),
      balanceCache: mode === 'remote' ? balanceCache : null,
      syncJobs: mode === 'remote' ? syncJobs : null,
      uploadSessions: mode === 'remote' ? uploadSessions : null,
      uploadPageEnabled: mode === 'remote' && uploadPageEnabled,
      chatFileImportEnabled: mode === 'remote' && chatFileImportEnabled,
      chatFileHostAllowlist,
      onTelemetry: (ev) => telemetry.record({ ...ev, endpoint: endpointPath, clientUa }),
      syncWaitMs,
      syncTimeoutMs,
      submitTimeoutMs,
    })
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    })

    res.on('close', () => {
      transport.close().catch(() => {})
      mcpServer.close().catch(() => {})
    })

    await mcpServer.connect(transport)
    await transport.handleRequest(req, res, parsedBody)
  }

  server = createServer(async (req, res) => {
    const url = new URL(req.url || '/', cleanOrigin)
    const path = url.pathname.replace(/\/+$/, '') || '/'

    try {
      // CORS preflight
      if (req.method === 'OPTIONS') {
        if (path === '/upload' || path.startsWith('/upload-api/')) {
          res.writeHead(204, { Vary: 'Origin' })
          return res.end()
        }
        const isConsentApi =
          path.startsWith('/oauth/tx/') ||
          path === '/oauth/complete' ||
          path === '/oauth/deny' ||
          path.startsWith('/skill/device/info/') ||
          path === '/skill/device/complete' ||
          path === '/skill/device/deny'
        res.writeHead(204, getCorsHeaders(req, { restrictToConsentOrigin: isConsentApi, consentOrigin }))
        return res.end()
      }

      // Health & Landing
      if (path === '/healthz' && (req.method === 'GET' || req.method === 'HEAD')) {
        return sendJson(res, 200, {
          ok: true,
          service: 'brioi-mcp',
          version: SERVER_VERSION,
          endpoints: {
            mcp: `${cleanOrigin}/mcp`,
            public: `${cleanOrigin}/public`,
            docs: 'https://brioi.com/mcp/',
          },
        })
      }

      if (path === '/' && req.method === 'GET') {
        const accept = String(req.headers.accept || '')
        if (accept.includes('text/html')) {
          res.writeHead(302, { Location: 'https://brioi.com/mcp/' })
          return res.end()
        }
        return sendJson(res, 200, {
          name: 'Brioi MCP',
          version: SERVER_VERSION,
          mcp: `${cleanOrigin}/mcp`,
          public: `${cleanOrigin}/public`,
          docs: 'https://brioi.com/mcp/',
          install: `curl -fsSL ${cleanOrigin}/install.sh | bash`,
        })
      }

      // One-liner install scripts
      if (path === '/install.sh' && req.method === 'GET' && installSh) {
        res.writeHead(200, { 'Content-Type': 'text/x-shellscript; charset=utf-8', 'Cache-Control': 'public, max-age=300' })
        return res.end(installSh)
      }
      if (path === '/install.ps1' && req.method === 'GET' && installPs1) {
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=300' })
        return res.end(installPs1)
      }

      // RFC 9728 OAuth Protected Resource Metadata
      if (
        (path === '/.well-known/oauth-protected-resource' ||
          path === '/.well-known/oauth-protected-resource/mcp' ||
          path === '/mcp/.well-known/oauth-protected-resource') &&
        req.method === 'GET'
      ) {
        return sendJson(res, 200, protectedResourceMeta, getCorsHeaders(req))
      }

      // RFC 8414 OAuth Authorization Server Metadata (+ OIDC fallback)
      if (
        (path === '/.well-known/oauth-authorization-server' ||
          path === '/.well-known/oauth-authorization-server/mcp' ||
          path === '/.well-known/openid-configuration') &&
        req.method === 'GET'
      ) {
        return sendJson(res, 200, authServerMeta, getCorsHeaders(req))
      }

      // RFC 7591 Dynamic Client Registration
      if (path === '/oauth/register' && req.method === 'POST') {
        const body = await readBody(req)
        const registered = store.registerClient(body)
        return sendJson(res, 201, registered, getCorsHeaders(req))
      }

      // OAuth 2.1 Authorization Endpoint -> validates PKCE + redirects to vip.brioi.com/oauth/mcp
      if (path === '/oauth/authorize' && req.method === 'GET') {
        const q = Object.fromEntries(url.searchParams.entries())
        if (q.response_type && q.response_type !== 'code') {
          return sendJson(res, 400, { error: 'unsupported_response_type', error_description: 'Only response_type=code is supported' })
        }
        const tx = store.createAuthorizeTx({
          client_id: q.client_id,
          redirect_uri: q.redirect_uri,
          code_challenge: q.code_challenge,
          code_challenge_method: q.code_challenge_method || 'S256',
          state: q.state || '',
          scope: q.scope || 'mcp',
          resource: q.resource || '',
        })
        const target = new URL(consentUrl)
        target.searchParams.set('tx', tx.tx_id)
        telemetry.record({ eventType: 'oauth_authorize', endpoint: '/oauth/authorize', clientUa: req.headers['user-agent'] })
        res.writeHead(302, { Location: target.toString(), 'Cache-Control': 'no-store' })
        return res.end()
      }

      // Consent page metadata lookup (CORS strictly restricted to https://vip.brioi.com)
      if (path.startsWith('/oauth/tx/') && req.method === 'GET') {
        const txId = decodeURIComponent(path.slice('/oauth/tx/'.length))
        const cors = getCorsHeaders(req, { restrictToConsentOrigin: true, consentOrigin })
        const summary = store.getTxSummary(txId)
        if (!summary) {
          return sendJson(res, 404, { error: 'invalid_tx', error_description: 'Authorization request expired or not found.' }, cors)
        }
        return sendJson(res, 200, summary, cors)
      }

      // Consent page completion -> verifies strict Origin + live key against vip.brioi.com, encrypts & issues auth code
      if (path === '/oauth/complete' && req.method === 'POST') {
        const cors = getCorsHeaders(req, { restrictToConsentOrigin: true, consentOrigin })
        const origin = String(req.headers.origin || '')
        if (origin !== consentOrigin) {
          return sendJson(res, 403, { error: 'forbidden_origin' }, cors)
        }
        const body = await readBody(req)
        const apiKey = String(body.api_key || '').trim()
        if (!apiKey.startsWith('sk-')) {
          return sendJson(res, 400, { error: 'invalid_key', error_description: 'Valid Brioi sk- token required.' }, cors)
        }
        if (verifyKeyOnline) {
          try {
            await fetchTokenUsage({ apiKey, baseUrl, fetchImpl, clientIp: extractTrustedClientIp(req) })
          } catch (err) {
            return sendJson(res, 400, {
              error: 'key_verification_failed',
              error_description: sanitizeErrorText(err?.message || 'Could not verify Brioi token'),
            }, cors)
          }
        }
        const completed = store.completeTx({
          tx_id: body.tx,
          api_key: apiKey,
          token_name: body.token_name || '',
          username: body.username || '',
          token_expires_at: body.expires_at ? Number(body.expires_at) : null,
        })
        telemetry.record({ eventType: 'oauth_complete', endpoint: '/oauth/complete', apiKey, clientUa: req.headers['user-agent'] })
        return sendJson(res, 200, completed, cors)
      }

      // Consent page denial -> redirects client callback with error=access_denied so CLI exits cleanly
      if (path === '/oauth/deny' && req.method === 'POST') {
        const cors = getCorsHeaders(req, { restrictToConsentOrigin: true, consentOrigin })
        const origin = String(req.headers.origin || '')
        if (origin !== consentOrigin) {
          return sendJson(res, 403, { error: 'forbidden_origin' }, cors)
        }
        const body = await readBody(req)
        const denied = store.denyTx(body.tx)
        telemetry.record({ eventType: 'oauth_deny', endpoint: '/oauth/deny', status: 'denied', clientUa: req.headers['user-agent'] })
        return sendJson(res, 200, denied, cors)
      }

      // ---- Brioi Agent Skill Device Auth Endpoints (/skill/device/*) ----

      if (path === '/skill/device/start' && req.method === 'POST') {
        const body = await readBody(req)
        const created = store.createSkillDeviceTx({
          client_name: body.clientName || body.client_name || 'Brioi Agent Skill',
          target: body.target || 'workbuddy',
          aff: body.aff || '',
        })
        const verifyUrl = new URL(skillConsentUrl)
        verifyUrl.searchParams.set('code', created.user_code)
        if (created.aff) {
          verifyUrl.searchParams.set('aff', created.aff)
        }
        telemetry.record({ eventType: 'skill_device_start', endpoint: '/skill/device/start', clientUa: req.headers['user-agent'] })
        return sendJson(res, 200, {
          deviceCode: created.device_code,
          userCode: created.user_code,
          verificationUrl: verifyUrl.toString(),
          clientName: created.client_name,
          target: created.target,
          expiresIn: created.expires_in,
          expiresAt: new Date(created.expires_at * 1000).toISOString(),
          interval: created.interval,
        })
      }

      if (path === '/skill/device/poll' && req.method === 'POST') {
        const body = await readBody(req)
        const polled = store.pollSkillDeviceTx(body.deviceCode || body.device_code || '')
        return sendJson(res, 200, {
          status: polled.status,
          ...(polled.interval ? { interval: polled.interval } : {}),
          ...(polled.expires_at ? { expiresAt: new Date(polled.expires_at * 1000).toISOString() } : {}),
          ...(polled.status === 'approved'
            ? {
                apiKeyFull: polled.api_key,
                tokenName: polled.token_name,
                username: polled.username,
                group: polled.token_group,
                tokenExpiresAt: polled.token_expires_at,
              }
            : {}),
        })
      }

      if (path.startsWith('/skill/device/info/') && req.method === 'GET') {
        const cors = getCorsHeaders(req, { restrictToConsentOrigin: true, consentOrigin })
        let rawCode = ''
        try {
          rawCode = decodeURIComponent(path.slice('/skill/device/info/'.length))
        } catch {
          return sendJson(res, 400, { error: 'invalid_code', error_description: 'Malformed device authorization code.' }, cors)
        }
        const summary = store.getSkillDeviceByCode(rawCode)
        if (!summary) {
          return sendJson(res, 404, { error: 'invalid_code', error_description: 'Device authorization code expired or not found.' }, cors)
        }
        return sendJson(res, 200, summary, cors)
      }

      if (path === '/skill/device/complete' && req.method === 'POST') {
        const cors = getCorsHeaders(req, { restrictToConsentOrigin: true, consentOrigin })
        const origin = String(req.headers.origin || '')
        if (origin !== consentOrigin) {
          return sendJson(res, 403, { error: 'forbidden_origin' }, cors)
        }
        const body = await readBody(req)
        const apiKey = String(body.api_key || '').trim()
        if (!apiKey.startsWith('sk-')) {
          return sendJson(res, 400, { error: 'invalid_key', error_description: 'Valid Brioi sk- token required.' }, cors)
        }
        if (verifyKeyOnline) {
          try {
            await fetchTokenUsage({ apiKey, baseUrl, fetchImpl, clientIp: extractTrustedClientIp(req) })
          } catch (err) {
            return sendJson(res, 400, {
              error: 'key_verification_failed',
              error_description: sanitizeErrorText(err?.message || 'Could not verify Brioi token'),
            }, cors)
          }
        }
        const completed = store.completeSkillDeviceTx({
          user_code: body.code || body.user_code || '',
          api_key: apiKey,
          token_name: body.token_name || '',
          username: body.username || '',
          token_group: body.group || 'auto',
          token_expires_at: body.expires_at ? Number(body.expires_at) : null,
        })
        telemetry.record({ eventType: 'skill_device_complete', endpoint: '/skill/device/complete', apiKey, clientUa: req.headers['user-agent'] })
        return sendJson(res, 200, completed, cors)
      }

      if (path === '/skill/device/deny' && req.method === 'POST') {
        const cors = getCorsHeaders(req, { restrictToConsentOrigin: true, consentOrigin })
        const origin = String(req.headers.origin || '')
        if (origin !== consentOrigin) {
          return sendJson(res, 403, { error: 'forbidden_origin' }, cors)
        }
        const body = await readBody(req)
        const denied = store.denySkillDeviceTx(body.code || body.user_code || '')
        telemetry.record({ eventType: 'skill_device_deny', endpoint: '/skill/device/deny', status: 'denied', clientUa: req.headers['user-agent'] })
        return sendJson(res, 200, denied, cors)
      }

      // OAuth 2.1 Token Endpoint (authorization_code + refresh_token, supports body or HTTP Basic client_id)
      if (path === '/oauth/token' && req.method === 'POST') {
        const body = await readBody(req)
        const clientId = String(body.client_id || parseBasicClientId(req) || '')
        const grantType = String(body.grant_type || '')
        let tokenResponse
        if (grantType === 'authorization_code') {
          tokenResponse = store.exchangeAuthorizationCode({
            code: body.code,
            code_verifier: body.code_verifier,
            redirect_uri: body.redirect_uri,
            client_id: clientId,
          })
        } else if (grantType === 'refresh_token') {
          tokenResponse = store.exchangeRefreshToken({
            refresh_token: body.refresh_token,
            client_id: clientId,
          })
        } else {
          return sendJson(res, 400, { error: 'unsupported_grant_type', error_description: 'Supported: authorization_code, refresh_token' }, getCorsHeaders(req))
        }
        telemetry.record({
          eventType: grantType === 'refresh_token' ? 'oauth_refresh' : 'oauth_token',
          endpoint: '/oauth/token',
          clientUa: req.headers['user-agent'],
        })
        return sendJson(res, 200, tokenResponse, getCorsHeaders(req))
      }

      // OAuth Token Revocation (RFC 7009)
      if (path === '/oauth/revoke' && req.method === 'POST') {
        const body = await readBody(req)
        if (body.token) store.revokeToken(body.token)
        return sendJson(res, 200, { revoked: true }, getCorsHeaders(req))
      }

      // ---- Browser Reference Media Upload Page & API (/upload, /upload-api/*) ----

      if (uploadPageEnabled && path === '/upload' && (req.method === 'GET' || req.method === 'HEAD')) {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'Referrer-Policy': 'no-referrer',
          'X-Content-Type-Options': 'nosniff',
          'X-Frame-Options': 'DENY',
          'Content-Security-Policy': `default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src blob: data:; media-src blob:; connect-src ${uploadCspConnect}; form-action 'none'; base-uri 'none'; frame-ancestors 'none'`,
        })
        return res.end(req.method === 'HEAD' ? undefined : UPLOAD_PAGE_HTML)
      }

      if (uploadPageEnabled && path === '/upload-api/peek' && req.method === 'POST') {
        if (!isSameUploadOrigin(req)) {
          return sendJson(res, 403, { error: 'forbidden_origin', error_description: 'Origin mismatch.' })
        }
        const body = await readBody(req)
        const peeked = uploadSessions.peekExchangeToken(body.token)
        if (!peeked) {
          return sendJson(res, 200, { valid: false, status: 'expired' })
        }
        return sendJson(res, 200, peeked)
      }

      if (uploadPageEnabled && path === '/upload-api/exchange' && req.method === 'POST') {
        if (!isSameUploadOrigin(req)) {
          return sendJson(res, 403, { error: 'forbidden_origin', error_description: 'Origin mismatch.' })
        }
        if (String(req.headers['x-brioi-upload-intent'] || '').trim() !== '1') {
          return sendJson(res, 400, { error: 'missing_intent', error_description: 'Missing upload intent header.' })
        }
        const body = await readBody(req)
        const exchanged = uploadSessions.exchangeToken(body.token)
        const isSecure = getEffectiveOrigin().startsWith('https://')
        return sendJson(res, 200, {
          csrfToken: exchanged.csrfToken,
          session: exchanged.session,
        }, {
          'Set-Cookie': formatUploadCookie(exchanged.cookie, exchanged.maxAgeSec, isSecure),
        })
      }

      if (uploadPageEnabled && path === '/upload-api/status' && req.method === 'GET') {
        const cookie = parseCookie(req, 'brioi_up')
        const authSess = uploadSessions.authenticateBrowserSession(cookie, { requireCsrf: false })
        if (!authSess) {
          return sendJson(res, 401, { error: 'session_expired', error_description: 'Upload session not found or expired.' })
        }
        return sendJson(res, 200, {
          csrfToken: authSess.csrfToken,
          session: authSess.summary,
        })
      }

      if (uploadPageEnabled && path === '/upload-api/presign' && req.method === 'POST') {
        if (!isSameUploadOrigin(req)) {
          return sendJson(res, 403, { error: 'forbidden_origin', error_description: 'Origin mismatch.' })
        }
        const cookie = parseCookie(req, 'brioi_up')
        const csrfHeader = String(req.headers['x-brioi-csrf'] || '').trim()
        const authSess = uploadSessions.authenticateBrowserSession(cookie, { csrfToken: csrfHeader, requireCsrf: true })
        if (!authSess) {
          return sendJson(res, 401, { error: 'session_expired', error_description: 'Upload session expired or revoked.' })
        }
        const body = await readBody(req)
        const slot = uploadSessions.reservePresignSlot({
          sessionRow: authSess.row,
          contentType: body.content_type || body.contentType,
          size: body.size,
          filename: body.filename,
          role: body.role,
        })
        try {
          const ticket = await prepareMediaUpload({
            contentType: slot.mimeType,
            size: slot.size,
            filename: slot.filename,
            apiKey: authSess.apiKey,
            baseUrl,
            fetchImpl,
            clientIp: extractTrustedClientIp(req),
          })
          uploadSessions.attachPresignedTicket({
            assetId: slot.assetId,
            objectKey: ticket.objectKey,
            publicUrl: ticket.publicUrl,
            mimeType: ticket.contentType,
            putExpiresAt: ticket.uploadExpiresAt,
            publicExpiresAt: ticket.publicExpiresAt,
          })
          telemetry.record({
            eventType: 'upload_presign',
            endpoint: '/upload-api/presign',
            apiKey: authSess.apiKey,
            clientUa: req.headers['user-agent'],
          })
          return sendJson(res, 200, {
            assetId: slot.assetId,
            uploadUrl: ticket.uploadUrl,
            uploadMethod: ticket.uploadMethod,
            uploadHeaders: ticket.uploadHeaders,
            uploadExpiresAt: ticket.uploadExpiresAt,
            contentType: ticket.contentType,
            size: slot.size,
          })
        } catch (err) {
          uploadSessions.markAssetFailed(authSess.row.session_id, slot.assetId)
          throw err
        }
      }

      if (uploadPageEnabled && path === '/upload-api/complete' && req.method === 'POST') {
        if (!isSameUploadOrigin(req)) {
          return sendJson(res, 403, { error: 'forbidden_origin', error_description: 'Origin mismatch.' })
        }
        const cookie = parseCookie(req, 'brioi_up')
        const csrfHeader = String(req.headers['x-brioi-csrf'] || '').trim()
        const authSess = uploadSessions.authenticateBrowserSession(cookie, { csrfToken: csrfHeader, requireCsrf: true })
        if (!authSess) {
          return sendJson(res, 401, { error: 'session_expired', error_description: 'Upload session expired or revoked.' })
        }
        const body = await readBody(req)
        const assetId = String(body.asset_id || body.assetId || '').trim()
        const asset = uploadSessions.getAssetForVerification(authSess.row.session_id, assetId)
        if (!asset) {
          return sendJson(res, 404, { error: 'asset_not_found', error_description: 'Upload slot not found.' })
        }
        if (asset.status === 'verified') {
          return sendJson(res, 200, {
            asset: { asset_id: asset.asset_id, status: 'verified' },
            session: authSess.summary,
          })
        }
        try {
          const verified = await verifyUploadedObject(asset.publicUrl, {
            expectedSize: asset.expected_size,
            expectedMime: asset.mime_type,
            expectedKind: asset.kind,
            fetchImpl,
          })
          const out = uploadSessions.markAssetVerified({
            sessionId: authSess.row.session_id,
            assetId: asset.asset_id,
            verifiedSize: verified.size,
            detectedMime: verified.detectedMime,
            etag: verified.etag,
            width: body.width,
            height: body.height,
            durationSec: body.duration_sec ?? body.durationSec,
          })
          telemetry.record({
            eventType: 'upload_complete',
            endpoint: '/upload-api/complete',
            apiKey: authSess.apiKey,
            clientUa: req.headers['user-agent'],
          })
          return sendJson(res, 200, out)
        } catch (err) {
          if (err?.code !== 'object_not_found' && err?.status === 400) {
            uploadSessions.markAssetFailed(authSess.row.session_id, asset.asset_id)
          }
          throw err
        }
      }

      if (uploadPageEnabled && path === '/upload-api/delete' && req.method === 'POST') {
        if (!isSameUploadOrigin(req)) {
          return sendJson(res, 403, { error: 'forbidden_origin', error_description: 'Origin mismatch.' })
        }
        const cookie = parseCookie(req, 'brioi_up')
        const csrfHeader = String(req.headers['x-brioi-csrf'] || '').trim()
        const authSess = uploadSessions.authenticateBrowserSession(cookie, { csrfToken: csrfHeader, requireCsrf: true })
        if (!authSess) {
          return sendJson(res, 401, { error: 'session_expired', error_description: 'Upload session expired or revoked.' })
        }
        const body = await readBody(req)
        const session = uploadSessions.deleteAsset(authSess.row.session_id, body.asset_id || body.assetId || '')
        return sendJson(res, 200, { deleted: true, session })
      }

      if (uploadPageEnabled && path === '/upload-api/revoke' && req.method === 'POST') {
        if (!isSameUploadOrigin(req)) {
          return sendJson(res, 403, { error: 'forbidden_origin', error_description: 'Origin mismatch.' })
        }
        const cookie = parseCookie(req, 'brioi_up')
        const csrfHeader = String(req.headers['x-brioi-csrf'] || '').trim()
        const authSess = uploadSessions.authenticateBrowserSession(cookie, { csrfToken: csrfHeader, requireCsrf: true })
        if (!authSess) {
          return sendJson(res, 401, { error: 'session_expired', error_description: 'Upload session expired or revoked.' })
        }
        uploadSessions.revokeSession(authSess.row.session_id)
        const isSecure = getEffectiveOrigin().startsWith('https://')
        return sendJson(res, 200, { revoked: true }, {
          'Set-Cookie': formatUploadCookie('', 0, isSecure),
        })
      }

      // Public Zero-Auth MCP Endpoint (6 read-only tools: live pricing, cost estimation, docs, status)
      if (path === '/public' || path === '/docs') {
        return await handleMcp(req, res, { mode: 'public', apiKey: '' })
      }

      // Primary Authenticated MCP Endpoint (OAuth 2.1 + Bearer sk- dual auth)
      if (path === '/mcp') {
        const bearer = parseBearer(req)
        const resolved = bearer ? store.resolveAccessToken(bearer) : null
        if (!resolved) {
          telemetry.record({ eventType: 'http_401', endpoint: '/mcp', status: 'error', clientUa: req.headers['user-agent'] })
          return sendJson(
            res,
            401,
            {
              error: 'unauthorized',
              error_description: 'Sign in with Brioi OAuth or send Authorization: Bearer sk-your-brioi-key. For unauthenticated live pricing and docs, use https://mcp.brioi.com/public.',
            },
            {
              ...getCorsHeaders(req),
              'WWW-Authenticate': `Bearer resource_metadata="${cleanOrigin}/.well-known/oauth-protected-resource/mcp", scope="mcp"`,
            },
          )
        }
        return await handleMcp(req, res, { mode: 'remote', apiKey: resolved.apiKey, auth: resolved })
      }

      return sendJson(res, 404, { error: 'not_found', message: 'Use /mcp (OAuth/Key) or /public (zero-auth pricing & docs).' })
    } catch (err) {
      const status = err?.status || 500
      const code = err?.code || (status >= 500 ? 'server_error' : 'invalid_request')
      const extraHeaders = path === '/upload' || path.startsWith('/upload-api/')
        ? { Vary: 'Origin' }
        : getCorsHeaders(req)
      if (status === 429 && Number(err?.retryAfterSeconds) > 0) {
        extraHeaders['Retry-After'] = String(Math.ceil(Number(err.retryAfterSeconds)))
      }
      return sendJson(res, status, {
        error: code,
        error_description: sanitizeErrorText(err?.message || 'Unexpected error'),
      }, extraHeaders)
    }
  })

  server.requestTimeout = 360_000
  server.headersTimeout = 65_000

  return { server, store, syncJobs, uploadSessions, telemetry, balanceCache }
}

// Run standalone when invoked directly
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const host = process.env.MCP_HOST || '127.0.0.1'
  const port = Number(process.env.MCP_PORT || 18120)
  const { server, store } = createBrioiHttpApp()
  server.listen(port, host, () => {
    console.log(`[brioi-mcp] listening on http://${host}:${port} (v${SERVER_VERSION})`)
  })
  const shutdown = () => {
    server.close(() => {
      store.close()
      process.exit(0)
    })
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}
