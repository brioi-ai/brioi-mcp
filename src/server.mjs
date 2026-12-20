import { isAbsolute, join } from 'node:path'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import {
  buildMediaViewUrl,
  downloadMediaUrl,
  fetchAvailableModelIds,
  fetchTokenUsage,
  finalizeVideoTask,
  getBaseUrl,
  loadLocalApiKey,
  prepareMediaUpload,
  queryMediaTask,
  sanitizeErrorText,
  sendChatMessage,
  submitAndPollImage,
  submitAudioGeneration,
  submitVideoTask,
  uploadBufferToBrioiMedia,
} from './brioi-client.mjs'
import {
  findPricingModel,
  loadDocMarkdown,
  loadDocsIndex,
  loadMediaCatalog,
  loadPricing,
  loadServiceStatus,
  resolveMediaSpec,
  searchDocsEntries,
  searchPricingModels,
} from './catalog.mjs'
import { checkWalletGuardrail, estimateModelCost } from './estimator.mjs'
import { GALLERY_RESOURCE_URI, registerGalleryResource } from './gallery.mjs'
import {
  buildLocalImageMarkdown,
  getMediaDir,
  openSavedMedia,
  saveAudioBytes,
  saveImageBytes,
  saveVideoBytes,
} from './media-store.mjs'

export const SERVER_NAME = 'brioi-mcp'
export const SERVER_VERSION = '1.0.1'

function wrapPcmAsWav(pcmBytes, sampleRate = 24000, channels = 1, bitsPerSample = 16) {
  const header = Buffer.alloc(44)
  const byteRate = sampleRate * channels * (bitsPerSample / 8)
  const blockAlign = channels * (bitsPerSample / 8)
  header.write('RIFF', 0, 'ascii')
  header.writeUInt32LE(36 + pcmBytes.length, 4)
  header.write('WAVE', 8, 'ascii')
  header.write('fmt ', 12, 'ascii')
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20) // PCM
  header.writeUInt16LE(channels, 22)
  header.writeUInt32LE(sampleRate, 24)
  header.writeUInt32LE(byteRate, 28)
  header.writeUInt16LE(blockAlign, 32)
  header.writeUInt16LE(bitsPerSample, 34)
  header.write('data', 36, 'ascii')
  header.writeUInt32LE(pcmBytes.length, 40)
  return Buffer.concat([header, pcmBytes])
}

const SERVER_INSTRUCTIONS = [
  'Brioi MCP connects your assistant to Brioi (https://brioi.com) — one unified balance across flagship video (Seedance 2.6/2.5, Kling 4.5, Muse Video 2.0, PixVerse V7, HappyWan, Wan 3.0), image (Nano Banana 3 1K-8K, GPT Image 2.6, Seedream 5.5, Muse Image 2.0), audio (Seed Audio 1.5, Gemini TTS), and LLM models (Claude 5.5, GPT-6.3, Gemini 4, DeepSeek V4, Qwen 4 Max).',
  'Workflow rules:',
  '1. Always call search_models or get_model to inspect live model IDs, parameters, and current pricing instead of guessing from memory.',
  '2. Before paid video or high-resolution image jobs, call estimate_cost (or pass dry_run: true) and confirm the estimated budget with the user. High-cost requests require confirm_high_cost: true.',
  '3. Video and audio jobs are asynchronous and may take 30s-5m. Submit with generate_video/generate_audio and follow up with get_task(task_id, wait_seconds). Failed async tasks are automatically refunded in full.',
  '4. For local reference images/videos/audio in remote HTTP mode, call prepare_upload to get a free presigned PUT upload_url (valid 20h, works even at 0 balance), upload the file, and pass the resulting publicUrl.',
  '5. Do not claim mainland China direct routing or bypasses in public copy; describe Brioi as a multi-node high-availability AI API gateway.',
].join('\n')

function jsonText(obj) {
  return JSON.stringify(obj, null, 2)
}

function errorResult(err) {
  const msg = sanitizeErrorText(err?.message || String(err))
  return {
    isError: true,
    content: [{ type: 'text', text: `Error: ${msg}` }],
  }
}

function resolveUserPath(input) {
  const trimmed = String(input || '').trim().replace(/^@/, '')
  if (!trimmed) return ''
  if (/^https?:\/\//i.test(trimmed) || isAbsolute(trimmed)) return trimmed
  return join(getMediaDir(), trimmed)
}

async function persistImageItems(items, { apiKey, baseUrl, fetchImpl, outputDir, signal }) {
  const saved = []
  for (const item of items) {
    if (item.kind === 'inline') {
      const bytes = Buffer.from(item.data, 'base64')
      const out = await saveImageBytes(bytes, { mimeHint: item.mimeType, outputDir })
      saved.push({ ...out, sourceUrl: null })
    } else if (item.kind === 'url') {
      const dl = await downloadMediaUrl(item.url, { apiKey, baseUrl, fetchImpl, signal })
      const out = await saveImageBytes(dl.bytes, { mimeHint: item.mimeType || dl.contentType, outputDir })
      saved.push({ ...out, sourceUrl: item.url })
    }
  }
  return saved
}

export function createBrioiMcpServer(options = {}) {
  const mode = options.mode || 'remote' // 'public' | 'remote' | 'stdio'
  const isPublicOnly = mode === 'public'
  const isStdio = mode === 'stdio'
  const fetchImpl = options.fetchImpl || fetch
  const resolveBaseUrl = () => options.baseUrl || getBaseUrl()
  const openMediaImpl = options.openMediaImpl || openSavedMedia
  const pollIntervalMs = options.pollIntervalMs ?? 2500
  const maxRemoteWaitSec = options.maxRemoteWaitSec ?? 55

  const getOptionalKey = () => {
    if (options.apiKey !== undefined) return String(options.apiKey || '').trim()
    return isStdio ? loadLocalApiKey() : ''
  }

  const requireKey = () => {
    const key = getOptionalKey()
    if (!key) {
      throw new Error(
        isStdio
          ? 'Missing BRIOI_API_KEY. Set BRIOI_API_KEY=sk-... in your MCP config (or ~/.brioi/mcp.env), or connect to the remote OAuth endpoint https://mcp.brioi.com/mcp.'
          : 'Authentication required. Connect via OAuth at https://mcp.brioi.com/mcp or send Authorization: Bearer sk-...',
      )
    }
    return key
  }

  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { instructions: SERVER_INSTRUCTIONS },
  )

  if (!isPublicOnly) {
    registerGalleryResource(server)
  }

  // ============================================================
  // 1. PUBLIC READ-ONLY TOOLS (6 tools — available in ALL modes)
  // ============================================================

  server.registerTool(
    'search_models',
    {
      title: 'Search Brioi live models & pricing',
      description: 'Search the live Brioi model catalog (video, image, language/LLM, audio/TTS) with real-time USD/CNY pricing and official reference comparisons. Public data, zero charge.',
      inputSchema: {
        query: z.string().max(120).optional().describe('Keyword search over model id, name, vendor, or notes (e.g. "seedance", "nano banana", "claude", "kling")'),
        category: z.enum(['all', 'video', 'image', 'language', 'audio']).optional().default('all').describe('Filter by modality'),
        vendor: z.string().max(60).optional().describe('Filter by vendor (e.g. ByteDance, OpenAI, Anthropic, Google, Meta, Kuaishou, Alibaba, DeepSeek)'),
        limit: z.number().int().min(1).max(50).optional().default(20),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ query, category, vendor, limit }) => {
      try {
        const [pricingData, mediaCatalog] = await Promise.all([
          loadPricing({ fetchImpl }),
          loadMediaCatalog({ fetchImpl }),
        ])
        let enabledIds = null
        const key = getOptionalKey()
        if (key && !isPublicOnly) {
          enabledIds = await fetchAvailableModelIds({ apiKey: key, baseUrl: resolveBaseUrl(), fetchImpl }).catch(() => null)
        }
        const matched = searchPricingModels(pricingData, { query, category, vendor, limit })
        const mediaById = new Map((mediaCatalog.models || []).map((m) => [m.id.toLowerCase(), m]))
        const rows = matched.models.map((m) => {
          const media = mediaById.get(String(m.id || '').toLowerCase())
          return {
            id: m.id,
            name: m.name,
            vendor: m.vendor,
            category: m.category,
            billing: m.billing,
            priceEn: m.displayEn || null,
            priceZh: m.displayZh || null,
            officialReference: m.officialReference?.en || m.officialReference?.zh || null,
            protocols: m.supportedProtocols || [],
            enabledForKey: enabledIds ? enabledIds.has(m.id) : undefined,
            mediaSpecSummary: media ? { kind: media.kind, defaultSize: media.defaultSize, defaultResolution: media.defaultResolution, defaultDuration: media.defaultDuration } : undefined,
            pageUrl: m.modelPageEn || m.modelPageZh || null,
          }
        })
        return {
          content: [{
            type: 'text',
            text: jsonText({
              asOfDate: pricingData?.asOfDate || null,
              usdExchangeRate: pricingData?.usdExchangeRate || 6.6667,
              totalMatches: matched.total,
              returned: rows.length,
              pricingPage: 'https://brioi.com/en/pricing/',
              models: rows,
            }),
          }],
        }
      } catch (err) {
        return errorResult(err)
      }
    },
  )

  server.registerTool(
    'get_model',
    {
      title: 'Inspect model schema & live rates',
      description: 'Get full live pricing, official reference price, input schema / supported resolutions, durations, reference media limits, and documentation links for one Brioi model.',
      inputSchema: {
        model: z.string().min(1).max(120).describe('Model ID or alias, e.g. "seedance-2-6", "nano-banana-3", "kling-4.5-preview", "claude-sonnet-5-5"'),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ model }) => {
      try {
        const [pricingData, mediaCatalog] = await Promise.all([
          loadPricing({ fetchImpl }),
          loadMediaCatalog({ fetchImpl }),
        ])
        const pModel = findPricingModel(pricingData, model)
        const mSpec = resolveMediaSpec(mediaCatalog, model, undefined, pricingData)
        if (!pModel && !mSpec) {
          const suggestions = searchPricingModels(pricingData, { query: model.split(/[-_\s]/)[0], limit: 5 }).models.map((x) => x.id)
          return {
            isError: true,
            content: [{ type: 'text', text: `Model "${model}" not found. Suggestions: ${suggestions.join(', ') || 'call search_models to browse all models'}.` }],
          }
        }
        return {
          content: [{
            type: 'text',
            text: jsonText({
              id: pModel?.id || mSpec?.id,
              asOfDate: pricingData?.asOfDate || null,
              pricing: pModel || null,
              mediaParameters: mSpec || null,
              portraitNote: /seedance/i.test(pModel?.id || mSpec?.id || '')
                ? 'Human portrait references on Seedance are processed automatically by the gateway without separate manual whitelisting; callers remain responsible for portrait consent and compliance.'
                : undefined,
              consolePricingUrl: 'https://vip.brioi.com/pricing',
            }),
          }],
        }
      } catch (err) {
        return errorResult(err)
      }
    },
  )

  server.registerTool(
    'estimate_cost',
    {
      title: 'Estimate workload or task cost',
      description: 'Deterministically estimate Brioi USD and CNY cost before running a model. Supports LLM tokens (with prompt cache read), per-second video/audio, token-billed Seedance 2.6 Ark, per-call images (1K-8K), and capped image tokens.',
      inputSchema: {
        model: z.string().min(1).max(120).describe('Brioi model ID or alias'),
        duration: z.number().min(1).max(360).optional().describe('Video or audio duration in seconds'),
        resolution: z.string().max(32).optional().describe('Video resolution (e.g. 480p, 720p, 1080p, 2k, 4k) or audio mode'),
        size: z.string().max(32).optional().describe('Image size tier (e.g. 1K, 2K, 4K, 8K)'),
        count: z.number().int().min(1).max(100).optional().default(1).describe('Number of images or calls'),
        input_tokens: z.number().int().min(0).optional().describe('LLM total input tokens'),
        cached_input_tokens: z.number().int().min(0).optional().describe('LLM prompt-cache-read input tokens'),
        output_tokens: z.number().int().min(0).optional().describe('LLM output tokens'),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (params) => {
      try {
        const pricingData = await loadPricing({ fetchImpl })
        const pModel = findPricingModel(pricingData, params.model)
        if (!pModel) {
          return {
            isError: true,
            content: [{ type: 'text', text: `Model "${params.model}" not found in live pricing catalog. Call search_models first.` }],
          }
        }
        const estimate = estimateModelCost(pModel, params, pricingData?.usdExchangeRate)
        return {
          content: [{
            type: 'text',
            text: jsonText({
              asOfDate: pricingData?.asOfDate || null,
              usdExchangeRate: pricingData?.usdExchangeRate || 6.6667,
              ...estimate,
              note: estimate.note || 'Estimate is based on current public starting rates; actual billed charge in vip.brioi.com/usage-logs is authoritative. Failed async tasks are refunded in full.',
            }),
          }],
        }
      } catch (err) {
        return errorResult(err)
      }
    },
  )

  server.registerTool(
    'search_docs',
    {
      title: 'Search Brioi API documentation',
      description: 'Search official Brioi API documentation (34+ bilingual zh/en guides covering quickstart, media upload, video/image/audio/LLM endpoints, Claude Code/Codex/Cursor setup). Follow up with get_doc to read full Markdown.',
      inputSchema: {
        query: z.string().max(120).optional().default('').describe('Search keywords, e.g. "seedance", "media upload", "finalize", "claude code"'),
        lang: z.enum(['zh', 'en']).optional().default('en').describe('Documentation language'),
        limit: z.number().int().min(1).max(20).optional().default(8),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ query, lang, limit }) => {
      try {
        const index = await loadDocsIndex(lang, { fetchImpl })
        const matched = searchDocsEntries(index, query, { limit })
        return {
          content: [{
            type: 'text',
            text: jsonText({
              lang,
              totalMatches: matched.total,
              docsHome: lang === 'en' ? 'https://brioi.com/en/docs/' : 'https://brioi.com/docs/',
              results: matched.results,
            }),
          }],
        }
      } catch (err) {
        return errorResult(err)
      }
    },
  )

  server.registerTool(
    'get_doc',
    {
      title: 'Read a Brioi documentation page',
      description: 'Fetch the full Markdown content of one Brioi API documentation page by slug (obtained from search_docs, e.g. "quickstart", "media-upload", "seedance-2-6-video-generation", "nano-banana-3").',
      inputSchema: {
        slug: z.string().min(1).max(120).describe('Documentation slug from search_docs'),
        lang: z.enum(['zh', 'en']).optional().default('en'),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ slug, lang }) => {
      try {
        const doc = await loadDocMarkdown(slug, lang, { fetchImpl })
        return {
          content: [{
            type: 'text',
            text: `Source: ${doc.url}\nMarkdown: ${doc.markdownUrl}\n\n${doc.markdown}`,
          }],
        }
      } catch (err) {
        return errorResult(err)
      }
    },
  )

  server.registerTool(
    'get_service_status',
    {
      title: 'Check live Brioi service status',
      description: 'Inspect real-time Brioi gateway operational status, active incidents, degraded models, and 24-hour availability percentages across tracked models.',
      inputSchema: {
        model: z.string().max(120).optional().describe('Optional model ID filter to check a specific model availability'),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ model }) => {
      try {
        const status = await loadServiceStatus({ fetchImpl })
        if (!status) {
          return {
            content: [{ type: 'text', text: jsonText({ statusPage: 'https://brioi.com/status/', error: 'Live status feed temporarily unreachable' }) }],
          }
        }
        const avail = status.models_24h_availability_pct || {}
        let matchedModels = undefined
        if (model) {
          const q = model.toLowerCase()
          matchedModels = Object.fromEntries(
            Object.entries(avail).filter(([k]) => k.toLowerCase().includes(q)).slice(0, 20),
          )
        }
        return {
          content: [{
            type: 'text',
            text: jsonText({
              updatedAt: status.updated_at,
              overallStatus: status.overall_status,
              trackedModels: status.tracked_models,
              degradedModels: status.degraded_models || [],
              activeIncidents: status.active_incidents || [],
              matchedModels,
              statusPage: status.status_page || 'https://brioi.com/status/',
            }),
          }],
        }
      } catch (err) {
        return errorResult(err)
      }
    },
  )

  if (isPublicOnly) {
    return server
  }

  // ============================================================
  // 2. AUTHENTICATED TOOLS (7 remote tools + 1 local stdio tool)
  // ============================================================

  server.registerTool(
    'get_balance',
    {
      title: 'Check Brioi API key balance & quota',
      description: 'Inspect the authenticated Brioi API key remaining quota, spend so far, expiration time, and (when enabled on the key) overall account wallet balance. Read-only, zero charge.',
      inputSchema: {},
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async () => {
      try {
        const apiKey = requireKey()
        const pricingData = await loadPricing({ fetchImpl }).catch(() => null)
        const usage = await fetchTokenUsage({
          apiKey,
          baseUrl: resolveBaseUrl(),
          fetchImpl,
          exchangeRate: pricingData?.usdExchangeRate || 6.6667,
        })
        return { content: [{ type: 'text', text: jsonText(usage) }] }
      } catch (err) {
        return errorResult(err)
      }
    },
  )

  server.registerTool(
    'prepare_upload',
    {
      title: 'Get free presigned upload URL for reference media',
      description: 'Request a free 2-step direct upload URL (POST /v1/media/upload) for local reference images (<=50 MiB), videos (<=200 MiB), or audio (<=50 MiB). Works even at 0 balance; returned publicUrl stays valid for 20 hours for image-to-video, editing, or audio reference.',
      inputSchema: {
        content_type: z.string().min(3).max(80).describe('MIME type, e.g. "image/png", "image/jpeg", "video/mp4", "audio/mpeg"'),
        size: z.number().int().min(1).max(200 * 1024 * 1024).describe('Exact file byte size'),
        filename: z.string().max(180).optional().describe('Optional filename, e.g. "product.png"'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ content_type, size, filename }) => {
      try {
        const apiKey = requireKey()
        const res = await prepareMediaUpload({
          contentType: content_type,
          size,
          filename,
          apiKey,
          baseUrl: resolveBaseUrl(),
          fetchImpl,
        })
        return {
          content: [{
            type: 'text',
            text: jsonText({
              ...res,
              howToUpload: `PUT raw binary file to uploadUrl with Content-Type: ${res.contentType}, then pass publicUrl to generate_image / generate_video / generate_audio.`,
            }),
          }],
        }
      } catch (err) {
        return errorResult(err)
      }
    },
  )

  server.registerTool(
    'generate_image',
    {
      title: 'Generate or edit AI images',
      description: 'Generate or edit 1-4 images across Nano Banana 3 (1K-8K), GPT Image 2/2.5/2.6 (incl. GIF), Seedream 5.5, and Muse Image 2.0. Supports dry_run: true for zero-cost price preview, max_cost_usd budget guard, and confirm_high_cost for 8K. CONSUMES CREDITS.',
      inputSchema: {
        prompt: z.string().min(1).max(4000).describe('Detailed visual prompt or edit instruction'),
        model: z.string().max(120).optional().describe('Model ID or alias (defaults to nano-banana-3). Call search_models(category="image") to browse.'),
        size: z.string().max(32).optional().describe('Resolution tier (1K/2K/4K/8K for Nano Banana 3, or auto/1024x1024/1536x1024 for GPT Image)'),
        aspect_ratio: z.string().max(16).optional().describe('Aspect ratio, e.g. 1:1, 16:9, 9:16, 3:2, 2:3, 4:5, 21:9'),
        count: z.number().int().min(1).max(4).optional().default(1).describe('Number of images to generate (1-4)'),
        quality: z.enum(['auto', 'low', 'medium', 'high']).optional().describe('Quality level for GPT Image models'),
        output_format: z.enum(['png', 'jpeg', 'webp', 'gif']).optional().describe('Output format (gif supported on gpt-image-2.6-*)'),
        source_urls: z.array(z.string().url()).max(10).optional().describe('Public HTTPS reference image URLs for editing/style transfer'),
        source_paths: z.array(z.string()).max(10).optional().describe('Local file paths (local stdio mode only; in remote mode use prepare_upload + source_urls)'),
        dry_run: z.boolean().optional().default(false).describe('If true, validate inputs and return cost estimate without charging or submitting'),
        max_cost_usd: z.number().positive().optional().describe('Abort without charging if estimated USD cost exceeds this cap'),
        confirm_high_cost: z.boolean().optional().default(false).describe('Required for 8K images or high-cost batches'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      _meta: { ui: { resourceUri: GALLERY_RESOURCE_URI } },
    },
    async (params, extra) => {
      try {
        const [mediaCatalog, pricingData] = await Promise.all([
          loadMediaCatalog({ fetchImpl }),
          loadPricing({ fetchImpl }),
        ])
        const spec = resolveMediaSpec(mediaCatalog, params.model, 'image', pricingData)
        if (!spec) {
          return { isError: true, content: [{ type: 'text', text: `Unknown image model "${params.model}". Call search_models(category="image") first.` }] }
        }
        const pModel = findPricingModel(pricingData, spec.id)
        const estimate = pModel ? estimateModelCost(pModel, params, pricingData?.usdExchangeRate) : null

        if (params.dry_run) {
          return {
            content: [{
              type: 'text',
              text: jsonText({
                dryRun: true,
                model: spec.id,
                protocol: spec.protocol,
                estimate,
                charged: false,
              }),
            }],
          }
        }

        const guard = checkWalletGuardrail({ spec, params, estimate })
        if (guard.blocked) {
          return { isError: true, content: [{ type: 'text', text: guard.reason }] }
        }

        const apiKey = requireKey()
        const resolvedPaths = (params.source_paths || []).map(resolveUserPath).filter(Boolean)
        const count = Math.max(1, Math.min(4, Number(params.count || 1)))
        const allItems = []
        const pendingTaskIds = []

        for (let i = 0; i < count; i++) {
          const result = await submitAndPollImage(spec, { ...params, source_paths: resolvedPaths }, {
            apiKey,
            baseUrl: resolveBaseUrl(),
            fetchImpl,
            allowLocalFiles: isStdio,
            pollIntervalMs,
            pollTimeoutMs: isStdio ? 120_000 : 50_000,
            signal: extra?.signal,
          })
          if (result.status === 'failed') {
            throw new Error(result.error || 'Image generation failed')
          }
          if (result.status === 'pending' && result.taskId) {
            pendingTaskIds.push(result.taskId)
          } else {
            allItems.push(...result.items)
          }
        }

        if (isStdio && allItems.length > 0) {
          const saved = await persistImageItems(allItems, {
            apiKey,
            baseUrl: resolveBaseUrl(),
            fetchImpl,
            signal: extra?.signal,
          })
          const content = []
          const lines = [
            `Generated ${saved.length} image(s) with **${spec.id}**${estimate?.estimatedUsd ? ` (est. $${estimate.estimatedUsd} / ¥${estimate.estimatedCny})` : ''}.`,
            ...saved.map((s, idx) => `${idx + 1}. Saved: \`${s.path}\` (${(s.size / 1024).toFixed(0)} KB)${s.sourceUrl ? ` · [Open](${buildMediaViewUrl(s.sourceUrl, mediaCatalog.mediaViewBaseUrl) || s.sourceUrl})` : ''}\n${buildLocalImageMarkdown(s.path, `${spec.id} #${idx + 1}`)}`),
          ]
          if (pendingTaskIds.length > 0) lines.push(`Pending task(s): ${pendingTaskIds.join(', ')} (call get_task to collect).`)
          content.push({ type: 'text', text: lines.join('\n') })
          for (const s of saved) {
            if (s.preview) content.push(s.preview)
          }
          return {
            content,
            structuredContent: {
              kind: 'image',
              model: spec.id,
              status: pendingTaskIds.length ? 'partial' : 'completed',
              savedPaths: saved.map((s) => s.path),
              urls: saved.map((s) => s.sourceUrl).filter(Boolean),
              pendingTaskIds,
              estimate,
            },
          }
        }

        // Remote HTTP mode: return clean HTTPS URLs (upload inline bytes via free /v1/media/upload so 2K/4K/8K never drops or bloats chat context!)
        const urls = []
        const inlineBlocks = []
        for (let idx = 0; idx < allItems.length; idx++) {
          const item = allItems[idx]
          if (item.kind === 'url' && item.url) {
            urls.push(item.url)
          } else if (item.kind === 'inline' && item.data) {
            const bytes = Buffer.from(item.data, 'base64')
            const mime = item.mimeType || 'image/png'
            const ext = mime === 'image/jpeg' ? 'jpg' : mime === 'image/webp' ? 'webp' : mime === 'image/gif' ? 'gif' : 'png'
            try {
              const hosted = await uploadBufferToBrioiMedia(bytes, {
                mimeType: mime,
                filename: `${spec.id}-${idx + 1}.${ext}`,
                apiKey,
                baseUrl: resolveBaseUrl(),
                fetchImpl,
                signal: extra?.signal,
              })
              urls.push(hosted.url)
            } catch {
              // Fallback to inline only if upload failed and image is reasonably compact
              if (item.data.length <= 1_600_000) {
                inlineBlocks.push({ type: 'image', mimeType: mime, data: item.data })
              }
            }
          }
        }

        const lines = [
          `Generated ${allItems.length} image(s) with **${spec.id}**${estimate?.estimatedUsd ? ` (est. $${estimate.estimatedUsd} / ¥${estimate.estimatedCny})` : ''}.`,
          ...urls.map((u, i) => {
            const viewUrl = buildMediaViewUrl(u, mediaCatalog.mediaViewBaseUrl)
            return `${i + 1}. Direct URL: ${u}${viewUrl ? ` | Viewer: ${viewUrl}` : ''}`
          }),
        ]
        if (pendingTaskIds.length > 0) {
          lines.push(`Still rendering task_id(s): ${pendingTaskIds.join(', ')}. Call get_task to retrieve results.`)
        }
        return {
          content: [{ type: 'text', text: lines.join('\n') }, ...inlineBlocks],
          structuredContent: {
            kind: 'image',
            model: spec.id,
            status: pendingTaskIds.length ? 'pending' : 'completed',
            urls,
            pendingTaskIds,
            estimate,
          },
        }
      } catch (err) {
        return errorResult(err)
      }
    },
  )

  server.registerTool(
    'generate_video',
    {
      title: 'Generate AI video (async)',
      description: 'Submit an asynchronous video generation task across Seedance 2.6/2.5, Kling 4.5 Preview (supports 480p->1080p finalize_task_id), Muse Video 2.0, PixVerse V7, HappyWan, Wan 3.0, and Gemini Omni. Returns task_id immediately (failed tasks are refunded in full). Supports dry_run: true and max_cost_usd guard. CONSUMES CREDITS.',
      inputSchema: {
        prompt: z.string().max(4000).optional().describe('Detailed video prompt (required unless finalizing an existing Kling 480p draft)'),
        model: z.string().max(120).optional().describe('Model ID or alias (defaults to seedance-2-5-flash; e.g. doubao-seedance-2-6-261215, kling-4.5-preview, muse-video-2.0, pixverse-v7, happywan)'),
        duration: z.number().int().min(2).max(60).optional().describe('Clip duration in seconds (default 5s)'),
        resolution: z.string().max(16).optional().describe('Resolution, e.g. 480p, 720p, 1080p, 2k, 4k'),
        aspect_ratio: z.string().max(16).optional().describe('Aspect ratio, e.g. 16:9, 9:16, 1:1, 21:9'),
        first_frame: z.string().optional().describe('First-frame image HTTPS URL (or local path in stdio mode)'),
        last_frame: z.string().optional().describe('Last-frame image HTTPS URL (or local path in stdio mode)'),
        reference_files: z.array(z.string()).max(20).optional().describe('Reference image/video/audio HTTPS URLs (or local paths in stdio mode)'),
        generate_audio: z.boolean().optional().describe('Enable/disable native audio where supported'),
        finalize_task_id: z.string().optional().describe('Existing Kling 4.5 480p draft task_id to upscale to 1080p within 24h'),
        dry_run: z.boolean().optional().default(false).describe('Validate parameters and return estimated cost without submitting or charging'),
        max_cost_usd: z.number().positive().optional().describe('Abort without charging if estimated USD cost exceeds this cap'),
        confirm_high_cost: z.boolean().optional().default(false).describe('Required for 2K/4K, >10s clips, or estimated cost >= $2.00'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (params, extra) => {
      try {
        if (params.finalize_task_id) {
          const apiKey = requireKey()
          const fin = await finalizeVideoTask(params.finalize_task_id, {
            apiKey,
            baseUrl: resolveBaseUrl(),
            fetchImpl,
            signal: extra?.signal,
          })
          return {
            content: [{
              type: 'text',
              text: jsonText({
                status: 'submitted',
                action: 'finalize_1080p',
                taskId: fin.taskId,
                rawStatus: fin.rawStatus,
                nextStep: `Poll with get_task(task_id="${fin.taskId}", wait_seconds=25) until status="completed".`,
              }),
            }],
          }
        }

        if (!params.prompt || !params.prompt.trim()) {
          return { isError: true, content: [{ type: 'text', text: 'prompt is required unless finalize_task_id is provided.' }] }
        }

        const [mediaCatalog, pricingData] = await Promise.all([
          loadMediaCatalog({ fetchImpl }),
          loadPricing({ fetchImpl }),
        ])
        const spec = resolveMediaSpec(mediaCatalog, params.model, 'video', pricingData)
        if (!spec) {
          return { isError: true, content: [{ type: 'text', text: `Unknown video model "${params.model}". Call search_models(category="video") first.` }] }
        }

        const pModel = findPricingModel(pricingData, spec.id)
        const estimate = pModel ? estimateModelCost(pModel, {
          duration: params.duration ?? spec.defaultDuration ?? 5,
          resolution: params.resolution || spec.defaultResolution || '720p',
        }, pricingData?.usdExchangeRate) : null

        if (params.dry_run) {
          return {
            content: [{
              type: 'text',
              text: jsonText({
                dryRun: true,
                model: spec.id,
                protocol: spec.protocol,
                duration: params.duration ?? spec.defaultDuration ?? 5,
                resolution: params.resolution || spec.defaultResolution || '720p',
                aspectRatio: params.aspect_ratio || spec.defaultAspectRatio || '16:9',
                estimate,
                charged: false,
              }),
            }],
          }
        }

        const guard = checkWalletGuardrail({ spec, params, estimate })
        if (guard.blocked) {
          return { isError: true, content: [{ type: 'text', text: guard.reason }] }
        }

        const apiKey = requireKey()
        const normalizedParams = {
          ...params,
          first_frame: params.first_frame ? (isStdio ? resolveUserPath(params.first_frame) : params.first_frame) : undefined,
          last_frame: params.last_frame ? (isStdio ? resolveUserPath(params.last_frame) : params.last_frame) : undefined,
          reference_files: (params.reference_files || []).map((f) => (isStdio ? resolveUserPath(f) : f)),
        }
        const submitted = await submitVideoTask(spec, normalizedParams, {
          apiKey,
          baseUrl: resolveBaseUrl(),
          fetchImpl,
          allowLocalFiles: isStdio,
          signal: extra?.signal,
        })

        return {
          content: [{
            type: 'text',
            text: jsonText({
              status: 'submitted',
              taskId: submitted.taskId,
              model: submitted.model,
              rawStatus: submitted.rawStatus,
              estimate,
              nextStep: `Call get_task(task_id="${submitted.taskId}", wait_seconds=25) to wait for completion. Failed tasks are automatically refunded in full.`,
            }),
          }],
        }
      } catch (err) {
        return errorResult(err)
      }
    },
  )

  server.registerTool(
    'generate_audio',
    {
      title: 'Generate speech, sound effects, or music',
      description: 'Generate speech via Gemini 3.8 Flash TTS (sync, 30 built-in voices, flat per-call rate) or audio/music/SFX/stem separation/dubbing via Seed Audio 1.5 (async). CONSUMES CREDITS.',
      inputSchema: {
        prompt: z.string().min(1).max(4000).describe('Text to speak (for TTS) or audio/SFX/music script (for Seed Audio 1.5)'),
        model: z.enum(['seed-audio-1.5', 'gemini-3.8-flash-tts']).optional().default('seed-audio-1.5'),
        voice: z.string().max(40).optional().describe('Voice name for gemini-3.8-flash-tts (e.g. Kore, Puck, Zephyr, Aoede, Charon)'),
        style: z.string().max(200).optional().describe('Speaking tone hint for gemini-3.8-flash-tts'),
        mode: z.enum(['text_to_audio', 'reference_to_audio', 'video_reference_to_audio', 'separate_audio', 'dubbing_video']).optional(),
        duration: z.number().int().min(1).max(360).optional().describe('Target duration in seconds for seed-audio-1.5'),
        output_format: z.enum(['mp3', 'wav', 'pcm', 'ogg_opus']).optional().default('mp3'),
        audio_urls: z.array(z.string()).max(6).optional().describe('Reference audio URLs for seed-audio-1.5'),
        image_url: z.string().optional().describe('Reference image URL for seed-audio-1.5'),
        video_url: z.string().optional().describe('Reference/dubbing video URL for seed-audio-1.5'),
        dry_run: z.boolean().optional().default(false),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      _meta: { ui: { resourceUri: GALLERY_RESOURCE_URI } },
    },
    async (params, extra) => {
      try {
        const pricingData = await loadPricing({ fetchImpl })
        const pModel = findPricingModel(pricingData, params.model)
        const estimate = pModel ? estimateModelCost(pModel, {
          duration: params.duration ?? 10,
          mode: params.mode === 'separate_audio' ? '分轨' : params.video_url ? '视频' : '配音',
        }, pricingData?.usdExchangeRate) : null

        if (params.dry_run) {
          return { content: [{ type: 'text', text: jsonText({ dryRun: true, model: params.model, estimate, charged: false }) }] }
        }

        const apiKey = requireKey()
        const res = await submitAudioGeneration(params, {
          apiKey,
          baseUrl: resolveBaseUrl(),
          fetchImpl,
          allowLocalFiles: isStdio,
          signal: extra?.signal,
        })

        if (res.mode === 'async') {
          return {
            content: [{
              type: 'text',
              text: jsonText({
                status: 'submitted',
                model: res.model,
                taskId: res.taskId,
                rawStatus: res.rawStatus,
                estimate,
                nextStep: `Call get_task(task_id="${res.taskId}", wait_seconds=20) to fetch the generated audio URL.`,
              }),
            }],
          }
        }

        const urls = []
        const savedPaths = []
        for (let idx = 0; idx < res.items.length; idx++) {
          const item = res.items[idx]
          if (item.kind === 'audio_url' && item.url) {
            urls.push(item.url)
          } else if (item.kind === 'inline_audio' && item.data) {
            let bytes = Buffer.from(item.data, 'base64')
            let mime = String(item.mimeType || 'audio/wav').toLowerCase()
            if (mime.includes('l16') || mime.includes('pcm')) {
              const rateMatch = /rate=(\d+)/i.exec(mime)
              const rate = rateMatch ? Number(rateMatch[1]) : 24000
              bytes = wrapPcmAsWav(bytes, rate)
              mime = 'audio/wav'
            }
            if (isStdio) {
              const saved = await saveAudioBytes(bytes, { mimeHint: mime })
              savedPaths.push(saved.path)
            } else {
              const cleanMime = mime.split(';')[0].trim() || 'audio/wav'
              const ext = cleanMime === 'audio/mpeg' ? 'mp3' : cleanMime === 'audio/ogg' ? 'ogg' : 'wav'
              try {
                const hosted = await uploadBufferToBrioiMedia(bytes, {
                  mimeType: cleanMime,
                  filename: `tts-${idx + 1}.${ext}`,
                  apiKey,
                  baseUrl: resolveBaseUrl(),
                  fetchImpl,
                  signal: extra?.signal,
                })
                urls.push(hosted.url)
              } catch {
                // Keep graceful note fallback below if upload is rejected
              }
            }
          }
        }
        return {
          content: [{
            type: 'text',
            text: jsonText({
              status: 'completed',
              model: res.model,
              urls,
              savedPaths: savedPaths.length ? savedPaths : undefined,
              inlineAudioBytes: !isStdio && urls.length === 0 && res.items[0]?.data ? Math.round((res.items[0].data.length * 3) / 4) : undefined,
              note: !isStdio && urls.length === 0 ? 'Gemini TTS returned inline audio bytes that could not be hosted; for direct downloadable HTTPS audio URLs use seed-audio-1.5 or local stdio mode.' : undefined,
              estimate,
            }),
          }],
          structuredContent: { kind: 'audio', model: res.model, status: 'completed', urls, estimate },
        }
      } catch (err) {
        return errorResult(err)
      }
    },
  )

  server.registerTool(
    'test_chat',
    {
      title: 'Send a quick test message to an LLM',
      description: 'Send a single non-streaming test prompt to any Brioi language model (e.g. claude-sonnet-5-5, gpt-6.3-astra, gemini-4-neon, deepseek-v4.1-flash-1214, qwen4-max) to test quality, latency, and token usage. For development/evaluation only — call the Brioi REST API directly in production apps. CONSUMES CREDITS.',
      inputSchema: {
        model: z.string().min(1).max(120).describe('LLM model ID from search_models(category="language")'),
        prompt: z.string().max(12000).optional().describe('User message text'),
        system: z.string().max(4000).optional().describe('Optional system instruction'),
        max_tokens: z.number().int().min(16).max(4096).optional().default(1024),
        temperature: z.number().min(0).max(2).optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (params, extra) => {
      try {
        const apiKey = requireKey()
        const reply = await sendChatMessage(params, {
          apiKey,
          baseUrl: resolveBaseUrl(),
          fetchImpl,
          signal: extra?.signal,
        })
        return { content: [{ type: 'text', text: jsonText(reply) }] }
      } catch (err) {
        return errorResult(err)
      }
    },
  )

  server.registerTool(
    'get_task',
    {
      title: 'Poll async video/image/audio task status',
      description: 'Check the status and retrieve output URLs of an async task returned by generate_video, generate_image, or generate_audio. Pass wait_seconds (e.g. 25) to poll automatically before returning.',
      inputSchema: {
        task_id: z.string().min(1).max(200).describe('Prefixed task_id returned by generate_video / generate_image / generate_audio (e.g. "vid:...", "vid_volc:...", "img_gen:...", "aud:...")'),
        wait_seconds: z.number().int().min(0).max(180).optional().default(0).describe('Optional seconds to wait/poll before returning (capped at 55s on remote HTTP)'),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      _meta: { ui: { resourceUri: GALLERY_RESOURCE_URI } },
    },
    async ({ task_id, wait_seconds }, extra) => {
      try {
        const apiKey = requireKey()
        const mediaCatalog = await loadMediaCatalog({ fetchImpl }).catch(() => ({ mediaViewBaseUrl: 'https://brioi.com/tools/media-view/' }))
        const maxWait = isStdio ? Math.min(180, Number(wait_seconds || 0)) : Math.min(maxRemoteWaitSec, Number(wait_seconds || 0))
        const deadline = Date.now() + maxWait * 1000

        let result = await queryMediaTask(task_id, { apiKey, baseUrl: resolveBaseUrl(), fetchImpl, signal: extra?.signal })
        while (result.status === 'pending' && Date.now() < deadline && !extra?.signal?.aborted) {
          await new Promise((r) => setTimeout(r, Math.min(pollIntervalMs, Math.max(500, deadline - Date.now()))))
          result = await queryMediaTask(task_id, { apiKey, baseUrl: resolveBaseUrl(), fetchImpl, signal: extra?.signal })
        }

        if (result.status === 'pending') {
          return {
            content: [{
              type: 'text',
              text: jsonText({
                status: 'pending',
                kind: result.kind,
                taskId: result.taskId,
                rawStatus: result.rawStatus,
                progress: result.progress ?? null,
                nextStep: `Still processing. Call get_task(task_id="${result.taskId}", wait_seconds=25) again shortly.`,
              }),
            }],
          }
        }

        if (result.status === 'failed') {
          return {
            isError: true,
            content: [{
              type: 'text',
              text: jsonText({
                status: 'failed',
                kind: result.kind,
                taskId: result.taskId,
                error: result.error,
                refundNote: 'Failed async tasks on Brioi are automatically refunded in full.',
              }),
            }],
          }
        }

        // Completed!
        const urls = []
        const savedPaths = []
        for (let idx = 0; idx < result.items.length; idx++) {
          const item = result.items[idx]
          if (item.url) {
            urls.push(item.url)
          } else if (!isStdio && item.kind === 'inline' && item.data) {
            const bytes = Buffer.from(item.data, 'base64')
            const mime = item.mimeType || 'image/png'
            const ext = mime === 'image/jpeg' ? 'jpg' : mime === 'image/webp' ? 'webp' : mime === 'image/gif' ? 'gif' : 'png'
            try {
              const hosted = await uploadBufferToBrioiMedia(bytes, {
                mimeType: mime,
                filename: `task-${idx + 1}.${ext}`,
                apiKey,
                baseUrl: resolveBaseUrl(),
                fetchImpl,
                signal: extra?.signal,
              })
              urls.push(hosted.url)
            } catch {
              // Ignore failed inline upload fallback
            }
          }
        }
        const viewerUrls = urls.map((u) => buildMediaViewUrl(u, mediaCatalog.mediaViewBaseUrl)).filter(Boolean)

        if (isStdio) {
          for (const item of result.items) {
            if (item.kind === 'video_url' && item.url) {
              const dl = await downloadMediaUrl(item.url, { apiKey, baseUrl: resolveBaseUrl(), fetchImpl, signal: extra?.signal })
              const saved = await saveVideoBytes(dl.bytes, { mimeHint: dl.contentType })
              savedPaths.push(saved.path)
            } else if (item.kind === 'audio_url' && item.url) {
              const dl = await downloadMediaUrl(item.url, { apiKey, baseUrl: resolveBaseUrl(), fetchImpl, signal: extra?.signal })
              const saved = await saveAudioBytes(dl.bytes, { mimeHint: dl.contentType })
              savedPaths.push(saved.path)
            } else if (item.kind === 'url' || item.kind === 'inline') {
              const savedImgs = await persistImageItems([item], { apiKey, baseUrl: resolveBaseUrl(), fetchImpl, signal: extra?.signal })
              savedPaths.push(...savedImgs.map((s) => s.path))
            }
          }
        }

        return {
          content: [{
            type: 'text',
            text: jsonText({
              status: 'completed',
              kind: result.kind,
              taskId: result.taskId,
              cost: result.cost ?? null,
              urls,
              viewerUrls: viewerUrls.length ? viewerUrls : undefined,
              savedPaths: savedPaths.length ? savedPaths : undefined,
              draft: result.draft || undefined,
            }),
          }],
          structuredContent: {
            kind: result.kind,
            status: 'completed',
            taskId: result.taskId,
            urls,
            viewerUrls,
            savedPaths,
          },
        }
      } catch (err) {
        return errorResult(err)
      }
    },
  )

  if (isStdio) {
    server.registerTool(
      'open_media',
      {
        title: 'Open a saved Brioi media file locally',
        description: 'Open a generated image, video, audio file, or the ~/Downloads/BrioiMedia folder using the OS default app (local stdio mode only).',
        inputSchema: {
          path: z.string().optional().describe('Relative filename or absolute path inside ~/Downloads/BrioiMedia (omit to open the folder)'),
        },
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      },
      async ({ path: target }) => {
        try {
          const opened = await openMediaImpl(target)
          return { content: [{ type: 'text', text: `Opened: ${opened}` }] }
        } catch (err) {
          return errorResult(err)
        }
      },
    )
  }

  return server
}
