import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

const ROOT = new URL('..', import.meta.url).pathname
const SKIP_DIRS = new Set(['.git', 'node_modules', 'lib', 'coverage'])
const SKIP_FILES = new Set(['package-lock.json'])
const FORBIDDEN = new RegExp('\\b' + ['q', 'c', 'a'].join('') + '\\b', 'i')
const FORBIDDEN_UNDERSCORE = new RegExp('(^|[_/-])' + ['q', 'c', 'a'].join('') + '([_/-]|$)', 'i')

const violations = []

function walk(dir) {
  for (const entry of readdirSync(dir)) {
    if (SKIP_DIRS.has(entry) || SKIP_FILES.has(entry)) continue
    const full = join(dir, entry)
    const rel = relative(ROOT, full)
    const st = statSync(full)
    if (st.isDirectory()) {
      walk(full)
      continue
    }
    if (rel === 'scripts/check-naming.mjs') continue
    const lines = readFileSync(full, 'utf8').split('\n')
    for (let index = 0; index < lines.length; index++) {
      const line = lines[index]
      if (rel === 'package.json' && line.includes('"qoder-cloud-agents-sdk": "npm:')) continue
      if (FORBIDDEN.test(line) || FORBIDDEN_UNDERSCORE.test(line)) {
        violations.push(`${rel}:${index + 1}: ${line.trim()}`)
      }
    }
  }
}

walk(ROOT)
try {
  const lockLines = readFileSync(join(ROOT, 'package-lock.json'), 'utf8').split('\n')
  for (let index = 0; index < lockLines.length; index++) {
    if (lockLines[index].includes('alibaba-inc.com')) {
      violations.push(`package-lock.json:${index + 1}: internal registry URL must not be committed (use https://registry.npmjs.org/)`)
    }
  }
} catch {
  // Ignore if package-lock.json is absent.
}
if (violations.length > 0) {
  console.error('Naming policy violation (use full "Qoder Cloud Agents" / "qoder-cloud-agents"):\n' + violations.join('\n'))
  process.exit(1)
}
