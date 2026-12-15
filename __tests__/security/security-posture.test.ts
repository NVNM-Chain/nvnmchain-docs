/**
 * Security posture tests.
 *
 * The first block runs the posture check against this repository, so
 * `pnpm test` fails when the framework pin falls below the patched floor or a
 * request-handling surface is switched on without being acknowledged in
 * `security-posture.json`. The rest covers the detection helpers.
 */
import { describe, it, expect, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join, resolve } from 'path'
import {
  checkAdvisories,
  checkFrameworkCurrency,
  checkNextVersion,
  checkSurfaces,
  compareVersions,
  detectSurfaces,
  hasUseServerDirective,
  imageOptimizationEnabled,
  imagesObjectBody,
  npmLockVersions,
  persistentCacheConfigured,
  pnpmLockVersions,
  rewritesConfigured,
  stripComments,
} from '../../scripts/check-security-posture.mjs'

const REPO_ROOT = resolve(__dirname, '../..')

const SAFE_NEXT_CONFIG = `
const nextConfig = {
  reactStrictMode: true,
  images: {
    unoptimized: true,
  },
}
export default nextConfig
`

const tempDirs: string[] = []

function fixture(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'security-posture-'))
  tempDirs.push(root)
  for (const [name, content] of Object.entries(files)) {
    const path = join(root, name)
    mkdirSync(resolve(path, '..'), { recursive: true })
    writeFileSync(path, content)
  }
  return root
}

function pnpmLock(version: string): string {
  return `lockfileVersion: '9.0'\n\npackages:\n\n  next@${version}:\n    resolution: {integrity: sha512-x}\n\nsnapshots:\n\n  next@${version}(react@19.2.5):\n    dependencies: {}\n`
}

function npmLock(version: string): string {
  return JSON.stringify({ lockfileVersion: 3, packages: { 'node_modules/next': { version } } })
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('this repository', () => {
  it('resolves a patched Next.js release in every lockfile', () => {
    expect(checkFrameworkCurrency(REPO_ROOT)).toEqual([])
  })

  it('enables no unacknowledged request-handling surface', () => {
    expect(checkSurfaces(REPO_ROOT).problems).toEqual([])
  })
})

describe('compareVersions', () => {
  it('orders by major, minor, then patch', () => {
    expect(compareVersions('16.4.5', '16.4.5')).toBe(0)
    expect(compareVersions('16.4.10', '16.4.9')).toBeGreaterThan(0)
    expect(compareVersions('15.5.29', '16.0.0')).toBeLessThan(0)
  })

  it('sorts a prerelease below its release', () => {
    expect(compareVersions('16.4.5-canary.1', '16.4.5')).toBeLessThan(0)
  })
})

describe('checkNextVersion', () => {
  it.each(['15.5.29', '16.4.5', '16.5.1', '17.0.0'])('accepts %s', (version) => {
    expect(checkNextVersion(version)).toBeNull()
  })

  it.each(['14.2.35', '15.5.15', '15.5.28', '16.4.4', '16.0.0'])('rejects %s', (version) => {
    expect(checkNextVersion(version)).toEqual(expect.any(String))
  })
})

describe('lockfile parsing', () => {
  it('reads the resolved version from a pnpm lockfile, ignoring snapshot keys', () => {
    expect(pnpmLockVersions(pnpmLock('16.4.5'), 'next')).toEqual(['16.4.5'])
  })

  it('reads scoped packages from a pnpm lockfile', () => {
    const lock = `packages:\n\n  '@opennextjs/cloudflare@1.20.16':\n    resolution: {}\n`
    expect(pnpmLockVersions(lock, '@opennextjs/cloudflare')).toEqual(['1.20.16'])
  })

  it('does not confuse react with react-dom', () => {
    const lock = `packages:\n\n  react-dom@19.2.5:\n    resolution: {}\n\n  react@19.2.4:\n    resolution: {}\n`
    expect(pnpmLockVersions(lock, 'react')).toEqual(['19.2.4'])
  })

  it('reads the resolved version from an npm lockfile', () => {
    expect(npmLockVersions(npmLock('16.4.5'), 'next')).toEqual(['16.4.5'])
  })
})

describe('checkFrameworkCurrency', () => {
  it('passes when both lockfiles resolve the same patched release', () => {
    const root = fixture({ 'pnpm-lock.yaml': pnpmLock('16.4.5'), 'package-lock.json': npmLock('16.4.5') })
    expect(checkFrameworkCurrency(root)).toEqual([])
  })

  it('fails when a lockfile resolves a release below the floor', () => {
    const root = fixture({ 'pnpm-lock.yaml': pnpmLock('15.5.15'), 'package-lock.json': npmLock('15.5.15') })
    const problems = checkFrameworkCurrency(root)
    expect(problems).toHaveLength(2)
    expect(problems[0]).toContain('15.5.29')
  })

  it('fails when the lockfiles disagree', () => {
    const root = fixture({ 'pnpm-lock.yaml': pnpmLock('16.4.5'), 'package-lock.json': npmLock('16.5.1') })
    expect(checkFrameworkCurrency(root).join('\n')).toContain('Lockfiles disagree')
  })

  it('fails when there is no lockfile', () => {
    expect(checkFrameworkCurrency(fixture({}))).toHaveLength(1)
  })
})

describe('stripComments', () => {
  it('removes line and block comments but keeps string contents', () => {
    const stripped = stripComments(`const a = 'https://example.com' // rewrites\n/* tagCache: x */ const b = 1`)
    expect(stripped).toContain('https://example.com')
    expect(stripped).not.toContain('rewrites')
    expect(stripped).not.toContain('tagCache')
  })
})

describe('surface detection helpers', () => {
  it('reads the images object body with nested braces', () => {
    expect(imagesObjectBody('x = { images: { a: [{ b: 1 }], c: 2 }, d: 3 }')).toBe(' a: [{ b: 1 }], c: 2 ')
    expect(imagesObjectBody('x = { reactStrictMode: true }')).toBeNull()
  })

  it('treats `images.unoptimized: true` as image optimization off', () => {
    expect(imageOptimizationEnabled(SAFE_NEXT_CONFIG)).toBe(false)
  })

  it('still reads it as off when nested image options come first', () => {
    const config = `const nextConfig = { images: { remotePatterns: [{ hostname: 'example.com' }], unoptimized: true } }`
    expect(imageOptimizationEnabled(config)).toBe(false)
  })

  it.each([
    ['no images block', 'const nextConfig = { reactStrictMode: true }'],
    ['unoptimized false', 'const nextConfig = { images: { unoptimized: false } }'],
    ['remote patterns only', 'const nextConfig = { images: { remotePatterns: [] } }'],
    ['flag commented out', stripComments('const nextConfig = { images: { /* unoptimized: true */ } }')],
    ['a later assignment', `${SAFE_NEXT_CONFIG}\nnextConfig.images.unoptimized = false`],
    ['a spread after the flag', 'const nextConfig = { images: { unoptimized: true, ...overrides } }'],
    ['a second images object', 'const a = { images: { unoptimized: true } }\nconst b = { ...a, images: {} }'],
  ])('treats %s as image optimization on', (_label, config) => {
    expect(imageOptimizationEnabled(config)).toBe(true)
  })

  it('detects rewrites', () => {
    expect(rewritesConfigured(SAFE_NEXT_CONFIG)).toBe(false)
    expect(rewritesConfigured('const nextConfig = { async rewrites() { return [] } }')).toBe(true)
  })

  it('detects an OpenNext cache override, including shorthand', () => {
    expect(persistentCacheConfigured('defineCloudflareConfig({})')).toBe(false)
    expect(persistentCacheConfigured('defineCloudflareConfig({ incrementalCache: r2IncrementalCache })')).toBe(true)
    expect(persistentCacheConfigured('defineCloudflareConfig({ incrementalCache })')).toBe(true)
  })

  it('detects a `use server` directive at file or function level', () => {
    expect(hasUseServerDirective(`'use server'\nexport async function save() {}`)).toBe(true)
    expect(hasUseServerDirective(`async function save() {\n  "use server";\n}`)).toBe(true)
    expect(hasUseServerDirective(`const save = async () => { 'use server' }`)).toBe(true)
  })

  it('ignores `use server` text that is not a directive', () => {
    expect(hasUseServerDirective(`'use client'\nconst label = "how to use server components"`)).toBe(false)
    expect(hasUseServerDirective(`const directives = [\n  'use server',\n  'use client',\n]`)).toBe(false)
    const sample = 'const sample = `\n\'use server\'\nexport async function save() {}\n`'
    expect(hasUseServerDirective(stripComments(sample, { blankTemplates: true }))).toBe(false)
  })
})

describe('detectSurfaces', () => {
  it('finds nothing in a tree with the safe defaults', () => {
    const root = fixture({
      'next.config.mjs': SAFE_NEXT_CONFIG,
      'open-next.config.ts': 'export default defineCloudflareConfig({\n  // incrementalCache: r2IncrementalCache\n})',
      'app/page.tsx': 'export default function Page() { return null }',
    })
    expect(detectSurfaces(root)).toEqual([])
  })

  it('finds every surface that is switched on', () => {
    const root = fixture({
      'next.config.mjs': 'export default { async rewrites() { return [] } }',
      'open-next.config.ts': 'export default defineCloudflareConfig({ incrementalCache: r2IncrementalCache })',
      'proxy.ts': 'export function proxy() {}',
      'src/middleware.ts': 'export function middleware() {}',
      'app/actions.ts': `'use server'\nexport async function save() {}`,
    })
    const ids = detectSurfaces(root).map((surface) => surface.id)
    expect(new Set(ids)).toEqual(
      new Set(['image-optimization', 'rewrites', 'middleware', 'persistent-cache', 'server-actions']),
    )
    expect(ids.filter((id) => id === 'middleware')).toHaveLength(2)
  })

  it('finds a Server Action in a module outside the app directories', () => {
    const root = fixture({ 'next.config.mjs': SAFE_NEXT_CONFIG, 'actions.js': `'use server'\nexport async function save() {}` })
    expect(detectSurfaces(root).map((surface) => surface.id)).toEqual(['server-actions'])
  })

  it('skips tests, build output and installed packages', () => {
    const action = `'use server'\nexport async function save() {}`
    const root = fixture({
      'next.config.mjs': SAFE_NEXT_CONFIG,
      '__tests__/actions.test.ts': action,
      '.next/server/actions.js': action,
      'node_modules/pkg/index.js': action,
    })
    expect(detectSurfaces(root)).toEqual([])
  })

  it('ignores a proxy file that is not at the project or src root', () => {
    const root = fixture({ 'next.config.mjs': SAFE_NEXT_CONFIG, 'app/api/proxy.ts': 'export const x = 1' })
    expect(detectSurfaces(root)).toEqual([])
  })
})

describe('checkSurfaces', () => {
  it('fails on an enabled surface that is not acknowledged', () => {
    const root = fixture({ 'next.config.mjs': SAFE_NEXT_CONFIG, 'middleware.ts': 'export function middleware() {}' })
    const { problems } = checkSurfaces(root)
    expect(problems).toHaveLength(1)
    expect(problems[0]).toContain('"middleware"')
  })

  it('passes once the surface is acknowledged', () => {
    const root = fixture({
      'next.config.mjs': SAFE_NEXT_CONFIG,
      'middleware.ts': 'export function middleware() {}',
      'security-posture.json': JSON.stringify({ acknowledged: ['middleware'] }),
    })
    expect(checkSurfaces(root)).toEqual({ problems: [], warnings: [] })
  })

  it('warns about a stale acknowledgement and rejects an unknown one', () => {
    const root = fixture({
      'next.config.mjs': SAFE_NEXT_CONFIG,
      'security-posture.json': JSON.stringify({ acknowledged: ['rewrites', 'telemetry'] }),
    })
    const { problems, warnings } = checkSurfaces(root)
    expect(warnings).toHaveLength(1)
    expect(problems).toHaveLength(1)
    expect(problems[0]).toContain('telemetry')
  })
})

describe('checkAdvisories', () => {
  const root = () => fixture({ 'pnpm-lock.yaml': pnpmLock('16.4.5') })

  function respondWith(body: unknown, ok = true): typeof fetch {
    return (async () => ({ ok, status: ok ? 200 : 503, json: async () => body })) as unknown as typeof fetch
  }

  it('passes when the advisory database returns nothing', async () => {
    expect(await checkAdvisories(root(), respondWith({}))).toEqual([])
  })

  it('reports each advisory that affects a resolved version', async () => {
    const advisory = {
      severity: 'high',
      title: 'Example advisory',
      url: 'https://github.com/advisories/GHSA-xxxx-xxxx-xxxx',
      vulnerable_versions: '>=16.0.0 <=16.4.5',
    }
    const problems = await checkAdvisories(root(), respondWith({ next: [advisory] }))
    expect(problems).toHaveLength(1)
    expect(problems[0]).toContain('next@16.4.5')
    expect(problems[0]).toContain('Example advisory')
  })

  it('fails closed when the lookup errors', async () => {
    expect(await checkAdvisories(root(), respondWith({}, false))).toEqual(['Advisory lookup failed: HTTP 503.'])
  })
})
