import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { decryptSecret, encryptSecret, isAllowedRedirectUri, OAuthStore } from '../src/oauth.mjs'

test('AES-256-GCM encryption round-trip and tamper resistance', () => {
  const secret = 'super-strong-test-secret-key-for-brioi-mcp'
  const ct = encryptSecret('sk-test-brioi-1234567890', secret)
  assert.equal(decryptSecret(ct, secret), 'sk-test-brioi-1234567890')
  const parts = ct.split('.')
  const tamperedChar = parts[2][0] === 'A' ? 'B' : 'A'
  assert.throws(() => decryptSecret(`${parts[0]}.${parts[1]}.${tamperedChar}${parts[2].slice(1)}`, secret))
  assert.throws(() => decryptSecret(ct, 'wrong-secret-key-for-brioi-mcp'))
})

test('redirect_uri whitelist blocks unsafe schemes and non-loopback HTTP', () => {
  assert.equal(isAllowedRedirectUri('http://127.0.0.1:45678/callback'), true)
  assert.equal(isAllowedRedirectUri('http://localhost:3000/cb'), true)
  assert.equal(isAllowedRedirectUri('https://claude.ai/api/mcp/auth_callback'), true)
  assert.equal(isAllowedRedirectUri('cursor://anysphere.cursor-mcp/oauth/callback'), true)
  assert.equal(isAllowedRedirectUri('http://evil.example.com/cb'), false)
  assert.equal(isAllowedRedirectUri('javascript:alert(1)'), false)
  assert.equal(isAllowedRedirectUri('data:text/html,hi'), false)
})

test('full OAuth 2.1 DCR -> authorize -> complete -> PKCE token -> refresh -> revoke', () => {
  const store = new OAuthStore({ dbPath: ':memory:', secret: 'unit-test-master-secret-32-bytes-ok' })
  try {
    const client = store.registerClient({
      client_name: 'Claude Code',
      redirect_uris: ['http://127.0.0.1:9999/callback'],
    })
    assert.ok(client.client_id.startsWith('brioi_cli_'))

    const verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk-extra-entropy-123456'
    const challenge = createHash('sha256').update(verifier).digest('base64url')

    const tx = store.createAuthorizeTx({
      client_id: client.client_id,
      redirect_uri: 'http://127.0.0.1:9999/callback',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: 'xyz-state',
      scope: 'mcp',
    })
    assert.equal(store.getTxSummary(tx.tx_id).client_name, 'Claude Code')

    const completed = store.completeTx({
      tx_id: tx.tx_id,
      api_key: 'sk-brioi-real-secret-token-value',
      token_name: 'MCP · Claude Code',
      username: 'alice',
    })
    const cbUrl = new URL(completed.redirect_to)
    assert.equal(cbUrl.searchParams.get('state'), 'xyz-state')
    const code = cbUrl.searchParams.get('code')
    assert.ok(code.startsWith('brioi_code_'))

    // Reusing tx fails
    assert.throws(() => store.completeTx({ tx_id: tx.tx_id, api_key: 'sk-brioi-real-secret-token-value' }))

    // Wrong verifier fails PKCE
    assert.throws(() => store.exchangeAuthorizationCode({
      code,
      code_verifier: 'wrong-verifier',
      redirect_uri: 'http://127.0.0.1:9999/callback',
      client_id: client.client_id,
    }))

    // Correct verifier succeeds
    const tok = store.exchangeAuthorizationCode({
      code,
      code_verifier: verifier,
      redirect_uri: 'http://127.0.0.1:9999/callback',
      client_id: client.client_id,
    })
    assert.ok(tok.access_token.startsWith('brioi_at_'))
    assert.ok(tok.refresh_token.startsWith('brioi_rt_'))

    // Reusing code fails
    assert.throws(() => store.exchangeAuthorizationCode({
      code,
      code_verifier: verifier,
      redirect_uri: 'http://127.0.0.1:9999/callback',
      client_id: client.client_id,
    }))

    // Resolving opaque access token yields decrypted Brioi sk- key
    const resolved = store.resolveAccessToken(tok.access_token)
    assert.equal(resolved.authType, 'oauth')
    assert.equal(resolved.apiKey, 'sk-brioi-real-secret-token-value')

    // Direct sk- passthrough also works
    const direct = store.resolveAccessToken('sk-direct-passthrough-key')
    assert.equal(direct.authType, 'api_key')
    assert.equal(direct.apiKey, 'sk-direct-passthrough-key')

    // Refresh rotates tokens
    const refreshed = store.exchangeRefreshToken({ refresh_token: tok.refresh_token, client_id: client.client_id })
    assert.notEqual(refreshed.access_token, tok.access_token)
    assert.equal(store.resolveAccessToken(tok.access_token), null)
    assert.equal(store.resolveAccessToken(refreshed.access_token).apiKey, 'sk-brioi-real-secret-token-value')

    // Revoke kills token immediately
    store.revokeToken(refreshed.access_token)
    assert.equal(store.resolveAccessToken(refreshed.access_token), null)

    // Denial flow redirects with error=access_denied and consumes tx
    const denyTx = store.createAuthorizeTx({
      client_id: client.client_id,
      redirect_uri: 'http://127.0.0.1:9999/callback',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: 'deny-state-1',
      scope: 'mcp',
    })
    const denied = store.denyTx(denyTx.tx_id)
    const denyUrl = new URL(denied.redirect_to)
    assert.equal(denyUrl.searchParams.get('error'), 'access_denied')
    assert.equal(denyUrl.searchParams.get('state'), 'deny-state-1')
    assert.throws(() => store.denyTx(denyTx.tx_id))
  } finally {
    store.close()
  }
})

test('Skill Device Auth: start -> lookup -> complete -> atomic burn-after-read poll + deny', async () => {
  const { createBrioiHttpApp } = await import('../src/http-server.mjs')
  const app = createBrioiHttpApp({
    publicOrigin: 'http://127.0.0.1:0',
    consentUrl: 'https://vip.brioi.com/oauth/mcp',
    skillConsentUrl: 'https://vip.brioi.com/oauth/skill',
    verifyKeyOnline: false,
  })
  const server = app.server
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    // 1. Start device auth with aff code
    const startRes = await fetch(`${base}/skill/device/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientName: 'WorkBuddy Skill', target: 'workbuddy', aff: 'dy01' }),
    })
    assert.equal(startRes.status, 200)
    const started = await startRes.json()
    assert.ok(started.deviceCode.startsWith('brioi_dev_'))
    assert.match(started.userCode, /^[A-Z0-9]{4}-[A-Z0-9]{4}$/)
    assert.equal(started.verificationUrl, `https://vip.brioi.com/oauth/skill?code=${started.userCode}&aff=dy01`)
    assert.equal(started.expiresIn, 86400)
    const ttlDeltaMs = Date.parse(started.expiresAt) - Date.now()
    assert.ok(ttlDeltaMs > 86300_000 && ttlDeltaMs <= 86405_000, `expected ~24h TTL, got ${ttlDeltaMs}ms`)

    // 2. Poll before approval -> pending
    const p1 = await (await fetch(`${base}/skill/device/poll`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceCode: started.deviceCode }),
    })).json()
    assert.equal(p1.status, 'pending')

    // 3. Info lookup works with normalized code
    const infoRes = await fetch(`${base}/skill/device/info/${started.userCode.toLowerCase().replace('-', '')}`, {
      headers: { Origin: 'https://vip.brioi.com' },
    })
    assert.equal(infoRes.status, 200)
    const info = await infoRes.json()
    assert.equal(info.client_name, 'WorkBuddy Skill')
    assert.equal(info.status, 'pending')

    // 3b. Malformed percent-encoding returns 400 (never 500)
    const badInfo = await fetch(`${base}/skill/device/info/%ZZ`, {
      headers: { Origin: 'https://vip.brioi.com' },
    })
    assert.equal(badInfo.status, 400)

    // 4. Wrong origin rejected with 403
    const badOrigin = await fetch(`${base}/skill/device/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example.com' },
      body: JSON.stringify({ code: started.userCode, api_key: 'sk-brioi-skill-secret-123456' }),
    })
    assert.equal(badOrigin.status, 403)

    // 5. Consent origin completes authorization
    const okComp = await fetch(`${base}/skill/device/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://vip.brioi.com' },
      body: JSON.stringify({
        code: started.userCode,
        api_key: 'sk-brioi-skill-secret-123456',
        token_name: 'Skill · WorkBuddy · abc',
        username: 'demo',
        group: 'auto',
      }),
    })
    assert.equal(okComp.status, 200)

    // 6. First poll returns key; second poll returns claimed with NO key (burn-after-read)
    const p2 = await (await fetch(`${base}/skill/device/poll`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceCode: started.deviceCode }),
    })).json()
    assert.equal(p2.status, 'approved')
    assert.equal(p2.apiKeyFull, 'sk-brioi-skill-secret-123456')
    assert.equal(p2.group, 'auto')

    const p3 = await (await fetch(`${base}/skill/device/poll`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceCode: started.deviceCode }),
    })).json()
    assert.equal(p3.status, 'claimed')
    assert.equal(p3.apiKeyFull, undefined)

    // 7. Deny flow marks denied
    const s2 = await (await fetch(`${base}/skill/device/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientName: 'Codex Skill', target: 'codex' }),
    })).json()
    const dRes = await fetch(`${base}/skill/device/deny`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://vip.brioi.com' },
      body: JSON.stringify({ code: s2.userCode }),
    })
    assert.equal(dRes.status, 200)
    const pDenied = await (await fetch(`${base}/skill/device/poll`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceCode: s2.deviceCode }),
    })).json()
    assert.equal(pDenied.status, 'denied')

    // 8. Affiliate code is persisted server-side and returned by /skill/device/info/:code
    //    so Windows browser URL truncation (?code=... without &aff=...) still recovers attribution.
    const sAff = await (await fetch(`${base}/skill/device/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientName: 'WorkBuddy Skill', target: 'workbuddy', aff: 'ggg' }),
    })).json()
    assert.ok(sAff.verificationUrl.endsWith(`code=${sAff.userCode}&aff=ggg`))
    const infoAff = await (await fetch(`${base}/skill/device/info/${sAff.userCode}`, {
      headers: { Origin: 'https://vip.brioi.com' },
    })).json()
    assert.equal(infoAff.aff, 'ggg')

    // 9. Invalid aff is rejected and omitted from both verificationUrl and info response
    const sBadAff = await (await fetch(`${base}/skill/device/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientName: 'WorkBuddy Skill', target: 'workbuddy', aff: 'bad code&x=1' }),
    })).json()
    assert.ok(!sBadAff.verificationUrl.includes('aff='))
    const infoBadAff = await (await fetch(`${base}/skill/device/info/${sBadAff.userCode}`, {
      headers: { Origin: 'https://vip.brioi.com' },
    })).json()
    assert.equal(infoBadAff.aff, undefined)
  } finally {
    await new Promise((r) => server.close(r))
    app.store.close()
  }
})

test('OAuthStore migrates legacy skill_device_tx table missing aff column', async () => {
  const { DatabaseSync } = await import('node:sqlite')
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = mkdtempSync(join(tmpdir(), 'brioi-mcp-mig-'))
  const dbPath = join(dir, 'oauth.db')
  try {
    const legacyDb = new DatabaseSync(dbPath)
    legacyDb.exec(`
      CREATE TABLE skill_device_tx (
        device_hash TEXT PRIMARY KEY,
        user_code TEXT UNIQUE NOT NULL,
        client_name TEXT NOT NULL,
        target TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        encrypted_api_key TEXT,
        token_name TEXT,
        username TEXT,
        token_group TEXT,
        token_expires_at INTEGER,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
    `)
    legacyDb.close()

    const migrated = new OAuthStore({ dbPath, secret: 'migration-test-secret-key-32bytes!' })
    try {
      const tx = migrated.createSkillDeviceTx({ client_name: 'WorkBuddy Skill', target: 'workbuddy', aff: 'ggg' })
      assert.equal(tx.aff, 'ggg')
      const info = migrated.getSkillDeviceByCode(tx.user_code)
      assert.equal(info.aff, 'ggg')
    } finally {
      migrated.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
