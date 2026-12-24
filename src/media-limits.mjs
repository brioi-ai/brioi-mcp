// Zod's string.max counts UTF-16 code units. Count the text sent to the API
// after trimming it, once the canonical model (including aliases) is known.
export function checkPrompt(spec, prompt, hasMedia = false) {
  const text = (prompt ?? '').trim()
  if (!text && spec.promptOptionalWithMedia && hasMedia) return
  if (!text) throw new Error(spec.id + ' requires a non-empty prompt')
  if (!spec.minPromptChars && !spec.maxPromptChars) return
  let length = 0
  for (const _ of text) length++
  const min = spec.minPromptChars ?? 1
  if (length < min || length > spec.maxPromptChars) {
    throw new Error(`${spec.id} prompt requires ${min}–${spec.maxPromptChars} Unicode characters (received ${length}).`)
  }
}

function checkCount(spec, label, count, max) {
  if (max != null && count > max) {
    throw new Error(`${spec.id} accepts at most ${max} ${label} (received ${count}).`)
  }
}

export function checkImageCount(spec, count) {
  if (count && count < spec.minRefImagesIfPresent) {
    throw new Error(`${spec.id} requires at least ${spec.minRefImagesIfPresent} reference images or none.`)
  }
  checkCount(spec, 'reference images', count, spec.maxRefImages ?? (spec.kind === 'video' ? 70 : 10))
}

// Apply these rules to canonical IDs even when a remote catalog omits them.
const seedanceFrames = new Set([
  'seedance-2-0', 'seedance-2-0-fast', 'seedance-2-0-mini',
  'seedance-2-5', 'seedance-2-5-flash', 'seedance-2-6', 'seedance-2-6-flash',
])

export function videoReferenceRules(id) {
  if (seedanceFrames.has(id) || id === 'gemini-omni-1.2-flash' || id === 'kling-4.5-preview') {
    return { exclusiveFrames: true, lastFrameRequiresFirst: true }
  }
  if (id === 'minimax-h3') return { exclusiveFrames: true }
  if (id?.startsWith('wan3.0-')) return { lastFrameRequiresFirst: true }
  if (id === 'happywan' || id === 'happywan-prime') {
    return { minRefVideoSecondsPerClip: 2, maxBillableReferenceVideoSeconds: 45 }
  }
  if (id === 'pixverse-v7') return { maxBillableReferenceVideoSeconds: 30 }
  return {}
}

// A reference rate alone does not imply input seconds are billed.
// null means the reference duration is unknown or invalid, never a free input.
export function billableReferenceSeconds(id, hasVideo, seconds, clips = 1) {
  const { minRefVideoSecondsPerClip = 0, maxBillableReferenceVideoSeconds: max } = videoReferenceRules(id)
  if (!hasVideo || !max) return 0
  const min = minRefVideoSecondsPerClip * clips
  return Number.isFinite(seconds) && seconds > 0 && seconds >= min && seconds <= max ? seconds : null
}

// Count both frames and ordinary files before any upload, including repeats.
export function checkVideoReferences(spec, params, types) {
  const frames = Number(!!params.first_frame) + Number(!!params.last_frame)
  const rules = videoReferenceRules(spec.id)
  if (params.last_frame && !params.first_frame && (rules.lastFrameRequiresFirst || spec.lastFrameRequiresFirst)) {
    throw new Error(spec.id + ' requires first_frame before last_frame.')
  }
  if (spec.protocol === 'video_volcengine') {
    if (frames && params.generate_audio === false) throw new Error('Seedance frame mode requires audio')
    if (spec.id.startsWith('doubao-seedance-2-0-') && types.length && types.every(t => t === 'audio')) {
      throw new Error('Seedance 2.0 audio references need an image or video')
    }
    if (params.aspect_ratio && spec.aspectRatios && !spec.aspectRatios.includes(params.aspect_ratio)) throw new Error('Unsupported Seedance ratio')
    if (params.aspect_ratio === 'adaptive' && !frames && !types.some(t => t !== 'audio')) throw new Error('Adaptive ratio requires a visual reference')
  }
  if (frames && types.length && (rules.exclusiveFrames || spec.exclusiveFrames)) {
    throw new Error(spec.id + ' cannot mix first_frame/last_frame with reference_files')
  }
  if (frames && spec.supportsFirstLastFrame === false && !spec.supportsFirstFrameOnly) {
    throw new Error(spec.id + ' does not support strict frames. Use reference_files.')
  }
  if (params.last_frame && spec.supportsFirstFrameOnly) throw new Error('Only first_frame is supported')
  const videos = types.filter(t => t === 'video').length
  const audios = types.filter(t => t === 'audio').length
  const images = types.length - videos - audios + frames
  checkImageCount(spec, images)
  if (spec.id === 'kling-4.5-preview' && !frames) {
    if (Array.isArray(params.reference_files) && params.reference_files.length > 1) {
      const urls = params.reference_files.map(r => String(typeof r === 'string' ? r : r?.url || '').trim()).filter(Boolean)
      if (new Set(urls).size < urls.length) {
        throw new Error('kling-4.5-preview does not accept duplicate reference_files URLs or paths.')
      }
    }
    if (images >= 7 && (params.aspect_ratio || spec.defaultAspectRatio || '16:9') !== '16:9') {
      throw new Error('kling-4.5-preview requires aspect_ratio "16:9" for 7–10 reference images.')
    }
  }
  if (videos) checkCount(spec, 'images with video', images, spec.maxRefImagesWithVideo)
  checkCount(spec, 'reference videos', videos, spec.supportsRefVideo === false ? 0 : spec.maxRefVideos)
  checkCount(spec, 'reference audio files', audios, spec.supportsRefAudio === false ? 0 : spec.maxRefAudios)
  checkCount(spec, 'reference files', types.length + frames, spec.maxRefFiles ?? 70)
  if (billableReferenceSeconds(spec.id, videos > 0, params.reference_video_seconds, videos) === null) {
    const min = (rules.minRefVideoSecondsPerClip ?? 0) * videos
    const range = min ? `${min}–${rules.maxBillableReferenceVideoSeconds}s` : `up to ${rules.maxBillableReferenceVideoSeconds}s`
    throw new Error(`${spec.id} requires reference_video_seconds, the total duration of ${videos} reference video(s) (${range}).`)
  }
}

// The current Recraft source accepts square SVGs only. Reject other ratios
// before billing and keep the original parameter when the catalog expands.
export function validateRecraftOptions(spec, params) {
  if (params.aspect_ratio && !spec.aspectRatios.includes(params.aspect_ratio)) {
    throw new Error('Recraft Vector currently requires aspect_ratio ' + spec.aspectRatios.join(', '))
  }
  for (const key of ['quality', 'output_format', 'size', 'style', 'negative_prompt', 'frame_count', 'frame_duration_ms']) {
    if (params[key] != null) throw new Error('Recraft Vector produces SVG and does not accept ' + key)
  }
  if (params.source_urls?.length || params.source_paths?.length) throw new Error('Recraft Vector is text-only')
}
