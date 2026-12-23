// Accept a small subset of static vector artwork only. No HTML, processing
// instructions, DTDs, entities, external resources, animation or scripts.
// Keep the original bytes on disk and never pass SVG to raster preview tools.
const tags = new Set('svg g defs path rect circle ellipse line polyline polygon linearGradient radialGradient stop clipPath mask title desc'.split(' '))
const attrs = new Set(('id class version viewBox width height preserveAspectRatio fill fill-rule fill-opacity stroke stroke-width stroke-opacity ' +
  'stroke-linejoin stroke-linecap stroke-miterlimit stroke-dasharray stroke-dashoffset opacity transform d x y x1 x2 y1 y2 cx cy r rx ry fx fy ' +
  'points gradientUnits gradientTransform spreadMethod offset stop-color stop-opacity clip-path clip-rule clipPathUnits mask maskUnits maskContentUnits ' +
  'shape-rendering vector-effect color style').split(' '))

function validAttribute(name, value) {
  if (name === 'xmlns') return value === 'http://www.w3.org/2000/svg'
  if (name === 'xmlns:xlink') return value === 'http://www.w3.org/1999/xlink'
  if (!attrs.has(name)) return false
  if (name === 'style') {
    return value.split(';').every(rule => !rule.trim() || /^\s*display\s*:\s*block\s*$/i.test(rule) ||
      /^\s*(?:fill|stroke|stop-color|opacity|fill-rule|stroke-width|fill-opacity|stroke-opacity)\s*:\s*[-\w#.,%()\s]+$/i.test(rule) && !/url/i.test(rule))
  }
  if (/url\s*\(/i.test(value)) return /^url\(#[\w.-]+\)$/.test(value)
  return /^[-\w#.,%()\s+]*$/.test(value)
}

export function isStaticSvg(bytes) {
  if (bytes.length > 50 * 1024 * 1024 || !/^\s*<(?:svg\b|\?xml\s|!--)/.test(bytes.subarray(0, 256).toString('utf8'))) return false
  let xml
  try { xml = new TextDecoder('utf-8', { fatal: true }).decode(bytes).trim() } catch { return false }
  xml = xml.replace(/^<\?xml\s+version=["']1\.0["'](?:\s+encoding=["']utf-8["'])?(?:\s+standalone=["'](?:yes|no)["'])?\s*\?>/i, '')
  const token = /\s*(?:<!--[\s\S]*?-->|<(\/)?([a-zA-Z]+)([^<>]*)>|([^<>]+))/y
  const attr = /\s+([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/y
  const stack = []
  let root = false
  for (let pos = 0; pos < xml.length;) {
    token.lastIndex = pos
    const match = token.exec(xml)
    if (!match) return false
    pos = token.lastIndex
    const [, closing, name, raw, text] = match
    const single = raw?.endsWith('/')
    const fields = (single ? raw.slice(0, -1) : raw)?.trimEnd()
    if (!name) {
      if (text?.trim() && !['title', 'desc'].includes(stack.at(-1))) return false
      continue
    }
    if (!tags.has(name)) return false
    if (closing) {
      if (single || fields.trim() || stack.pop() !== name) return false
      continue
    }
    if (!stack.length) {
      if (root || name !== 'svg') return false
      root = true
    }
    const names = new Set()
    attr.lastIndex = 0
    while (attr.lastIndex < fields.length) {
      const a = attr.exec(fields)
      if (!a || names.has(a[1]) || !validAttribute(a[1], a[2] ?? a[3])) return false
      names.add(a[1])
    }
    if (!single) stack.push(name)
  }
  return root && stack.length === 0
}
