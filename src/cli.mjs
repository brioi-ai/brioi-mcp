#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { createBrioiMcpServer, SERVER_NAME, SERVER_VERSION } from './server.mjs'
import { getBundledMediaCatalog } from './catalog.mjs'

async function runSelfTest() {
  const catalog = getBundledMediaCatalog()
  const server = createBrioiMcpServer({ mode: 'stdio', apiKey: '' })
  if (!server || !Array.isArray(catalog?.models) || catalog.models.length < 10) {
    throw new Error('Self-test failed: server or media catalog invalid')
  }
  console.log(JSON.stringify({
    ok: true,
    name: SERVER_NAME,
    version: SERVER_VERSION,
    bundledMediaModels: catalog.models.length,
    remoteEndpoints: {
      mcp: 'https://mcp.brioi.com/mcp',
      public: 'https://mcp.brioi.com/public',
    },
  }))
}

async function main() {
  const args = process.argv.slice(2)
  if (args.includes('--version') || args.includes('-v')) {
    console.log(`${SERVER_NAME} ${SERVER_VERSION}`)
    return
  }
  if (args.includes('--help') || args.includes('-h')) {
    console.log([
      `${SERVER_NAME} v${SERVER_VERSION} — Official Brioi MCP Server`,
      '',
      'Usage:',
      '  node brioi-mcp-stdio.mjs             Start local stdio MCP server',
      '  node brioi-mcp-stdio.mjs --self-test Run offline sanity check',
      '',
      'Hosted Remote MCP (zero-install, OAuth 2.1):',
      '  https://mcp.brioi.com/mcp        Full tools (OAuth 2.1 or Bearer sk- API key)',
      '  https://mcp.brioi.com/public     Zero-auth public live pricing, docs & status',
      '',
      'Environment (stdio mode):',
      '  BRIOI_API_KEY    Optional Brioi sk-... API key for generation & balance tools',
      '  BRIOI_BASE_URL   Optional gateway URL (default: https://vip.brioi.com)',
      '  BRIOI_MEDIA_DIR  Optional save folder (default: ~/Downloads/BrioiMedia)',
    ].join('\n'))
    return
  }
  if (args.includes('--self-test')) {
    await runSelfTest()
    return
  }

  const server = createBrioiMcpServer({ mode: 'stdio' })
  const transport = new StdioServerTransport()
  await server.connect(transport)
}

main().catch((err) => {
  console.error(`[${SERVER_NAME}] fatal:`, err?.message || err)
  process.exit(1)
})
