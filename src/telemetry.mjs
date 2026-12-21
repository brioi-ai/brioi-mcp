import { createHash } from 'node:crypto'

const DEFAULT_RETENTION_DAYS = 90

function nowSec() {
  return Math.floor(Date.now() / 1000)
}

function cstDay(epochSec = nowSec()) {
  const shifted = new Date((epochSec + 8 * 3600) * 1000)
  return shifted.toISOString().slice(0, 10)
}

export function hashOwner(apiKey) {
  if (!apiKey) return 'anon'
  return createHash('sha256').update(String(apiKey)).digest('hex').slice(0, 16)
}

export function normalizeClientUa(rawUa) {
  const ua = String(rawUa || '').trim()
  if (!ua) return 'unknown'
  const rules = [
    [/codex/i, 'Codex'],
    [/claude-code|claude code/i, 'Claude Code'],
    [/claude/i, 'Claude'],
    [/cursor/i, 'Cursor'],
    [/windsurf/i, 'Windsurf'],
    [/vscode|visual studio code/i, 'VS Code'],
    [/opencode/i, 'OpenCode'],
    [/cline|roo/i, 'Cline/Roo'],
    [/bot|crawler|spider|prober|mcpbeat|wellknown/i, 'bot'],
    [/^curl\//i, 'curl'],
    [/^node(?:-fetch)?\b|^undici\b/i, 'node'],
    [/^python/i, 'python'],
  ]
  for (const [re, label] of rules) {
    if (re.test(ua)) return label
  }
  return ua.split(/[\s/]+/)[0].slice(0, 32) || 'other'
}

export class McpTelemetry {
  constructor(db, { retentionDays = DEFAULT_RETENTION_DAYS } = {}) {
    this.db = db
    this.retentionDays = retentionDays
    this.closed = false

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS mcp_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        day TEXT NOT NULL,
        event_type TEXT NOT NULL,
        endpoint TEXT NOT NULL DEFAULT '',
        tool_name TEXT NOT NULL DEFAULT '',
        model TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'ok',
        owner_hash TEXT NOT NULL DEFAULT 'anon',
        client_ua TEXT NOT NULL DEFAULT '',
        duration_ms INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_mcp_events_ts ON mcp_events(ts);
      CREATE INDEX IF NOT EXISTS idx_mcp_events_day_type ON mcp_events(day, event_type);
    `)
  }

  close() {
    this.closed = true
  }

  record({
    eventType,
    endpoint = '',
    toolName = '',
    model = '',
    status = 'ok',
    apiKey = '',
    ownerHash = '',
    clientUa = '',
    durationMs = 0,
    ts = nowSec(),
  }) {
    if (this.closed || !eventType) return
    try {
      const owner = ownerHash || hashOwner(apiKey)
      const dur = Number.isFinite(durationMs) && durationMs >= 0 ? Math.round(durationMs) : 0
      this.db.prepare(`
        INSERT INTO mcp_events (ts, day, event_type, endpoint, tool_name, model, status, owner_hash, client_ua, duration_ms)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        ts,
        cstDay(ts),
        String(eventType).slice(0, 32),
        String(endpoint || '').slice(0, 48),
        String(toolName || '').slice(0, 48),
        String(model || '').slice(0, 64),
        String(status || 'ok').slice(0, 24),
        String(owner).slice(0, 16),
        normalizeClientUa(clientUa),
        dur,
      )
    } catch {
      // Telemetry must never interrupt MCP or OAuth traffic.
    }
  }

  cleanupExpired() {
    if (this.closed) return
    const cutoff = nowSec() - this.retentionDays * 86400
    try {
      this.db.prepare('DELETE FROM mcp_events WHERE ts < ?').run(cutoff)
    } catch {}
  }

  summarize({ days = 7 } = {}) {
    const cleanDays = Math.max(1, Math.min(90, Math.floor(Number(days) || 7)))
    const cutoff = nowSec() - cleanDays * 86400
    const sinceDay = cstDay(cutoff)

    const totalsRow = this.db.prepare(`
      SELECT
        SUM(CASE WHEN event_type = 'tool_call' THEN 1 ELSE 0 END) AS tool_calls,
        SUM(CASE WHEN event_type = 'tool_call' AND status = 'error' THEN 1 ELSE 0 END) AS tool_errors,
        SUM(CASE WHEN event_type = 'tool_call' AND status = 'pending' THEN 1 ELSE 0 END) AS tool_pending,
        SUM(CASE WHEN event_type = 'tool_call' AND endpoint = '/mcp' THEN 1 ELSE 0 END) AS remote_calls,
        SUM(CASE WHEN event_type = 'tool_call' AND endpoint = '/public' THEN 1 ELSE 0 END) AS public_calls,
        SUM(CASE WHEN event_type = 'http_401' THEN 1 ELSE 0 END) AS http_401,
        COUNT(DISTINCT CASE WHEN event_type = 'tool_call' AND owner_hash != 'anon' THEN owner_hash END) AS active_owners
      FROM mcp_events
      WHERE ts >= ?
    `).get(cutoff)

    const oauthRow = this.db.prepare(`
      SELECT
        SUM(CASE WHEN event_type = 'oauth_authorize' THEN 1 ELSE 0 END) AS authorize,
        SUM(CASE WHEN event_type = 'oauth_complete' THEN 1 ELSE 0 END) AS complete,
        SUM(CASE WHEN event_type = 'oauth_deny' THEN 1 ELSE 0 END) AS deny,
        SUM(CASE WHEN event_type = 'oauth_token' THEN 1 ELSE 0 END) AS token_exchange,
        SUM(CASE WHEN event_type = 'oauth_refresh' THEN 1 ELSE 0 END) AS refresh
      FROM mcp_events
      WHERE ts >= ?
    `).get(cutoff)

    const syncRow = this.db.prepare(`
      SELECT
        SUM(CASE WHEN event_type = 'sync_handoff' THEN 1 ELSE 0 END) AS handoffs,
        SUM(CASE WHEN event_type = 'sync_complete' THEN 1 ELSE 0 END) AS completed,
        SUM(CASE WHEN event_type = 'sync_failed' THEN 1 ELSE 0 END) AS failed,
        SUM(CASE WHEN event_type = 'sync_delivery_failed' THEN 1 ELSE 0 END) AS delivery_failed
      FROM mcp_events
      WHERE ts >= ?
    `).get(cutoff)

    const byTool = this.db.prepare(`
      SELECT
        tool_name AS tool,
        COUNT(*) AS total,
        SUM(CASE WHEN status = 'ok' THEN 1 ELSE 0 END) AS ok,
        SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending,
        SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) AS error,
        CAST(ROUND(AVG(duration_ms)) AS INTEGER) AS avg_ms
      FROM mcp_events
      WHERE ts >= ? AND event_type = 'tool_call' AND tool_name != ''
      GROUP BY tool_name
      ORDER BY total DESC
      LIMIT 20
    `).all(cutoff)

    const byModel = this.db.prepare(`
      SELECT
        model,
        COUNT(*) AS total,
        SUM(CASE WHEN status = 'ok' THEN 1 ELSE 0 END) AS ok,
        SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending,
        SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) AS error
      FROM mcp_events
      WHERE ts >= ? AND event_type = 'tool_call' AND model != ''
      GROUP BY model
      ORDER BY total DESC
      LIMIT 20
    `).all(cutoff)

    const byClient = this.db.prepare(`
      SELECT
        client_ua AS client,
        COUNT(*) AS total,
        COUNT(DISTINCT CASE WHEN owner_hash != 'anon' THEN owner_hash END) AS owners
      FROM mcp_events
      WHERE ts >= ? AND event_type = 'tool_call'
      GROUP BY client_ua
      ORDER BY total DESC
      LIMIT 15
    `).all(cutoff)

    const byDay = this.db.prepare(`
      SELECT
        day,
        SUM(CASE WHEN event_type = 'tool_call' THEN 1 ELSE 0 END) AS calls,
        SUM(CASE WHEN event_type = 'tool_call' AND status = 'error' THEN 1 ELSE 0 END) AS errors,
        COUNT(DISTINCT CASE WHEN event_type = 'tool_call' AND owner_hash != 'anon' THEN owner_hash END) AS owners,
        SUM(CASE WHEN event_type = 'oauth_complete' THEN 1 ELSE 0 END) AS oauth_completes,
        SUM(CASE WHEN event_type = 'sync_handoff' THEN 1 ELSE 0 END) AS sync_handoffs
      FROM mcp_events
      WHERE ts >= ?
      GROUP BY day
      ORDER BY day DESC
      LIMIT 31
    `).all(cutoff)

    const n = (v) => Number(v || 0)
    return {
      windowDays: cleanDays,
      sinceDay,
      totals: {
        toolCalls: n(totalsRow?.tool_calls),
        toolErrors: n(totalsRow?.tool_errors),
        toolPending: n(totalsRow?.tool_pending),
        remoteCalls: n(totalsRow?.remote_calls),
        publicCalls: n(totalsRow?.public_calls),
        http401: n(totalsRow?.http_401),
        activeOwners: n(totalsRow?.active_owners),
      },
      oauthFunnel: {
        authorize: n(oauthRow?.authorize),
        complete: n(oauthRow?.complete),
        deny: n(oauthRow?.deny),
        tokenExchange: n(oauthRow?.token_exchange),
        refresh: n(oauthRow?.refresh),
      },
      syncJobs: {
        handoffs: n(syncRow?.handoffs),
        completed: n(syncRow?.completed),
        failed: n(syncRow?.failed),
        deliveryFailed: n(syncRow?.delivery_failed),
      },
      byTool: byTool.map((r) => ({ tool: r.tool, total: n(r.total), ok: n(r.ok), pending: n(r.pending), error: n(r.error), avgMs: n(r.avg_ms) })),
      byModel: byModel.map((r) => ({ model: r.model, total: n(r.total), ok: n(r.ok), pending: n(r.pending), error: n(r.error) })),
      byClient: byClient.map((r) => ({ client: r.client, total: n(r.total), owners: n(r.owners) })),
      byDay: byDay.map((r) => ({ day: r.day, calls: n(r.calls), errors: n(r.errors), owners: n(r.owners), oauthCompletes: n(r.oauth_completes), syncHandoffs: n(r.sync_handoffs) })),
    }
  }
}
