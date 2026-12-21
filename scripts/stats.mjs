#!/usr/bin/env node
import { existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { McpTelemetry } from '../src/telemetry.mjs'

const args = process.argv.slice(2)
let days = 7
let asJson = false
let dbPath = process.env.MCP_DB_PATH || '/var/lib/brioi-mcp/oauth.db'

for (let i = 0; i < args.length; i++) {
  if (args[i] === '--days' && args[i + 1]) {
    days = Number(args[++i])
  } else if (args[i] === '--db' && args[i + 1]) {
    dbPath = args[++i]
  } else if (args[i] === '--json') {
    asJson = true
  }
}

if (!existsSync(dbPath)) {
  console.error(`DB not found: ${dbPath}`)
  process.exit(1)
}

const db = new DatabaseSync(dbPath)
const telemetry = new McpTelemetry(db)
const summary = telemetry.summarize({ days })
db.close()

if (asJson) {
  console.log(JSON.stringify(summary, null, 2))
  process.exit(0)
}

const { totals, oauthFunnel, syncJobs } = summary
console.log(`=== Brioi MCP 运营统计（近 ${summary.windowDays} 天，自 ${summary.sinceDay}）===`)
console.log(
  `总调用: ${totals.toolCalls}（/mcp ${totals.remoteCalls} | /public ${totals.publicCalls}）| 错误: ${totals.toolErrors} | 待续取: ${totals.toolPending} | 活跃 Key: ${totals.activeOwners} | 401: ${totals.http401}`,
)
console.log(
  `OAuth 漏斗: 发起 ${oauthFunnel.authorize} -> 授权完成 ${oauthFunnel.complete}（拒绝 ${oauthFunnel.deny}）-> 换票 ${oauthFunnel.tokenExchange} | 续期 ${oauthFunnel.refresh}`,
)
console.log(
  `托管同步图(mcp_sync): 超40s转异步 ${syncJobs.handoffs} | 后台完成 ${syncJobs.completed} | 失败 ${syncJobs.failed} | 交付失败 ${syncJobs.deliveryFailed}`,
)

if (summary.byDay.length > 0) {
  console.log('\n[按日趋势]')
  for (const d of summary.byDay) {
    console.log(`  ${d.day}  calls=${d.calls}  err=${d.errors}  owners=${d.owners}  oauth=${d.oauthCompletes}  sync_handoff=${d.syncHandoffs}`)
  }
}
if (summary.byTool.length > 0) {
  console.log('\n[热门工具]')
  for (const t of summary.byTool) {
    console.log(`  ${t.tool.padEnd(20)} total=${t.total}  ok=${t.ok}  pending=${t.pending}  err=${t.error}  avg=${t.avgMs}ms`)
  }
}
if (summary.byModel.length > 0) {
  console.log('\n[热门模型]')
  for (const m of summary.byModel) {
    console.log(`  ${m.model.padEnd(28)} total=${m.total}  ok=${m.ok}  pending=${m.pending}  err=${m.error}`)
  }
}
if (summary.byClient.length > 0) {
  console.log('\n[客户端分布]')
  for (const c of summary.byClient) {
    console.log(`  ${c.client.padEnd(18)} calls=${c.total}  owners=${c.owners}`)
  }
}
