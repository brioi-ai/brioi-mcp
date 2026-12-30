import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { sanitizeErrorText } from './brioi-client.mjs'

const DEFAULT_JOB_TTL_SEC = 20 * 60 * 60 // 20 hours (matches media.brioi.com presigned URL TTL)
const DEFAULT_MAX_GLOBAL_CONCURRENT = 12
const DEFAULT_MAX_OWNER_CONCURRENT = 4
const DEFAULT_MAX_GLOBAL_SUBMIT_HANDOFFS = 50
const DEFAULT_MAX_OWNER_SUBMIT_HANDOFFS = 10

function nowSec() {
  return Math.floor(Date.now() / 1000)
}

function sha256Hex(str) {
  return createHash('sha256').update(String(str)).digest('hex')
}

function sameHash(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8')
  const bufB = Buffer.from(String(b || ''), 'utf8')
  return bufA.length > 0 && bufA.length === bufB.length && timingSafeEqual(bufA, bufB)
}

export class SyncJobManager {
  constructor(db, {
    ttlSec = DEFAULT_JOB_TTL_SEC,
    maxGlobalConcurrent = DEFAULT_MAX_GLOBAL_CONCURRENT,
    maxOwnerConcurrent = DEFAULT_MAX_OWNER_CONCURRENT,
    maxGlobalSubmitHandoffs = DEFAULT_MAX_GLOBAL_SUBMIT_HANDOFFS,
    maxOwnerSubmitHandoffs = DEFAULT_MAX_OWNER_SUBMIT_HANDOFFS,
    onEvent = null,
  } = {}) {
    this.db = db
    this.ttlSec = ttlSec
    this.maxGlobalConcurrent = maxGlobalConcurrent
    this.maxOwnerConcurrent = maxOwnerConcurrent
    this.maxGlobalSubmitHandoffs = maxGlobalSubmitHandoffs
    this.maxOwnerSubmitHandoffs = maxOwnerSubmitHandoffs
    this.onEvent = typeof onEvent === 'function' ? onEvent : null
    this.running = new Map() // jobId -> Promise<void> (sync image renders)
    this.activeByOwner = new Map() // ownerHash -> number
    this.runningSubmits = new Map() // jobId -> Promise<void> (lazy async submit handoffs)
    this.activeSubmitsByOwner = new Map() // ownerHash -> number
    this.closed = false

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sync_jobs (
        job_id TEXT PRIMARY KEY,
        owner_hash TEXT NOT NULL,
        model TEXT NOT NULL,
        kind TEXT NOT NULL,
        status TEXT NOT NULL,
        urls_json TEXT NOT NULL DEFAULT '[]',
        inline_json TEXT,
        delegated_task_id TEXT,
        error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_sync_jobs_expires ON sync_jobs(expires_at);
    `)

    const cols = this.db.prepare('PRAGMA table_info(sync_jobs)').all().map((c) => c.name)
    if (!cols.includes('delegated_task_id')) {
      this.db.exec('ALTER TABLE sync_jobs ADD COLUMN delegated_task_id TEXT')
    }

    // Any row still marked pending in SQLite at startup belonged to an earlier process.
    const now = nowSec()
    this.db.prepare(`
      UPDATE sync_jobs
      SET status = 'failed',
          error = 'Server restarted while task was in progress. Check https://vip.brioi.com/usage-logs before retrying.',
          updated_at = ?
      WHERE status = 'pending'
    `).run(now)
  }

  close() {
    this.closed = true
  }

  cleanupExpired() {
    if (this.closed) return
    this.db.prepare("DELETE FROM sync_jobs WHERE expires_at < ? AND status != 'pending'").run(nowSec())
  }

  startJob({ apiKey, model, kind = 'image', runner }) {
    if (this.closed) throw new Error('Server is shutting down')
    const ownerHash = sha256Hex(apiKey)
    if (this.running.size >= this.maxGlobalConcurrent) {
      throw Object.assign(new Error('Server busy: too many concurrent image renders in flight. Please retry shortly.'), { status: 429 })
    }
    const ownerCount = this.activeByOwner.get(ownerHash) || 0
    if (ownerCount >= this.maxOwnerConcurrent) {
      throw Object.assign(new Error(`Too many concurrent image renders for this key (limit ${this.maxOwnerConcurrent}). Poll existing pendingTaskIds with get_task first.`), { status: 429 })
    }

    const jobId = `mcp_sync:${randomBytes(16).toString('base64url')}`
    const now = nowSec()
    this.db.prepare(`
      INSERT INTO sync_jobs (job_id, owner_hash, model, kind, status, urls_json, inline_json, error, created_at, updated_at, expires_at)
      VALUES (?, ?, ?, ?, 'pending', '[]', NULL, NULL, ?, ?, ?)
    `).run(jobId, ownerHash, String(model || ''), String(kind || 'image'), now, now, now + this.ttlSec)

    this.activeByOwner.set(ownerHash, ownerCount + 1)
    const startedMs = Date.now()

    const promise = (async () => {
      try {
        const outcome = await runner(jobId)
        if (this.closed) return
        const status = outcome?.status || 'failed'
        const urls = Array.isArray(outcome?.urls) ? outcome.urls : []
        const inlineBlocks = Array.isArray(outcome?.inlineBlocks) && outcome.inlineBlocks.length > 0
          ? JSON.stringify(outcome.inlineBlocks)
          : null
        const error = outcome?.error ? String(outcome.error).slice(0, 600) : null
        this.db.prepare(`
          UPDATE sync_jobs
          SET status = ?, urls_json = ?, inline_json = ?, error = ?, updated_at = ?
          WHERE job_id = ?
        `).run(status, JSON.stringify(urls), inlineBlocks, error, nowSec(), jobId)
        this.onEvent?.({
          eventType: status === 'completed' ? 'sync_complete' : status === 'delivery_failed' ? 'sync_delivery_failed' : 'sync_failed',
          model: String(model || ''),
          status,
          ownerHash: ownerHash.slice(0, 16),
          durationMs: Date.now() - startedMs,
        })
      } catch (err) {
        if (this.closed) return
        const message = String(err?.message || err || 'Image generation failed').slice(0, 600)
        this.db.prepare(`
          UPDATE sync_jobs
          SET status = 'failed', error = ?, updated_at = ?
          WHERE job_id = ?
        `).run(message, nowSec(), jobId)
        this.onEvent?.({
          eventType: 'sync_failed',
          model: String(model || ''),
          status: 'failed',
          ownerHash: ownerHash.slice(0, 16),
          durationMs: Date.now() - startedMs,
        })
      } finally {
        this.running.delete(jobId)
        const left = (this.activeByOwner.get(ownerHash) || 1) - 1
        if (left <= 0) this.activeByOwner.delete(ownerHash)
        else this.activeByOwner.set(ownerHash, left)
      }
    })()

    this.running.set(jobId, promise)
    return { jobId, promise }
  }

  // Adopt an already-in-flight async media submission (video/audio) when it exceeds the
  // client wait budget so VIP can finish its 120s failover window without client timeouts.
  adoptAsyncSubmit({ apiKey, model, kind = 'video', promise }) {
    if (this.closed) throw new Error('Server is shutting down')
    const ownerHash = sha256Hex(apiKey)
    if (this.runningSubmits.size >= this.maxGlobalSubmitHandoffs) {
      throw Object.assign(new Error('Server busy: too many slow media submissions in flight. Please retry shortly.'), { status: 429 })
    }
    const ownerCount = this.activeSubmitsByOwner.get(ownerHash) || 0
    if (ownerCount >= this.maxOwnerSubmitHandoffs) {
      throw Object.assign(new Error(`Too many pending media submissions for this key (limit ${this.maxOwnerSubmitHandoffs}). Poll existing task IDs with get_task first.`), { status: 429 })
    }

    const jobId = `mcp_sync:${randomBytes(16).toString('base64url')}`
    const now = nowSec()
    this.db.prepare(`
      INSERT INTO sync_jobs (job_id, owner_hash, model, kind, status, urls_json, inline_json, delegated_task_id, error, created_at, updated_at, expires_at)
      VALUES (?, ?, ?, ?, 'pending', '[]', NULL, NULL, NULL, ?, ?, ?)
    `).run(jobId, ownerHash, String(model || ''), String(kind || 'video'), now, now, now + this.ttlSec)

    this.activeSubmitsByOwner.set(ownerHash, ownerCount + 1)
    const startedMs = Date.now()

    const tracked = (async () => {
      try {
        const submitted = await promise
        if (this.closed) return
        const delegatedId = String(submitted?.taskId || '').trim()
        if (!delegatedId || delegatedId.startsWith('mcp_sync:')) {
          this.db.prepare(`
            UPDATE sync_jobs
            SET status = 'failed', error = ?, updated_at = ?
            WHERE job_id = ?
          `).run('Gateway did not return a valid task_id', nowSec(), jobId)
          this.onEvent?.({
            eventType: 'sync_failed',
            model: String(model || ''),
            status: 'failed',
            ownerHash: ownerHash.slice(0, 16),
            durationMs: Date.now() - startedMs,
          })
          return
        }
        this.db.prepare(`
          UPDATE sync_jobs
          SET status = 'delegated', delegated_task_id = ?, error = NULL, updated_at = ?
          WHERE job_id = ?
        `).run(delegatedId, nowSec(), jobId)
        this.onEvent?.({
          eventType: 'sync_complete',
          model: String(model || ''),
          status: 'delegated',
          ownerHash: ownerHash.slice(0, 16),
          durationMs: Date.now() - startedMs,
        })
      } catch (err) {
        if (this.closed) return
        const message = sanitizeErrorText(err?.message || err || 'Submission failed').slice(0, 600)
        this.db.prepare(`
          UPDATE sync_jobs
          SET status = 'failed', error = ?, updated_at = ?
          WHERE job_id = ?
        `).run(message, nowSec(), jobId)
        this.onEvent?.({
          eventType: 'sync_failed',
          model: String(model || ''),
          status: 'failed',
          ownerHash: ownerHash.slice(0, 16),
          durationMs: Date.now() - startedMs,
        })
      } finally {
        this.runningSubmits.delete(jobId)
        const left = (this.activeSubmitsByOwner.get(ownerHash) || 1) - 1
        if (left <= 0) this.activeSubmitsByOwner.delete(ownerHash)
        else this.activeSubmitsByOwner.set(ownerHash, left)
      }
    })()

    this.runningSubmits.set(jobId, tracked)
    return { jobId, promise: tracked }
  }

  getJob(jobId, apiKey) {
    if (this.closed) return null
    const row = this.db.prepare('SELECT * FROM sync_jobs WHERE job_id = ?').get(String(jobId || '').trim())
    if (!row || row.expires_at < nowSec()) return null
    if (!sameHash(row.owner_hash, sha256Hex(apiKey))) return null
    let urls = []
    let inlineBlocks = []
    try { urls = JSON.parse(row.urls_json || '[]') } catch {}
    try { inlineBlocks = row.inline_json ? JSON.parse(row.inline_json) : [] } catch {}
    const items = [
      ...urls.map((url) => ({ kind: 'url', url, mimeType: '' })),
      ...inlineBlocks.map((b) => ({ kind: 'inline', mimeType: b.mimeType || 'image/png', data: b.data })),
    ]
    return {
      status: row.status,
      kind: row.kind,
      model: row.model,
      taskId: row.job_id,
      delegatedTaskId: row.delegated_task_id || null,
      rawStatus: row.status === 'pending' ? (row.kind === 'image' ? 'rendering' : 'submitting') : row.status,
      urls,
      inlineBlocks,
      items,
      error: row.error || null,
    }
  }

  async waitForJob(jobId, apiKey, waitSeconds = 0, signal) {
    const current = this.getJob(jobId, apiKey)
    if (!current) {
      throw new Error(`Task not found or expired (${jobId}). Check https://vip.brioi.com/usage-logs for billing status.`)
    }
    if (current.status !== 'pending' || !(waitSeconds > 0)) return current

    const live = this.running.get(current.taskId) || this.runningSubmits.get(current.taskId)
    if (!live) return this.getJob(jobId, apiKey) || current

    const waitMs = Math.min(45, Math.max(0, Number(waitSeconds) || 0)) * 1000
    const controller = new AbortController()
    const timerSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
    try {
      await Promise.race([
        live,
        sleep(waitMs, undefined, { signal: timerSignal }).catch(() => {}),
      ])
    } finally {
      controller.abort()
    }
    return this.getJob(jobId, apiKey) || current
  }
}
