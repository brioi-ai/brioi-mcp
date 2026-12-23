import { validateRecraftOptions } from './media-limits.mjs'
// Midjourney uses native task endpoints, separate from /v1/images.
// https://docs.brioi.com/2552236m0.md
export function mjId(value) {
  const id = typeof value === 'string' ? value.trim() : ''
  if (!/^[a-zA-Z0-9_-]{1,160}$/.test(id)) throw new Error('Invalid Midjourney task ID')
  return id
}

export function validateImageOptions(spec, params) {
  if (spec.id !== 'mj_upscale' && (params.parent_task_id != null || params.button != null)) {
    throw new Error('Use model mj_upscale with parent_task_id and button U1–U4.')
  }
  if (spec.protocol === 'recraft_svg') validateRecraftOptions(spec, params)
  if (spec.protocol !== 'midjourney') {
    if (/^mj_/i.test(spec.id)) throw new Error('This action requires native Midjourney support.')
    return
  }
  for (const key of ['quality', 'output_format', 'frame_count', 'frame_duration_ms', 'style', 'negative_prompt', 'size']) {
    if (params[key] != null) throw new Error(`Midjourney does not take ${key}. Put native options in the prompt.`)
  }
  if (spec.id === 'mj_upscale') {
    if (!params.parent_task_id || !/^U[1-4]$/.test(params.button || '')) {
      throw new Error('mj_upscale requires parent_task_id (mj:...) and button U1–U4.')
    }
    mjId(params.parent_task_id.replace(/^mj:/, ''))
    if (params.prompt || params.prompts || params.aspect_ratio || params.source_paths?.length || params.source_urls?.length ||
        params.count > 1 || params.variants > 1) {
      throw new Error('mj_upscale takes a single grid selection without prompts, references or aspect_ratio.')
    }
  } else {
    if (spec.id !== 'mj_imagine') throw new Error('Unsupported Midjourney action')
    if (params.aspect_ratio != null && !/^[1-9]\d*:[1-9]\d*$/.test(params.aspect_ratio)) {
      throw new Error('Midjourney aspect_ratio must be a positive integer ratio such as 16:9.')
    }
    for (const ref of params.source_urls || []) checkReference(ref.url || ref)
  }
}

function checkReference(raw) {
  const url = new URL(raw)
  if (url.protocol !== 'https:' || url.username || url.password || /\s/.test(raw)) {
    throw new Error('Midjourney requires public HTTPS reference image URLs.')
  }
  return raw
}

export function buildImagine(params, refUrls, baseUrl) {
  const prompt = params.prompt.trim()
  const parts = [...refUrls.map(checkReference), prompt]
  if (params.aspect_ratio && !/(?:^|\s)--(?:ar|aspect)\b/i.test(prompt)) parts.push('--ar', params.aspect_ratio)
  if (/^(?:mj|midjourney)[\s_-]*v9$/i.test(params.model?.trim()) && !/(?:^|\s)--(?:v|version|niji)\b/i.test(prompt)) {
    parts.push('--v 9')
  }
  return {
    mode: 'async_image', taskPrefix: 'mj', url: baseUrl + '/mj/submit/imagine',
    body: { botType: 'MID_JOURNEY', prompt: parts.join(' ') },
  }
}

// Resolve the button from the authenticated parent's response. Never synthesize
// a customId or allow an arbitrary (differently billed) action.
export function buildUpscale(parent, button, baseUrl) {
  if (parent.status !== 'completed') throw new Error('mj_upscale requires a completed Midjourney grid.')
  const customId = parent.upscaleButtons?.[button]
  if (!customId) throw new Error(`Button ${button} is unavailable on this Midjourney task.`)
  return {
    mode: 'async_image', taskPrefix: 'mj', url: baseUrl + '/mj/submit/action',
    body: { taskId: mjId(parent.taskId.slice(3)), customId, enableRemix: false },
  }
}

export function mjSubmission(json, sanitize) {
  const code = String(json?.code)
  if (!['1', '21', '22'].includes(code)) {
    if (!/^\d+$/.test(code)) throw new Error('Unrecognized Midjourney response. Check usage before resubmitting.')
    return { status: 'failed', taskId: null, items: [], error: sanitize(json.description || json.error?.message || 'Midjourney submission failed (code ' + code + ')') }
  }
  // Even rejection responses can carry a result. Only accept it after checking code.
  const taskId = 'mj:' + mjId(json.result)
  return { status: 'pending', taskId, items: [] }
}

export function mjResult(rawId, json, sanitize) {
  const rawStatus = String(json?.status || '').trim().toUpperCase()
  const base = { taskId: 'mj:' + rawId, kind: 'image', rawStatus, items: [] }
  if (json?.code != null || json?.error || !Object.hasOwn(json || {}, 'status')) {
    throw new Error(sanitize(json?.description || json?.error?.message || 'Invalid Midjourney task response'))
  }
  if (json.id && json.id !== rawId) throw new Error('Mismatched Midjourney task ID')
  if (rawStatus === 'SUCCESS') {
    let url
    try { url = new URL(json.imageUrl) } catch {}
    if (url?.protocol !== 'https:' || url.username || url.password) {
      return { ...base, status: 'delivery_failed', error: 'Midjourney succeeded without a usable HTTPS imageUrl. Check the same task again.' }
    }
    const upscaleButtons = {}
    for (const b of Array.isArray(json.buttons) ? json.buttons : []) {
      if (typeof b?.customId !== 'string') continue
      const match = /^MJ::JOB::upsample::([1-4])::.+$/.exec(b.customId)
      if (match && b.label === 'U' + match[1] && !b.disabled) upscaleButtons[b.label] = b.customId
    }
    return { ...base, status: 'completed', items: [{ kind: 'url', url: json.imageUrl }], upscaleButtons }
  }
  if (['FAILURE', 'FAILED', 'CANCEL', 'CANCELLED', 'CANCELED', 'ERROR'].includes(rawStatus)) {
    return { ...base, status: 'failed', error: sanitize(json.failReason || json.description || 'Midjourney task ' + rawStatus) }
  }
  if (rawStatus === 'MODAL') {
    return { ...base, status: 'action_required', error: 'This task requires confirmation via /mj/submit/modal. Do not resubmit.' }
  }
  if (!['', 'NOT_START', 'SUBMITTED', 'IN_PROGRESS', 'QUEUED'].includes(rawStatus)) {
    throw new Error('Unknown Midjourney task status. Check the same task again.')
  }
  return { ...base, status: 'pending', progress: json.progress ?? null }
}
