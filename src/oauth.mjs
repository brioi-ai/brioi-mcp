import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const TX_TTL_SEC = 10 * 60 // 10 minutes to complete browser consent
const SKILL_DEVICE_TTL_SEC = 60 * 60 // 60 minutes (1 hour) to approve Skill Device Auth
const AUTH_CODE_TTL_SEC = 2 * 60 // 2 minutes single-use authorization code
const ACCESS_TOKEN_TTL_SEC = 12 * 60 * 60 // 12 hours access token
const REFRESH_TOKEN_TTL_SEC = 90 * 24 * 60 * 60 // 90 days refresh token
const USER_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789' // 32 unambiguous chars (no 0/O/1/I)

export function normalizeUserCode(raw) {
  const clean = String(raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '')
  if (clean.length !== 8) return ''
  return `${clean.slice(0, 4)}-${clean.slice(4)}`
}

function generateUserCode() {
  const bytes = randomBytes(8)
  let out = ''
  for (let i = 0; i < 8; i += 1) {
    out += USER_CODE_ALPHABET[bytes[i] & 31]
  }
  return `${out.slice(0, 4)}-${out.slice(4)}`
}

function nowSec() {
  return Math.floor(Date.now() / 1000)
}

function sha256Hex(str) {
  return createHash('sha256').update(String(str)).digest('hex')
}

function sha256Base64Url(str) {
  return createHash('sha256').update(String(str)).digest('base64url')
}

function randomToken(prefix = '', bytes = 32) {
  return `${prefix}${randomBytes(bytes).toString('base64url')}`
}

function deriveEncryptionKey(secret) {
  if (!secret || String(secret).length < 16) {
    throw new Error('MCP_OAUTH_SECRET must be at least 16 characters')
  }
  return createHash('sha256').update(`brioi-mcp-aes-v1:${secret}`).digest()
}

export function encryptSecret(plaintext, secret) {
  const key = deriveEncryptionKey(secret)
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const encrypted = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return `${iv.toString('base64url')}.${tag.toString('base64url')}.${encrypted.toString('base64url')}`
}

export function decryptSecret(ciphertext, secret) {
  const parts = String(ciphertext || '').split('.')
  if (parts.length !== 3) throw new Error('Malformed encrypted payload')
  const key = deriveEncryptionKey(secret)
  const iv = Buffer.from(parts[0], 'base64url')
  const tag = Buffer.from(parts[1], 'base64url')
  const data = Buffer.from(parts[2], 'base64url')
  if (iv.length !== 12 || tag.length !== 16 || data.length === 0) {
    throw new Error('Malformed encrypted payload')
  }
  const decipher = createDecipheriv('aes-256-gcm', key, iv)
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8')
}

export function isAllowedRedirectUri(rawUri) {
  try {
    const u = new URL(String(rawUri || '').trim())
    const proto = u.protocol.toLowerCase()
    if (proto === 'javascript:' || proto === 'data:' || proto === 'vbscript:' || proto === 'file:') {
      return false
    }
    if (proto === 'https:') {
      return Boolean(u.hostname)
    }
    if (proto === 'http:') {
      const host = u.hostname.toLowerCase()
      return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1'
    }
    // Allow standard native desktop deep links for MCP desktop clients (cursor://, vscode://, claude://, windsurf://, etc.)
    if (/^[a-z][a-z0-9+.-]{1,24}:$/.test(proto)) {
      return true
    }
    return false
  } catch {
    return false
  }
}

export class OAuthStore {
  constructor({ dbPath = ':memory:', secret }) {
    this.secret = secret
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true })
    }
    this.db = new DatabaseSync(dbPath)
    this.db.exec('PRAGMA journal_mode = WAL;')
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS oauth_clients (
        client_id TEXT PRIMARY KEY,
        client_name TEXT NOT NULL,
        redirect_uris_json TEXT NOT NULL,
        token_endpoint_auth_method TEXT NOT NULL DEFAULT 'none',
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS oauth_tx (
        tx_id TEXT PRIMARY KEY,
        client_id TEXT NOT NULL,
        client_name TEXT NOT NULL,
        redirect_uri TEXT NOT NULL,
        code_challenge TEXT NOT NULL,
        code_challenge_method TEXT NOT NULL,
        state TEXT,
        scope TEXT NOT NULL,
        resource TEXT,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        consumed INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS oauth_codes (
        code_hash TEXT PRIMARY KEY,
        client_id TEXT NOT NULL,
        redirect_uri TEXT NOT NULL,
        code_challenge TEXT NOT NULL,
        scope TEXT NOT NULL,
        resource TEXT,
        encrypted_api_key TEXT NOT NULL,
        token_name TEXT,
        username TEXT,
        token_expires_at INTEGER,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        used INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS oauth_tokens (
        access_hash TEXT PRIMARY KEY,
        refresh_hash TEXT UNIQUE NOT NULL,
        grant_id TEXT NOT NULL DEFAULT '',
        client_id TEXT NOT NULL,
        scope TEXT NOT NULL,
        resource TEXT,
        encrypted_api_key TEXT NOT NULL,
        token_name TEXT,
        username TEXT,
        access_expires_at INTEGER NOT NULL,
        refresh_expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        revoked INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_oauth_tokens_refresh ON oauth_tokens(refresh_hash);
      CREATE TABLE IF NOT EXISTS skill_device_tx (
        device_hash TEXT PRIMARY KEY,
        user_code TEXT UNIQUE NOT NULL,
        client_name TEXT NOT NULL,
        target TEXT NOT NULL,
        aff TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'pending',
        encrypted_api_key TEXT,
        token_name TEXT,
        username TEXT,
        token_group TEXT,
        token_expires_at INTEGER,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_skill_device_code ON skill_device_tx(user_code);
    `)
    const tokenCols = this.db.prepare('PRAGMA table_info(oauth_tokens)').all()
    if (!tokenCols.some((c) => c.name === 'grant_id')) {
      this.db.exec("ALTER TABLE oauth_tokens ADD COLUMN grant_id TEXT NOT NULL DEFAULT ''")
    }
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_oauth_tokens_grant ON oauth_tokens(grant_id);')
    const skillCols = this.db.prepare('PRAGMA table_info(skill_device_tx)').all()
    if (!skillCols.some((c) => c.name === 'aff')) {
      this.db.exec("ALTER TABLE skill_device_tx ADD COLUMN aff TEXT NOT NULL DEFAULT ''")
    }
  }

  close() {
    this.db.close()
  }

  cleanupExpired() {
    const t = nowSec()
    this.db.prepare('DELETE FROM oauth_tx WHERE expires_at < ?').run(t - 60)
    this.db.prepare('DELETE FROM oauth_codes WHERE expires_at < ?').run(t - 60)
    this.db.prepare('DELETE FROM skill_device_tx WHERE expires_at < ?').run(t - 60)
    this.db.prepare('DELETE FROM oauth_tokens WHERE refresh_expires_at < ? OR revoked = 1').run(t - 86400)
    // Prune unused DCR clients older than 30 days
    this.db.prepare(`
      DELETE FROM oauth_clients
      WHERE created_at < ?
        AND client_id NOT IN (SELECT DISTINCT client_id FROM oauth_tokens WHERE revoked = 0)
    `).run(t - 30 * 86400)
  }

  registerClient({ client_name, redirect_uris, token_endpoint_auth_method = 'none' }) {
    if (!Array.isArray(redirect_uris) || redirect_uris.length === 0 || redirect_uris.length > 10) {
      throw Object.assign(new Error('redirect_uris must be a non-empty array of up to 10 valid URIs'), { code: 'invalid_client_metadata', status: 400 })
    }
    const cleanUris = []
    for (const uri of redirect_uris) {
      if (typeof uri !== 'string' || !isAllowedRedirectUri(uri)) {
        throw Object.assign(new Error(`Disallowed redirect_uri: ${uri}`), { code: 'invalid_redirect_uri', status: 400 })
      }
      cleanUris.push(uri.trim())
    }
    const name = String(client_name || 'MCP Client').trim().slice(0, 64) || 'MCP Client'
    const clientId = randomToken('brioi_cli_', 18)
    const createdAt = nowSec()
    const authMethod = token_endpoint_auth_method === 'client_secret_post' ? 'none' : 'none'
    this.db.prepare(`
      INSERT INTO oauth_clients (client_id, client_name, redirect_uris_json, token_endpoint_auth_method, created_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(clientId, name, JSON.stringify(cleanUris), authMethod, createdAt)

    return {
      client_id: clientId,
      client_name: name,
      redirect_uris: cleanUris,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      client_id_issued_at: createdAt,
    }
  }

  getClient(clientId) {
    const row = this.db.prepare('SELECT * FROM oauth_clients WHERE client_id = ?').get(String(clientId || ''))
    if (!row) return null
    return {
      client_id: row.client_id,
      client_name: row.client_name,
      redirect_uris: JSON.parse(row.redirect_uris_json),
      token_endpoint_auth_method: row.token_endpoint_auth_method,
    }
  }

  createAuthorizeTx({ client_id, redirect_uri, code_challenge, code_challenge_method = 'S256', state = '', scope = 'mcp', resource = '' }) {
    this.cleanupExpired()
    if (!client_id) throw Object.assign(new Error('Missing client_id'), { code: 'invalid_request', status: 400 })
    if (!redirect_uri || !isAllowedRedirectUri(redirect_uri)) {
      throw Object.assign(new Error('Invalid redirect_uri'), { code: 'invalid_request', status: 400 })
    }
    if (!code_challenge || String(code_challenge_method).toUpperCase() !== 'S256') {
      throw Object.assign(new Error('PKCE with code_challenge_method=S256 is required'), { code: 'invalid_request', status: 400 })
    }

    let client = this.getClient(client_id)
    if (client) {
      if (!client.redirect_uris.includes(redirect_uri)) {
        throw Object.assign(new Error('redirect_uri does not match registered client'), { code: 'invalid_request', status: 400 })
      }
    } else if (/^https:\/\//i.test(client_id)) {
      // Support MCP Client ID Metadata Documents (CIMD URL client_id)
      const host = new URL(client_id).hostname
      client = { client_id, client_name: host, redirect_uris: [redirect_uri] }
    } else {
      throw Object.assign(new Error('Unknown client_id. Register via /oauth/register first.'), { code: 'unauthorized_client', status: 400 })
    }

    const txId = randomToken('tx_', 24)
    const now = nowSec()
    this.db.prepare(`
      INSERT INTO oauth_tx (tx_id, client_id, client_name, redirect_uri, code_challenge, code_challenge_method, state, scope, resource, created_at, expires_at, consumed)
      VALUES (?, ?, ?, ?, ?, 'S256', ?, ?, ?, ?, ?, 0)
    `).run(txId, client.client_id, client.client_name, redirect_uri, code_challenge, String(state || ''), String(scope || 'mcp'), String(resource || ''), now, now + TX_TTL_SEC)

    return { tx_id: txId, client_name: client.client_name, expires_at: now + TX_TTL_SEC }
  }

  getTxSummary(txId) {
    const row = this.db.prepare('SELECT * FROM oauth_tx WHERE tx_id = ?').get(String(txId || ''))
    if (!row || row.consumed || row.expires_at < nowSec()) return null
    let redirectHost = ''
    try { redirectHost = new URL(row.redirect_uri).host || new URL(row.redirect_uri).protocol } catch { redirectHost = '' }
    return {
      tx_id: row.tx_id,
      client_name: row.client_name,
      redirect_host: redirectHost,
      scope: row.scope,
      expires_at: row.expires_at,
    }
  }

  completeTx({ tx_id, api_key, token_name = '', username = '', token_expires_at = null }) {
    const row = this.db.prepare('SELECT * FROM oauth_tx WHERE tx_id = ?').get(String(tx_id || ''))
    if (!row || row.consumed || row.expires_at < nowSec()) {
      throw Object.assign(new Error('Authorization session expired or already used. Please restart sign-in from your MCP client.'), { code: 'invalid_grant', status: 400 })
    }
    const cleanKey = String(api_key || '').trim()
    if (!cleanKey.startsWith('sk-') || cleanKey.length < 16) {
      throw Object.assign(new Error('Invalid Brioi API key format'), { code: 'invalid_request', status: 400 })
    }

    const upd = this.db.prepare('UPDATE oauth_tx SET consumed = 1 WHERE tx_id = ? AND consumed = 0').run(row.tx_id)
    if (upd.changes !== 1) {
      throw Object.assign(new Error('Authorization session already consumed'), { code: 'invalid_grant', status: 400 })
    }

    const code = randomToken('brioi_code_', 24)
    const now = nowSec()
    const encrypted = encryptSecret(cleanKey, this.secret)
    this.db.prepare(`
      INSERT INTO oauth_codes (code_hash, client_id, redirect_uri, code_challenge, scope, resource, encrypted_api_key, token_name, username, token_expires_at, created_at, expires_at, used)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
    `).run(
      sha256Hex(code),
      row.client_id,
      row.redirect_uri,
      row.code_challenge,
      row.scope,
      row.resource || '',
      encrypted,
      String(token_name || '').slice(0, 80),
      String(username || '').slice(0, 80),
      token_expires_at ? Number(token_expires_at) : null,
      now,
      now + AUTH_CODE_TTL_SEC,
    )

    const target = new URL(row.redirect_uri)
    target.searchParams.set('code', code)
    if (row.state) target.searchParams.set('state', row.state)
    return { redirect_to: target.toString() }
  }

  denyTx(txId) {
    const row = this.db.prepare('SELECT * FROM oauth_tx WHERE tx_id = ?').get(String(txId || ''))
    if (!row || row.consumed || row.expires_at < nowSec()) {
      throw Object.assign(new Error('Authorization session expired or already used.'), { code: 'invalid_grant', status: 400 })
    }
    this.db.prepare('UPDATE oauth_tx SET consumed = 1 WHERE tx_id = ?').run(row.tx_id)
    const target = new URL(row.redirect_uri)
    target.searchParams.set('error', 'access_denied')
    target.searchParams.set('error_description', 'User cancelled Brioi authorization')
    if (row.state) target.searchParams.set('state', row.state)
    return { redirect_to: target.toString() }
  }

  exchangeAuthorizationCode({ code, code_verifier, redirect_uri, client_id }) {
    if (!code || !code_verifier || !redirect_uri) {
      throw Object.assign(new Error('code, code_verifier, and redirect_uri are required'), { code: 'invalid_request', status: 400 })
    }
    const hash = sha256Hex(code)
    const row = this.db.prepare('SELECT * FROM oauth_codes WHERE code_hash = ?').get(hash)
    if (!row || row.used || row.expires_at < nowSec()) {
      throw Object.assign(new Error('Invalid or expired authorization code'), { code: 'invalid_grant', status: 400 })
    }
    if (client_id && row.client_id !== client_id) {
      throw Object.assign(new Error('client_id mismatch'), { code: 'invalid_grant', status: 400 })
    }
    if (row.redirect_uri !== redirect_uri) {
      throw Object.assign(new Error('redirect_uri mismatch'), { code: 'invalid_grant', status: 400 })
    }

    // Strict PKCE S256 verification (constant-time comparison)
    const computed = Buffer.from(sha256Base64Url(code_verifier))
    const expected = Buffer.from(row.code_challenge)
    if (computed.length !== expected.length || !timingSafeEqual(computed, expected)) {
      throw Object.assign(new Error('PKCE code_verifier mismatch'), { code: 'invalid_grant', status: 400 })
    }

    const mark = this.db.prepare('UPDATE oauth_codes SET used = 1 WHERE code_hash = ? AND used = 0').run(hash)
    if (mark.changes !== 1) {
      throw Object.assign(new Error('Authorization code already used'), { code: 'invalid_grant', status: 400 })
    }

    return this._issueTokenPair({
      client_id: row.client_id,
      scope: row.scope,
      resource: row.resource,
      encrypted_api_key: row.encrypted_api_key,
      token_name: row.token_name,
      username: row.username,
      token_expires_at: row.token_expires_at,
    })
  }

  exchangeRefreshToken({ refresh_token, client_id }) {
    if (!refresh_token) {
      throw Object.assign(new Error('refresh_token is required'), { code: 'invalid_request', status: 400 })
    }
    const rHash = sha256Hex(refresh_token)
    const row = this.db.prepare('SELECT * FROM oauth_tokens WHERE refresh_hash = ?').get(rHash)
    if (!row || row.revoked || row.refresh_expires_at < nowSec()) {
      throw Object.assign(new Error('Invalid or expired refresh_token'), { code: 'invalid_grant', status: 400 })
    }
    if (client_id && row.client_id !== client_id) {
      throw Object.assign(new Error('client_id mismatch'), { code: 'invalid_grant', status: 400 })
    }
    // Rotate refresh token atomically while preserving the stable grant_id lineage.
    const grantId = row.grant_id || row.access_hash
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const revoked = this.db.prepare('UPDATE oauth_tokens SET revoked = 1 WHERE access_hash = ? AND revoked = 0').run(row.access_hash)
      if (revoked.changes !== 1) {
        throw Object.assign(new Error('Invalid or expired refresh_token'), { code: 'invalid_grant', status: 400 })
      }
      const issued = this._issueTokenPair({
        grant_id: grantId,
        client_id: row.client_id,
        scope: row.scope,
        resource: row.resource,
        encrypted_api_key: row.encrypted_api_key,
        token_name: row.token_name,
        username: row.username,
        token_expires_at: row.refresh_expires_at,
      })
      this.db.exec('COMMIT')
      return issued
    } catch (err) {
      try { this.db.exec('ROLLBACK') } catch {}
      throw err
    }
  }

  _issueTokenPair({ grant_id = '', client_id, scope, resource, encrypted_api_key, token_name, username, token_expires_at }) {
    const accessToken = randomToken('brioi_at_', 32)
    const refreshToken = randomToken('brioi_rt_', 32)
    const stableGrantId = String(grant_id || '').trim() || randomToken('grt_', 18)
    const now = nowSec()
    const maxRefreshExp = token_expires_at && token_expires_at > now
      ? Math.min(token_expires_at, now + REFRESH_TOKEN_TTL_SEC)
      : now + REFRESH_TOKEN_TTL_SEC
    const accessExp = Math.min(now + ACCESS_TOKEN_TTL_SEC, maxRefreshExp)

    this.db.prepare(`
      INSERT INTO oauth_tokens (access_hash, refresh_hash, grant_id, client_id, scope, resource, encrypted_api_key, token_name, username, access_expires_at, refresh_expires_at, created_at, revoked)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
    `).run(
      sha256Hex(accessToken),
      sha256Hex(refreshToken),
      stableGrantId,
      client_id,
      scope || 'mcp',
      resource || '',
      encrypted_api_key,
      token_name || '',
      username || '',
      accessExp,
      maxRefreshExp,
      now,
    )

    return {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: Math.max(60, accessExp - now),
      refresh_token: refreshToken,
      scope: scope || 'mcp',
    }
  }

  resolveAccessToken(bearerToken) {
    const raw = String(bearerToken || '').trim()
    if (!raw) return null
    if (raw.startsWith('sk-')) {
      return { authType: 'api_key', apiKey: raw, grantId: '', clientId: 'direct-key', scope: 'mcp' }
    }
    if (!raw.startsWith('brioi_at_')) return null
    const row = this.db.prepare('SELECT * FROM oauth_tokens WHERE access_hash = ?').get(sha256Hex(raw))
    if (!row || row.revoked || row.access_expires_at < nowSec()) return null
    const apiKey = decryptSecret(row.encrypted_api_key, this.secret)
    return {
      authType: 'oauth',
      apiKey,
      grantId: row.grant_id || row.access_hash,
      clientId: row.client_id,
      scope: row.scope,
      tokenName: row.token_name,
      username: row.username,
    }
  }

  resolveActiveGrantApiKey(grantId) {
    const id = String(grantId || '').trim()
    if (!id) return null
    const row = this.db.prepare(`
      SELECT encrypted_api_key
      FROM oauth_tokens
      WHERE (grant_id = ? OR access_hash = ?)
        AND revoked = 0
        AND refresh_expires_at >= ?
      ORDER BY created_at DESC
      LIMIT 1
    `).get(id, id, nowSec())
    if (!row || !row.encrypted_api_key) return null
    return decryptSecret(row.encrypted_api_key, this.secret)
  }

  revokeToken(token) {
    const hash = sha256Hex(String(token || '').trim())
    const row = this.db.prepare('SELECT grant_id FROM oauth_tokens WHERE access_hash = ? OR refresh_hash = ? LIMIT 1').get(hash, hash)
    if (row?.grant_id) {
      this.db.prepare('UPDATE oauth_tokens SET revoked = 1 WHERE grant_id = ? OR access_hash = ? OR refresh_hash = ?').run(row.grant_id, hash, hash)
      return
    }
    this.db.prepare('UPDATE oauth_tokens SET revoked = 1 WHERE access_hash = ? OR refresh_hash = ?').run(hash, hash)
  }

  // ---- Brioi Agent Skill Device Authorization (RFC 8628 style, burn-after-read) ----

  createSkillDeviceTx({ client_name = 'Brioi Agent Skill', target = 'workbuddy', aff = '' } = {}) {
    this.cleanupExpired()
    const cleanName = String(client_name || 'Brioi Agent Skill').trim().slice(0, 64) || 'Brioi Agent Skill'
    const cleanTarget = ['workbuddy', 'qoder', 'qoder-cn', 'codex', 'claude-code'].includes(String(target || '').trim().toLowerCase())
      ? String(target).trim().toLowerCase()
      : 'workbuddy'
    const rawAff = String(aff || '').trim()
    const cleanAff = /^[a-zA-Z0-9_-]{1,32}$/.test(rawAff) ? rawAff : ''
    const deviceCode = randomToken('brioi_dev_', 32)
    const deviceHash = sha256Hex(deviceCode)
    const now = nowSec()
    const expiresAt = now + SKILL_DEVICE_TTL_SEC

    let userCode = ''
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const candidate = generateUserCode()
      try {
        this.db.prepare(`
          INSERT INTO skill_device_tx (device_hash, user_code, client_name, target, aff, status, created_at, expires_at)
          VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)
        `).run(deviceHash, candidate, cleanName, cleanTarget, cleanAff, now, expiresAt)
        userCode = candidate
        break
      } catch (err) {
        if (!String(err?.message || '').includes('UNIQUE')) throw err
      }
    }
    if (!userCode) {
      throw Object.assign(new Error('Could not allocate device authorization code'), { code: 'server_error', status: 500 })
    }
    return {
      device_code: deviceCode,
      user_code: userCode,
      client_name: cleanName,
      target: cleanTarget,
      aff: cleanAff,
      expires_in: SKILL_DEVICE_TTL_SEC,
      expires_at: expiresAt,
      interval: 2,
    }
  }

  getSkillDeviceByCode(rawCode) {
    const userCode = normalizeUserCode(rawCode)
    if (!userCode) return null
    const row = this.db.prepare('SELECT * FROM skill_device_tx WHERE user_code = ?').get(userCode)
    if (!row || row.expires_at < nowSec()) return null
    return {
      user_code: row.user_code,
      client_name: row.client_name,
      target: row.target,
      ...(row.aff ? { aff: row.aff } : {}),
      status: row.status,
      expires_at: row.expires_at,
    }
  }

  completeSkillDeviceTx({ user_code, api_key, token_name = '', username = '', token_group = 'auto', token_expires_at = null }) {
    const code = normalizeUserCode(user_code)
    if (!code) {
      throw Object.assign(new Error('Invalid device authorization code'), { code: 'invalid_request', status: 400 })
    }
    const cleanKey = String(api_key || '').trim()
    if (!cleanKey.startsWith('sk-') || cleanKey.length < 16) {
      throw Object.assign(new Error('Invalid Brioi API key format'), { code: 'invalid_request', status: 400 })
    }
    const now = nowSec()
    const row = this.db.prepare('SELECT * FROM skill_device_tx WHERE user_code = ?').get(code)
    if (!row || row.expires_at < now) {
      throw Object.assign(new Error('Device authorization code expired or not found.'), { code: 'expired_token', status: 400 })
    }
    if (row.status !== 'pending') {
      throw Object.assign(new Error('Device authorization code has already been used.'), { code: 'invalid_grant', status: 400 })
    }

    const encrypted = encryptSecret(cleanKey, this.secret)
    const upd = this.db.prepare(`
      UPDATE skill_device_tx
      SET status = 'approved',
          encrypted_api_key = ?,
          token_name = ?,
          username = ?,
          token_group = ?,
          token_expires_at = ?
      WHERE user_code = ? AND status = 'pending' AND expires_at >= ?
    `).run(
      encrypted,
      String(token_name || '').slice(0, 80),
      String(username || '').slice(0, 80),
      String(token_group || 'auto').slice(0, 48),
      token_expires_at ? Number(token_expires_at) : null,
      code,
      now,
    )
    if (upd.changes !== 1) {
      throw Object.assign(new Error('Device authorization code was already completed.'), { code: 'invalid_grant', status: 400 })
    }
    return { ok: true, user_code: code, status: 'approved' }
  }

  denySkillDeviceTx(rawCode) {
    const code = normalizeUserCode(rawCode)
    if (!code) {
      throw Object.assign(new Error('Invalid device authorization code'), { code: 'invalid_request', status: 400 })
    }
    const now = nowSec()
    const row = this.db.prepare('SELECT * FROM skill_device_tx WHERE user_code = ?').get(code)
    if (!row || row.expires_at < now) {
      throw Object.assign(new Error('Device authorization code expired or not found.'), { code: 'expired_token', status: 400 })
    }
    if (row.status !== 'pending') {
      throw Object.assign(new Error('Device authorization code has already been resolved.'), { code: 'invalid_grant', status: 400 })
    }
    this.db.prepare("UPDATE skill_device_tx SET status = 'denied', encrypted_api_key = NULL WHERE user_code = ? AND status = 'pending'").run(code)
    return { ok: true, user_code: code, status: 'denied' }
  }

  pollSkillDeviceTx(deviceCode) {
    const raw = String(deviceCode || '').trim()
    if (!raw || !raw.startsWith('brioi_dev_')) {
      return { status: 'expired' }
    }
    const deviceHash = sha256Hex(raw)
    const now = nowSec()
    const row = this.db.prepare('SELECT * FROM skill_device_tx WHERE device_hash = ?').get(deviceHash)
    if (!row || row.expires_at < now) {
      return { status: 'expired' }
    }
    if (row.status === 'pending') {
      return { status: 'pending', interval: 2, expires_at: row.expires_at }
    }
    if (row.status === 'denied') {
      return { status: 'denied' }
    }
    if (row.status === 'claimed') {
      return { status: 'claimed' }
    }
    if (row.status === 'approved' && row.encrypted_api_key) {
      // Atomic burn-after-read: wipe encrypted key immediately so it can only ever be delivered once.
      const claim = this.db.prepare(
        "UPDATE skill_device_tx SET status = 'claimed', encrypted_api_key = NULL WHERE device_hash = ? AND status = 'approved'",
      ).run(deviceHash)
      if (claim.changes !== 1) {
        return { status: 'claimed' }
      }
      const apiKey = decryptSecret(row.encrypted_api_key, this.secret)
      return {
        status: 'approved',
        api_key: apiKey,
        token_name: row.token_name || '',
        username: row.username || '',
        token_group: row.token_group || 'auto',
        token_expires_at: row.token_expires_at || null,
      }
    }
    return { status: 'expired' }
  }
}
