# NVNM Chain Docs v2

Documentation site for NVNM Chain, built with the Unmint/Fumadocs stack on Next.js.  
This repo publishes MDX-based docs for users and operators, plus technical chain resources.

## Repository snapshot

- **Purpose:** NVNM Chain documentation and onboarding for users, operators, and validators.
- **Content source:** MDX files under `content/docs`.
- **Current docs sections:**
  - `content/docs/getting-started` (wallet + testnet onboarding)
  - `content/docs/operators` (governator/validator setup and operations)
  - `content/docs/resources` (network details, peers, chain parameters, EVM precompiles)
- **Rendering stack:** Next.js App Router + `fumadocs-core` + `fumadocs-mdx`.
- **UI features:** docs sidebar/header, TOC, prev/next pager, built-in search dialog, dark/light theme, custom MDX components.
- **Deployment target:** Cloudflare Workers via OpenNext (`open-next.config.ts`, `wrangler.jsonc`).

## Tech stack

- Next.js 16
- React 19
- Fumadocs (`fumadocs-core`, `fumadocs-mdx`)
- Tailwind CSS 4
- TypeScript
- Vitest + Testing Library
- OpenNext Cloudflare adapter + Wrangler

## Local development (Fumadocs/Unmint protocol)

### 1) Install dependencies

```bash
pnpm install
```

### 2) Run the docs locally

```bash
pnpm dev
```

Open `http://localhost:3000`.

### 3) Author docs content

- Add/update pages in `content/docs/**/*.mdx`.
- Keep page frontmatter accurate (`title`, `description`, and any section metadata).
- Reuse shared components from `app/components/docs/mdx`.

### 4) Validate before pushing

```bash
pnpm lint
pnpm test
pnpm build
pnpm security:check
```

## Build and deployment

### Build for standard Next.js runtime

```bash
pnpm build
```

### Build for Cloudflare Worker

```bash
pnpm build:worker
```

OpenNext runs the Next.js build and bundles the Worker. The build uses webpack
for compatibility with the MDX pipeline. Use a supported Next.js release;
OpenNext rejects releases outside the Next.js support window.

### Deploy to Cloudflare

```bash
pnpm deploy
```

### Preview Cloudflare deployment locally

```bash
pnpm preview
```

## Security posture

The site is public, so CI checks the framework pin and the request-handling surface on every pull request (`.github/workflows/ci.yml`).

```bash
pnpm security:check
```

Add `--advisories` to also query the npm advisory database:

```bash
node scripts/check-security-posture.mjs --advisories
```

The check fails when:

- `pnpm-lock.yaml` and `package-lock.json` resolve different `next` versions. Update both lockfiles in the same change.
- The resolved `next` release is below the minimum patched release in `scripts/check-security-posture.mjs`, or has a published advisory.
- One of these surfaces is switched on without being acknowledged:

| Surface | Switched on by |
| --- | --- |
| `image-optimization` | Removing `images.unoptimized: true` from `next.config.mjs` |
| `middleware` | Adding `middleware.*` or `proxy.*` at the project root or in `src/` |
| `rewrites` | Adding `rewrites` to `next.config.mjs` |
| `persistent-cache` | Setting `incrementalCache`, `tagCache`, or `enableCacheInterception` in `open-next.config.ts` |
| `server-actions` | Adding a `use server` directive |

Each surface widens the set of Next.js advisories that apply to the deployment. To enable one:

1. Upgrade `next` to the latest patched release first.
2. Add the surface id to `acknowledged` in `security-posture.json` in the same pull request.
3. Ask for a security review of that pull request.

### Deployed branches

| Branch | Site |
| --- | --- |
| `releases/next` | `docs.nvnmchain.io`, `docs.nvnm.testnet.nvnmchain.io` |
| `main` | `legacy.docs.nvnmchain.io` |

A scheduled CI job runs the advisory check against both branches every day. When it fails, upgrade `next` on the affected branch, redeploy that site, and raise the matching floor in `scripts/check-security-posture.mjs`.
