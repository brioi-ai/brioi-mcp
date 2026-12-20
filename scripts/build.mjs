import { chmodSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as esbuild from 'esbuild'

const __dirname = dirname(fileURLToPath(import.meta.url))
const root = join(__dirname, '..')
const outFile = join(root, 'dist', 'brioi-mcp-stdio.mjs')

mkdirSync(join(root, 'dist'), { recursive: true })

await esbuild.build({
  entryPoints: [join(root, 'src', 'cli.mjs')],
  outfile: outFile,
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node20',
  banner: {
    js: [
      "import { createRequire as __brioiCreateRequire } from 'node:module';",
      'const require = __brioiCreateRequire(import.meta.url);',
    ].join('\n'),
  },
})

chmodSync(outFile, 0o755)
console.log(`[brioi-mcp] built ${outFile}`)
