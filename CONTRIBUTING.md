# Contributing to pixel-serve-server

Thanks for your interest in improving `pixel-serve-server`. This document
captures the local development workflow, the coverage and code-style bar that
every PR is expected to meet, and the conventions the project follows for
issues and pull requests.

## Code of Conduct

Be respectful, assume good intent, and keep technical disagreements technical.
Personal attacks, harassment, and off-topic discussion are not welcome.
Maintainers may close issues and PRs that violate these expectations.

## Project Layout

```text
pixel-serve-server/
├── src/                    # Source (TypeScript, strict mode)
├── dist/                   # Build output (git-ignored)
├── coverage/               # Vitest coverage reports (git-ignored)
├── CHANGELOG.md            # Dated entries per release
├── MIGRATION.md            # Cross-major migration guide (1.x → 2.x)
├── README.md               # User-facing documentation
├── SECURITY.md             # Disclosure policy
└── CONTRIBUTING.md         # This file
```

Source files of note:

- `src/index.ts` — public exports (entry point).
- `src/pixel.ts` — `registerServe` + `serveImage` middleware pipeline.
- `src/functions.ts` — `isValidPath`, `fetchImage`, `fetchFromNetwork`, plus
  SSRF helpers (`isPrivateIp`, `isPublicHost`, `resolvePinnedAddress`,
  `resolvePinnedAddresses`, `buildPinnedAgents`).
- `src/hooks.ts` — `runHook`, the contained call of `onError` / `onComplete`.
- `src/schema.ts` — Zod schemas (`optionsSchema`, `userDataSchema`).
- `src/renders.ts` — input validation wrappers + dimension clamping.
- `src/variables.ts` — constants and bundled fallback images.

## Local Development

### Prerequisites

- **Node.js 20.19+, 22.13+ or 24+** to run the lint and test tools (ESLint 10
  and Vite 8 need it). The published package supports Node.js 20.10 and newer.
- No compiler on common platforms: Sharp 0.35 comes as a prebuilt binary and has
  no install script. Elsewhere, build it from source as described in
  [Sharp's install guide](https://sharp.pixelplumbing.com/install).

### Setup

```bash
git clone https://github.com/Hiprax/pixel-serve-server.git
cd pixel-serve-server
npm install
```

### Daily Loop

```bash
npm run test:watch     # Vitest in watch mode (run while editing)
npm run lint           # ESLint
npm run format         # Prettier (check mode — use --write locally if needed)
npm run type-check     # tsc --noEmit
npm run build          # tsup → dist/
```

### Pre-Submit Checklist

Before opening a PR, run every check that CI runs. All must pass:

```bash
npm run verify         # build, check-types-pack, type-check, lint, format, test
```

`npm test` runs Vitest with coverage and enforces the thresholds below.

## Coverage Expectations

`vitest.config.mts` enforces hard thresholds on every `npm test`:

| Metric     | Threshold |
| ---------- | --------- |
| Lines      | 95%       |
| Functions  | 95%       |
| Statements | 95%       |
| Branches   | 90%       |

A PR that drops coverage below these thresholds will not pass CI. When you
add a code path, add at least one test that exercises it; when you remove a
code path, remove the now-orphaned test rather than leaving dead assertions
behind.

## Code Style

- **TypeScript strict mode** is mandatory. Do not introduce `any` without a
  comment explaining why; prefer `unknown` and narrow with type guards.
- **ESLint + Prettier** rule the day. Run `npm run lint` and
  `npx prettier --write src/` before committing. The ESLint config requires
  explicit function return types and prohibits floating promises.
- **No new runtime dependencies** without discussion. The package's value
  proposition includes a small dependency surface.
- **Zod schemas stay strict** — unknown fields are rejected. New options
  belong in `optionsSchema` or `userDataSchema` with appropriate refinements.
- **Graceful degradation.** A failure while serving must end in the
  placeholder, or in the documented default (raw `userId`, public `baseDir`).
  Only an unreadable placeholder or an already flushed response goes to
  `next(err)`; invalid options throw at `registerServe()`. An image response
  never surfaces stack traces or system paths.
- **User-supplied callbacks must not break a request.** Throws and promise
  rejections from `onError` and `onComplete` are swallowed; those from
  `idHandler` and `getUserFolder` are reported to `onError`. Call `onError` and
  `onComplete` only through `runHook` (`src/hooks.ts`), which also contains a
  rejecting `async` hook.
- **Raise `ETAG_KEY_VERSION`** (`src/pixel.ts`) when a change makes other bytes
  from the same file and request, an upgrade of Sharp included. Otherwise a
  client that has the old image keeps getting a `304` for it.

## Commit Style

There is no strict Conventional Commits enforcement, but commits should be
self-contained and have a meaningful subject line. Prefer:

```
schema: lowercase-normalise allowedNetworkList entries

The WHATWG URL parser always lowercases url.hostname, so configured
allowlists like ["CDN.Example.com"] silently never matched. Normalize at
schema-parse time so the runtime check stays a flat Array.includes.
```

over

```
fix bug
```

## Pull Request Guidelines

Before opening the PR, please confirm:

- [ ] `npm run verify` passes locally.
- [ ] Coverage thresholds are still met (Vitest will fail the run otherwise).
- [ ] `CHANGELOG.md` has a new entry under `[Unreleased]` summarising the
      change with affected file paths.
- [ ] `README.md` is updated for any user-facing change (new option, new
      behavior, new security feature).
- [ ] `MIGRATION.md` is updated if you are introducing a breaking change for
      the next major release.
- [ ] New tests cover both the happy path and at least one failure path.
- [ ] No new runtime dependencies, or a justification in the PR description.

A good PR description includes:

1. **What** changed (the diff in plain English).
2. **Why** the change is needed (linked issue, bug report, or design rationale).
3. **How** the change was verified (the tests added, edge cases considered).
4. **Risk** — what could break and what the rollback story is.

Reviews focus on correctness, security, and clarity in roughly that order. A
PR that ships a feature but lacks tests or has a Vitest-only happy path will
be sent back.

## Sign-off / DCO

This project does **not** currently require a Developer Certificate of Origin
(DCO) sign-off. Submitting a PR implies you have the right to contribute the
code under the project's MIT license. If the project later adopts DCO, this
section will be updated.

## Reporting Bugs

Open a GitHub issue at
[github.com/Hiprax/pixel-serve-server/issues](https://github.com/Hiprax/pixel-serve-server/issues)
with:

- Version of `pixel-serve-server`, Node.js, Sharp, and Express.
- A minimal reproduction (request URL, configuration, expected vs. actual
  response).
- Stack trace or log output if applicable.

**Security issues should go through the disclosure channels in
[`SECURITY.md`](./SECURITY.md), not the public issue tracker.**

## Releasing (Maintainers Only)

1. Land all PRs targeting the release and confirm that `[Unreleased]` in
   `CHANGELOG.md` describes them.
2. Run `npm run sync`, then `npm run release:prepare -- patch|minor|major`. It
   runs every check, bumps `package.json`, dates the `[Unreleased]` section,
   commits on `release/vX.Y.Z` and pushes the branch. Do not run `npm version`
   or bump by hand first: the script needs a clean, pushed `main`, and it bumps
   again, which skips a version.
3. On that branch, set the package's own two `version` fields in
   `package-lock.json` to the new version and push the commit. The script does
   not update them.
4. Open the PR, wait for CI and merge it.
5. Run `npm run sync`, then `npm run release:tag`. The pushed `vX.Y.Z` tag starts
   the release workflow, which runs the checks again, publishes to npm and
   creates the GitHub release from the changelog.

## Thank You

Every issue triaged, test added, doc tightened, and PR reviewed pushes the
package forward. Welcome aboard.
