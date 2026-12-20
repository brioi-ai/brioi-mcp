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
