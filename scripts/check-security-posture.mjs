#!/usr/bin/env node
// Security posture check for the docs site.
//
// Two things are enforced:
//
//   1. Framework currency. The `next` version resolved by BOTH lockfiles must
//      agree and sit at or above the minimum patched release for its major.
//      With `--advisories`, the resolved framework versions are also checked
//      against the npm advisory database, so a newly published advisory fails
//      the run even when nothing in the repository changed.
//
//   2. Request-handling surface. Image optimization, middleware/proxy,
//      rewrites, a persistent OpenNext cache, and Server Actions are all off
//      today. Turning one on changes which framework advisories apply to the
//      deployment, so each must be acknowledged in `security-posture.json` in
//      the same pull request. That keeps the change visible in review.
//
// Usage:
//   node scripts/check-security-posture.mjs [--root <dir>] [--advisories]
//
// No dependencies, so it runs before (or without) `pnpm install`.

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * Minimum patched `next` release per supported major, from the npm advisory
 * database as of 2026-12-15: every published advisory range for 15.x ends at
 * or below 15.5.28, and for 16.x at or below 16.4.4. Raise a floor whenever a
 * new advisory lands. Majors below the lowest key are unsupported.
 * @type {Record<number, string>}
 */
export const NEXT_MIN_PATCHED = {
  15: '15.5.29',
  16: '16.4.5',
}

/** Packages checked against the advisory database with `--advisories`. */
export const ADVISORY_PACKAGES = ['next', 'react', 'react-dom']

/**
 * Surfaces that are off by default. Listing an id under `acknowledged` in
 * `security-posture.json` permits it.
 * @type {Record<string, string>}
 */
export const SURFACES = {
  'image-optimization':
    'Image optimization is enabled (`images.unoptimized` is not `true` in the Next.js config).',
  middleware: 'A middleware/proxy file exists.',
  rewrites: 'The Next.js config defines `rewrites`.',
  'persistent-cache':
    'open-next.config.ts overrides the incremental cache, tag cache, or cache interception.',
  'server-actions': 'A `use server` directive (Server Actions) exists.',
}

const NEXT_CONFIG_FILES = ['next.config.mjs', 'next.config.js', 'next.config.ts', 'next.config.cjs']
const MIDDLEWARE_BASENAMES = ['middleware', 'proxy']
const SOURCE_EXTENSIONS = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs']
// Directories that never hold application modules.
const SKIP_DIRS = new Set([
  'node_modules',
  '.next',
  '.open-next',
  '.source',
  '.wrangler',
  '.git',
  '.github',
  '__tests__',
  'public',
])

/**
 * Remove comments so commented-out config does not count. String contents are
 * kept, so a `//` inside a string literal (a URL, say) survives. With
 * `blankTemplates`, the text of template literals is dropped as well, so a
 * code sample inside one is not read as code.
 * @param {string} source
 * @param {{ blankTemplates?: boolean }} [options]
 */
export function stripComments(source, { blankTemplates = false } = {}) {
  let out = ''
  let i = 0
  /** @type {string | null} */
  let quote = null
  while (i < source.length) {
    const ch = source[i]
    const next = source[i + 1]
    if (quote) {
      const keep = !(blankTemplates && quote === '`')
      if (ch === '\\') {
        if (keep) out += ch + (next ?? '')
        i += 2
        continue
      }
      if (ch === quote) {
        quote = null
        out += ch
      } else if (keep || ch === '\n') {
        out += ch
      }
      i += 1
    } else if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch
      out += ch
      i += 1
    } else if (ch === '/' && next === '/') {
      while (i < source.length && source[i] !== '\n') i += 1
    } else if (ch === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2)
      i = end === -1 ? source.length : end + 2
      out += ' '
    } else {
      out += ch
      i += 1
    }
  }
  return out
}

/**
 * The text between the braces of the first `images: { ... }` object, with
 * nested braces matched. Returns null when there is no such object.
 * @param {string} source comment-stripped source
 */
export function imagesObjectBody(source) {
  const start = /\bimages\s*:\s*\{/.exec(source)
  if (!start) return null
  let depth = 1
  const from = start.index + start[0].length
  for (let i = from; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1
    else if (source[i] === '}') depth -= 1
    if (depth === 0) return source.slice(from, i)
  }
  return null
}

/**
 * Compare two `major.minor.patch` versions. A prerelease sorts below its
 * release, so `16.4.5-canary.1` does not satisfy a `16.4.5` floor.
 * @param {string} a
 * @param {string} b
 * @returns {number} negative, zero or positive
 */
export function compareVersions(a, b) {
  const parse = (/** @type {string} */ v) => {
    const match = /^(\d+)\.(\d+)\.(\d+)(-.+)?$/.exec(v.trim())
    if (!match) throw new Error(`Not a semantic version: "${v}"`)
    return { parts: [Number(match[1]), Number(match[2]), Number(match[3])], pre: Boolean(match[4]) }
  }
  const left = parse(a)
  const right = parse(b)
  for (let i = 0; i < 3; i += 1) {
    if (left.parts[i] !== right.parts[i]) return left.parts[i] - right.parts[i]
  }
  if (left.pre === right.pre) return 0
  return left.pre ? -1 : 1
}

/**
 * @param {string} version
 * @returns {string | null} a problem description, or null when the version is acceptable
 */
export function checkNextVersion(version, floors = NEXT_MIN_PATCHED) {
  const major = Number(version.split('.')[0])
  const majors = Object.keys(floors).map(Number)
  if (major < Math.min(...majors)) {
    return `next@${version} is on an unsupported major. Upgrade to next@${floors[Math.max(...majors)]} or later.`
  }
  const floor = floors[major]
  if (floor && compareVersions(version, floor) < 0) {
    return `next@${version} is below the minimum patched release for ${major}.x (${floor}).`
  }
  return null
}

/**
 * Versions of `name` recorded in the `packages:` section of a pnpm lockfile.
 * @param {string} lockfile
 * @param {string} name
 * @returns {string[]}
 */
export function pnpmLockVersions(lockfile, name) {
  // Package keys look like `  next@16.4.5:` or `  '@scope/name@1.2.3':`.
  // Snapshot keys carry a `(peer@x)` suffix before the colon and do not match.
  const key = /^  '?((?:@[^/\s'@]+\/)?[^/\s'@]+)@(\d+\.\d+\.\d+[^:('\s]*)'?:/gm
  const versions = [...lockfile.matchAll(key)].filter((m) => m[1] === name).map((m) => m[2])
  return [...new Set(versions)]
}

/**
 * Versions of `name` recorded in an npm lockfile (v2/v3).
 * @param {string} lockfile
 * @param {string} name
 * @returns {string[]}
 */
export function npmLockVersions(lockfile, name) {
  const packages = JSON.parse(lockfile).packages ?? {}
  const suffix = `node_modules/${name}`
  const versions = Object.entries(packages)
    .filter(([path]) => path === suffix || path.endsWith(`/${suffix}`))
    .map(([, meta]) => /** @type {{ version?: string }} */ (meta).version)
    .filter((v) => typeof v === 'string')
  return [...new Set(/** @type {string[]} */ (versions))]
}

/**
 * @param {string} root
 * @param {string} name
 * @returns {{ lockfile: string, versions: string[] }[]}
 */
export function resolvedVersions(root, name) {
  const found = []
  const pnpmLock = join(root, 'pnpm-lock.yaml')
  if (existsSync(pnpmLock)) {
    found.push({ lockfile: 'pnpm-lock.yaml', versions: pnpmLockVersions(readFileSync(pnpmLock, 'utf8'), name) })
  }
  const npmLock = join(root, 'package-lock.json')
  if (existsSync(npmLock)) {
    found.push({ lockfile: 'package-lock.json', versions: npmLockVersions(readFileSync(npmLock, 'utf8'), name) })
  }
  return found
}

/**
 * @param {string} root
 * @returns {string[]} problems
 */
export function checkFrameworkCurrency(root) {
  const problems = []
  const resolved = resolvedVersions(root, 'next')
  if (resolved.length === 0) return ['No lockfile found (expected pnpm-lock.yaml and/or package-lock.json).']
  for (const { lockfile, versions } of resolved) {
    if (versions.length === 0) {
      problems.push(`${lockfile} does not resolve \`next\`.`)
      continue
    }
    if (versions.length > 1) {
      problems.push(`${lockfile} resolves more than one \`next\` version: ${versions.join(', ')}.`)
    }
    for (const version of versions) {
      const problem = checkNextVersion(version)
      if (problem) problems.push(`${lockfile}: ${problem}`)
    }
  }
  const distinct = new Set(resolved.flatMap((r) => r.versions))
  if (distinct.size > 1) {
    const detail = resolved.map((r) => `${r.lockfile} → ${r.versions.join(', ') || 'none'}`).join('; ')
    problems.push(`Lockfiles disagree on \`next\` (${detail}). Update both in the same change.`)
  }
  return problems
}

/**
 * Image optimization counts as off only when the config says so in the one
 * plain way: a single `images` object holding `unoptimized: true`, with no
 * spread and no second mention of `images` or `unoptimized` that could
 * override it. Anything else is treated as on and needs an acknowledgement.
 * @param {string} config comment-stripped Next.js config source
 */
export function imageOptimizationEnabled(config) {
  const images = imagesObjectBody(config)
  if (images === null) return true
  const mentions = (/** @type {RegExp} */ pattern) => (config.match(pattern) ?? []).length
  const plain =
    /\bunoptimized\s*:\s*true\b/.test(images) &&
    !images.includes('...') &&
    mentions(/\bimages\b/g) === 1 &&
    mentions(/\bunoptimized\b/g) === 1
  return !plain
}

/** @param {string} config comment-stripped Next.js config source */
export function rewritesConfigured(config) {
  return /\brewrites\b/.test(config)
}

/**
 * Any mention counts, so the shorthand `{ incrementalCache }` is caught too.
 * @param {string} config comment-stripped open-next.config.ts source
 */
export function persistentCacheConfigured(config) {
  return /\b(incrementalCache|tagCache|enableCacheInterception)\b/.test(config)
}

/**
 * A directive is a string literal that is a whole statement. Pass source
 * stripped with `blankTemplates` so template literal text is ignored.
 * @param {string} source comment-stripped module source
 */
export function hasUseServerDirective(source) {
  return /(^|[;{}\n])[ \t]*(['"])use server\2[ \t]*(;|\r?\n|\}|$)/.test(source)
}

/**
 * @param {string} dir
 * @returns {string[]} source files under `dir`
 */
function sourceFiles(dir) {
  if (!existsSync(dir)) return []
  const files = []
  for (const entry of readdirSync(dir)) {
    if (SKIP_DIRS.has(entry)) continue
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) files.push(...sourceFiles(full))
    else if (SOURCE_EXTENSIONS.some((ext) => entry.endsWith(ext))) files.push(full)
  }
  return files
}

/**
 * Surfaces that are switched on in the tree at `root`.
 * @param {string} root
 * @returns {{ id: string, detail: string }[]}
 */
export function detectSurfaces(root) {
  const enabled = []

  const configFile = NEXT_CONFIG_FILES.map((name) => join(root, name)).find((path) => existsSync(path))
  if (configFile) {
    const config = stripComments(readFileSync(configFile, 'utf8'))
    if (imageOptimizationEnabled(config)) enabled.push({ id: 'image-optimization', detail: configFile })
    if (rewritesConfigured(config)) enabled.push({ id: 'rewrites', detail: configFile })
  } else {
    // Without a config file Next.js optimizes images by default.
    enabled.push({ id: 'image-optimization', detail: 'no Next.js config file found' })
  }

  for (const dir of [root, join(root, 'src')]) {
    for (const base of MIDDLEWARE_BASENAMES) {
      for (const ext of SOURCE_EXTENSIONS) {
        const candidate = join(dir, `${base}${ext}`)
        if (existsSync(candidate)) enabled.push({ id: 'middleware', detail: candidate })
      }
    }
  }

  const openNextConfig = join(root, 'open-next.config.ts')
  if (existsSync(openNextConfig) && persistentCacheConfigured(stripComments(readFileSync(openNextConfig, 'utf8')))) {
    enabled.push({ id: 'persistent-cache', detail: openNextConfig })
  }

  // A Server Action can live in any module the app imports, so scan them all.
  for (const file of sourceFiles(root)) {
    if (hasUseServerDirective(stripComments(readFileSync(file, 'utf8'), { blankTemplates: true }))) {
      enabled.push({ id: 'server-actions', detail: file })
    }
  }

  return enabled
}

/**
 * @param {string} root
 * @returns {string[]} acknowledged surface ids
 */
export function readAcknowledged(root) {
  const file = join(root, 'security-posture.json')
  if (!existsSync(file)) return []
  const acknowledged = JSON.parse(readFileSync(file, 'utf8')).acknowledged ?? []
  if (!Array.isArray(acknowledged)) throw new Error('security-posture.json: `acknowledged` must be an array.')
  return acknowledged
}

/**
 * @param {string} root
 * @returns {{ problems: string[], warnings: string[] }}
 */
export function checkSurfaces(root) {
  const problems = []
  const warnings = []
  const acknowledged = readAcknowledged(root)
  const enabled = detectSurfaces(root)

  for (const id of acknowledged) {
    if (!(id in SURFACES)) problems.push(`security-posture.json acknowledges an unknown surface: "${id}".`)
    else if (!enabled.some((surface) => surface.id === id)) {
      warnings.push(`security-posture.json acknowledges "${id}" but it is not enabled. Remove the entry.`)
    }
  }
  for (const { id, detail } of enabled) {
    if (acknowledged.includes(id)) continue
    problems.push(
      `${SURFACES[id]} (${detail})\n` +
        `    This widens the set of framework advisories that apply to the deployment.\n` +
        `    If it is intended, add "${id}" to \`acknowledged\` in security-posture.json in the same pull request.`,
    )
  }
  return { problems, warnings }
}

/**
 * Query the npm advisory database for the resolved framework versions.
 * @param {string} root
 * @returns {Promise<string[]>} problems
 */
export async function checkAdvisories(root, fetchImpl = fetch) {
  /** @type {Record<string, string[]>} */
  const query = {}
  for (const name of ADVISORY_PACKAGES) {
    const versions = [...new Set(resolvedVersions(root, name).flatMap((r) => r.versions))]
    if (versions.length > 0) query[name] = versions
  }
  if (Object.keys(query).length === 0) return ['No framework packages found in the lockfiles.']

  const response = await fetchImpl('https://registry.npmjs.org/-/npm/v1/security/advisories/bulk', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(query),
  })
  if (!response.ok) return [`Advisory lookup failed: HTTP ${response.status}.`]

  /** @type {Record<string, { severity: string, title: string, url: string, vulnerable_versions: string }[]>} */
  const advisories = await response.json()
  const problems = []
  for (const [name, list] of Object.entries(advisories)) {
    for (const advisory of list) {
      problems.push(
        `${name}@${query[name].join(', ')} is affected by a published advisory ` +
          `[${advisory.severity}] ${advisory.title} (${advisory.vulnerable_versions}) ${advisory.url}`,
      )
    }
  }
  return problems
}

/** @param {string[]} argv */
async function main(argv) {
  const rootFlag = argv.indexOf('--root')
  const root = resolve(rootFlag === -1 ? '.' : argv[rootFlag + 1])
  const withAdvisories = argv.includes('--advisories')

  const problems = [...checkFrameworkCurrency(root)]
  const surfaces = checkSurfaces(root)
  problems.push(...surfaces.problems)
  if (withAdvisories) problems.push(...(await checkAdvisories(root)))

  const next = [...new Set(resolvedVersions(root, 'next').flatMap((r) => r.versions))].join(', ') || 'unresolved'
  console.log(`Security posture: ${root}`)
  console.log(`  next: ${next}`)
  console.log(`  advisory database: ${withAdvisories ? 'checked' : 'not checked (pass --advisories)'}`)
  for (const warning of surfaces.warnings) console.warn(`  warning: ${warning}`)

  if (problems.length > 0) {
    console.error(`\n${problems.length} problem(s):`)
    for (const problem of problems) console.error(`  - ${problem}`)
    process.exitCode = 1
    return
  }
  console.log('  OK')
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main(process.argv.slice(2))
}
