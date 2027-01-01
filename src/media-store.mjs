import { isStaticSvg } from './static-svg.mjs'
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, realpath, stat, unlink, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, extname, isAbsolute, join, relative, resolve } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export const MAX_IMAGE_OR_AUDIO_BYTES = 50 * 1024 * 1024 // 50 MiB
export const MAX_VIDEO_BYTES = 200 * 1024 * 1024 // 200 MiB
export const MAX_INLINE_PREVIEW_BYTES = 1_500_000 // ~1.5 MB fallback threshold

export const ALLOWED_UPLOAD_MIME_CATEGORIES = Object.freeze({
  'image/jpeg': 'image',
  'image/png': 'image',
  'image/webp': 'image',
  'image/gif': 'image',
  'video/mp4': 'video',
  'video/quicktime': 'video',
  'video/webm': 'video',
  'audio/mpeg': 'audio',
  'audio/wav': 'audio',
  'audio/mp4': 'audio',
  'audio/aac': 'audio',
  'audio/ogg': 'audio',
})

const HEIF_FTYP_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'mif1', 'msf1'])
const AVIF_FTYP_BRANDS = new Set(['avif', 'avis'])

export function normalizeUploadMime(rawMime) {
  const clean = String(rawMime || '').split(';')[0].trim().toLowerCase()
  switch (clean) {
    case 'image/jpg':
      return 'image/jpeg'
    case 'video/x-quicktime':
      return 'video/quicktime'
    case 'audio/mp3':
      return 'audio/mpeg'
    case 'audio/x-wav':
    case 'audio/wave':
      return 'audio/wav'
    case 'audio/x-m4a':
    case 'audio/m4a':
      return 'audio/mp4'
    case 'audio/x-aac':
      return 'audio/aac'
    default:
      return clean
  }
}

export function uploadCategoryFromMime(rawMime) {
  const normalized = normalizeUploadMime(rawMime)
  return ALLOWED_UPLOAD_MIME_CATEGORIES[normalized] || null
}

const EXT_TO_MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
}

const MIME_TO_EXT = {
  'image/svg+xml': 'svg',
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'video/mp4': 'mp4',
  'video/quicktime': 'mov',
  'video/webm': 'webm',
  'audio/mpeg': 'mp3',
  'audio/wav': 'wav',
  'audio/mp4': 'm4a',
  'audio/aac': 'aac',
  'audio/ogg': 'ogg',
  'audio/L16': 'wav',
  'audio/pcm': 'pcm',
}

export function getMediaDir() {
  const custom = String(process.env.BRIOI_MEDIA_DIR || '').trim()
  if (custom) return resolve(custom)
  return join(homedir(), 'Downloads', 'BrioiMedia')
}

export async function ensureMediaDir(dir = getMediaDir()) {
  await mkdir(dir, { recursive: true })
  return dir
}

export function detectMimeFromBuffer(buf, filenameHint = '') {
  if (Buffer.isBuffer(buf) && buf.length >= 12) {
    if (
      buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
      buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
    ) {
      return 'image/png'
    }
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
      return 'image/jpeg'
    }
    if (buf.subarray(0, 6).toString('ascii') === 'GIF89a' || buf.subarray(0, 6).toString('ascii') === 'GIF87a') {
      return 'image/gif'
    }
    if (buf.subarray(0, 4).toString('ascii') === 'RIFF') {
      const tag = buf.subarray(8, 12).toString('ascii')
      if (tag === 'WEBP') return 'image/webp'
      if (tag === 'WAVE') return 'audio/wav'
    }
    if (buf.subarray(4, 8).toString('ascii') === 'ftyp') {
      const brand = buf.subarray(8, 12).toString('ascii')
      const brandLower = brand.toLowerCase()
      if (HEIF_FTYP_BRANDS.has(brandLower)) return 'image/heic'
      if (AVIF_FTYP_BRANDS.has(brandLower)) return 'image/avif'
      // Inspect compatible brands inside the ftyp box (bytes 16..boxSize) for HEIC/AVIF wrapped under mif1/iso*
      const boxSize = Math.min(buf.length, Math.max(16, buf.readUInt32BE(0) || 64), 64)
      for (let offset = 16; offset + 4 <= boxSize; offset += 4) {
        const compat = buf.subarray(offset, offset + 4).toString('ascii').toLowerCase()
        if (HEIF_FTYP_BRANDS.has(compat)) return 'image/heic'
        if (AVIF_FTYP_BRANDS.has(compat)) return 'image/avif'
      }
      if (brand === 'qt  ') return 'video/quicktime'
      if (brand === 'M4A ' || brand === 'M4B ') return 'audio/mp4'
      const ext = extname(filenameHint).toLowerCase()
      if (ext === '.mov') return 'video/quicktime'
      if (ext === '.m4a') return 'audio/mp4'
      return 'video/mp4'
    }
    if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) {
      return 'video/webm'
    }
    if (buf.subarray(0, 4).toString('ascii') === 'OggS') {
      return 'audio/ogg'
    }
    if (
      buf.subarray(0, 3).toString('ascii') === 'ID3' ||
      (buf[0] === 0xff && (buf[1] === 0xfb || buf[1] === 0xf3 || buf[1] === 0xf2))
    ) {
      return 'audio/mpeg'
    }
  }
  const ext = extname(filenameHint).toLowerCase()
  return EXT_TO_MIME[ext] || null
}

export function mediaCategoryFromMime(mime) {
  if (!mime) return null
  if (mime.startsWith('image/')) return 'image'
  if (mime.startsWith('video/')) return 'video'
  if (mime.startsWith('audio/')) return 'audio'
  return null
}

export async function readLocalMediaFile(filePath, { allowedCategories = ['image', 'video', 'audio'] } = {}) {
  const rawPath = String(filePath || '').trim().replace(/^@/, '')
  if (!rawPath) throw new Error('Local file path cannot be empty')
  const absPath = resolve(rawPath)
  const info = await stat(absPath).catch(() => null)
  if (!info || !info.isFile()) {
    throw new Error(`Local file not found: ${absPath}`)
  }
  if (info.size <= 0) {
    throw new Error(`File is empty: ${absPath}`)
  }
  if (info.size > MAX_VIDEO_BYTES) {
    throw new Error(`File exceeds 200 MiB maximum limit: ${absPath}`)
  }
  const bytes = await readFile(absPath)
  const mimeType = detectMimeFromBuffer(bytes, absPath)
  if (mimeType === 'image/heic' || mimeType === 'image/avif') {
    throw new Error(`Unsupported image format (${mimeType}) for ${basename(absPath)}. Please convert HEIC/AVIF to JPEG, PNG, or WebP first.`)
  }
  const category = uploadCategoryFromMime(mimeType)
  if (!mimeType || !category || !allowedCategories.includes(category)) {
    throw new Error(`Unsupported media file type (${basename(absPath)}). Supported: PNG/JPEG/WebP/GIF, MP4/MOV/WebM, MP3/WAV/M4A/AAC/OGG.`)
  }
  const maxBytes = category === 'video' ? MAX_VIDEO_BYTES : MAX_IMAGE_OR_AUDIO_BYTES
  if (bytes.length > maxBytes) {
    const limitMb = Math.round(maxBytes / (1024 * 1024))
    throw new Error(`File exceeds ${limitMb} MiB limit: ${basename(absPath)}`)
  }
  return {
    path: absPath,
    filename: basename(absPath),
    bytes,
    size: bytes.length,
    mimeType,
    category,
  }
}

export function inferReferenceMime(value) {
  const path = /^https?:/i.test(value) ? new URL(value).pathname : value
  return EXT_TO_MIME[extname(path).toLowerCase()] || null
}

function requireMedia(bytes, kind, hint) {
  const detected = detectMimeFromBuffer(bytes)
  if (detected?.startsWith(kind + '/')) return detected
  if (/^(?:<!doctype|<html|<\?xml|<error|\{\s*"error")/i.test(bytes.subarray(0, 128).toString('utf8').trimStart())) {
    throw new Error('Download did not contain a recognizable ' + kind + ' file.')
  }
  // Raw AAC and PCM do not carry a container signature.
  const type = String(hint || '').split(';')[0].trim().toLowerCase()
  if (kind === 'audio' && !detected && type === 'audio/pcm') return type
  if (kind === 'audio' && !detected && type === 'audio/aac' && bytes[0] === 255 && (bytes[1] & 246) === 240) return type
  throw new Error('Download did not contain a recognizable ' + kind + ' file. Retry delivery using the original task ID.')
}

function makeUniqueFilename(prefix, mimeType) {
  const now = new Date()
  const pad = (n) => String(n).padStart(2, '0')
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  const rand = randomBytes(4).toString('hex')
  const baseMime = String(mimeType || '').split(';')[0].trim()
  const ext = MIME_TO_EXT[baseMime] || 'bin'
  return `${prefix}-${stamp}-${rand}.${ext}`
}

export function buildLocalImageMarkdown(filePath, alt = 'Brioi generated image') {
  const normalized = String(filePath).replaceAll('\\', '/')
  const encoded = normalized.replace(/[% #()?<>[\]]/g, (ch) => '%' + ch.charCodeAt(0).toString(16).toUpperCase())
  const safeAlt = String(alt).replaceAll('[', '(').replaceAll(']', ')')
  return `![${safeAlt}](${encoded})`
}

export async function createPreviewImage(filePath, bytes, mimeType) {
  if (!mimeType || !mimeType.startsWith('image/')) return null
  if (mimeType === 'image/gif') {
    if (bytes.length <= MAX_INLINE_PREVIEW_BYTES) {
      return { type: 'image', mimeType: 'image/gif', data: bytes.toString('base64') }
    }
    return null
  }
  const tmpOut = join(tmpdir(), `brioi-prev-${randomBytes(6).toString('hex')}.jpg`)
  try {
    if (process.platform === 'darwin' && existsSync('/usr/bin/sips')) {
      await execFileAsync(
        '/usr/bin/sips',
        ['-Z', '768', '-s', 'format', 'jpeg', '-s', 'formatOptions', '78', filePath, '--out', tmpOut],
        { timeout: 10_000, windowsHide: true },
      )
      const resized = await readFile(tmpOut)
      if (resized.length > 0 && resized.length <= MAX_INLINE_PREVIEW_BYTES) {
        return { type: 'image', mimeType: 'image/jpeg', data: resized.toString('base64') }
      }
    }
  } catch {
    // Graceful fallback below
  } finally {
    await unlink(tmpOut).catch(() => {})
  }
  if (bytes.length <= MAX_INLINE_PREVIEW_BYTES && (mimeType === 'image/jpeg' || mimeType === 'image/png' || mimeType === 'image/webp')) {
    return { type: 'image', mimeType, data: bytes.toString('base64') }
  }
  return null
}

export async function saveImageBytes(bytes, { mimeHint = '', outputDir = '' } = {}) {
  if (!Buffer.isBuffer(bytes) || bytes.length === 0) {
    throw new Error('Downloaded image bytes are empty')
  }
  const detectedMime = isStaticSvg(bytes) ? 'image/svg+xml' : requireMedia(bytes, 'image', mimeHint)
  if (!detectedMime || !detectedMime.startsWith('image/')) {
    throw new Error('Response is not a valid image (expected PNG/JPEG/WebP/GIF/SVG)')
  }
  const targetDir = outputDir ? resolve(outputDir) : getMediaDir()
  await ensureMediaDir(targetDir)
  const filename = makeUniqueFilename('brioi-img', detectedMime)
  const fullPath = join(targetDir, filename)
  await writeFile(fullPath, bytes, { flag: 'wx', mode: 0o600 })
  const preview = detectedMime === 'image/svg+xml' ? null : await createPreviewImage(fullPath, bytes, detectedMime)
  return { id: filename, path: fullPath, mimeType: detectedMime, size: bytes.length, preview }
}

export async function saveVideoBytes(bytes, { mimeHint = '', outputDir = '' } = {}) {
  if (!Buffer.isBuffer(bytes) || bytes.length === 0) {
    throw new Error('Downloaded video bytes are empty')
  }
  const detectedMime = requireMedia(bytes, 'video', mimeHint)
  const targetDir = outputDir ? resolve(outputDir) : getMediaDir()
  await ensureMediaDir(targetDir)
  const filename = makeUniqueFilename('brioi-vid', detectedMime)
  const fullPath = join(targetDir, filename)
  await writeFile(fullPath, bytes, { flag: 'wx', mode: 0o600 })
  return { id: filename, path: fullPath, mimeType: detectedMime, size: bytes.length }
}

export async function saveAudioBytes(bytes, { mimeHint = '', outputDir = '' } = {}) {
  if (!Buffer.isBuffer(bytes) || bytes.length === 0) {
    throw new Error('Audio bytes are empty')
  }
  const detectedMime = requireMedia(bytes, 'audio', mimeHint)
  const targetDir = outputDir ? resolve(outputDir) : getMediaDir()
  await ensureMediaDir(targetDir)
  const filename = makeUniqueFilename('brioi-aud', detectedMime)
  const fullPath = join(targetDir, filename)
  await writeFile(fullPath, bytes, { flag: 'wx', mode: 0o600 })
  return { id: filename, path: fullPath, mimeType: detectedMime, size: bytes.length }
}

export async function resolveSavedMediaPath(targetInput) {
  const baseDir = await ensureMediaDir(getMediaDir())
  const realBase = await realpath(baseDir)
  const raw = String(targetInput || '').trim()
  const candidate = !raw ? realBase : isAbsolute(raw) ? resolve(raw) : resolve(realBase, raw)
  const realTarget = await realpath(candidate).catch(() => null)
  if (!realTarget) {
    throw new Error(`Media file or directory not found: ${candidate}`)
  }
  const rel = relative(realBase, realTarget)
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`Security boundary: only files inside ${realBase} can be opened`)
  }
  return realTarget
}

export async function openSavedMedia(targetInput) {
  const safePath = await resolveSavedMediaPath(targetInput)
  if (process.platform === 'darwin') {
    await execFileAsync('/usr/bin/open', [safePath], { timeout: 10_000 })
  } else if (process.platform === 'win32') {
    await execFileAsync('cmd.exe', ['/c', 'start', '', safePath], { timeout: 10_000, windowsHide: true })
  } else {
    await execFileAsync('xdg-open', [safePath], { timeout: 10_000 })
  }
  return safePath
}
