import { isAbsolute, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { BalanceCache } from './balance-cache.mjs'
import { validateImageOptions } from './midjourney.mjs'
import { checkImageCount, checkPrompt, videoReferenceRules } from './media-limits.mjs'
import {
  DEFAULT_CHAT_FILE_HOST_ALLOWLIST,
  MAX_REMOTE_DOWNLOAD_BYTES,
  assertSafeRemoteUrl,
  buildMediaViewUrl,
  downloadChatAttachment,
  downloadMediaUrl,
  fetchAvailableModelIds,
  fetchTokenUsage,
  isHostInAllowlist,
  videoParams,
  getAsyncSubmitTimeoutMs,
  getBaseUrl,
  getSyncImageTimeoutMs,
  loadLocalApiKey,
  prepareMediaUpload,
  sanitizeErrorText,
  sendChatMessage,
  submitAndPollImage,
  submitAudioGeneration,
  submitVideoTask,
  uploadBufferToBrioiMedia,
  verifyObjectEtagUnchanged,
} from './brioi-client.mjs'
import {
  resolveQuote,
  loadDocMarkdown,
  loadDocsIndex,
  loadMediaCatalog,
  loadPricing,
  loadServiceStatus,
  searchDocsEntries,
  searchPricingModels,
} from './catalog.mjs'
import { quoteForRequest } from './estimator.mjs'
import { enforceBudget, finalizeDraft, imageBatch, result as jobResult, waitForTask } from './jobs.mjs'
import { GALLERY_RESOURCE_URI, registerGalleryResource } from './gallery.mjs'
import {
  inferReferenceMime,
  buildLocalImageMarkdown,
  getMediaDir,
  openSavedMedia,
  saveAudioBytes,
  saveImageBytes,
  saveVideoBytes,
} from './media-store.mjs'

const referenceVideoSecondsSchema = z.number().positive().max(360).optional().describe(
  'Total duration of all reference videos per output. Required with video inputs for HappyWan and HappyWan Prime (at least 2s per clip, up to 45s total) and PixVerse V7 (up to 30s). Exclude output duration.',
)

export const SERVER_NAME = 'brioi-mcp'
export const SERVER_VERSION = '1.0.10'

function isWavBytes(buf) {
  return Buffer.isBuffer(buf) && buf.length >= 12
    && buf.toString('ascii', 0, 4) === 'RIFF'
    && buf.toString('ascii', 8, 12) === 'WAVE'
}

function wrapPcmAsWav(pcmBytes, sampleRate = 24000, channels = 1, bitsPerSample = 16) {
  if (isWavBytes(pcmBytes)) return pcmBytes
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
  'Brioi MCP connects your assistant to Brioi (https://brioi.com) — one unified balance across flagship video (Seedance 2.6/2.5, Kling 4.5, Muse Video 2.0, PixVerse V7, HappyWan, Wan 3.0), image (Midjourney, Nano Banana 3 1K-8K, GPT Image 2.6, Seedream 5.5, Muse Image 2.0), audio (Seed Audio 1.5, Gemini TTS), and LLM models (Claude 5.5, GPT-6.3, Gemini 4, DeepSeek V4, Qwen 4 Max).',
  'Workflow rules:',
  '1. Always call search_models or get_model to inspect live model IDs, parameters, and current pricing instead of guessing from memory.',
  '2. Before paid video or high-resolution image jobs, call estimate_cost (or pass dry_run: true) and confirm the estimated budget with the user. High-cost requests require confirm_high_cost: true.',
  '3. Video and Seed Audio jobs are asynchronous and may take 30s-5m. Submit with generate_video/generate_audio and follow up with get_task(task_id, wait_seconds). Check billing separately if a result is unavailable.',
  '4. For reference images/videos/audio: on local stdio pass local file paths; in shell/IDE clients (Claude Code/Codex/Cursor) call prepare_upload and run its curlCommand; in ChatGPT when the user attached file(s) in the composer, call import_chat_file first; in Claude, mobile, video/audio, multi-file, or when attachment import fails/returns a placeholder, call start_reference_upload to share a browser upload link, wait for the user to finish, then call get_reference_upload(upload_session_id) and pass reference_set_id (or asset:<id>) to generate_*. Never ask chat users to run curl or use third-party hosts, never guess recent uploads from another session, and never drop missing reference files to silently run paid text-only generation.',
  '5. Poll pendingTaskIds with get_task. Never regenerate a whole partial batch or assume cancellation refunded accepted tasks. max_cost_usd applies to estimated usage only.',
  '6. Do not claim mainland China direct routing or bypasses in public copy; describe Brioi as a multi-node high-availability AI API gateway.',
].join('\n')

function isAssetReference(raw) {
  const str = typeof raw === 'string' ? raw.trim() : typeof raw?.url === 'string' ? raw.url.trim() : ''
  return /^asset:ast_[A-Za-z0-9_-]{8,}$/.test(str)
}

function shellSingleQuote(value) {
  return `'${String(value || '').replaceAll("'", "'\\''")}'`
}

function buildCurlUploadCommand({ uploadUrl, contentType, filename }) {
  const safeName = String(filename || '').trim().replace(/[\r\n\0/\\]+/g, '_')
  const filePathHint = safeName ? `./${safeName}` : '<path-to-file>'
  return `curl -fsS -X PUT ${shellSingleQuote(uploadUrl)} -H ${shellSingleQuote(`Content-Type: ${contentType}`)} --data-binary ${shellSingleQuote(`@${filePathHint}`)}`
}

function detectChatAttachmentPlaceholder(item, allowlist) {
  const fileId = String(item?.file_id || '').trim()
  const rawUrl = String(item?.download_url || '').trim()
  if (!fileId || !rawUrl) {
    return 'Attachment is missing required file_id or download_url.'
  }
  if (/chat_upload/i.test(fileId) || /chat_upload/i.test(rawUrl)) {
    return 'Client passed a placeholder ("chat_upload") instead of a downloadable attachment URL.'
  }
  if (/^(?:sandbox:|file:|\/mnt\/|\/tmp\/|[a-z]:\\)/i.test(rawUrl)) {
    return 'Client passed a local/sandbox path instead of a downloadable HTTPS URL.'
  }
  let parsed
  try {
    parsed = new URL(rawUrl)
  } catch {
    return 'Attachment download_url is not a valid URL.'
  }
  if (parsed.protocol !== 'https:') {
    return 'Attachment download_url must use HTTPS.'
  }
  if (!isHostInAllowlist(parsed.hostname, allowlist)) {
    return `Attachment host "${parsed.hostname}" is not in the allowed ChatGPT attachment host list.`
  }
  return null
}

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
  const syncJobs = options.syncJobs || null
  const uploadSessions = options.uploadSessions || null
  const publicOrigin = String(options.publicOrigin || 'https://mcp.brioi.com').replace(/\/+$/, '')
  const uploadPageEnabled = Boolean(options.uploadPageEnabled && uploadSessions && !isPublicOnly && !isStdio)
  const chatFileImportEnabled = Boolean(options.chatFileImportEnabled && uploadSessions && !isPublicOnly && !isStdio)
  const chatFileHostAllowlist = Array.isArray(options.chatFileHostAllowlist) && options.chatFileHostAllowlist.length > 0
    ? options.chatFileHostAllowlist
    : DEFAULT_CHAT_FILE_HOST_ALLOWLIST
  const lookupImpl = options.lookupImpl
  const onTelemetry = typeof options.onTelemetry === 'function' ? options.onTelemetry : null
  const clientIp = String(options.clientIp || '').trim()
  const balanceCache = options.balanceCache === false ? null : (options.balanceCache || (isStdio ? new BalanceCache() : null))
  const syncTimeoutMs = options.syncTimeoutMs ?? getSyncImageTimeoutMs()
  const submitTimeoutMs = options.submitTimeoutMs ?? getAsyncSubmitTimeoutMs()
  const rawSyncWait = Number(options.syncWaitMs ?? process.env.MCP_SYNC_IMAGE_WAIT_MS)
  const syncWaitMs = Number.isFinite(rawSyncWait) && rawSyncWait >= 0 ? rawSyncWait : 40_000
  const signalFor = extra => options.signal ? AbortSignal.any([options.signal, extra.signal]) : extra.signal

  async function runWithAsyncSubmitHandoff({ reqSignal, apiKey, model, kind, submit }) {
    reqSignal?.throwIfAborted()
    if (isStdio || !syncJobs || !(syncWaitMs > 0)) {
      return { handedOff: false, submitted: await submit(reqSignal) }
    }

    const submitAbort = new AbortController()
    let handedOff = false
    const onClientAbort = () => {
      if (!handedOff) submitAbort.abort(reqSignal?.reason)
    }
    reqSignal?.addEventListener('abort', onClientAbort, { once: true })

    let settled = false
    let resolvedValue = null
    let rejectedError = null
    const submitPromise = Promise.resolve().then(() => submit(submitAbort.signal))
    const settledPromise = submitPromise.then(
      (val) => { settled = true; resolvedValue = val },
      (err) => { settled = true; rejectedError = err },
    )

    const waitController = new AbortController()
    const waitSig = reqSignal ? AbortSignal.any([reqSignal, waitController.signal]) : waitController.signal
    try {
      await Promise.race([
        settledPromise,
        sleep(syncWaitMs, undefined, { signal: waitSig }).catch(() => {}),
      ])
    } finally {
      waitController.abort()
    }

    if (settled) {
      reqSignal?.removeEventListener('abort', onClientAbort)
      if (rejectedError) throw rejectedError
      return { handedOff: false, submitted: resolvedValue }
    }

    if (reqSignal?.aborted) {
      reqSignal.removeEventListener('abort', onClientAbort)
      submitAbort.abort(reqSignal.reason)
      throw reqSignal.reason || new Error('Request aborted')
    }

    handedOff = true
    reqSignal?.removeEventListener('abort', onClientAbort)
    try {
      const { jobId } = syncJobs.adoptAsyncSubmit({ apiKey, model, kind, promise: submitPromise })
      return { handedOff: true, jobId }
    } catch (err) {
      submitAbort.abort(err)
      throw err
    }
  }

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

  const requireAuth = () => {
    const key = requireKey()
    if (options.auth && options.auth.apiKey) {
      return options.auth
    }
    return { authType: 'api_key', apiKey: key, grantId: '', clientId: isStdio ? 'stdio' : 'direct-key', scope: 'mcp' }
  }

  async function resolveToolReferences({ kind, params, spec = null, isDryRun = false, signal }) {
    const hasSetId = Boolean(params.reference_set_id)
    const hasLegacyRefs = kind === 'image'
      ? Boolean(params.source_urls?.length || params.source_paths?.length)
      : kind === 'video'
        ? Boolean(params.first_frame || params.last_frame || params.reference_files?.length)
        : Boolean(params.audio_urls?.length || params.image_url || params.video_url)

    if (hasSetId && hasLegacyRefs) {
      throw new Error('Do not mix reference_set_id with direct URL or path reference fields. Pass either reference_set_id or explicit references.')
    }

    const hasInlineAssetRefs = kind === 'image'
      ? (params.source_urls || []).some((u) => isAssetReference(u))
      : kind === 'video'
        ? isAssetReference(params.first_frame) || isAssetReference(params.last_frame) || (params.reference_files || []).some((r) => isAssetReference(r))
        : isAssetReference(params.image_url) || isAssetReference(params.video_url) || (params.audio_urls || []).some((u) => isAssetReference(u))

    if (!hasSetId && !hasInlineAssetRefs) {
      return params
    }
    if (!uploadSessions) {
      throw new Error('reference_set_id and asset:... references are only available on the hosted remote MCP server.')
    }

    const auth = requireAuth()
    const now = Math.floor(Date.now() / 1000)
    const verifyAssetLive = async (asset) => {
      if (!isDryRun && asset.etag && now <= Number(asset.putExpiresAt || 0) + 10) {
        await verifyObjectEtagUnchanged(asset.publicUrl, {
          expectedSize: asset.size,
          expectedEtag: asset.etag,
          fetchImpl,
          signal,
        })
      }
    }

    const checkGemini8kInlineSize = (asset) => {
      if (kind !== 'image' || spec?.protocol !== 'gemini_sync') return
      const sizeUpper = String(params.size || spec.defaultSize || '1K').toUpperCase()
      const mustInline = Array.isArray(spec.requiresInlineRefForSizes)
        && spec.requiresInlineRefForSizes.map((s) => s.toUpperCase()).includes(sizeUpper)
      if (mustInline && Number(asset.size) > MAX_REMOTE_DOWNLOAD_BYTES) {
        throw new Error(`Reference image "${asset.assetId}" (${(asset.size / 1048576).toFixed(1)} MiB) exceeds the 25 MiB inline limit for ${spec.id} ${sizeUpper}. Resize under 25 MiB or select 1K–4K.`)
      }
    }

    if (hasSetId) {
      const resolvedSet = uploadSessions.resolveReferenceSetForOwner({
        referenceSetId: params.reference_set_id,
        auth,
      })
      for (const asset of resolvedSet.assets) {
        await verifyAssetLive(asset)
      }

      if (kind === 'image') {
        for (const asset of resolvedSet.assets) {
          if (asset.kind !== 'image') {
            throw new Error(`generate_image only accepts image assets, but reference set "${params.reference_set_id}" contains a ${asset.kind} file ("${asset.assetId}"). Nothing was charged.`)
          }
          checkGemini8kInlineSize(asset)
        }
        return {
          ...params,
          source_urls: resolvedSet.assets.map((a) => ({ url: a.publicUrl, mimeType: a.mimeType })),
        }
      }

      if (kind === 'video') {
        let firstFrame = undefined
        let lastFrame = undefined
        const refFiles = []
        const videoAssets = []
        for (const asset of resolvedSet.assets) {
          if (asset.role === 'first_frame') {
            if (asset.kind !== 'image') throw new Error(`first_frame asset "${asset.assetId}" must be an image.`)
            firstFrame = asset.publicUrl
          } else if (asset.role === 'last_frame') {
            if (asset.kind !== 'image') throw new Error(`last_frame asset "${asset.assetId}" must be an image.`)
            lastFrame = asset.publicUrl
          } else {
            refFiles.push({ url: asset.publicUrl, type: asset.kind })
            if (asset.kind === 'video') videoAssets.push(asset)
          }
        }
        let refVideoSec = params.reference_video_seconds
        if (refVideoSec == null && videoAssets.length > 0 && videoAssets.every((a) => Number(a.durationSec) > 0)) {
          refVideoSec = Math.round(videoAssets.reduce((sum, a) => sum + Number(a.durationSec), 0) * 100) / 100
        }
        return {
          ...params,
          ...(firstFrame ? { first_frame: firstFrame } : {}),
          ...(lastFrame ? { last_frame: lastFrame } : {}),
          ...(refFiles.length > 0 ? { reference_files: refFiles } : {}),
          ...(refVideoSec != null ? { reference_video_seconds: refVideoSec } : {}),
        }
      }

      // kind === 'audio'
      const audioUrls = []
      let imageUrl = undefined
      let videoUrl = undefined
      for (const asset of resolvedSet.assets) {
        if (asset.kind === 'audio') {
          audioUrls.push(asset.publicUrl)
        } else if (asset.kind === 'image') {
          if (imageUrl) throw new Error('generate_audio accepts at most one reference image.')
          imageUrl = asset.publicUrl
        } else if (asset.kind === 'video') {
          if (videoUrl) throw new Error('generate_audio accepts at most one reference video.')
          videoUrl = asset.publicUrl
        }
      }
      return {
        ...params,
        ...(audioUrls.length > 0 ? { audio_urls: audioUrls } : {}),
        ...(imageUrl ? { image_url: imageUrl } : {}),
        ...(videoUrl ? { video_url: videoUrl } : {}),
      }
    }

    // Inline asset:... references in existing parameter fields
    if (kind === 'image') {
      const nextUrls = []
      for (const entry of params.source_urls || []) {
        if (isAssetReference(entry)) {
          const asset = uploadSessions.resolveAssetRefForOwner({ assetRef: entry, auth })
          if (asset.kind !== 'image') {
            throw new Error(`generate_image only accepts image assets, but "${asset.assetId}" is a ${asset.kind}. Nothing was charged.`)
          }
          checkGemini8kInlineSize(asset)
          await verifyAssetLive(asset)
          nextUrls.push({ url: asset.publicUrl, mimeType: asset.mimeType })
        } else {
          nextUrls.push(entry)
        }
      }
      return { ...params, source_urls: nextUrls }
    }

    if (kind === 'video') {
      let firstFrame = params.first_frame
      let lastFrame = params.last_frame
      if (isAssetReference(firstFrame)) {
        const asset = uploadSessions.resolveAssetRefForOwner({ assetRef: firstFrame, auth })
        if (asset.kind !== 'image') throw new Error(`first_frame must be an image, got ${asset.kind}.`)
        await verifyAssetLive(asset)
        firstFrame = asset.publicUrl
      }
      if (isAssetReference(lastFrame)) {
        const asset = uploadSessions.resolveAssetRefForOwner({ assetRef: lastFrame, auth })
        if (asset.kind !== 'image') throw new Error(`last_frame must be an image, got ${asset.kind}.`)
        await verifyAssetLive(asset)
        lastFrame = asset.publicUrl
      }
      const nextRefs = []
      const resolvedVideos = []
      for (const entry of params.reference_files || []) {
        if (isAssetReference(entry)) {
          const asset = uploadSessions.resolveAssetRefForOwner({ assetRef: entry, auth })
          await verifyAssetLive(asset)
          nextRefs.push({ url: asset.publicUrl, type: asset.kind })
          if (asset.kind === 'video') resolvedVideos.push(asset)
        } else {
          nextRefs.push(entry)
        }
      }
      let refVideoSec = params.reference_video_seconds
      const allVideoRefsResolved = resolvedVideos.length > 0
        && nextRefs.filter((r) => (typeof r === 'object' ? r.type === 'video' : false)).length === resolvedVideos.length
      if (refVideoSec == null && allVideoRefsResolved && resolvedVideos.every((a) => Number(a.durationSec) > 0)) {
        refVideoSec = Math.round(resolvedVideos.reduce((sum, a) => sum + Number(a.durationSec), 0) * 100) / 100
      }
      return {
        ...params,
        first_frame: firstFrame,
        last_frame: lastFrame,
        ...(params.reference_files ? { reference_files: nextRefs } : {}),
        ...(refVideoSec != null ? { reference_video_seconds: refVideoSec } : {}),
      }
    }

    // kind === 'audio'
    let imageUrl = params.image_url
    let videoUrl = params.video_url
    if (isAssetReference(imageUrl)) {
      const asset = uploadSessions.resolveAssetRefForOwner({ assetRef: imageUrl, auth })
      if (asset.kind !== 'image') throw new Error(`image_url must be an image, got ${asset.kind}.`)
      await verifyAssetLive(asset)
      imageUrl = asset.publicUrl
    }
    if (isAssetReference(videoUrl)) {
      const asset = uploadSessions.resolveAssetRefForOwner({ assetRef: videoUrl, auth })
      if (asset.kind !== 'video') throw new Error(`video_url must be a video, got ${asset.kind}.`)
      await verifyAssetLive(asset)
      videoUrl = asset.publicUrl
    }
    const nextAudios = []
    for (const entry of params.audio_urls || []) {
      if (isAssetReference(entry)) {
        const asset = uploadSessions.resolveAssetRefForOwner({ assetRef: entry, auth })
        if (asset.kind !== 'audio') throw new Error(`audio_urls entries must be audio, got ${asset.kind}.`)
        await verifyAssetLive(asset)
        nextAudios.push(asset.publicUrl)
      } else {
        nextAudios.push(entry)
      }
    }
    return {
      ...params,
      image_url: imageUrl,
      video_url: videoUrl,
      ...(params.audio_urls ? { audio_urls: nextAudios } : {}),
    }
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
          enabledIds = await fetchAvailableModelIds({ apiKey: key, baseUrl: resolveBaseUrl(), fetchImpl, clientIp }).catch(() => null)
        }
        const matched = searchPricingModels(pricingData, { query, category, vendor, limit }, mediaCatalog)
        const mediaById = new Map((mediaCatalog.models || []).map((m) => [m.id.toLowerCase(), m]))
        const rows = matched.models.map((m) => {
          const media = mediaById.get(String(m.id || '').toLowerCase())
          return {
            id: m.id,
            name: m.name,
            vendor: m.vendor,
            category: media?.kind || (m.supportedProtocols?.includes('audio-generation') || /-tts$/.test(m.id) ? 'audio' : m.category),
            billing: m.billing,
            priceEn: m.displayEn || null,
            priceZh: m.displayZh || null,
            officialReference: m.officialReference?.en || m.officialReference?.zh || null,
            protocols: media?.protocol === 'midjourney' ? ['midjourney'] : m.supportedProtocols || [],
            enabledForKey: enabledIds ? enabledIds.has(m.id) : undefined,
            mediaSpecSummary: media ? {
              kind: media.kind, protocol: media.protocol, summary: media.summary, defaultSize: media.defaultSize, defaultResolution: media.defaultResolution,
              defaultDuration: media.defaultDuration,
              minPromptChars: media.minPromptChars, maxPromptChars: media.maxPromptChars, maxRefImages: media.maxRefImages,
              maxRefVideos: media.maxRefVideos, maxRefAudios: media.maxRefAudios, maxRefFiles: media.maxRefFiles,
            } : undefined,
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
        const { model: pModel, spec: mSpec } = resolveQuote(pricingData, mediaCatalog, model)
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
              pricing: pModel && mSpec?.protocol === 'midjourney' ? { ...pModel, supportedProtocols: ['midjourney'] } : pModel || null,
              pricingStale: !!pricingData?.stale,
              mediaParameters: mSpec ? { ...mSpec, ...videoReferenceRules(mSpec.id) } : null,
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
      description: 'Deterministically estimate Brioi USD and CNY cost before running a model. Supports LLM and audio tokens (with prompt cache read), per-second video/audio, token-billed Seedance Ark, and per-call images (1K-8K, including reference-image fees where billed).',
      inputSchema: {
        model: z.string().min(1).max(120).describe('Brioi model ID or alias'),
        duration: z.number().min(1).max(360).optional().describe('Video or audio duration in seconds'),
        resolution: z.string().max(32).optional().describe('Video resolution (e.g. 480p, 720p, 1080p, 2k, 4k) or audio mode'),
        size: z.string().max(32).optional().describe('Image size tier (e.g. 1K, 2K, 4K, 8K)'),
        count: z.number().int().min(1).max(100).optional().default(1).describe('Number of images or calls'),
        mode: z.enum(['text_to_audio', 'reference_to_audio', 'video_reference_to_audio', 'separate_audio', 'dubbing_video']).optional(),
        reference_count: z.number().int().min(0).optional().describe('Input image count. See get_model for the selected model’s limit.'),
        reference_video_seconds: referenceVideoSecondsSchema,
        input_tokens: z.number().int().min(0).optional().describe('LLM total input tokens'),
        cached_input_tokens: z.number().int().min(0).optional().describe('LLM prompt-cache-read input tokens'),
        output_tokens: z.number().int().min(0).optional().describe('LLM output tokens'),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (params) => {
      try {
        const [pricingData, mediaCatalog] = await Promise.all([loadPricing({ fetchImpl }), loadMediaCatalog({ fetchImpl })])
        const { model: pModel, spec } = resolveQuote(pricingData, mediaCatalog, params.model)
        if (!pModel) {
          return {
            isError: true,
            content: [{ type: 'text', text: `Model "${params.model}" not found in live pricing catalog. Call search_models first.` }],
          }
        }
        if (spec && params.reference_count != null) checkImageCount(spec, params.reference_count)
        const effective = spec?.kind === 'video' ? videoParams(spec, params) : params
        const estimate = quoteForRequest(pricingData, pModel, spec, effective)
        if (!(estimate?.estimatedUsd >= 0) || estimate?.estimatedUsd == null) throw new Error(estimate?.note || 'Current price unavailable.')
        return {
          content: [{
            type: 'text',
            text: jsonText({
              asOfDate: pricingData?.asOfDate || null,
              usdExchangeRate: pricingData?.usdExchangeRate || 6.6667,
              ...estimate,
              note: estimate.note || 'Estimate is based on current public starting rates; actual billed charge in vip.brioi.com/usage-logs is authoritative. Group and usage can affect final cost.',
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
        const baseUrl = resolveBaseUrl()
        const pricingData = await loadPricing({ fetchImpl }).catch(() => null)
        const loadUsage = () => fetchTokenUsage({
          apiKey,
          baseUrl,
          fetchImpl,
          exchangeRate: pricingData?.usdExchangeRate || 6.6667,
          clientIp,
        })
        const usage = balanceCache
          ? await balanceCache.getOrFetch({ apiKey, baseUrl, fetcher: loadUsage })
          : await loadUsage()
        const isZeroAccount = typeof usage.accountBalanceUsd === 'number' && usage.accountBalanceUsd <= 0.001
        const isZeroToken = !usage.unlimitedQuota && typeof usage.tokenRemainingUsd === 'number' && usage.tokenRemainingUsd <= 0.001
        if (isZeroAccount || isZeroToken) {
          usage.zeroBalanceGuidance = isZeroAccount
            ? 'Your Brioi account balance is $0. Free read-only tools (search_models, get_model, estimate_cost, search_docs, get_doc, get_service_status) work at $0. To run image or video generation, top up at https://vip.brioi.com/wallet or open the bottom-right Support chat on https://vip.brioi.com/wallet to claim the $1 new-user trial credit (Google sign-in eligible — enough for ~60 Nano Banana 3 images or ~20 5s Muse Video clips).'
            : 'This MCP key has reached its spend cap. Increase the cap or create a new key at https://vip.brioi.com/keys, or top up at https://vip.brioi.com/wallet.'
        }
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
      description: 'Programmatic 2-step direct upload URL (POST /v1/media/upload) for shell/IDE clients that can read local files and execute HTTP PUT. Free even at $0 balance; check returned uploadExpiresInSeconds / publicExpiresInSeconds for active TTLs. For chat clients (Claude/ChatGPT/mobile) without shell access, use start_reference_upload or import_chat_file instead.',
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
          clientIp,
        })
        const curlCommand = buildCurlUploadCommand({
          uploadUrl: res.uploadUrl,
          contentType: res.contentType,
          filename,
        })
        return {
          content: [{
            type: 'text',
            text: jsonText({
              ...res,
              curlCommand,
              howToUpload: `PUT raw binary file to uploadUrl with Content-Type: ${res.contentType}, then pass publicUrl to generate_image / generate_video / generate_audio.`,
            }),
          }],
        }
      } catch (err) {
        return errorResult(err)
      }
    },
  )

  if (uploadPageEnabled) {
    server.registerTool(
      'start_reference_upload',
      {
        title: 'Create a browser upload link for reference media',
        description: 'Create a short-lived, sign-in-free browser upload link for reference images, videos, or audio (free, $0 charge). Use this in Claude, ChatGPT Mobile, or any remote chat client when the user wants to upload local files without terminal access, or when import_chat_file is unavailable/fails. Share the returned upload_url as a clickable link and wait for the user to confirm upload, then call get_reference_upload(upload_session_id).',
        inputSchema: {
          purpose: z.string().max(200).optional().describe('Short description shown on the upload page, e.g. "Edit product photo" or "First frame for 5s ad video"'),
          model: z.string().max(120).optional().describe('Optional target Brioi model ID/alias to automatically narrow allowed file kinds and file count limits'),
          kinds: z.array(z.enum(['image', 'video', 'audio'])).min(1).max(3).optional().describe('Optional allowed media types (defaults to model capability or all three)'),
          max_files: z.number().int().min(1).max(10).optional().describe('Maximum number of files to accept (1-10)'),
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      },
      async ({ purpose, model, kinds, max_files }) => {
        try {
          const auth = requireAuth()
          let allowedKinds = kinds
          let maxFiles = max_files ?? 10
          let resolvedModelId = ''
          if (model) {
            const [pricingData, mediaCatalog] = await Promise.all([
              loadPricing({ fetchImpl }).catch(() => null),
              loadMediaCatalog({ fetchImpl }),
            ])
            const { spec } = resolveQuote(pricingData, mediaCatalog, model)
            if (spec) {
              resolvedModelId = spec.id
              if (spec.protocol === 'recraft_svg' || spec.maxRefImages === 0) {
                throw new Error(`${spec.id} is text-only and does not accept reference media.`)
              }
              if (!allowedKinds) {
                if (spec.kind === 'image') {
                  allowedKinds = ['image']
                } else if (spec.kind === 'video') {
                  allowedKinds = ['image']
                  if (spec.supportsRefVideo) allowedKinds.push('video')
                  if (spec.supportsRefAudio) allowedKinds.push('audio')
                }
              }
              const cap = spec.kind === 'image' ? spec.maxRefImages : spec.maxRefFiles
              if (Number(cap) > 0) maxFiles = Math.min(maxFiles, Number(cap), 10)
            } else if (model === 'gemini-3.8-flash-tts' || model === 'gemini-3.8-flash-lite-tts') {
              throw new Error(`${model} is text-to-speech only and does not accept reference media.`)
            } else if (model === 'seed-audio-1.5') {
              resolvedModelId = 'seed-audio-1.5'
              if (!allowedKinds) allowedKinds = ['audio', 'image', 'video']
              maxFiles = Math.min(maxFiles, 6)
            }
          }

          const created = uploadSessions.createSession({
            auth,
            purpose: purpose || '',
            modelHint: resolvedModelId || model || '',
            allowedKinds: allowedKinds || ['image', 'video', 'audio'],
            maxFiles,
          })
          const uploadUrl = `${publicOrigin}/upload#t=${created.exchangeToken}`
          onTelemetry?.({ eventType: 'upload_session_start', toolName: 'start_reference_upload', model: resolvedModelId || model || '', apiKey: auth.apiKey })
          const payload = {
            status: 'waiting',
            upload_session_id: created.sessionId,
            reference_set_id: created.referenceSetId,
            upload_url: uploadUrl,
            markdown_link: `[Upload Reference Media](${uploadUrl})`,
            expires_at: new Date(created.expiresAt * 1000).toISOString(),
            limits: created.limits,
            charged: false,
            next_step: `Show the clickable link to the user, tell them uploading is free and you will quote costs before generating, and once they reply that uploading is done, call get_reference_upload(upload_session_id="${created.sessionId}").`,
          }
          return {
            content: [{ type: 'text', text: jsonText(payload) }],
            structuredContent: payload,
          }
        } catch (err) {
          return errorResult(err)
        }
      },
    )

    server.registerTool(
      'get_reference_upload',
      {
        title: 'Inspect verified files in a reference upload session',
        description: 'Read-only status check for a specific upload_session_id created by start_reference_upload. Returns verified asset summaries (kind, mime_type, size, dimensions, duration) and reference_set_id / asset_ref values for generate_image, generate_video, or generate_audio. Never guesses recent uploads from other sessions.',
        inputSchema: {
          upload_session_id: z.string().trim().min(1).max(120).describe('The exact upload_session_id returned by start_reference_upload'),
        },
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      },
      async ({ upload_session_id }) => {
        try {
          const auth = requireAuth()
          const summary = uploadSessions.getSessionForOwner({ sessionId: upload_session_id, auth })
          if (!summary) {
            return {
              isError: true,
              content: [{
                type: 'text',
                text: `Upload session "${upload_session_id}" was not found, expired, or belongs to a different authorization. Call start_reference_upload to create a fresh link — never reuse another session.`,
              }],
            }
          }
          return {
            content: [{ type: 'text', text: jsonText(summary) }],
            structuredContent: summary,
          }
        } catch (err) {
          return errorResult(err)
        }
      },
    )
  }

  if (chatFileImportEnabled) {
    const chatFileItemSchema = z.object({
      download_url: z.string().min(1).describe('Temporary HTTPS download URL provided by ChatGPT'),
      file_id: z.string().min(1).max(200).describe('ChatGPT attachment file_id'),
      mime_type: z.string().max(120).optional().describe('Optional MIME type hint'),
      file_name: z.string().max(180).optional().describe('Optional original filename hint'),
    }).passthrough()

    server.registerTool(
      'import_chat_file',
      {
        title: 'Import user attachments from ChatGPT into Brioi',
        description: 'ChatGPT only. Imports the actual file(s) attached by the user in the ChatGPT composer into Brioi temporary storage (free, $0 charge) and returns reference_set_id and asset_ref handles for generate_image, generate_video, or generate_audio. Never invent file_id or download_url. On Claude, mobile, or if import fails/returns a placeholder, share the returned fallback upload link or call start_reference_upload instead — never silently drop missing files and run text-only generation.',
        inputSchema: {
          files: z.array(chatFileItemSchema).min(1).max(10).describe('Attached file object(s) supplied by ChatGPT'),
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
        _meta: { 'openai/fileParams': ['files'] },
      },
      async ({ files }, extra) => {
        const auth = requireAuth()
        const buildFallbackError = (reason) => {
          let fallback = null
          if (uploadPageEnabled) {
            try {
              const created = uploadSessions.createSession({
                auth,
                purpose: 'Upload reference file(s)',
                allowedKinds: ['image', 'video', 'audio'],
                maxFiles: Math.max(4, Math.min(10, files.length)),
              })
              const uploadUrl = `${publicOrigin}/upload#t=${created.exchangeToken}`
              fallback = {
                upload_session_id: created.sessionId,
                upload_url: uploadUrl,
                markdown_link: `[Upload Reference Media](${uploadUrl})`,
                expires_at: new Date(created.expiresAt * 1000).toISOString(),
              }
            } catch {}
          }
          const payload = {
            status: 'fallback_required',
            error: reason,
            charged: false,
            ...(fallback ? { fallback_upload: fallback } : {}),
            next_step: fallback
              ? `Do NOT submit a paid text-only generation without the user's file. Ask the user to upload via ${fallback.markdown_link} and reply when done, then call get_reference_upload(upload_session_id="${fallback.upload_session_id}").`
              : 'Do NOT submit a paid text-only generation without the user file. Call start_reference_upload (or prepare_upload in a shell client) instead.',
          }
          return {
            isError: true,
            content: [{ type: 'text', text: jsonText(payload) }],
            structuredContent: payload,
          }
        }

        try {
          for (const item of files) {
            const placeholderErr = detectChatAttachmentPlaceholder(item, chatFileHostAllowlist)
            if (placeholderErr) {
              onTelemetry?.({ eventType: 'chat_file_import', toolName: 'import_chat_file', status: 'error', apiKey: auth.apiKey })
              return buildFallbackError(placeholderErr)
            }
          }

          const reqSignal = signalFor(extra)
          const importedItems = []
          for (let idx = 0; idx < files.length; idx += 1) {
            const item = files[idx]
            const cached = uploadSessions.findCachedChatImport({ auth, fileId: item.file_id })
            if (cached) {
              importedItems.push({
                fileId: item.file_id,
                kind: cached.kind,
                filename: cached.filename || item.file_name || `chat-file-${idx + 1}`,
                mimeType: cached.mime_type,
                size: Number(cached.verified_size ?? cached.expected_size),
                width: cached.width || null,
                height: cached.height || null,
                durationSec: cached.duration_sec || null,
                objectKey: cached.object_key || null,
                etag: cached.etag || '',
                publicUrl: cached.publicUrl,
                putExpiresAt: Number(cached.put_expires_at),
                publicExpiresAt: Number(cached.public_expires_at),
              })
              continue
            }

            const releaseSlot = uploadSessions.acquireChatImportSlot(auth)
            try {
              const dl = await downloadChatAttachment(item.download_url, {
                allowedHostSuffixes: chatFileHostAllowlist,
                fetchImpl,
                lookupImpl,
                signal: reqSignal,
              })
              const ext = dl.mimeType === 'image/jpeg'
                ? 'jpg'
                : dl.mimeType === 'image/webp'
                  ? 'webp'
                  : dl.mimeType === 'image/gif'
                    ? 'gif'
                    : dl.mimeType === 'video/mp4'
                      ? 'mp4'
                      : dl.mimeType === 'video/quicktime'
                        ? 'mov'
                        : dl.mimeType === 'video/webm'
                          ? 'webm'
                          : dl.mimeType === 'audio/mpeg'
                            ? 'mp3'
                            : dl.mimeType === 'audio/wav'
                              ? 'wav'
                              : 'png'
              const cleanName = String(item.file_name || '').trim().replace(/[\r\n\0/\\]+/g, '_').slice(0, 120) || `chat-file-${idx + 1}.${ext}`
              const hosted = await uploadBufferToBrioiMedia(dl.bytes, {
                mimeType: dl.mimeType,
                filename: cleanName,
                apiKey: auth.apiKey,
                baseUrl: resolveBaseUrl(),
                fetchImpl,
                signal: reqSignal,
              })
              importedItems.push({
                fileId: item.file_id,
                kind: dl.kind,
                filename: cleanName,
                mimeType: hosted.mimeType || dl.mimeType,
                size: dl.size,
                objectKey: hosted.objectKey || null,
                etag: '',
                publicUrl: hosted.url,
                putExpiresAt: hosted.putExpiresAt,
                publicExpiresAt: hosted.publicExpiresAt,
              })
            } finally {
              releaseSlot()
            }
          }

          const saved = uploadSessions.saveChatImportedSet({
            auth,
            purpose: 'ChatGPT attachment import',
            importedItems,
          })
          onTelemetry?.({ eventType: 'chat_file_import', toolName: 'import_chat_file', status: 'ok', apiKey: auth.apiKey })
          return {
            content: [{ type: 'text', text: jsonText(saved) }],
            structuredContent: saved,
          }
        } catch (err) {
          onTelemetry?.({ eventType: 'chat_file_import', toolName: 'import_chat_file', status: 'error', apiKey: auth.apiKey })
          return buildFallbackError(sanitizeErrorText(err?.message || String(err)))
        }
      },
    )
  }

  server.registerTool(
    'generate_image',
    {
      title: 'Generate or edit AI images',
      description: 'Generate or edit 1-4 images across Recraft V4.1 Vector (SVG, 1:1, text-only), Midjourney (mj_imagine produces one grid per call, mj_upscale selects U1–U4 for a separate charge), Nano Banana 3 (1K-8K), GPT Image 2/2.5/2.6 (incl. GIF), Seedream 5.5, and Muse Image 2.0. Supports dry_run: true for zero-cost price preview, max_cost_usd budget guard, and confirm_high_cost for 8K. CONSUMES CREDITS.',
      inputSchema: {
        prompt: z.string().min(1).optional().describe('Required except for mj_upscale. Put Midjourney options such as --v 9 or --niji 8 at the end.'),
        parent_task_id: z.string().trim().min(1).max(200).optional().describe('mj_upscale only. Completed Midjourney grid ID (mj:...) from get_task.'),
        button: z.enum(['U1', 'U2', 'U3', 'U4']).optional().describe('mj_upscale only. Select one grid cell in reading order.'),
        model: z.string().max(120).optional().describe('Model ID or alias (defaults to nano-banana-3). Call search_models(category="image") to browse.'),
        size: z.string().max(32).optional().describe('Resolution tier (1K/2K/4K/8K for Nano Banana 3, or auto/1024x1024/1536x1024 for GPT Image)'),
        aspect_ratio: z.string().max(16).optional().describe('Aspect ratio, e.g. 1:1, 16:9, 9:16, 3:2, 2:3, 4:5, 21:9'),
        count: z.number().int().min(1).max(4).optional().default(1).describe('Number of images to generate (1-4)'),
        quality: z.enum(['auto', 'low', 'medium', 'high']).optional().describe('Quality level for GPT Image models'),
        output_format: z.enum(['png', 'jpeg', 'webp', 'gif']).optional().describe('Output format (gif supported on gpt-image-2.6-*)'),
        frame_count: z.number().int().min(2).max(16).optional(),
        frame_duration_ms: z.number().int().min(20).max(2000).optional(),
        style: z.string().max(200).optional(),
        negative_prompt: z.string().optional(),
        source_urls: z.array(z.union([z.string().url(), z.object({ url: z.string().url(), mimeType: z.enum(['image/png','image/jpeg','image/webp','image/gif']) })])).optional().describe('Public HTTPS image URLs or verified asset:<id> handles from get_reference_upload / import_chat_file. Combined with source_paths, subject to get_model mediaParameters.maxRefImages.'),
        source_paths: z.array(z.string()).optional().describe('Local file paths (local stdio mode only; in remote mode use start_reference_upload, import_chat_file, or prepare_upload)'),
        reference_set_id: z.string().trim().min(1).max(120).optional().describe('Verified reference_set_id returned by get_reference_upload or import_chat_file. Cannot be mixed with source_urls/source_paths.'),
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
        const { spec, model: pModel } = resolveQuote(pricingData, mediaCatalog, params.model, 'image')
        if (!spec) {
          return { isError: true, content: [{ type: 'text', text: `Unknown image model "${params.model}". Call search_models(category="image") first.` }] }
        }
        params = await resolveToolReferences({ kind: 'image', params, spec, isDryRun: Boolean(params.dry_run), signal: signalFor(extra) })
        const refs = (params.source_paths?.length || 0) + (params.source_urls?.length || 0)
        validateImageOptions(spec, params)
        if (spec.id !== 'mj_upscale') checkPrompt(spec, params.prompt)
        checkImageCount(spec, refs)
        if (spec.protocol === 'gemini_sync' && !spec.requiresInlineRefForSizes?.includes((params.size || spec.defaultSize).toUpperCase())) {
          for (const ref of params.source_urls || []) {
            const mime = ref.mimeType || inferReferenceMime(ref.url || ref)
            if (!mime?.startsWith('image/')) throw new Error('Provide {url, mimeType} for image URLs without a known image extension.')
          }
        }
        if (!isStdio && params.source_paths?.length) throw new Error('Remote mode requires uploaded source_urls.')
        if (params.output_format === 'gif' && !spec.id.startsWith('gpt-image-2.6-')) throw new Error('GIF requires GPT Image 2.6')
        if ((params.frame_count || params.frame_duration_ms) && params.output_format !== 'gif') throw new Error('Frame options require GIF')
        if (params.size && spec.sizes && !spec.sizes.some(v => v.toLowerCase() === params.size.toLowerCase()) &&
          !(spec.protocol === 'openai_async_image' && /^\d+x\d+$/i.test(params.size))) throw new Error('Unsupported image size')
        if (spec.protocol === 'seedream_async' && params.size && !/^(?:[12]k|\d+x\d+)$/i.test(params.size)) throw new Error('Seedream supports 1K or 2K')
        const estimate = quoteForRequest(pricingData, pModel, spec, params)

        if (params.dry_run) {
          return {
            content: [{
              type: 'text',
              text: jsonText({
                dryRun: true,
                model: spec.id,
                protocol: spec.protocol,
                estimate,
                ...(!(estimate?.estimatedUsd > 0) && { warning: estimate?.note || 'Reliable price unavailable. Automatic submission is blocked.' }),
                charged: false,
              }),
            }],
          }
        }

        enforceBudget(spec, params, estimate)
        const apiKey = requireKey()
        const baseUrl = resolveBaseUrl()
        const reqSignal = signalFor(extra)
        const guidance = 'Poll accepted IDs with get_task. Check unknown submissions in usage logs before retrying. Retry only unsubmitted or confirmed failed slots.'

        // Hosted remote HTTP mode + sync Gemini image (e.g. Nano Banana 3):
        // Run inside a detached server-side job so client 60s/120s MCP tool timeouts or network drops NEVER lose paid images.
        if (!isStdio && spec.protocol === 'gemini_sync' && syncJobs) {
          const sizeUpper = String(params.size || spec.defaultSize || '1K').toUpperCase()
          const mustInlineForGemini = Array.isArray(spec.requiresInlineRefForSizes) &&
            spec.requiresInlineRefForSizes.map((s) => s.toUpperCase()).includes(sizeUpper)
          if (mustInlineForGemini) {
            for (const ref of params.source_urls || []) {
              await assertSafeRemoteUrl(typeof ref === 'string' ? ref : ref.url)
            }
          }
          reqSignal?.throwIfAborted()

          const count = Math.max(1, Number(params.count || 1))
          const launched = []
          const unsubmitted = []
          for (let index = 1; index <= count; index++) {
            if (reqSignal?.aborted) {
              unsubmitted.push(index)
              continue
            }
            const job = syncJobs.startJob({
              apiKey,
              model: spec.id,
              kind: 'image',
              runner: async () => {
                const res = await submitAndPollImage(spec, { ...params, count: 1 }, {
                  apiKey,
                  baseUrl,
                  fetchImpl,
                  allowLocalFiles: false,
                  pollTimeoutMs: 0,
                  syncTimeoutMs,
                })
                const hostedUrls = []
                const compactInline = []
                const failedOutputs = []
                for (let idx = 0; idx < res.items.length; idx++) {
                  const item = res.items[idx]
                  if (item.kind === 'url' && item.url) {
                    hostedUrls.push(item.url)
                  } else if (item.kind === 'inline' && item.data) {
                    const bytes = Buffer.from(item.data, 'base64')
                    const mime = item.mimeType || 'image/png'
                    const ext = mime === 'image/jpeg' ? 'jpg' : mime === 'image/webp' ? 'webp' : mime === 'image/gif' ? 'gif' : 'png'
                    try {
                      const hosted = await uploadBufferToBrioiMedia(bytes, {
                        mimeType: mime,
                        filename: `${spec.id}-${index}-${idx + 1}.${ext}`,
                        apiKey,
                        baseUrl,
                        fetchImpl,
                      })
                      hostedUrls.push(hosted.url)
                    } catch {
                      if (item.data.length > 1_600_000) failedOutputs.push(idx + 1)
                      else compactInline.push({ type: 'image', mimeType: mime, data: item.data })
                    }
                  }
                }
                if (failedOutputs.length > 0 && hostedUrls.length === 0 && compactInline.length === 0) {
                  return {
                    status: 'delivery_failed',
                    urls: hostedUrls,
                    inlineBlocks: compactInline,
                    error: `Failed to host generated output(s) (${failedOutputs.join(', ')}). Do not regenerate automatically.`,
                  }
                }
                return {
                  status: failedOutputs.length > 0 ? 'delivery_failed' : 'completed',
                  urls: hostedUrls,
                  inlineBlocks: compactInline,
                  error: failedOutputs.length > 0 ? `Delivery failed for output(s): ${failedOutputs.join(', ')}. Do not regenerate automatically.` : null,
                }
              },
            })
            launched.push({ index, ...job })
          }

          if (syncWaitMs > 0 && launched.length > 0 && !reqSignal?.aborted) {
            const waitController = new AbortController()
            const waitSig = reqSignal ? AbortSignal.any([reqSignal, waitController.signal]) : waitController.signal
            try {
              await Promise.race([
                Promise.allSettled(launched.map((j) => j.promise)),
                sleep(syncWaitMs, undefined, { signal: waitSig }).catch(() => {}),
              ])
            } finally {
              waitController.abort()
            }
          }

          const slots = []
          const urls = []
          const inlineBlocks = []
          const pendingTaskIds = []
          const deliveryErrors = []
          for (const j of launched) {
            const snap = syncJobs.getJob(j.jobId, apiKey)
            if (!snap || snap.status === 'pending') {
              slots.push({ index: j.index, status: 'pending', taskId: j.jobId, outputIndexes: [] })
              pendingTaskIds.push(j.jobId)
              continue
            }
            if (snap.status === 'completed') {
              const startIdx = urls.length + inlineBlocks.length
              urls.push(...snap.urls)
              inlineBlocks.push(...snap.inlineBlocks)
              const totalAdded = snap.urls.length + snap.inlineBlocks.length
              slots.push({
                index: j.index,
                status: 'completed',
                taskId: j.jobId,
                outputIndexes: Array.from({ length: totalAdded }, (_, k) => startIdx + k + 1),
              })
              continue
            }
            if (snap.status === 'delivery_failed') {
              urls.push(...snap.urls)
              inlineBlocks.push(...snap.inlineBlocks)
              deliveryErrors.push(j.index)
              slots.push({ index: j.index, status: 'delivery_failed', taskId: j.jobId, error: snap.error, outputIndexes: [] })
              continue
            }
            slots.push({ index: j.index, status: 'failed', taskId: j.jobId, error: snap.error || 'Image generation failed', outputIndexes: [] })
          }

          const failed = slots.find((s) => s.status === 'failed')
          const hasOutputs = urls.length > 0 || inlineBlocks.length > 0
          const incomplete = Boolean(failed) || unsubmitted.length > 0
          const overallStatus = deliveryErrors.length
            ? 'delivery_failed'
            : incomplete
              ? 'partial'
              : pendingTaskIds.length
                ? 'pending'
                : 'completed'

          if (!hasOutputs && !pendingTaskIds.length) {
            return jobResult({
              kind: 'image',
              model: spec.id,
              status: deliveryErrors.length ? 'delivery_failed' : failed?.status || overallStatus,
              slots,
              pendingTaskIds,
              unsubmitted,
              deliveryErrors,
              urls,
              estimate,
              error: failed?.error || slots.find((s) => s.error)?.error,
              nextStep: guidance,
            }, true)
          }

          const lines = []
          if (hasOutputs) {
            lines.push(
              `Generated ${urls.length + inlineBlocks.length} image(s) with **${spec.id}**${estimate?.estimatedUsd ? ` (est. $${estimate.estimatedUsd} / ¥${estimate.estimatedCny})` : ''}.`,
              ...urls.map((u, i) => {
                const viewUrl = buildMediaViewUrl(u, mediaCatalog.mediaViewBaseUrl)
                return `${i + 1}. Direct URL: ${u}${viewUrl ? ` | Viewer: ${viewUrl}` : ''}`
              }),
            )
          } else {
            lines.push(`Submitted ${pendingTaskIds.length} image render(s) with **${spec.id}**${estimate?.estimatedUsd ? ` (est. $${estimate.estimatedUsd} / ¥${estimate.estimatedCny})` : ''}. Still rendering on Brioi server.`)
          }
          if (deliveryErrors.length) lines.push('Delivery failed for output(s): ' + deliveryErrors.join(', ') + '. Do not regenerate automatically.')
          if (incomplete) lines.push(JSON.stringify({ slots, unsubmitted }), guidance)
          if (pendingTaskIds.length > 0) {
            lines.push(`Still rendering task_id(s): ${pendingTaskIds.join(', ')}. Call get_task(task_id="${pendingTaskIds[0]}", wait_seconds=30) to retrieve the finished image URL without regenerating.`)
          }
          return {
            isError: incomplete || deliveryErrors.length > 0,
            content: [{ type: 'text', text: lines.join('\n') }, ...inlineBlocks],
            structuredContent: {
              kind: 'image',
              model: spec.id,
              status: overallStatus,
              slots,
              unsubmitted,
              deliveryErrors,
              urls,
              pendingTaskIds,
              estimate,
            },
          }
        }

        const source_paths = (params.source_paths || []).map(resolveUserPath).filter(Boolean)
        const { slots, items: allItems, unsubmitted } = await imageBatch(spec, { ...params, source_paths }, {
          apiKey, baseUrl, fetchImpl, allowLocalFiles: isStdio, pollIntervalMs, syncTimeoutMs, signal: reqSignal,
        })
        const pendingTaskIds = slots.filter(s => s.status === 'pending').map(s => s.taskId)
        const failed = slots.find(s => s.error)
        const receipt = { kind: 'image', model: spec.id, slots, pendingTaskIds, unsubmitted, estimate }
        const incomplete = !!failed || unsubmitted.length > 0
        const status = incomplete ? 'partial' : pendingTaskIds.length ? 'pending' : 'completed'
        if (!allItems.length) {
          return jobResult({ ...receipt, status: failed?.status || status, error: failed?.error, nextStep: guidance }, incomplete)
        }

        if (isStdio && allItems.length > 0) {
          const saved = []
          for (const item of allItems) {
            try {
              saved.push(...await persistImageItems([item], { apiKey, baseUrl: resolveBaseUrl(), fetchImpl, signal: signalFor(extra) }))
            } catch (err) {
              return jobResult({ ...receipt, status: 'delivery_failed', error: sanitizeErrorText(err.message),
                savedPaths: saved.map(s => s.path), urls: allItems.map(i => i.url).filter(Boolean), nextStep: guidance }, true)
            }
          }
          const content = []
          const lines = [
            `Generated ${saved.length} image(s) with **${spec.id}**${estimate?.estimatedUsd ? ` (est. $${estimate.estimatedUsd} / ¥${estimate.estimatedCny})` : ''}.`,
            ...saved.map((s, idx) => `${idx + 1}. Saved: \`${s.path}\` (${(s.size / 1024).toFixed(0)} KB)${s.sourceUrl ? ` · [Open](${buildMediaViewUrl(s.sourceUrl, mediaCatalog.mediaViewBaseUrl) || s.sourceUrl})` : ''}\n${buildLocalImageMarkdown(s.path, `${spec.id} #${idx + 1}`)}`),
          ]
          if (pendingTaskIds.length > 0) lines.push(`Pending task(s): ${pendingTaskIds.join(', ')} (call get_task to collect).`)
          if (incomplete) lines.push(JSON.stringify({ slots, unsubmitted }), guidance)
          content.push({ type: 'text', text: lines.join('\n') })
          for (const s of saved) {
            if (s.preview) content.push(s.preview)
          }
          return {
            isError: incomplete,
            content,
            structuredContent: {
              kind: 'image',
              model: spec.id,
              status, slots, unsubmitted,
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
        const deliveryErrors = []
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
                signal: signalFor(extra),
              })
              urls.push(hosted.url)
            } catch {
              // Fallback to inline only if upload failed and image is reasonably compact
              if (item.data.length > 1_600_000) deliveryErrors.push(idx + 1)
              else {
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
        if (deliveryErrors.length) lines.push('Delivery failed for output(s): ' + deliveryErrors.join(', ') + '. Do not regenerate automatically.')
        if (incomplete) lines.push(JSON.stringify({ slots, unsubmitted }), guidance)
        if (pendingTaskIds.length > 0) {
          lines.push(`Still rendering task_id(s): ${pendingTaskIds.join(', ')}. Call get_task to retrieve results.`)
        }
        return {
          isError: incomplete || !!deliveryErrors.length,
          content: [{ type: 'text', text: lines.join('\n') }, ...inlineBlocks],
          structuredContent: {
            kind: 'image',
            model: spec.id,
            status: deliveryErrors.length ? 'delivery_failed' : status, slots, unsubmitted, deliveryErrors,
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
      description: 'Submit an asynchronous video generation task across Seedance 2.6/2.5/2.0 (full doubao-seedance-* IDs use the native Ark endpoint), Kling 4.5 Preview (supports 480p->1080p finalize_task_id), Muse Video 2.0, PixVerse V7, HappyWan, Wan 3.0, and Gemini Omni. Returns task_id immediately. Supports dry_run: true and max_cost_usd guard. CONSUMES CREDITS.',
      inputSchema: {
        prompt: z.string().optional().describe('Required except for Kling draft finalization or Wan 3.0 with media. HappyWan and HappyWan Prime accept up to 20000 Unicode characters. See get_model mediaParameters.maxPromptChars for other models.'),
        model: z.string().max(120).optional().describe('Model ID or alias (defaults to seedance-2-5-flash; e.g. doubao-seedance-2-6-261215, kling-4.5-preview, muse-video-2.0, pixverse-v7, happywan)'),
        duration: z.number().int().min(1).max(60).optional().describe('Clip duration in seconds (default varies by model)'),
        resolution: z.string().max(16).optional().describe('Resolution, e.g. 480p, 720p, 1080p, 2k, 4k'),
        aspect_ratio: z.string().max(16).optional().describe('Aspect ratio, e.g. 16:9, 9:16, 1:1, 21:9'),
        first_frame: z.string().trim().min(1).optional().describe('First-frame image HTTPS URL, asset:<id> handle, or local path in stdio mode'),
        last_frame: z.string().trim().min(1).optional().describe('Last-frame image HTTPS URL, asset:<id> handle, or local path in stdio mode'),
        reference_video_seconds: referenceVideoSecondsSchema,
        mute_voice: z.boolean().optional(),
        camera_motion: z.string().max(100).optional(),
        style_preset: z.string().max(200).optional(),
        reference_files: z.array(z.union([z.string(), z.object({ url: z.string().url(), type: z.enum(['image','video','audio']) })])).max(70).optional().describe('Reference image/video/audio HTTPS URLs, asset:<id> handles, or local paths in stdio mode'),
        reference_set_id: z.string().trim().min(1).max(120).optional().describe('Verified reference_set_id returned by get_reference_upload or import_chat_file. Cannot be mixed with first_frame/last_frame/reference_files.'),
        generate_audio: z.boolean().optional().describe('Enable/disable native audio where supported'),
        finalize_task_id: z.string().optional().describe('Kling | Official 480p draft, one separately billed upgrade within 24h. Preview first, then confirm_high_cost.'),
        dry_run: z.boolean().optional().default(false).describe('Validate parameters and return estimated cost without submitting or charging'),
        max_cost_usd: z.number().positive().optional().describe('Abort without charging if estimated USD cost exceeds this cap'),
        confirm_high_cost: z.boolean().optional().default(false).describe('Required for 2K/4K, >10s clips, or estimated cost >= $2.00'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (params, extra) => {
      try {
        if (params.finalize_task_id) {
          return await finalizeDraft(params, await loadPricing({ fetchImpl }), {
            apiKey: requireKey(), baseUrl: resolveBaseUrl(), fetchImpl, signal: signalFor(extra),
          })
        }

        const [mediaCatalog, pricingData] = await Promise.all([
          loadMediaCatalog({ fetchImpl }),
          loadPricing({ fetchImpl }),
        ])
        const { spec, model: pModel } = resolveQuote(pricingData, mediaCatalog, params.model, 'video')
        if (!spec) {
          return { isError: true, content: [{ type: 'text', text: `Unknown video model "${params.model}". Call search_models(category="video") first.` }] }
        }

        params = await resolveToolReferences({ kind: 'video', params, spec, isDryRun: Boolean(params.dry_run), signal: signalFor(extra) })
        checkPrompt(spec, params.prompt, params.first_frame || params.last_frame || params.reference_files?.length)
        params = videoParams(spec, params)
        if (params.reference_video_seconds && !params.has_reference_video) throw new Error('reference_video_seconds requires a video in reference_files')
        if (!isStdio && [params.first_frame, params.last_frame, ...(params.reference_files || [])].some(ref => ref && !/^https:\/\//i.test(ref.url || ref))) {
          throw new Error('Remote video references require HTTPS URLs. Use prepare_upload first.')
        }
        const estimate = quoteForRequest(pricingData, pModel, spec, params)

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
                ...(!(estimate?.estimatedUsd > 0) && { warning: estimate?.note || 'Reliable price unavailable. Automatic submission is blocked.' }),
                charged: false,
              }),
            }],
          }
        }

        enforceBudget(spec, params, estimate)
        const apiKey = requireKey()
        const normalizedParams = {
          ...params,
          first_frame: params.first_frame ? (isStdio ? resolveUserPath(params.first_frame) : params.first_frame) : undefined,
          last_frame: params.last_frame ? (isStdio ? resolveUserPath(params.last_frame) : params.last_frame) : undefined,
          reference_files: (params.reference_files || []).map((f) => (isStdio && typeof f === 'string' ? resolveUserPath(f) : f)),
        }
        const outcome = await runWithAsyncSubmitHandoff({
          reqSignal: signalFor(extra),
          apiKey,
          model: spec.id,
          kind: 'video',
          submit: (signal) => submitVideoTask(spec, normalizedParams, {
            apiKey,
            baseUrl: resolveBaseUrl(),
            fetchImpl,
            allowLocalFiles: isStdio,
            submitTimeoutMs,
            signal,
          }),
        })

        if (outcome.handedOff) {
          const payload = {
            status: 'submitted',
            taskId: outcome.jobId,
            model: spec.id,
            rawStatus: 'submitting',
            estimate,
            nextStep: `Submission is still completing on Brioi server (e.g. reference upload or automatic failover). Do NOT resubmit. Call get_task(task_id="${outcome.jobId}", wait_seconds=25) to retrieve the task ID or finished video.`,
          }
          return {
            content: [{ type: 'text', text: jsonText(payload) }],
            structuredContent: {
              kind: 'video',
              model: spec.id,
              status: 'pending',
              taskId: outcome.jobId,
              pendingTaskIds: [outcome.jobId],
              estimate,
            },
          }
        }

        const submitted = outcome.submitted
        return {
          content: [{
            type: 'text',
            text: jsonText({
              status: 'submitted',
              taskId: submitted.taskId,
              model: submitted.model,
              rawStatus: submitted.rawStatus,
              estimate,
              nextStep: `Call get_task(task_id="${submitted.taskId}", wait_seconds=25) to wait for completion. Retain the task ID until delivery.`,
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
        max_cost_usd: z.number().positive().optional().describe('Threshold on estimated cost only, final audio duration may differ'),
        confirm_high_cost: z.boolean().optional().default(false),
        dubbing_config: z.object({ target_language: z.string().trim().min(1).max(40) }).passthrough().optional(),
        prompt: z.string().min(1).optional().describe('Text to speak (for TTS) or audio/SFX/music script (for Seed Audio 1.5)'),
        model: z.enum(['seed-audio-1.5', 'gemini-3.8-flash-tts', 'gemini-3.8-flash-lite-tts']).optional().default('seed-audio-1.5'),
        voice: z.string().max(40).optional().describe('Voice name for gemini-3.8-flash-tts / gemini-3.8-flash-lite-tts (e.g. Kore, Puck, Zephyr, Aoede, Charon)'),
        style: z.string().max(200).optional().describe('Speaking tone hint for gemini-3.8-flash-tts / gemini-3.8-flash-lite-tts'),
        mode: z.enum(['text_to_audio', 'reference_to_audio', 'video_reference_to_audio', 'separate_audio', 'dubbing_video']).optional(),
        duration: z.number().int().min(1).max(360).optional().describe('Target duration in seconds for seed-audio-1.5'),
        output_format: z.enum(['mp3', 'wav', 'pcm', 'ogg_opus']).optional().default('mp3'),
        audio_urls: z.array(z.string()).max(6).optional().describe('Reference audio URLs or asset:<id> handles for seed-audio-1.5'),
        image_url: z.string().optional().describe('Reference image URL or asset:<id> handle for seed-audio-1.5'),
        video_url: z.string().optional().describe('Reference/dubbing video URL or asset:<id> handle for seed-audio-1.5'),
        reference_set_id: z.string().trim().min(1).max(120).optional().describe('Verified reference_set_id returned by get_reference_upload or import_chat_file. Cannot be mixed with audio_urls/image_url/video_url.'),
        dry_run: z.boolean().optional().default(false),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      _meta: { ui: { resourceUri: GALLERY_RESOURCE_URI } },
    },
    async (params, extra) => {
      try {
        const pricingData = await loadPricing({ fetchImpl })
        params = await resolveToolReferences({ kind: 'audio', params, spec: null, isDryRun: Boolean(params.dry_run), signal: signalFor(extra) })
        if (params.image_url && (params.video_url || params.audio_urls?.length)) throw new Error('Image references cannot accompany audio or video')
        if (params.model !== 'seed-audio-1.5' && (params.mode || params.video_url || params.image_url || params.audio_urls?.length || params.dubbing_config)) throw new Error('Reference and dubbing modes require Seed Audio')
        if (params.mode !== 'dubbing_video' && params.dubbing_config) throw new Error('Choose dubbing_video to use dubbing_config')
        if (params.mode === 'video_reference_to_audio' && !params.video_url) throw new Error('Video reference required')
        if (params.mode === 'separate_audio' && (params.audio_urls?.length !== 1 || params.video_url)) throw new Error('Separation requires exactly one audio reference')
        if (params.mode === 'dubbing_video') {
          if (params.audio_urls?.length || params.prompt?.trim()) throw new Error('Dubbing accepts a video and dubbing_config only')
          if (!params.dubbing_config || !params.video_url || params.model !== 'seed-audio-1.5') throw new Error('Dubbing requires Seed Audio, video_url and dubbing_config.target_language')
        } else if (!params.prompt?.trim()) throw new Error('Audio prompt required')
        const pModel = pricingData?.models?.find(m => m.id === params.model)
        const estimate = quoteForRequest(pricingData, pModel, null, params)

        if (params.dry_run) {
          return { content: [{ type: 'text', text: jsonText({ dryRun: true, model: params.model, estimate, charged: false }) }] }
        }

        enforceBudget({ kind: 'audio' }, params, estimate)
        const apiKey = requireKey()
        const isAsyncAudio = params.model === 'seed-audio-1.5'
        if (isAsyncAudio) {
          const outcome = await runWithAsyncSubmitHandoff({
            reqSignal: signalFor(extra),
            apiKey,
            model: params.model,
            kind: 'audio',
            submit: (signal) => submitAudioGeneration(params, {
              apiKey,
              baseUrl: resolveBaseUrl(),
              fetchImpl,
              allowLocalFiles: isStdio,
              submitTimeoutMs,
              signal,
            }),
          })
          if (outcome.handedOff) {
            const payload = {
              status: 'submitted',
              model: params.model,
              taskId: outcome.jobId,
              rawStatus: 'submitting',
              estimate,
              nextStep: `Submission is still completing on Brioi server. Do NOT resubmit. Call get_task(task_id="${outcome.jobId}", wait_seconds=20) to fetch the task ID or generated audio URL.`,
            }
            return {
              content: [{ type: 'text', text: jsonText(payload) }],
              structuredContent: {
                kind: 'audio',
                model: params.model,
                status: 'pending',
                taskId: outcome.jobId,
                pendingTaskIds: [outcome.jobId],
                estimate,
              },
            }
          }
          const res = outcome.submitted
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

        const res = await submitAudioGeneration(params, {
          apiKey,
          baseUrl: resolveBaseUrl(),
          fetchImpl,
          allowLocalFiles: isStdio,
          submitTimeoutMs,
          signal: signalFor(extra),
        })

        const urls = []
        const savedPaths = []
        for (let idx = 0; idx < res.items.length; idx++) {
          const item = res.items[idx]
          if (item.kind === 'audio_url' && item.url) {
            urls.push(item.url)
          } else if (item.kind === 'inline_audio' && item.data) {
            let bytes = Buffer.from(item.data, 'base64')
            let mime = String(item.mimeType || 'audio/wav').toLowerCase()
            if (isWavBytes(bytes)) {
              mime = 'audio/wav'
            } else if (mime.includes('l16') || mime.includes('pcm') || mime === 'audio/wav' || mime === 'audio/x-wav') {
              const rateMatch = /rate=(\d+)/i.exec(mime)
              const rate = rateMatch ? Number(rateMatch[1]) : 24000
              bytes = wrapPcmAsWav(bytes, rate)
              mime = 'audio/wav'
            }
            if (isStdio) {
              try {
                const saved = await saveAudioBytes(bytes, { mimeHint: mime })
                savedPaths.push(saved.path)
              } catch (err) {
                return jobResult({ kind: 'audio', status: 'delivery_failed', urls, savedPaths, error: sanitizeErrorText(err.message) }, true)
              }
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
                  signal: signalFor(extra),
                })
                urls.push(hosted.url)
              } catch {
                // Report delivery_failed with any outputs already delivered below.
              }
            }
          }
        }
        if (savedPaths.length + urls.length !== res.items.length) {
          return jobResult({ kind: 'audio', status: 'delivery_failed', urls, savedPaths, error: 'Audio hosting failed. Do not regenerate automatically.' }, true)
        }
        return {
          content: [{
            type: 'text',
            text: jsonText({
              status: 'completed',
              model: res.model,
              urls,
              savedPaths: savedPaths.length ? savedPaths : undefined,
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
        prompt: z.string().max(12000).optional().describe('Quick test only, up to 12000 UTF-16 code units. Use the chat API for longer inputs.'),
        system: z.string().max(4000).optional().describe('Quick test only, up to 4000 UTF-16 code units. Use the chat API for longer instructions.'),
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
          signal: signalFor(extra),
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
      description: 'Check the status and retrieve output URLs of an async or hosted sync task returned by generate_video, generate_image, or generate_audio (including mcp_sync:... IDs for slow Nano Banana 3 renders). Pass wait_seconds (e.g. 25) to wait automatically before returning.',
      inputSchema: {
        task_id: z.string().min(1).max(200).describe('Prefixed task_id returned by generate_video / generate_image / generate_audio (e.g. "vid:...", "vid_volc:...", "img_gen:...", "mj:...", "mcp_sync:...", "aud:...")'),
        wait_seconds: z.number().int().min(0).max(180).optional().default(0).describe('Optional seconds to poll/wait. Returns pending after at most 45s per call.'),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      _meta: { ui: { resourceUri: GALLERY_RESOURCE_URI } },
    },
    async ({ task_id, wait_seconds }, extra) => {
      try {
        const apiKey = requireKey()
        const result = await waitForTask(task_id, wait_seconds, pollIntervalMs, {
          apiKey, baseUrl: resolveBaseUrl(), fetchImpl, syncJobs, signal: signalFor(extra),
        })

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

        if (result.status !== 'completed') {
          return jobResult({ ...result, nextStep: 'Check original task and usage logs for settlement. Do not resubmit automatically.' }, true)
        }

        const mediaCatalog = await loadMediaCatalog({ fetchImpl })
        // Preserve job state separately from local file delivery.
        const urls = []
        const inlineBlocks = []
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
                signal: signalFor(extra),
              })
              urls.push(hosted.url)
            } catch {
              if (item.data.length <= 1_600_000) {
                inlineBlocks.push({ type: 'image', mimeType: mime, data: item.data })
              } else {
                return jobResult({ status: 'delivery_failed', taskId: task_id, rawStatus: result.rawStatus, urls,
                  error: 'Hosting failed. Retry get_task with the same ID.' }, true)
              }
            }
          }
        }
        const viewerUrls = urls.map((u) => buildMediaViewUrl(u, mediaCatalog.mediaViewBaseUrl)).filter(Boolean)
        const buttons = Object.keys(result.upscaleButtons || {})
        const upscale = buttons.length ? { model: 'mj_upscale', parent_task_id: result.taskId, buttons, separatelyBilled: true } : undefined

        if (isStdio) {
          try {
            for (const item of result.items) {
              if (item.kind === 'video_url' && item.url) {
                const dl = await downloadMediaUrl(item.url, { apiKey, baseUrl: resolveBaseUrl(), fetchImpl, signal: signalFor(extra) })
                const saved = await saveVideoBytes(dl.bytes, { mimeHint: dl.contentType })
                savedPaths.push(saved.path)
              } else if (item.kind === 'audio_url' && item.url) {
                const dl = await downloadMediaUrl(item.url, { apiKey, baseUrl: resolveBaseUrl(), fetchImpl, signal: signalFor(extra) })
                const saved = await saveAudioBytes(dl.bytes, { mimeHint: dl.contentType })
                savedPaths.push(saved.path)
              } else if (item.kind === 'url' || item.kind === 'inline') {
                const savedImgs = await persistImageItems([item], { apiKey, baseUrl: resolveBaseUrl(), fetchImpl, signal: signalFor(extra) })
                savedPaths.push(...savedImgs.map((s) => s.path))
              }
            }
          } catch (err) {
            return jobResult({ status: 'delivery_failed', taskId: task_id, rawStatus: result.rawStatus,
              urls, savedPaths, error: sanitizeErrorText(err.message), nextStep: 'Retry get_task, not generation.' }, true)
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
              upscale,
            }),
          }, ...inlineBlocks],
          structuredContent: {
            kind: result.kind,
            status: 'completed',
            taskId: result.taskId,
            draft: result.draft || undefined,
            upscale,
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
