import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { decryptSecret, encryptSecret } from './oauth.mjs'
import { MAX_IMAGE_OR_AUDIO_BYTES, MAX_VIDEO_BYTES, normalizeUploadMime, uploadCategoryFromMime } from './media-store.mjs'

export const EXCHANGE_TOKEN_TTL_SEC = 10 * 60 // 10 minutes to claim link
export const UPLOAD_SESSION_TTL_SEC = 45 * 60 // 45 minutes upload page lifetime
export const REFERENCE_USABLE_SAFETY_MARGIN_SEC = 3 * 60 // 3 minutes headroom for upstream fetch
export const DEFAULT_MAX_FILES_PER_SESSION = 10
export const DEFAULT_MAX_SESSION_BYTES = 300 * 1024 * 1024 // 300 MiB
export const MAX_ALLOWED_SESSION_BYTES = 500 * 1024 * 1024 // 500 MiB hard ceiling
export const DEFAULT_MAX_ACTIVE_SESSIONS_PER_OWNER = 5
export const DEFAULT_MAX_MINTS_PER_MINUTE = 20 // keeps >=40/min headroom for gateway 60/min shared quota
export const DEFAULT_MAX_MINTS_PER_DAY = 200 // keeps headroom below gateway 1000/day shared quota
export const DEFAULT_MAX_CONCURRENT_UPLOADS_PER_SESSION = 2
export const DEFAULT_MAX_GLOBAL_CHAT_IMPORTS = 4
export const DEFAULT_MAX_OWNER_CHAT_IMPORTS = 2

const VALID_KINDS = new Set(['image', 'video', 'audio'])

function nowSec() {
  return Math.floor(Date.now() / 1000)
}

function sha256Hex(str) {
  return createHash('sha256').update(String(str || '')).digest('hex')
}

function randomToken(prefix = '', bytes = 32) {
  return `${prefix}${randomBytes(bytes).toString('base64url')}`
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a || ''), 'utf8')
  const bb = Buffer.from(String(b || ''), 'utf8')
  return ba.length > 0 && ba.length === bb.length && timingSafeEqual(ba, bb)
}

export function normalizeAllowedKinds(kinds) {
  if (!Array.isArray(kinds) || kinds.length === 0) return ['image', 'video', 'audio']
  const out = []
  for (const k of kinds) {
    const clean = String(k || '').trim().toLowerCase()
    if (VALID_KINDS.has(clean) && !out.includes(clean)) out.push(clean)
  }
  return out.length > 0 ? out : ['image', 'video', 'audio']
}

export function maxBytesForKind(kind) {
  return kind === 'video' ? MAX_VIDEO_BYTES : MAX_IMAGE_OR_AUDIO_BYTES
}

export function isAssetReference(raw) {
  const str = typeof raw === 'string' ? raw.trim() : typeof raw?.url === 'string' ? raw.url.trim() : ''
  return /^asset:ast_[A-Za-z0-9_-]{8,}$/.test(str)
}

export function parseAssetIdFromRef(raw) {
  const str = typeof raw === 'string' ? raw.trim() : typeof raw?.url === 'string' ? raw.url.trim() : ''
  const m = /^asset:(ast_[A-Za-z0-9_-]{8,})$/.exec(str)
  return m ? m[1] : null
}

function formatAssetPublicSummary(row, index) {
  return {
    asset_id: row.asset_id,
    asset_ref: `asset:${row.asset_id}`,
    index,
    kind: row.kind,
    ...(row.role ? { role: row.role } : {}),
    mime_type: row.mime_type,
    ...(row.filename ? { filename: row.filename } : {}),
    size: Number(row.verified_size ?? row.expected_size),
    ...(row.width ? { width: Number(row.width) } : {}),
    ...(row.height ? { height: Number(row.height) } : {}),
    ...(row.duration_sec ? { duration_sec: Number(row.duration_sec) } : {}),
    expires_at: new Date(Number(row.public_expires_at) * 1000).toISOString(),
  }
}

export class UploadSessionStore {
  constructor(db, {
    secret,
    oauthStore = null,
    exchangeTtlSec = EXCHANGE_TOKEN_TTL_SEC,
    sessionTtlSec = UPLOAD_SESSION_TTL_SEC,
    safetyMarginSec = REFERENCE_USABLE_SAFETY_MARGIN_SEC,
    maxActiveSessionsPerOwner = DEFAULT_MAX_ACTIVE_SESSIONS_PER_OWNER,
    maxMintsPerMinute = DEFAULT_MAX_MINTS_PER_MINUTE,
    maxMintsPerDay = DEFAULT_MAX_MINTS_PER_DAY,
    maxConcurrentUploadsPerSession = DEFAULT_MAX_CONCURRENT_UPLOADS_PER_SESSION,
    defaultMaxSessionBytes = DEFAULT_MAX_SESSION_BYTES,
    maxGlobalChatImports = DEFAULT_MAX_GLOBAL_CHAT_IMPORTS,
    maxOwnerChatImports = DEFAULT_MAX_OWNER_CHAT_IMPORTS,
  } = {}) {
    if (!db) throw new Error('UploadSessionStore requires a SQLite db handle')
    if (!secret || String(secret).length < 16) throw new Error('UploadSessionStore requires secret >= 16 chars')
    this.db = db
    this.secret = secret
    this.oauthStore = oauthStore
    this.exchangeTtlSec = exchangeTtlSec
    this.sessionTtlSec = sessionTtlSec
    this.safetyMarginSec = safetyMarginSec
    this.maxActiveSessionsPerOwner = maxActiveSessionsPerOwner
    this.maxMintsPerMinute = maxMintsPerMinute
    this.maxMintsPerDay = maxMintsPerDay
    this.maxConcurrentUploadsPerSession = maxConcurrentUploadsPerSession
    this.defaultMaxSessionBytes = defaultMaxSessionBytes
    this.maxGlobalChatImports = maxGlobalChatImports
    this.maxOwnerChatImports = maxOwnerChatImports
    this.activeGlobalChatImports = 0
    this.activeChatImportsByOwner = new Map()
    this.closed = false

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS upload_sessions (
        session_id TEXT PRIMARY KEY,
        reference_set_id TEXT UNIQUE NOT NULL,
        set_version INTEGER NOT NULL DEFAULT 1,
        auth_type TEXT NOT NULL,
        grant_id TEXT NOT NULL DEFAULT '',
        owner_hash TEXT NOT NULL,
        encrypted_api_key TEXT,
        exchange_token_hash TEXT UNIQUE,
        exchange_expires_at INTEGER NOT NULL,
        cookie_hash TEXT UNIQUE,
        csrf_token TEXT,
        purpose TEXT NOT NULL DEFAULT '',
        model_hint TEXT NOT NULL DEFAULT '',
        allowed_kinds_json TEXT NOT NULL,
        max_files INTEGER NOT NULL DEFAULT 10,
        max_total_bytes INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'created',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_upload_sessions_owner ON upload_sessions(owner_hash, status, expires_at);
      CREATE INDEX IF NOT EXISTS idx_upload_sessions_refset ON upload_sessions(reference_set_id);

      CREATE TABLE IF NOT EXISTS upload_assets (
        asset_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        owner_hash TEXT NOT NULL,
        grant_id TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL DEFAULT 'browser',
        source_file_id TEXT,
        slot_index INTEGER NOT NULL,
        status TEXT NOT NULL,
        kind TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT '',
        filename TEXT NOT NULL DEFAULT '',
        mime_type TEXT NOT NULL,
        expected_size INTEGER NOT NULL,
        verified_size INTEGER,
        width INTEGER,
        height INTEGER,
        duration_sec REAL,
        object_key TEXT,
        etag TEXT,
        encrypted_public_url TEXT NOT NULL,
        put_expires_at INTEGER NOT NULL,
        public_expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_upload_assets_session ON upload_assets(session_id, status, slot_index);
      CREATE INDEX IF NOT EXISTS idx_upload_assets_chat_dedup ON upload_assets(owner_hash, source_file_id, status);
      CREATE INDEX IF NOT EXISTS idx_upload_assets_expires ON upload_assets(public_expires_at);

      CREATE TABLE IF NOT EXISTS upload_mint_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        owner_hash TEXT NOT NULL,
        ts INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_upload_mint_log_owner_ts ON upload_mint_log(owner_hash, ts);
    `)
  }

  close() {
    this.closed = true
  }

  _inTx(fn) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const res = fn()
      this.db.exec('COMMIT')
      return res
    } catch (err) {
      try { this.db.exec('ROLLBACK') } catch {}
      throw err
    }
  }

  _normalizeAuth(auth) {
    const apiKey = String(auth?.apiKey || '').trim()
    if (!apiKey) throw Object.assign(new Error('Authentication required'), { status: 401, code: 'unauthorized' })
    const authType = auth?.authType === 'oauth' && auth?.grantId ? 'oauth' : 'api_key'
    const grantId = authType === 'oauth' ? String(auth.grantId).trim() : ''
    return {
      authType,
      grantId,
      apiKey,
      ownerHash: sha256Hex(apiKey),
    }
  }

  _assertGrantActiveForRow(row) {
    if (!row) return null
    if (row.auth_type === 'oauth') {
      if (!this.oauthStore || !row.grant_id) return null
      const liveKey = this.oauthStore.resolveActiveGrantApiKey(row.grant_id)
      if (!liveKey) return null
      if (!safeEqual(sha256Hex(liveKey), row.owner_hash)) return null
      return liveKey
    }
    if (!row.encrypted_api_key) return null
    try {
      const key = decryptSecret(row.encrypted_api_key, this.secret)
      if (!safeEqual(sha256Hex(key), row.owner_hash)) return null
      return key
    } catch {
      return null
    }
  }

  _assertOwnerMatchesRow(row, normAuth) {
    if (!row) return false
    if (!safeEqual(row.owner_hash, normAuth.ownerHash)) return false
    if (row.auth_type === 'oauth') {
      if (normAuth.authType !== 'oauth' || !safeEqual(row.grant_id, normAuth.grantId)) return false
      return Boolean(this._assertGrantActiveForRow(row))
    }
    return true
  }

  _enforceAndRecordMintQuota(ownerHash, now) {
    const minuteCount = Number(
      this.db.prepare('SELECT COUNT(*) AS cnt FROM upload_mint_log WHERE owner_hash = ? AND ts >= ?').get(ownerHash, now - 60)?.cnt || 0,
    )
    if (minuteCount >= this.maxMintsPerMinute) {
      throw Object.assign(
        new Error(`Upload rate limit exceeded (${this.maxMintsPerMinute} files/minute per key). Wait a minute and retry.`),
        { status: 429, code: 'upload_rate_limited', retryAfterSeconds: 60 },
      )
    }
    const dayCount = Number(
      this.db.prepare('SELECT COUNT(*) AS cnt FROM upload_mint_log WHERE owner_hash = ? AND ts >= ?').get(ownerHash, now - 86400)?.cnt || 0,
    )
    if (dayCount >= this.maxMintsPerDay) {
      throw Object.assign(
        new Error(`Daily reference upload limit reached (${this.maxMintsPerDay} files/day per key).`),
        { status: 429, code: 'upload_daily_limit_exceeded', retryAfterSeconds: 3600 },
      )
    }
    this.db.prepare('INSERT INTO upload_mint_log (owner_hash, ts) VALUES (?, ?)').run(ownerHash, now)
  }

  _sessionByteUsage(sessionId, now) {
    const row = this.db.prepare(`
      SELECT
        COALESCE(SUM(CASE
          WHEN status = 'verified' THEN COALESCE(verified_size, expected_size)
          WHEN status = 'presigned' AND put_expires_at >= ? THEN expected_size
          ELSE 0
        END), 0) AS used_bytes,
        COALESCE(SUM(CASE
          WHEN status = 'verified' OR (status = 'presigned' AND put_expires_at >= ?) THEN 1
          ELSE 0
        END), 0) AS active_count,
        COALESCE(SUM(CASE
          WHEN status = 'presigned' AND put_expires_at >= ? THEN 1
          ELSE 0
        END), 0) AS in_flight_count
      FROM upload_assets
      WHERE session_id = ?
    `).get(now, now, now, sessionId)
    return {
      usedBytes: Number(row?.used_bytes || 0),
      activeCount: Number(row?.active_count || 0),
      inFlightCount: Number(row?.in_flight_count || 0),
    }
  }

  createSession({
    auth,
    purpose = '',
    modelHint = '',
    allowedKinds = ['image', 'video', 'audio'],
    maxFiles = DEFAULT_MAX_FILES_PER_SESSION,
    maxTotalBytes = this.defaultMaxSessionBytes,
  }) {
    if (this.closed) throw new Error('Server is shutting down')
    const norm = this._normalizeAuth(auth)
    const kinds = normalizeAllowedKinds(allowedKinds)
    const cleanMaxFiles = Math.max(1, Math.min(20, Math.floor(Number(maxFiles) || DEFAULT_MAX_FILES_PER_SESSION)))
    const cleanMaxBytes = Math.max(1024 * 1024, Math.min(MAX_ALLOWED_SESSION_BYTES, Math.floor(Number(maxTotalBytes) || this.defaultMaxSessionBytes)))
    const cleanPurpose = String(purpose || '').trim().slice(0, 200)
    const cleanModel = String(modelHint || '').trim().slice(0, 120)
    const now = nowSec()

    const sessionId = randomToken('ups_', 18)
    const referenceSetId = randomToken('refs_', 18)
    const exchangeToken = randomToken('', 32)
    const exchangeExpiresAt = now + this.exchangeTtlSec
    const expiresAt = now + this.sessionTtlSec
    const encryptedKey = norm.authType === 'oauth' ? null : encryptSecret(norm.apiKey, this.secret)

    this._inTx(() => {
      const activeCount = Number(
        this.db.prepare(`
          SELECT COUNT(*) AS cnt
          FROM upload_sessions
          WHERE owner_hash = ?
            AND status IN ('created', 'claimed', 'ready')
            AND expires_at >= ?
            AND (exchange_token_hash IS NOT NULL OR cookie_hash IS NOT NULL)
        `).get(norm.ownerHash, now)?.cnt || 0,
      )
      if (activeCount >= this.maxActiveSessionsPerOwner) {
        throw Object.assign(
          new Error(`Too many active upload links (limit ${this.maxActiveSessionsPerOwner}). Finish or wait for an existing upload session to expire.`),
          { status: 429, code: 'too_many_upload_sessions' },
        )
      }
      this.db.prepare(`
        INSERT INTO upload_sessions (
          session_id, reference_set_id, set_version, auth_type, grant_id, owner_hash,
          encrypted_api_key, exchange_token_hash, exchange_expires_at, cookie_hash, csrf_token,
          purpose, model_hint, allowed_kinds_json, max_files, max_total_bytes, status,
          created_at, updated_at, expires_at
        ) VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, 'created', ?, ?, ?)
      `).run(
        sessionId,
        referenceSetId,
        norm.authType,
        norm.grantId,
        norm.ownerHash,
        encryptedKey,
        sha256Hex(exchangeToken),
        exchangeExpiresAt,
        cleanPurpose,
        cleanModel,
        JSON.stringify(kinds),
        cleanMaxFiles,
        cleanMaxBytes,
        now,
        now,
        expiresAt,
      )
    })

    return {
      sessionId,
      referenceSetId,
      exchangeToken,
      exchangeExpiresAt,
      expiresAt,
      limits: {
        allowedKinds: kinds,
        maxFiles: cleanMaxFiles,
        maxTotalBytes: cleanMaxBytes,
        maxConcurrentUploads: this.maxConcurrentUploadsPerSession,
        maxFileBytesByKind: Object.fromEntries(kinds.map((k) => [k, maxBytesForKind(k)])),
      },
    }
  }

  // Read-only token preview so GET /upload never burns the single-use exchange token.
  peekExchangeToken(rawToken) {
    if (this.closed) return null
    const token = String(rawToken || '').trim()
    if (!token || token.length < 16) return null
    const now = nowSec()
    const row = this.db.prepare('SELECT * FROM upload_sessions WHERE exchange_token_hash = ?').get(sha256Hex(token))
    if (!row) return null
    if (row.status !== 'created' || row.exchange_expires_at < now || row.expires_at < now) {
      return {
        valid: false,
        status: row.status === 'revoked' ? 'revoked' : 'expired',
      }
    }
    if (!this._assertGrantActiveForRow(row)) {
      return { valid: false, status: 'revoked' }
    }
    const allowedKinds = JSON.parse(row.allowed_kinds_json || '["image","video","audio"]')
    return {
      valid: true,
      status: 'unclaimed',
      purpose: row.purpose || '',
      modelHint: row.model_hint || '',
      allowedKinds,
      maxFiles: Number(row.max_files),
      maxTotalBytes: Number(row.max_total_bytes),
      maxConcurrentUploads: this.maxConcurrentUploadsPerSession,
      maxFileBytesByKind: Object.fromEntries(allowedKinds.map((k) => [k, maxBytesForKind(k)])),
      expiresAt: Number(row.expires_at),
      exchangeExpiresAt: Number(row.exchange_expires_at),
    }
  }

  // Atomically consumes the one-time exchange token and mints an HttpOnly cookie + CSRF nonce.
  exchangeToken(rawToken) {
    if (this.closed) throw Object.assign(new Error('Server is shutting down'), { status: 503, code: 'server_error' })
    const token = String(rawToken || '').trim()
    if (!token || token.length < 16) {
      throw Object.assign(new Error('Invalid or missing upload token.'), { status: 400, code: 'invalid_token' })
    }
    const tokenHash = sha256Hex(token)
    const now = nowSec()
    const cookieValue = randomToken('bups_', 32)
    const cookieHash = sha256Hex(cookieValue)
    const csrfToken = randomToken('csrf_', 24)

    const sessionRow = this._inTx(() => {
      const row = this.db.prepare('SELECT * FROM upload_sessions WHERE exchange_token_hash = ?').get(tokenHash)
      if (!row) {
        throw Object.assign(new Error('Upload link expired or already claimed. Request a new link in chat.'), { status: 401, code: 'token_invalid_or_used' })
      }
      if (row.status !== 'created' || row.exchange_expires_at < now || row.expires_at < now) {
        throw Object.assign(new Error('Upload link expired or already claimed. Request a new link in chat.'), { status: 401, code: 'token_expired' })
      }
      if (!this._assertGrantActiveForRow(row)) {
        this.db.prepare("UPDATE upload_sessions SET status = 'revoked', exchange_token_hash = NULL, cookie_hash = NULL, encrypted_api_key = NULL, updated_at = ? WHERE session_id = ?").run(now, row.session_id)
        throw Object.assign(new Error('Authorization was revoked. Reconnect Brioi MCP and create a new upload link.'), { status: 401, code: 'grant_revoked' })
      }
      const upd = this.db.prepare(`
        UPDATE upload_sessions
        SET exchange_token_hash = NULL,
            cookie_hash = ?,
            csrf_token = ?,
            status = 'claimed',
            updated_at = ?
        WHERE session_id = ?
          AND exchange_token_hash = ?
          AND status = 'created'
          AND exchange_expires_at >= ?
          AND expires_at >= ?
      `).run(cookieHash, csrfToken, now, row.session_id, tokenHash, now, now)
      if (upd.changes !== 1) {
        throw Object.assign(new Error('Upload link was already claimed.'), { status: 401, code: 'token_already_used' })
      }
      return this.db.prepare('SELECT * FROM upload_sessions WHERE session_id = ?').get(row.session_id)
    })

    return {
      cookie: cookieValue,
      csrfToken,
      maxAgeSec: Math.max(60, Number(sessionRow.expires_at) - now),
      session: this._formatBrowserSessionSummary(sessionRow, now),
    }
  }

  _formatBrowserSessionSummary(row, now) {
    const allowedKinds = JSON.parse(row.allowed_kinds_json || '["image","video","audio"]')
    const usage = this._sessionByteUsage(row.session_id, now)
    const assets = this.db.prepare(`
      SELECT * FROM upload_assets
      WHERE session_id = ? AND status = 'verified'
      ORDER BY slot_index ASC
    `).all(row.session_id)
    return {
      status: row.status,
      purpose: row.purpose || '',
      modelHint: row.model_hint || '',
      allowedKinds,
      maxFiles: Number(row.max_files),
      maxTotalBytes: Number(row.max_total_bytes),
      usedBytes: usage.usedBytes,
      maxConcurrentUploads: this.maxConcurrentUploadsPerSession,
      maxFileBytesByKind: Object.fromEntries(allowedKinds.map((k) => [k, maxBytesForKind(k)])),
      expiresAt: Number(row.expires_at),
      readyCount: assets.length,
      assets: assets.map((a, idx) => formatAssetPublicSummary(a, idx + 1)),
    }
  }

  authenticateBrowserSession(rawCookie, { csrfToken = '', requireCsrf = true } = {}) {
    if (this.closed) return null
    const cookie = String(rawCookie || '').trim()
    if (!cookie || !cookie.startsWith('bups_')) return null
    const now = nowSec()
    const row = this.db.prepare('SELECT * FROM upload_sessions WHERE cookie_hash = ?').get(sha256Hex(cookie))
    if (!row || row.status === 'revoked' || row.status === 'expired' || row.expires_at < now) return null
    const liveKey = this._assertGrantActiveForRow(row)
    if (!liveKey) {
      this.db.prepare("UPDATE upload_sessions SET status = 'revoked', cookie_hash = NULL, encrypted_api_key = NULL, updated_at = ? WHERE session_id = ?").run(now, row.session_id)
      return null
    }
    if (requireCsrf && !safeEqual(csrfToken, row.csrf_token)) {
      throw Object.assign(new Error('Invalid or missing CSRF token.'), { status: 403, code: 'csrf_mismatch' })
    }
    return {
      row,
      apiKey: liveKey,
      csrfToken: row.csrf_token,
      summary: this._formatBrowserSessionSummary(row, now),
    }
  }

  reservePresignSlot({ sessionRow, contentType, size, filename = '', role = '' }) {
    const now = nowSec()
    const normalizedMime = normalizeUploadMime(contentType)
    if (normalizedMime === 'image/heic' || normalizedMime === 'image/avif') {
      throw Object.assign(
        new Error(`Unsupported image format (${normalizedMime}). Convert HEIC/AVIF to JPEG, PNG, or WebP before uploading.`),
        { status: 400, code: 'unsupported_format' },
      )
    }
    const kind = uploadCategoryFromMime(normalizedMime)
    if (!kind) {
      throw Object.assign(
        new Error(`Unsupported content_type "${contentType}". Supported: PNG, JPEG, WebP, GIF, MP4, MOV, WebM, MP3, WAV, M4A, AAC, OGG.`),
        { status: 400, code: 'unsupported_format' },
      )
    }
    const allowedKinds = JSON.parse(sessionRow.allowed_kinds_json || '["image","video","audio"]')
    if (!allowedKinds.includes(kind)) {
      throw Object.assign(
        new Error(`This upload session only accepts: ${allowedKinds.join(', ')}.`),
        { status: 400, code: 'kind_not_allowed' },
      )
    }
    const cleanSize = Math.floor(Number(size))
    const kindLimit = maxBytesForKind(kind)
    if (!Number.isFinite(cleanSize) || cleanSize <= 0) {
      throw Object.assign(new Error('File size must be a positive integer.'), { status: 400, code: 'invalid_size' })
    }
    if (cleanSize > kindLimit) {
      throw Object.assign(
        new Error(`${kind} file exceeds maximum size of ${Math.round(kindLimit / (1024 * 1024))} MiB.`),
        { status: 413, code: 'file_too_large' },
      )
    }
    const cleanRole = ['first_frame', 'last_frame', 'reference'].includes(String(role || '').trim())
      ? String(role).trim()
      : ''
    const cleanName = String(filename || '').trim().replace(/[\r\n\0/\\]+/g, '_').slice(0, 140)
    const assetId = randomToken('ast_', 16)

    return this._inTx(() => {
      const fresh = this.db.prepare('SELECT * FROM upload_sessions WHERE session_id = ?').get(sessionRow.session_id)
      if (!fresh || fresh.status === 'revoked' || fresh.status === 'expired' || fresh.expires_at < now) {
        throw Object.assign(new Error('Upload session expired or revoked.'), { status: 401, code: 'session_expired' })
      }
      this._enforceAndRecordMintQuota(fresh.owner_hash, now)
      const usage = this._sessionByteUsage(fresh.session_id, now)
      if (usage.activeCount >= Number(fresh.max_files)) {
        throw Object.assign(
          new Error(`Session file limit reached (max ${fresh.max_files} files). Remove a file before adding another.`),
          { status: 400, code: 'file_limit_exceeded' },
        )
      }
      if (usage.inFlightCount >= this.maxConcurrentUploadsPerSession) {
        throw Object.assign(
          new Error(`Too many concurrent uploads in progress (max ${this.maxConcurrentUploadsPerSession}). Wait for an upload to finish.`),
          { status: 429, code: 'too_many_concurrent_uploads' },
        )
      }
      if (usage.usedBytes + cleanSize > Number(fresh.max_total_bytes)) {
        throw Object.assign(
          new Error(`Session byte budget exceeded (max ${Math.round(Number(fresh.max_total_bytes) / (1024 * 1024))} MiB total).`),
          { status: 413, code: 'session_budget_exceeded' },
        )
      }
      const nextSlot = Number(
        this.db.prepare('SELECT COALESCE(MAX(slot_index), 0) AS mx FROM upload_assets WHERE session_id = ?').get(fresh.session_id)?.mx || 0,
      ) + 1

      this.db.prepare(`
        INSERT INTO upload_assets (
          asset_id, session_id, owner_hash, grant_id, source, source_file_id,
          slot_index, status, kind, role, filename, mime_type, expected_size,
          encrypted_public_url, put_expires_at, public_expires_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, 'browser', NULL, ?, 'presigned', ?, ?, ?, ?, ?, '', ?, ?, ?, ?)
      `).run(
        assetId,
        fresh.session_id,
        fresh.owner_hash,
        fresh.grant_id,
        nextSlot,
        kind,
        cleanRole,
        cleanName,
        normalizedMime,
        cleanSize,
        now + 300,
        now + 3600,
        now,
        now,
      )

      return { assetId, slotIndex: nextSlot, kind, mimeType: normalizedMime, size: cleanSize, filename: cleanName, role: cleanRole }
    })
  }

  attachPresignedTicket({ assetId, objectKey, publicUrl, mimeType, putExpiresAt, publicExpiresAt }) {
    const now = nowSec()
    const encryptedUrl = encryptSecret(publicUrl, this.secret)
    this.db.prepare(`
      UPDATE upload_assets
      SET object_key = ?,
          encrypted_public_url = ?,
          mime_type = ?,
          put_expires_at = ?,
          public_expires_at = ?,
          updated_at = ?
      WHERE asset_id = ? AND status = 'presigned'
    `).run(objectKey || null, encryptedUrl, normalizeUploadMime(mimeType), Number(putExpiresAt), Number(publicExpiresAt), now, assetId)
  }

  markAssetFailed(sessionId, assetId) {
    const now = nowSec()
    this.db.prepare(`
      UPDATE upload_assets
      SET status = 'failed', updated_at = ?
      WHERE session_id = ? AND asset_id = ? AND status = 'presigned'
    `).run(now, sessionId, assetId)
  }

  getAssetForVerification(sessionId, assetId) {
    const row = this.db.prepare(`
      SELECT * FROM upload_assets
      WHERE session_id = ? AND asset_id = ?
    `).get(String(sessionId || ''), String(assetId || ''))
    if (!row) return null
    if (!row.encrypted_public_url) return null
    return {
      ...row,
      publicUrl: decryptSecret(row.encrypted_public_url, this.secret),
    }
  }

  markAssetVerified({ sessionId, assetId, verifiedSize, detectedMime, etag = '', width = null, height = null, durationSec = null }) {
    const now = nowSec()
    const cleanW = Number.isFinite(Number(width)) && Number(width) > 0 && Number(width) <= 65536 ? Math.round(Number(width)) : null
    const cleanH = Number.isFinite(Number(height)) && Number(height) > 0 && Number(height) <= 65536 ? Math.round(Number(height)) : null
    const cleanDur = Number.isFinite(Number(durationSec)) && Number(durationSec) > 0 && Number(durationSec) <= 36000
      ? Math.round(Number(durationSec) * 100) / 100
      : null

    return this._inTx(() => {
      const existing = this.db.prepare('SELECT * FROM upload_assets WHERE session_id = ? AND asset_id = ?').get(sessionId, assetId)
      if (!existing) throw Object.assign(new Error('Upload slot not found.'), { status: 404, code: 'asset_not_found' })
      if (existing.status === 'verified') {
        const sess = this.db.prepare('SELECT * FROM upload_sessions WHERE session_id = ?').get(sessionId)
        return {
          asset: formatAssetPublicSummary(existing, existing.slot_index),
          session: this._formatBrowserSessionSummary(sess, now),
        }
      }
      if (existing.status !== 'presigned') {
        throw Object.assign(new Error('Upload slot is no longer active.'), { status: 400, code: 'slot_not_active' })
      }
      this.db.prepare(`
        UPDATE upload_assets
        SET status = 'verified',
            verified_size = ?,
            mime_type = ?,
            etag = ?,
            width = COALESCE(?, width),
            height = COALESCE(?, height),
            duration_sec = COALESCE(?, duration_sec),
            updated_at = ?
        WHERE session_id = ? AND asset_id = ? AND status = 'presigned'
      `).run(
        Number(verifiedSize),
        normalizeUploadMime(detectedMime),
        String(etag || '').slice(0, 128),
        cleanW,
        cleanH,
        cleanDur,
        now,
        sessionId,
        assetId,
      )
      this.db.prepare(`
        UPDATE upload_sessions
        SET status = 'ready', set_version = set_version + 1, updated_at = ?
        WHERE session_id = ? AND status IN ('claimed', 'ready')
      `).run(now, sessionId)

      const updated = this.db.prepare('SELECT * FROM upload_assets WHERE asset_id = ?').get(assetId)
      const sess = this.db.prepare('SELECT * FROM upload_sessions WHERE session_id = ?').get(sessionId)
      return {
        asset: formatAssetPublicSummary(updated, updated.slot_index),
        session: this._formatBrowserSessionSummary(sess, now),
      }
    })
  }

  deleteAsset(sessionId, assetId) {
    const now = nowSec()
    return this._inTx(() => {
      const upd = this.db.prepare(`
        UPDATE upload_assets
        SET status = 'deleted', encrypted_public_url = '', updated_at = ?
        WHERE session_id = ? AND asset_id = ? AND status IN ('presigned', 'verified', 'failed')
      `).run(now, sessionId, assetId)
      if (upd.changes !== 1) {
        throw Object.assign(new Error('Upload item not found.'), { status: 404, code: 'asset_not_found' })
      }
      const remaining = Number(
        this.db.prepare("SELECT COUNT(*) AS cnt FROM upload_assets WHERE session_id = ? AND status = 'verified'").get(sessionId)?.cnt || 0,
      )
      this.db.prepare(`
        UPDATE upload_sessions
        SET status = ?, set_version = set_version + 1, updated_at = ?
        WHERE session_id = ? AND status IN ('claimed', 'ready')
      `).run(remaining > 0 ? 'ready' : 'claimed', now, sessionId)
      const sess = this.db.prepare('SELECT * FROM upload_sessions WHERE session_id = ?').get(sessionId)
      return this._formatBrowserSessionSummary(sess, now)
    })
  }

  revokeSession(sessionId) {
    const now = nowSec()
    this.db.prepare(`
      UPDATE upload_sessions
      SET status = 'revoked',
          exchange_token_hash = NULL,
          cookie_hash = NULL,
          csrf_token = NULL,
          encrypted_api_key = NULL,
          updated_at = ?
      WHERE session_id = ?
    `).run(now, sessionId)
    return { revoked: true }
  }

  getSessionForOwner({ sessionId, auth }) {
    if (this.closed) return null
    const norm = this._normalizeAuth(auth)
    const now = nowSec()
    const row = this.db.prepare('SELECT * FROM upload_sessions WHERE session_id = ?').get(String(sessionId || '').trim())
    if (!row || !this._assertOwnerMatchesRow(row, norm)) return null

    const verifiedRows = this.db.prepare(`
      SELECT * FROM upload_assets
      WHERE session_id = ? AND status = 'verified'
      ORDER BY slot_index ASC
    `).all(row.session_id)

    const usable = []
    let expiredAssets = 0
    for (const a of verifiedRows) {
      if (Number(a.public_expires_at) > now + this.safetyMarginSec) {
        usable.push(a)
      } else {
        expiredAssets += 1
      }
    }

    const uploadingCount = Number(
      this.db.prepare("SELECT COUNT(*) AS cnt FROM upload_assets WHERE session_id = ? AND status = 'presigned' AND put_expires_at >= ?")
        .get(row.session_id, now)?.cnt || 0,
    )

    let effectiveStatus = row.status
    if (effectiveStatus === 'revoked') {
      effectiveStatus = 'revoked'
    } else if (usable.length > 0) {
      effectiveStatus = 'ready'
    } else if (row.expires_at < now) {
      effectiveStatus = 'expired'
    } else if (uploadingCount > 0) {
      effectiveStatus = 'uploading'
    } else if (effectiveStatus === 'ready') {
      effectiveStatus = expiredAssets > 0 ? 'expired' : 'claimed'
    }

    return {
      status: effectiveStatus,
      upload_session_id: row.session_id,
      reference_set_id: usable.length > 0 ? row.reference_set_id : null,
      set_version: Number(row.set_version),
      purpose: row.purpose || undefined,
      model_hint: row.model_hint || undefined,
      uploading_count: uploadingCount,
      expired_asset_count: expiredAssets,
      session_expires_at: new Date(Number(row.expires_at) * 1000).toISOString(),
      assets: usable.map((a, idx) => formatAssetPublicSummary(a, idx + 1)),
      charged: false,
    }
  }

  acquireChatImportSlot(auth) {
    const norm = this._normalizeAuth(auth)
    const now = nowSec()
    if (this.activeGlobalChatImports >= this.maxGlobalChatImports) {
      throw Object.assign(
        new Error('Server busy: too many concurrent chat file imports. Retry shortly or use start_reference_upload.'),
        { status: 429, code: 'chat_import_busy' },
      )
    }
    const ownerActive = this.activeChatImportsByOwner.get(norm.ownerHash) || 0
    if (ownerActive >= this.maxOwnerChatImports) {
      throw Object.assign(
        new Error('Too many concurrent chat file imports for this key. Wait for current imports to finish.'),
        { status: 429, code: 'chat_import_busy' },
      )
    }
    this._inTx(() => this._enforceAndRecordMintQuota(norm.ownerHash, now))
    this.activeGlobalChatImports += 1
    this.activeChatImportsByOwner.set(norm.ownerHash, ownerActive + 1)

    let released = false
    return () => {
      if (released) return
      released = true
      this.activeGlobalChatImports = Math.max(0, this.activeGlobalChatImports - 1)
      const left = (this.activeChatImportsByOwner.get(norm.ownerHash) || 1) - 1
      if (left <= 0) this.activeChatImportsByOwner.delete(norm.ownerHash)
      else this.activeChatImportsByOwner.set(norm.ownerHash, left)
    }
  }

  findCachedChatImport({ auth, fileId }) {
    const norm = this._normalizeAuth(auth)
    const cleanId = String(fileId || '').trim()
    if (!cleanId) return null
    const now = nowSec()
    const row = this.db.prepare(`
      SELECT a.*, s.auth_type, s.grant_id AS sess_grant_id, s.encrypted_api_key, s.status AS sess_status
      FROM upload_assets a
      JOIN upload_sessions s ON s.session_id = a.session_id
      WHERE a.owner_hash = ?
        AND a.source = 'chat_import'
        AND a.source_file_id = ?
        AND a.status = 'verified'
        AND a.public_expires_at > ?
        AND s.status != 'revoked'
      ORDER BY a.created_at DESC
      LIMIT 1
    `).get(norm.ownerHash, cleanId, now + this.safetyMarginSec)
    if (!row) return null
    if (norm.authType === 'oauth' && !safeEqual(row.grant_id, norm.grantId)) return null
    return {
      ...row,
      publicUrl: decryptSecret(row.encrypted_public_url, this.secret),
    }
  }

  saveChatImportedSet({ auth, purpose = 'Chat attachment import', importedItems }) {
    if (!Array.isArray(importedItems) || importedItems.length === 0) {
      throw new Error('At least one imported item is required.')
    }
    const norm = this._normalizeAuth(auth)
    const now = nowSec()
    const sessionId = randomToken('ups_', 18)
    const referenceSetId = randomToken('refs_', 18)
    const maxPublicExp = Math.max(...importedItems.map((it) => Number(it.publicExpiresAt || now + 3600)))

    const insertedAssets = this._inTx(() => {
      this.db.prepare(`
        INSERT INTO upload_sessions (
          session_id, reference_set_id, set_version, auth_type, grant_id, owner_hash,
          encrypted_api_key, exchange_token_hash, exchange_expires_at, cookie_hash, csrf_token,
          purpose, model_hint, allowed_kinds_json, max_files, max_total_bytes, status,
          created_at, updated_at, expires_at
        ) VALUES (?, ?, 1, ?, ?, ?, NULL, NULL, ?, NULL, NULL, ?, '', '["image","video","audio"]', ?, ?, 'ready', ?, ?, ?)
      `).run(
        sessionId,
        referenceSetId,
        norm.authType,
        norm.grantId,
        norm.ownerHash,
        now,
        String(purpose || '').slice(0, 200),
        importedItems.length,
        this.defaultMaxSessionBytes,
        now,
        now,
        maxPublicExp,
      )

      const out = []
      for (let idx = 0; idx < importedItems.length; idx += 1) {
        const it = importedItems[idx]
        const assetId = randomToken('ast_', 16)
        const encUrl = encryptSecret(it.publicUrl, this.secret)
        this.db.prepare(`
          INSERT INTO upload_assets (
            asset_id, session_id, owner_hash, grant_id, source, source_file_id,
            slot_index, status, kind, role, filename, mime_type, expected_size, verified_size,
            width, height, duration_sec, object_key, etag, encrypted_public_url,
            put_expires_at, public_expires_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, 'chat_import', ?, ?, 'verified', ?, '', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          assetId,
          sessionId,
          norm.ownerHash,
          norm.grantId,
          it.fileId ? String(it.fileId).slice(0, 200) : null,
          idx + 1,
          it.kind,
          String(it.filename || '').slice(0, 140),
          normalizeUploadMime(it.mimeType),
          Number(it.size),
          Number(it.size),
          it.width || null,
          it.height || null,
          it.durationSec || null,
          it.objectKey || null,
          it.etag || '',
          encUrl,
          Number(it.putExpiresAt || now),
          Number(it.publicExpiresAt),
          now,
          now,
        )
        const row = this.db.prepare('SELECT * FROM upload_assets WHERE asset_id = ?').get(assetId)
        out.push(formatAssetPublicSummary(row, idx + 1))
      }
      return out
    })

    return {
      status: 'ready',
      upload_session_id: sessionId,
      reference_set_id: referenceSetId,
      set_version: 1,
      assets: insertedAssets,
      charged: false,
    }
  }

  resolveReferenceSetForOwner({ referenceSetId, auth }) {
    const norm = this._normalizeAuth(auth)
    const id = String(referenceSetId || '').trim()
    if (!id) throw new Error('reference_set_id is empty.')
    const now = nowSec()
    const row = this.db.prepare('SELECT * FROM upload_sessions WHERE reference_set_id = ?').get(id)
    if (!row || !this._assertOwnerMatchesRow(row, norm) || row.status === 'revoked') {
      throw new Error(`Reference set "${id}" was not found or is no longer authorized. Nothing was charged.`)
    }
    const assets = this.db.prepare(`
      SELECT * FROM upload_assets
      WHERE session_id = ? AND status = 'verified'
      ORDER BY slot_index ASC
    `).all(row.session_id)
    if (assets.length === 0) {
      throw new Error(`Reference set "${id}" has no verified files yet. Ask the user to finish uploading before generating — nothing was charged.`)
    }
    const resolved = []
    for (const a of assets) {
      if (Number(a.public_expires_at) <= now + this.safetyMarginSec) {
        throw new Error(`Reference file "${a.asset_id}" in set "${id}" has expired. Start a new upload link — nothing was charged.`)
      }
      resolved.push({
        assetId: a.asset_id,
        slotIndex: Number(a.slot_index),
        kind: a.kind,
        role: a.role || '',
        filename: a.filename || '',
        mimeType: a.mime_type,
        size: Number(a.verified_size ?? a.expected_size),
        width: a.width ? Number(a.width) : null,
        height: a.height ? Number(a.height) : null,
        durationSec: a.duration_sec ? Number(a.duration_sec) : null,
        objectKey: a.object_key || null,
        etag: a.etag || '',
        publicUrl: decryptSecret(a.encrypted_public_url, this.secret),
        putExpiresAt: Number(a.put_expires_at),
        publicExpiresAt: Number(a.public_expires_at),
      })
    }
    return {
      sessionId: row.session_id,
      referenceSetId: row.reference_set_id,
      setVersion: Number(row.set_version),
      assets: resolved,
    }
  }

  resolveAssetRefForOwner({ assetRef, auth }) {
    const assetId = parseAssetIdFromRef(assetRef)
    if (!assetId) throw new Error(`Invalid asset reference "${assetRef}".`)
    const norm = this._normalizeAuth(auth)
    const now = nowSec()
    const row = this.db.prepare(`
      SELECT a.*, s.auth_type, s.grant_id AS sess_grant_id, s.owner_hash AS sess_owner_hash,
             s.encrypted_api_key, s.status AS sess_status
      FROM upload_assets a
      JOIN upload_sessions s ON s.session_id = a.session_id
      WHERE a.asset_id = ?
    `).get(assetId)
    if (!row || row.sess_status === 'revoked' || row.status !== 'verified') {
      throw new Error(`Reference asset "${assetId}" was not found or is not verified. Nothing was charged.`)
    }
    const sessionLike = {
      auth_type: row.auth_type,
      grant_id: row.sess_grant_id,
      owner_hash: row.sess_owner_hash,
      encrypted_api_key: row.encrypted_api_key,
    }
    if (!this._assertOwnerMatchesRow(sessionLike, norm)) {
      throw new Error(`Reference asset "${assetId}" is not owned by the current authorization. Nothing was charged.`)
    }
    if (Number(row.public_expires_at) <= now + this.safetyMarginSec) {
      throw new Error(`Reference asset "${assetId}" has expired. Start a new upload link — nothing was charged.`)
    }
    return {
      assetId: row.asset_id,
      slotIndex: Number(row.slot_index),
      kind: row.kind,
      role: row.role || '',
      filename: row.filename || '',
      mimeType: row.mime_type,
      size: Number(row.verified_size ?? row.expected_size),
      width: row.width ? Number(row.width) : null,
      height: row.height ? Number(row.height) : null,
      durationSec: row.duration_sec ? Number(row.duration_sec) : null,
      objectKey: row.object_key || null,
      etag: row.etag || '',
      publicUrl: decryptSecret(row.encrypted_public_url, this.secret),
      putExpiresAt: Number(row.put_expires_at),
      publicExpiresAt: Number(row.public_expires_at),
    }
  }

  cleanupExpired() {
    if (this.closed) return
    const now = nowSec()
    // Wipe short-lived direct keys & cookies once upload sessions expire, while keeping
    // verified asset rows readable until public_expires_at (up to 20h) so chats can finish.
    this.db.prepare(`
      UPDATE upload_sessions
      SET encrypted_api_key = NULL,
          exchange_token_hash = NULL,
          cookie_hash = NULL,
          csrf_token = NULL,
          status = CASE WHEN status IN ('created', 'claimed') THEN 'expired' ELSE status END,
          updated_at = ?
      WHERE expires_at < ?
        AND (encrypted_api_key IS NOT NULL OR exchange_token_hash IS NOT NULL OR cookie_hash IS NOT NULL OR status IN ('created', 'claimed'))
    `).run(now, now)
    this.db.prepare('DELETE FROM upload_assets WHERE public_expires_at < ?').run(now - 300)
    this.db.prepare(`
      DELETE FROM upload_sessions
      WHERE expires_at < ?
        AND session_id NOT IN (SELECT DISTINCT session_id FROM upload_assets)
    `).run(now - 3600)
    this.db.prepare('DELETE FROM upload_mint_log WHERE ts < ?').run(now - 86400 - 300)
  }
}
