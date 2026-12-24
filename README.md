# Pixel Serve Server

**A modern, type-safe middleware** for processing, resizing, and serving images in Node.js applications. Built with **TypeScript**, powered by **Sharp**, and designed for secure production use with ESM & CJS bundles.

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://opensource.org/licenses/MIT)
[![npm version](https://img.shields.io/npm/v/pixel-serve-server)](https://www.npmjs.com/package/pixel-serve-server)
[![CI](https://github.com/Hiprax/pixel-serve-server/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/Hiprax/pixel-serve-server/actions/workflows/ci.yml)
[![CodeQL](https://github.com/Hiprax/pixel-serve-server/actions/workflows/codeql.yml/badge.svg?branch=main)](https://github.com/Hiprax/pixel-serve-server/actions/workflows/codeql.yml)
[![codecov](https://codecov.io/gh/Hiprax/pixel-serve-server/branch/main/graph/badge.svg)](https://codecov.io/gh/Hiprax/pixel-serve-server)
[![npm provenance](https://img.shields.io/badge/npm%20provenance-built%20%26%20signed-success?logo=npm&logoColor=white)](https://www.npmjs.com/package/pixel-serve-server)
[![TypeScript](https://img.shields.io/badge/TypeScript-6.0.3-blue.svg)](https://www.typescriptlang.org/)
[![Node.js](https://img.shields.io/badge/Node.js-20.10+-blue.svg)](https://nodejs.org/)

## Features

- 🖼️ **Dynamic resizing & formatting**: `jpeg`, `png`, `webp`, `gif`, `tiff`, `avif` with configurable width/height bounds and default quality (SVG is **not** supported as an output format — libvips/Sharp cannot encode SVG)
- 🌐 **Secure source resolution**: Strict path validation, domain allowlists, and MIME type checks for network fetches
- 🔒 **Fallbacks & private folders**: Built-in placeholder images plus async `getUserFolder` for private assets
- ⚡ **Caching ready**: ETag + Cache-Control headers out of the box, with fallback-aware short-caching so a placeholder response is never cached as if it were the real image, private images kept out of shared caches, and `X-Content-Type-Options: nosniff` on every response that carries a body
- 🧪 **Type-safe & tested**: 100% TypeScript with Vitest coverage and exported Zod schemas
- ♻️ **Dual builds**: Works in both ESM and CommonJS environments

## Installation

Requires **Node.js 20.10 or newer**. Images are processed with Sharp 0.35, whose ES module entry does not load on Node.js 20.0 to 20.9.

```bash
npm install pixel-serve-server
```

## Quick Start

### Basic Setup (Express)

```typescript
import express from "express";
import { registerServe } from "pixel-serve-server";
import path from "node:path";

const app = express();

const serveImage = registerServe({
  baseDir: path.join(__dirname, "../assets/images/public"),
});

app.get("/api/v1/pixel/serve", serveImage);

app.listen(3000, () => {
  console.log("Server running on http://localhost:3000");
});
```

> **ESM vs CJS — `__dirname`.** The example above uses `__dirname`, which is a
> built-in only in **CommonJS** (`"type": "commonjs"` in `package.json`, or no
> `type` field). In **ECMAScript Modules** (`"type": "module"` or `.mjs` files)
> `__dirname` does **not** exist and the example will throw `ReferenceError:
> __dirname is not defined`. Derive it from `import.meta.url` instead:
>
> ```ts
> // CJS — works out of the box, no extra code needed:
> // __dirname is a built-in module-scoped variable.
>
> // ESM — derive it from import.meta.url:
> import { fileURLToPath } from "node:url";
> import { dirname } from "node:path";
> const __dirname = dirname(fileURLToPath(import.meta.url));
> ```
>
> Both forms produce the same string. Place the ESM derivation at the top of
> the entry file (before the `path.join(__dirname, …)` call).

### Advanced Setup with All Options

```typescript
import express from "express";
import { registerServe } from "pixel-serve-server";
import path from "node:path";

const app = express();

const serveImage = registerServe({
  // Required: Base directory for public images
  baseDir: path.join(__dirname, "../assets/images/public"),

  // Custom user ID handler
  idHandler: (id: string) => `user-${id}`,

  // Async function to resolve private folder paths.
  // Returning an empty string (`""`) keeps the public `baseDir` — the type
  // signature is `string | Promise<string>` (no `null`).
  getUserFolder: async (req, userId) => {
    // Your logic to resolve user-specific folder. Check here that the caller
    // may see it: see "Private Folder Access" below.
    return `/private/users/${userId}`;
  },

  // Optional containment root. When set, the framework verifies that the
  // path returned by `getUserFolder` resolves inside this directory and
  // falls back to `baseDir` if it escapes (defense-in-depth realpath check).
  getUserFolderRootDir: "/private/users",

  // Your website's host (for treating internal URLs as local). Accepts a
  // bare hostname, a "host:port" pair, or a full URL. Only the hostname
  // counts: scheme and port are ignored.
  websiteURL: "example.com",

  // Literal-string prefix stripped from internal URL pathnames. When set,
  // it takes precedence over `apiRegex` and uses a plain startsWith + slice
  // (recommended — see "API Prefix and ReDoS Safety" below).
  apiPrefix: "/api/v1/",

  // Regex stripped from internal URL pathnames (ignored when `apiPrefix` is
  // set). Must be a safe (non-ReDoS) regex.
  apiRegex: /^\/api\/v1\//,

  // Allowed remote hosts for fetching network images. Each entry is an exact
  // hostname, OR a `*.domain` wildcard that matches the apex and any
  // subdomain — use a wildcard for services that redirect to a CDN subdomain
  // (e.g. picsum.photos → fastly.picsum.photos).
  allowedNetworkList: ["cdn.example.com", "*.picsum.photos"],

  // Custom Cache-Control header
  cacheControl: "public, max-age=86400, stale-while-revalidate=604800",

  // Cache-Control for private images (folder=private with `getUserFolder`).
  // This is the default when `cacheControl` is public, as it is here.
  privateCacheControl: "private, no-cache",

  // Enable/disable ETag generation
  etag: true,

  // Image dimension bounds
  minWidth: 50,
  maxWidth: 4000,
  minHeight: 50,
  maxHeight: 4000,

  // Quality when a request sends none. PNG ignores it and is lossless then.
  defaultQuality: 80,

  // Time limit (ms) for fetching an external image: DNS, all redirects and the
  // whole download together. Also limits `getUserFolder`.
  requestTimeoutMs: 5000,

  // Optional timeout (ms) applied when awaiting an async `idHandler`.
  // Defaults to `requestTimeoutMs` when unset.
  idHandlerTimeoutMs: 2000,

  // Maximum image size in bytes — applies to both network fetches AND
  // local filesystem reads (oversized local files fall back the same way
  // oversized remote responses do).
  maxDownloadBytes: 5_000_000,

  // Max HTTP redirects to follow during network fetches. Each hop is
  // re-validated against `allowedNetworkList`, the http/https protocol
  // guard, and the public-IP DNS check (SSRF protection). Range 0..10.
  maxRedirects: 3,

  // Max input pixels enforced by Sharp. Defaults to 256 megapixels.
  // Protects against decompression bombs (small encoded payload that
  // decompresses to billions of pixels).
  maxInputPixels: 16_000 * 16_000,

  // Reject SVG inputs by default. SVG decoding has historically been a
  // vector for XML-bomb / billion-laughs / nested `<use>` exploits.
  allowSvgInput: false,

  // Optional observability hook fired at every catch site. It does not change
  // how a failure is handled — the hook is purely for logs / metrics / APM.
  // Throws and rejections from the hook are swallowed.
  onError: (err, ctx) => {
    // ctx: { phase: "sharp" | "fetch" | "fs" | "idHandler"
    //       | "getUserFolder" | "schema" | "validation" | string,
    //        src?: string, userId?: string }
    console.warn("pixel-serve error", ctx.phase, err);
  },

  // Optional observability hook fired after every response that resolves to
  // a 200 (including a hard-fallback placeholder) or a 304 cached
  // short-circuit. Use this to ship per-request latency metrics or count
  // cache-hit ratios. Throws and rejections are swallowed.
  onComplete: (ctx) => {
    // ctx: { src?: string, userId?: string, format: ImageFormat,
    //        outputBytes: number, cached: boolean, durationMs: number,
    //        fallback: boolean }
    console.log("pixel-serve completed", ctx.format, ctx.durationMs, "ms",
      ctx.cached ? "(304 cached)" : `${ctx.outputBytes} bytes`,
      ctx.fallback ? "(placeholder)" : "");
  },
});

app.get("/api/v1/pixel/serve", serveImage);

app.listen(3000);
```

## Configuration Options

| Option               | Type                                      | Default            | Description                                                             |
| -------------------- | ----------------------------------------- | ------------------ | ----------------------------------------------------------------------- |
| `baseDir`            | `string`                                  | **required**       | Base directory for local images                                         |
| `idHandler`          | `(id: string) => string \| Promise<string>` | `undefined`      | Transform user IDs before lookup. Unset, the ID is used as it is. May be sync or async. Throws, rejections, non-string returns, and slow promises that exceed `idHandlerTimeoutMs` are caught — the request falls back to the raw `userId` instead of failing. |
| `getUserFolder`      | `(req, id?) => string \| Promise<string>` | `undefined`        | Resolve private folder path when `folder=private`                       |
| `getUserFolderRootDir` | `string`                                | `undefined`        | Optional containment root for `getUserFolder` results. When set, the framework validates that the returned path resolves (via `fs.realpath` + `path.relative`) inside this directory; escapes (`../etc`, symlink redirection, etc.) trigger `onError` with `phase: "getUserFolder"` and the request falls back to the public `baseDir`. When unset, the caller must sanitize `userId` themselves inside `getUserFolder`. |
| `websiteURL`         | `string`                                  | `undefined`        | If set, internal URLs pointing to this host are treated as local assets. Accepts a bare hostname (`"example.com"`), a `host:port` pair (`"example.com:8080"`), or a full URL (`"https://example.com:8080"`). A host that starts with a digit, such as an IP address, needs the scheme when it has a port (`"http://127.0.0.1:3000"`). Scheme and port are ignored when URLs are compared: a request URL is internal when its hostname is the configured one, or the configured one with `www.` in front, on **any** port. |
| `apiRegex`           | `RegExp`                                  | `/^\/api\/v1\//`   | Regex stripped from internal URL pathnames before local lookup. **Must be a safe (non-ReDoS) regex** — see [API Prefix and ReDoS Safety](#api-prefix-and-redos-safety) below. Ignored when `apiPrefix` is set. |
| `apiPrefix`          | `string`                                  | `undefined`        | Optional literal-string prefix stripped from internal URL pathnames. When set, **takes precedence over `apiRegex`** and uses a plain `startsWith` + `slice`, sidestepping the ReDoS risk of a user-supplied regex. Recommended whenever you only need to strip a literal path prefix. |
| `allowedNetworkList` | `string[]`                                | `[]`               | Allowed remote hosts. Others immediately fall back. Each entry is either an **exact hostname** or a **`*.domain` wildcard** that matches the apex and any subdomain (`*.picsum.photos` matches `picsum.photos`, `fastly.picsum.photos`, `a.b.picsum.photos`). A wildcard must have at least two labels after `*.` (so `*.com` is rejected at `registerServe()`) and public-suffix families (`*.co.uk`) are not special-cased. Use a wildcard for services that redirect to a CDN subdomain. The wildcard relaxes only the hostname allowlist — every redirect hop is still re-validated against the public-IP DNS guard, so it can never reach a private address. **Entries are trimmed and lowercased at schema-parse time**, so `["CDN.Example.com"]` matches a request URL whose hostname the WHATWG URL parser has lowercased to `cdn.example.com`. |
| `cacheControl`       | `string`                                  | `undefined`        | `Cache-Control` of the images served. Unset, it is `public, max-age=86400, stale-while-revalidate=604800`. Placeholders have a policy of their own, and private images use `privateCacheControl`. A value that cannot be sent as a header, for example one with a line break, is rejected at `registerServe()`. |
| `privateCacheControl` | `string`                                 | see description    | `Cache-Control` of the images sent for `folder=private` when `getUserFolder` is configured, used as it is. Unset, it is `cacheControl` if that has a bare `private` directive, or `no-store` without `must-understand`, else `private, no-cache`. Must not be blank. See [Caching Private Images](#caching-private-images) before you set it. |
| `etag`               | `boolean`                                 | `true`             | Emit ETag and honor If-None-Match. With `false`, no response has an ETag or is a `304` |
| `minWidth`           | `number`                                  | `50`               | Lower bound of the `width` of a request: a smaller one, from 1 up, is raised to it. May be `>= 1` (the framework's hard floor) — lower it below 50 to serve small images (avatars, icons, favicons). Enforced at `registerServe()`. |
| `maxWidth`           | `number`                                  | `4000`             | Upper bound of the `width` of a request: a larger one, up to 4000, is lowered to it, and beyond 4000 the placeholder is served. Must be `<= 4000` — the framework's hard ceiling, enforced at `registerServe()` |
| `minHeight`          | `number`                                  | `50`               | Lower bound of the `height` of a request: a smaller one, from 1 up, is raised to it. May be `>= 1` (the framework's hard floor) — lower it below 50 to serve small images. Enforced at `registerServe()`. |
| `maxHeight`          | `number`                                  | `4000`             | Upper bound of the `height` of a request: a larger one, up to 4000, is lowered to it, and beyond 4000 the placeholder is served. Must be `<= 4000` — the framework's hard ceiling, enforced at `registerServe()` |
| `defaultQuality`     | `number`                                  | `80`               | Quality of JPEG, WebP, AVIF and TIFF images when the request sends no `quality`. A PNG is lossless then. |
| `requestTimeoutMs`   | `number`                                  | `5000`             | Time limit (ms) for fetching an external image: DNS, all redirects and the whole download together. When it passes, the placeholder is served, even if data was still arriving. It also limits `getUserFolder` (then the public `baseDir` is used) and, unless `idHandlerTimeoutMs` is set, `idHandler` (then the raw `userId` is used). |
| `idHandlerTimeoutMs` | `number`                                  | `requestTimeoutMs` | Maximum time (ms) to await an async `idHandler` before bailing to the raw `userId`. |
| `maxDownloadBytes`   | `number`                                  | `5_000_000`        | Maximum image size in bytes. Applies to **both network fetches and local filesystem reads** — local files are stat-checked before `fs.readFile` is invoked, so an oversized image on disk falls back the same way an oversized remote response does. |
| `maxRedirects`       | `number`                                  | `3`                | Maximum HTTP redirects followed during network fetches. Each hop is re-validated against the allowlist, the http/https protocol guard, and the public-IP DNS check. Range `0..10`. |
| `maxInputPixels`     | `number`                                  | `16_000 * 16_000`  | Maximum input image pixel count enforced by Sharp. Protects against decompression bombs (small encoded buffer that decodes to billions of pixels). Defaults to 256 megapixels. |
| `allowSvgInput`      | `boolean`                                 | `false`            | Allow SVG inputs through to Sharp/libvips. Defaults to `false` — SVGs can contain malicious payloads (XML bombs, billion-laughs, nested `<use>`) parsed by libvips/librsvg. Detected via magic-byte sniffing and rejected unless this flag is explicitly enabled. An external image sent as `image/svg+xml` is refused even then. |
| `onError`            | `(err, { phase, src?, userId? }) => void` | `undefined`        | Optional observability hook. Invoked at every catch site so you can ship structured logs / metrics / APM events. Phases include `"sharp"`, `"fetch"`, `"fs"`, `"idHandler"`, `"getUserFolder"`, `"schema"`, and `"validation"`. The hook is best-effort and not awaited: a throw or a rejected promise from it is suppressed and never breaks the response. |
| `onComplete`         | `(ctx: { src?, userId?, format, outputBytes, cached, durationMs, fallback }) => void` | `undefined`        | Optional observability hook invoked right after the response has been ended (`res.end`) on the happy path (200 with image bytes), on the 304 cached short-circuit, and on the hard-fallback path (a 200 serving the bundled placeholder verbatim after the outer pipeline catch) — every response that resolves to a 200 or a 304 fires this hook exactly once. `format` is the output format actually used; `outputBytes` is the response body size in bytes (0 for 304s); `cached` is `true` when the response was served as 304 Not Modified; `durationMs` is the monotonic end-to-end latency captured via `process.hrtime.bigint()`; `fallback` is `true` when the served bytes are a bundled placeholder (soft or hard fallback) rather than a genuinely resolved-and-encoded image — always `false` on a 304. Use this hook to ship per-request latency metrics, count cache-hit ratios, or feed structured logs into your APM. The hook is best-effort and not awaited: a throw or a rejected promise from it is suppressed and never escapes the middleware. |

## Query Parameters

| Parameter | Type                    | Default     | Description                                                         |
| --------- | ----------------------- | ----------- | ------------------------------------------------------------------- |
| `src`     | `string`                | _required_  | Path or URL to the image source. Without one, the placeholder is served and `onError` is not called. |
| `format`  | `ImageFormat`           | `jpeg`      | Output format (`jpeg` or `jpg`, `png`, `webp`, `gif`, `tiff`, `avif`), in any letter case. Any other single value gives a JPEG; SVG is not supported as an output format. |
| `width`   | `number`                | `undefined` | Desired output width (px). Must be a whole number in the framework's hard `[1, 4000]` window — any other value returns a fallback image rather than being resized — and is then clamped to the configured `minWidth`/`maxWidth`. |
| `height`  | `number`                | `undefined` | Desired output height (px). Must be a whole number in the framework's hard `[1, 4000]` window — any other value returns a fallback image rather than being resized — and is then clamped to the configured `minHeight`/`maxHeight`. |
| `quality` | `number`                | `defaultQuality` | Image quality, a whole number (1-100). Omitted falls back to the configured `defaultQuality` option (`80` unless overridden) — this is a genuine per-request fallback, not a schema-level default. PNG and GIF are different, see [Output Formats](#output-formats). |
| `folder`  | `'public' \| 'private'` | `public`    | Image folder type                                                   |
| `userId`  | `string`                | `undefined` | User ID for private folder access                                   |
| `type`    | `'normal' \| 'avatar'`  | `normal`    | Image type (affects fallback image)                                 |

### Output Formats

- **PNG is lossless unless the request sends `quality`.** Every pixel of the resized image is kept, with 8 bits per channel. Any `quality`, even `100`, reduces the image to a palette of at most 256 colours. The file is then usually much smaller, which suits logos and screenshots but shows in photos.
- **GIF** always has a palette of at most 256 colours and ignores `quality`.
- **JPEG and TIFF have a white background** wherever the source is transparent, because the images sent in these two formats have no transparency. PNG, WebP and AVIF keep it. GIF does too, but a pixel is either transparent or not.
- **Only the first frame of an animated GIF or WebP is kept**, in every output format. To show the animation, use the `direct` prop of [`pixel-serve-client`](https://github.com/Hiprax/pixel-serve-client) with a `src` that the browser can load itself: it then uses the original and not this middleware.

## Example Requests

### Local Image with Resize

```bash
GET /api/v1/pixel/serve?src=uploads/photo.jpg&width=800&height=600&format=webp
```

### Network Image

```bash
GET /api/v1/pixel/serve?src=https://cdn.example.com/image.jpg&format=avif&quality=90
```

### Private User Image

```bash
GET /api/v1/pixel/serve?src=avatar.jpg&folder=private&userId=12345&type=avatar
```

## Integration with Pixel Serve Client

This package is designed to work seamlessly with [`pixel-serve-client`](https://www.npmjs.com/package/pixel-serve-client), a React component that automatically generates the correct query parameters.

```tsx
// Client-side (React)
import Pixel from "pixel-serve-client";

<Pixel
  src="/uploads/photo.jpg"
  width={800}
  height={600}
  backendUrl="/api/v1/pixel/serve"
/>;
```

## Security Features

### Path Traversal Protection

All local paths are validated to prevent directory traversal attacks:

- A path with a leading `/` is read from `baseDir`, or from the folder `getUserFolder` returned for a private request. `/uploads/photo.jpg` and `uploads/photo.jpg` name the same file, and `/etc/passwd` can only mean `etc/passwd` inside that folder
- Rejects paths that escape the folder, through `..` or a symlink (a `..` that stays inside is allowed)
- Rejects null bytes, control characters and backslashes
- Serves regular files only, never a directory

The exported `isValidPath` returns `false` for an absolute path. To accept a leading `/` in your own code, strip every leading `/`, validate the result, and resolve that same value. Never resolve the original: `path.resolve(baseDir, "/etc/passwd")` is the host's `/etc/passwd`.

### Network Image Security

- Only fetches from explicitly allowed domains (`allowedNetworkList`). Each entry is an exact hostname or a `*.domain` wildcard (matches the apex + any subdomain; must have ≥2 labels after `*.`; public-suffix families are not special-cased). The wildcard relaxes only the hostname allowlist — the public-IP DNS guard below still runs on every hop. Allowlist entries are normalised (trimmed + lowercased) at schema-parse time so the case-insensitive matching contract is enforced regardless of how the option was supplied (env file, JSON config, etc.).
- Validates MIME type of responses
- Limits the time of the whole fetch (`requestTimeoutMs`) and the size of the image (`maxDownloadBytes`)
- Rejects non-HTTP/HTTPS protocols

### SSRF Redirect Protection

- HTTP redirects are **never auto-followed**. Axios is invoked with `maxRedirects: 0` and the middleware runs a manual redirect loop (default budget: 3 hops, capped at 10 via `maxRedirects`).
- **Every hop is re-validated**: protocol must be `http`/`https`, host must be in `allowedNetworkList`, and the destination hostname must resolve to a public IP.
- **Private/loopback/link-local IPs are blocked** even when the host is allowlisted — this stops redirects to RFC1918 ranges, `100.64.0.0/10` shared address space (RFC 6598 CGNAT / cloud-internal pod networking), `127.0.0.0/8` loopback, `169.254.0.0/16` link-local (including the AWS IMDS endpoint `169.254.169.254`), `0.0.0.0/8`, `192.0.0.0/24` (IETF protocol assignments), `192.88.99.0/24` (RFC 3068, the deprecated IPv4 6to4 anycast relay), and the IPv4 documentation, benchmarking, multicast and reserved ranges.
- **IPv6 is denied by default.** Apart from the embedded forms in the next point, only global unicast addresses (`2000::/3`) pass, and inside that range `2001::/23` (IETF protocol assignments, including Teredo) and the documentation blocks `2001:db8::/32` and `3fff::/20` are blocked too. Loopback (`::1`), link-local (`fe80::/10`), unique-local (`fc00::/7`), deprecated site-local (`fec0::/10`), multicast (`ff00::/8`) and the other reserved space outside `2000::/3` are all refused.
- **An IPv6 address that embeds an IPv4 address is judged by the IPv4 address**, in these four forms: IPv4-mapped (`::ffff:0:0/96`), the deprecated IPv4-compatible (`::/96`), the NAT64 well-known prefix (`64:ff9b::/96`) and 6to4 (`2002::/16`, RFC 3056). A wrapped private address (e.g. `64:ff9b::7f00:1` → `127.0.0.1`, or `2002:a00:1::` → `10.0.0.1`) is blocked, while a wrapped public address (e.g. `2002:808:808::` → `8.8.8.8`) passes through. The NAT64 local-use prefix (`64:ff9b:1::/48`) is blocked outright, since RFC 8215 permits it to carry private addresses and it is intended only for an operator's own limited/local NAT64 domain.
- **DNS rebinding mitigation (pinned `lookup`).** Every hop resolves the destination hostname **once** via `dns.lookup`, validates that **every** resolved address is public (if any is private the whole host is rejected), then passes axios a per-request `httpAgent`/`httpsAgent` whose `lookup` function is pinned to those validated addresses. The TCP socket is therefore guaranteed to connect only to an IP the framework validated, rather than whatever the kernel resolver returns microseconds later. This closes the classic DNS-rebinding TOCTOU window where an attacker-controlled authoritative server answers the validation lookup with a public IP and the subsequent connect-time lookup with `127.0.0.1` / `169.254.169.254`. Each redirect hop re-resolves and re-pins so chained rebinding attempts are also defeated. The agents leave Node's default Happy-Eyeballs (`autoSelectFamily`) enabled so the connect can fail over across the validated addresses (e.g. try IPv4 when a resolved-but-unreachable IPv6 is returned first) instead of hanging until timeout — the pinned `lookup` remains the sole SSRF boundary, so this failover can only ever reach an address that was already validated public.
- **No ambient egress proxy.** The outbound `axios.get` call sets `proxy: false` unconditionally, so a process-environment proxy (`HTTP_PROXY` / `HTTPS_PROXY` / lowercase variants) is never honored. Without this, an operator's ambient proxy setting could silently reopen the exact window the allowlist, public-IP validation, and DNS pinning above exist to close — an IP-literal proxy would connect the socket to a target that was never checked, and a hostname-literal proxy re-resolves at connect time through the proxy's own resolver, bypassing the pinned address entirely. Operators who need an egress proxy for this middleware's outbound fetches must front it at the network layer (e.g. a transparent proxy at the OS/container level) rather than via axios' env-var detection.

### Decompression-Bomb Protection

- Sharp is constructed with `{ failOn: "warning", limitInputPixels: maxInputPixels, sequentialRead: true, unlimited: false }`, so malformed or oversized inputs fail fast.
- Before the full decode, the pipeline performs a `metadata()` peek and rejects any image whose `width * height` exceeds `maxInputPixels` (default 256MP). This blocks small encoded payloads that would decompress to billions of pixels and OOM the worker.

### SVG Input Rejection

- SVG inputs are rejected by default. The middleware uses a magic-byte sniffer that detects `<svg`, `<?xml ... <svg`, `<!DOCTYPE ... <svg` (including a UTF-8 BOM, UTF-16 BOM, or comment prefix ahead of any of these), then bails to the fallback image before reaching libvips/librsvg.
- **DOCTYPE-prefixed SVG and entity-bomb DTDs.** A buffer carrying a `<!DOCTYPE svg …>` declaration — a common, spec-legal way to start an SVG document — is recognized even when a hostile internal DTD subset (a `<!DOCTYPE svg [ <!ENTITY … > … ]>` billion-laughs bomb) pads the document far enough that the literal `<svg` root tag falls outside the sniffer's 4 KiB inspection window: a prolog that names `svg` as the DOCTYPE's own root element is treated as conclusive on its own, independent of where the `<svg` tag itself lands. This holds whether the `<!DOCTYPE svg …>` opens the buffer directly OR sits behind an `<?xml …?>` declaration or `<!-- … -->` comment (the most common real-world SVG opening, `<?xml version="1.0"?>` then `<!DOCTYPE svg …>`), in both the latin1/UTF-8 and UTF-16 branches — so an XML declaration or comment in front does not hide a bomb DTD, as long as `<!DOCTYPE svg` itself lies inside that window. The DOCTYPE-root check runs only on a buffer that already begins with a recognized XML prolog (`<svg`/`<?xml`/`<!--`/`<!doctype`), so it never inspects arbitrary raster bytes.
- This guards against XML bombs, billion-laughs attacks, and nested `<use>` exploits historically parsed during SVG decoding. A second, independent check on Sharp's own `metadata().format === "svg"` result remains as defense-in-depth for any input the magic-byte sniffer doesn't catch, such as an SVG behind a comment longer than the window. There, libvips has already opened the file.
- Set `allowSvgInput: true` to opt in — only do so when the source pipeline is fully trusted. An external image whose `Content-Type` is `image/svg+xml` is refused even then, because the MIME check does not allow that type.

### API Prefix and ReDoS Safety

Internal URLs (those matching `websiteURL`) are stripped of an API path prefix before being resolved against `baseDir`. Two options control this:

- **`apiPrefix` (recommended).** A literal string prefix. The middleware does a plain `pathname.startsWith(apiPrefix)` check followed by `pathname.slice(apiPrefix.length)`. No regex evaluation, so it cannot be made vulnerable.

  ```ts
  const serveImage = registerServe({
    baseDir: "/public/images",
    websiteURL: "example.com",
    apiPrefix: "/api/v1/", // strips "/api/v1/photo.jpg" → "photo.jpg"
  });
  ```

- **`apiRegex` (legacy / advanced).** A regex applied via `String.prototype.replace`. Only use this when you need wildcards or alternations. **`apiRegex` accepts an arbitrary user-supplied `RegExp` and runs it against client-controlled `url.pathname` values, so a vulnerable pattern (`/^(a+)+\/$/`, nested quantifiers, ambiguous alternation) opens the deployment to catastrophic-backtracking denial-of-service (ReDoS).** The default `/^\/api\/v1\//` is anchored and literal and is not vulnerable; audit any custom pattern with a tool like [safe-regex](https://www.npmjs.com/package/safe-regex) before shipping.

  ```ts
  const serveImage = registerServe({
    baseDir: "/public/images",
    websiteURL: "example.com",
    apiRegex: /^\/api\/v[12]\//, // safe: anchored, no nested quantifiers
  });
  ```

**Precedence.** When both options are supplied, `apiPrefix` wins — the regex is not evaluated at all, so a misconfigured `apiRegex` cannot reach the request path. Unset `apiPrefix` to opt back into regex behavior.

**Percent-encoding.** The prefix is removed first. The rest of the URL's path is then decoded once, validated, and read like any local path: `https://example.com/api/v1/my%20photo.jpg` is the file `my photo.jpg`. A URL without the prefix keeps its whole path. Write a literal `%` in a file name as `%25`: the file `a%20b.jpg` is `https://example.com/api/v1/a%2520b.jpg`. If the path cannot be decoded, as with `100%.jpg`, it is looked up still encoded. A `src` that is a plain path, not a URL, is not decoded this way.

These are values of `src`. When you build the request yourself, pass the value through `encodeURIComponent`, because the query string is decoded once as well. `pixel-serve-client` already encodes it.

### Private Folder Access

Use `getUserFolder` to implement your own authentication/authorization logic:

```typescript
const serveImage = registerServe({
  baseDir: "/public/images",
  // Optional but recommended: when set, the framework verifies the path
  // returned by `getUserFolder` resolves inside this directory and falls
  // back to `baseDir` if it escapes (e.g., a malicious `userId` that joins
  // to `../etc` or a symlink that points outside the tree).
  getUserFolderRootDir: "/private/users",
  getUserFolder: async (req, userId) => {
    const user = await verifyToken(req.headers.authorization);
    if (!user || user.id !== userId) {
      return ""; // Empty/falsy result keeps `baseDir`
    }
    return `/private/users/${userId}`;
  },
});
```

> **Without `getUserFolderRootDir`, the framework cannot enforce containment.**
> You are responsible for sanitizing `userId` inside your own callback (forbid
> `..`, slashes, backslashes, and control characters). Setting
> `getUserFolderRootDir` adds a defense-in-depth realpath check that runs
> after your callback returns so a buggy implementation cannot expand the
> filesystem surface area beyond an opt-in root.

The callback can only refuse an image when the browser asks for it. By default the browser asks before each use, even if it has a copy: see [Caching Private Images](#caching-private-images).

`getUserFolder` guards the files in the folders it returns, and nothing else. Keep those folders outside `baseDir`: a file inside `baseDir` is served to anyone who leaves `folder=private` out. A `src` on an allowed remote host is fetched for anyone, with `folder=private` too, whatever the callback returns.

### Response Header Hardening

Every response carrying a body sets `X-Content-Type-Options: nosniff`, preventing a browser from MIME-sniffing the bytes away from the declared `Content-Type`. See [Content-Disposition, `Vary`, and `nosniff` Headers](#content-disposition-vary-and-nosniff-headers) below for the full detail, and [Fallback Response Caching](#fallback-response-caching) for how a placeholder response's `Cache-Control` and `ETag` are kept from being cached as if it were the real image.

## Caching

### Deterministic ETag (pre-Sharp short-circuit)

When `etag: true` (the default), the middleware builds a SHA-256 ETag from a deterministic key combining a version number, `src`, `width`, `height`, `format`, `quality`, `type`, `folder`, the post-`idHandler` `userId`, and a source identifier. The key is computed **before** any Sharp work, so an `If-None-Match` request that hits a known ETag returns `304 Not Modified` immediately — no decode, no resize, no re-encode. The header is compared as [RFC 9110 §13.1.2](https://www.rfc-editor.org/rfc/rfc9110#section-13.1.2) defines: a weak tag (`W/"…"`, which a proxy or CDN may make of the original) and a list of tags match too, and so does `*`. It is honored for `GET` and `HEAD` only: a request with any other method gets the full response, never a `304`.

The version number is a constant of this package. A release that makes other bytes from the same file and request raises it, so a client that holds the old image gets the new one at its next revalidation and not a `304`. An ETag tells the versions of one URL apart, so do not compare it across URLs: with a `defaultQuality` of 80, `format=png` and `format=png&quality=80` have the same one, although only the first image is lossless.

The source identifier is `file:<mtimeMs>:<size>` for a local file — **including** an `http(s)://` request `src` whose host resolves to the configured `websiteURL`, which is stat'd against its on-disk path the same way a direct local path is, so its ETag changes when the underlying file on disk changes rather than staying pinned to the immutable URL string forever. An external `http(s)://` source (not matching `websiteURL`) has none, because its URL says nothing about the bytes behind it. A local file (direct or internal-URL-resolved) larger than `maxDownloadBytes` yields no deterministic identifier at all — it degrades to the buffer-hash form below, so the ETag always matches the fallback bytes actually served rather than the real, oversized file's stat.

For a [private request](#caching-private-images), the folder the image is read from is part of the key too. One URL can then stand for different files, for example when `getUserFolder` goes by a session, and two files can have the same name, size and modification time. With the folder in the key, the copy of one user is not confirmed to another. If several servers answer for the same URLs, keep the private folders under the same absolute path on all of them, or a copy from one server is sent again by the next instead of being confirmed.

When a deterministic key cannot be derived (for example for an external source, or for a file that is missing or, as described above, too large), or the response turns out to be a soft fallback, the framework computes a SHA-256 over the processed buffer instead. **This buffer-hash form is also what a "soft fallback" always uses** — see below.

**An external image is revalidated against its bytes.** Every revalidation that reaches the middleware fetches the image and encodes it again. If the result is the same, the answer is a `304`; if it changed, a `200` with a new ETag. That `304` saves the client a download but the server no work, so `cacheControl` decides what external images cost, and for a private request `privateCacheControl`: with `private, no-cache`, its usual default, that is a fetch and an encode for every use. If the image cannot be fetched at that moment (the host is down, answers with an error, or has left `allowedNetworkList`), a client that sends the ETag of the image gets the placeholder with the 60-second policy below, even if its copy was still good.

### Fallback Response Caching

A response that serves the bundled placeholder image — because the requested source is missing, invalid, blocked by the network allowlist, rejected by the SSRF guard, oversized, or transiently unreachable — is never cached under the same policy as a genuinely resolved image. This applies to both fallback shapes the middleware can serve:

- A **soft fallback**: the placeholder still flows through Sharp and is re-encoded to the requested output format, on the ordinary `200` happy path.
- A **hard fallback**: the outer pipeline catch serves the bundled asset verbatim after a failure it cannot recover from (e.g., a query that fails validation, a Sharp decode error or an SVG rejection).

Both shapes share the same `Cache-Control`:

- `Cache-Control: public, max-age=60`, or `private, max-age=60` for a [private request](#caching-private-images) — regardless of the operator's configured `cacheControl` and `privateCacheControl` values — instead of the long-lived success policy (`cacheControl` or the `public, max-age=86400, stale-while-revalidate=604800` default), so a transient failure cannot get cached as if it were permanent.

ETag handling differs between the two shapes:

- The **soft fallback** gets a **content-derived** (SHA-256 buffer-hash) `ETag`, never a source-derived one. Even a local file with a stable `file:<mtimeMs>:<size>` identifier has that identifier discarded the moment the response turns out to be a soft fallback, so the ETag always matches the placeholder bytes actually sent, not the source that failed to produce them.
- The **hard fallback** sends no `ETag` at all — the outer-catch path serves the bundled asset verbatim without running the buffer-hash step, so the framework itself has nothing to key an ETag on for that response. For the same reason it is never turned into a `304`: when one is sent, it is a `200` even for `If-None-Match: *`. (A local file is answered with a `304` for `*` before it is read, so for a file that Sharp cannot decode, such a request does not get as far as the placeholder.)

This matters most for external sources: a client that cached a placeholder during an outage is **not** permanently stuck on it. Every request that reaches the middleware tries the source again, and the ETag of the placeholder is the hash of its own bytes. So once the 60-second cache window expires, a since-recovered source is served fresh — a `200` with the real image, not a `304` that keeps replaying the placeholder.

### Caching Private Images

A request is private when it asks for `folder=private` and `getUserFolder` is configured. The answer depends on who asks, so by default no shared cache, such as a CDN or a proxy, may store it:

| Response to a private request     | `Cache-Control`                                                                       |
| --------------------------------- | ------------------------------------------------------------------------------------- |
| An image, or the `304` for it     | `privateCacheControl` if set. Else `cacheControl`, if it has a bare `private` directive, or `no-store` without `must-understand`. Else `private, no-cache` |
| A placeholder, or the `304` for it | `private, max-age=60`                                                                |

This is also so when `getUserFolder` throws, times out, returns `""` or a folder outside `getUserFolderRootDir`, and the public file of that name is sent instead. Without `getUserFolder`, `folder=private` is an ordinary public request.

With `no-cache` the browser may keep the image, but it asks before each use. `getUserFolder` then decides again, so once it refuses a user, for example after a logout, that user no longer gets the file. As long as it allows the user and the file has not changed, the answer is a `304` without any image work. An external image, which `getUserFolder` does not guard, is fetched and encoded again each time. With `etag: false`, every image is sent in full each time.

Set `privateCacheControl` if you want something else:

- `private, max-age=300` saves requests. For five minutes the browser shows the image without asking, even after a logout.
- `no-store` keeps no copy at all, so every view encodes the image again.
- **A value without `private` or `no-store` gives up the protection**, and so does `no-store` beside `must-understand` when `private` is missing. With `public, max-age=3600`, a shared cache may store the image and send it to another user. With `max-age=3600` alone it may too, unless the request has an `Authorization` header.

### `304 Not Modified` Validators

Per [RFC 9110 §15.4.5](https://www.rfc-editor.org/rfc/rfc9110#section-15.4.5), a server that generates a `304` MUST send the `ETag`, `Cache-Control` and `Vary` that its `200` counterpart would have had. Both `304` short-circuits — the pre-Sharp deterministic-ETag match and the post-Sharp buffer-hash-ETag match — echo `ETag`, `Cache-Control`, and `Vary: Accept-Encoding`:

- The pre-Sharp `304` is for local files only. It answers the deterministic ETag of a file (a soft fallback always clears it, so no client can ever hold one for a placeholder) or `*`, which matches without the file being read. Its `Cache-Control` is always that of an image: `cacheControl` or its default, and for a private request the [policy of private images](#caching-private-images).
- The post-Sharp `304`, the only one for an external source, uses the same fallback-aware `Cache-Control` the matching `200` would have used, so a repeat request for a still-missing source correctly keeps reporting the short `max-age=60` window instead of the policy of an image.

These two are the only `304` responses. With `etag: false` there is none, and Express does not add an ETag or a `304` of its own either.

### Content-Disposition, `Vary`, and `nosniff` Headers

On the happy path and the soft fallback, responses include an RFC 6266 / RFC 5987 `Content-Disposition` header with **both** a quoted ASCII `filename=` parameter and a percent-encoded `filename*=UTF-8''<encoded>` parameter, so unicode filenames (Arabic, CJK, etc.) round-trip cleanly through clients and proxies. Query strings and fragments are stripped before the filename is derived, and the path of an `http(s)://` source is percent-decoded once (left as it is if it cannot be decoded), so `…/my%20photo.png` is offered as `my photo.<format>`. An empty basename (also `/` or `\`) becomes `image` in both parameters; one composed solely of quote/backslash/control characters or non-ASCII bytes becomes `image` in `filename=` only, while `filename*=` keeps it. A URL without a path is named after its host, whose last label is taken for an extension: `https://cdn.example.com/` gives `cdn.example.<format>`. Very long names are truncated, never within a character, so the response header stays bounded. The hard fallback instead sends a fixed `Content-Disposition: inline; filename="fallback.<ext>"` — a single ASCII parameter with no `filename*=` variant — since that path serves the bundled placeholder verbatim rather than deriving a filename from the request.

Every response carrying a body — the happy path, the soft fallback, and the hard fallback — also names `Accept-Encoding` in its `Vary` header for downstream cache correctness, and carries `X-Content-Type-Options: nosniff`, the standard header that stops a browser from MIME-sniffing the body away from the declared `Content-Type`. The bodyless `304` responses don't need `nosniff` since there is no body to sniff. On every response, `Accept-Encoding` is added to the `Vary` header an earlier middleware may have set, so the `Vary: Origin` of `cors` is kept.

## Observability

Two optional best-effort hooks let you wire the middleware into your logging, metrics, and APM stack. Both are called synchronously and may be `async`. A returned promise is not awaited, and a throw or a rejection is swallowed, so a failing logger can neither break the response nor end the process.

### `onError` — failure pings

Fired at every catch site in the request pipeline, and by `registerServe()` when the options are invalid. It does not change how a failure is handled (see [Error Handling](#error-handling)); the hook is purely for logs / metrics / APM:

```typescript
const serveImage = registerServe({
  baseDir: "/public/images",
  onError: (err, ctx) => {
    // ctx: { phase: "sharp" | "fetch" | "fs" | "idHandler"
    //       | "getUserFolder" | "schema" | "validation" | string,
    //        src?: string, userId?: string }
    logger.warn({ err, ...ctx }, "pixel-serve error");
    metrics.increment(`pixel_serve.errors.${ctx.phase}`);
  },
});
```

When the transfer of an external image fails (no connection, the time limit, a download that is cut short or larger than `maxDownloadBytes`), the error is `network request returned no response`, and its `cause` says why. After `requestTimeoutMs`, `err.cause.name` is `"TimeoutError"`. Otherwise `err.cause` is the error of axios, usually with a `code` such as `ECONNREFUSED`. That error also holds the request, URL included, so logging `err` as a whole prints dozens of lines: log `err.cause.message` and `err.cause.code` if that is too much. Other `"fetch"` failures, such as an HTTP error status, a failed DNS lookup or a host that is not allowed, are named in the message and have no `cause`. When a redirect was followed, `ctx.src` of a `"fetch"` failure is the URL that failed, not the requested one; only `exceeded maxRedirects` names the requested one.

`ctx` holds what is known where the failure is reported. A failure to fetch or read the source has no `userId`, and a `"validation"` or `"schema"` failure has neither `src` nor `userId`.

### `onComplete` — success + cache-hit + fallback pings

Fired right after the response has been ended (`res.end`) on the happy path (200 with image bytes), on the 304 cached short-circuit, **and** on the hard-fallback path (a 200 serving the bundled placeholder verbatim after the outer pipeline catch) — every response that resolves to a 200 or a 304 fires this hook exactly once. The `cached` flag distinguishes 200s from 304s, and the `fallback` flag distinguishes a genuinely resolved-and-encoded image from a bundled placeholder, so a single hook can drive latency histograms, cache-hit ratios, and a "how often am I actually serving placeholders" gauge:

```typescript
const serveImage = registerServe({
  baseDir: "/public/images",
  onComplete: (ctx) => {
    // ctx: { src?: string, userId?: string, format: ImageFormat,
    //        outputBytes: number, cached: boolean, durationMs: number,
    //        fallback: boolean }
    metrics.histogram("pixel_serve.latency_ms", ctx.durationMs, {
      format: ctx.format,
      cached: String(ctx.cached),
    });
    metrics.increment(
      ctx.cached ? "pixel_serve.cache_hit" : "pixel_serve.cache_miss"
    );
    if (!ctx.cached) {
      metrics.histogram("pixel_serve.output_bytes", ctx.outputBytes, {
        format: ctx.format,
      });
      if (ctx.fallback) {
        metrics.increment("pixel_serve.fallback_served", {
          src: ctx.src ?? "unknown",
        });
      }
    }
  },
});
```

`durationMs` is captured via `process.hrtime.bigint()` for monotonic precision, so it is safe to feed directly into a latency histogram. It ends with the call of `res.end`, so the time a slow client takes to receive the body is not in it. `outputBytes` is the size of the response body in bytes (`0` for a 304, the encoded or placeholder image size for a 200; for a `HEAD` request, the size a `GET` would have sent). `format` is the output format actually produced by the response — useful for slicing metrics by AVIF / WebP / JPEG. `fallback` is `true` whenever the served bytes are the bundled placeholder rather than a genuinely resolved source — this covers both a "soft" fallback (e.g. a missing file or blocked host, still re-encoded through Sharp on a 200) and a "hard" fallback (any pipeline failure reaching the outer catch — whether before source resolution, like a validation error, or after, like a Sharp encode failure — served verbatim); it is always `false` on a 304, since no bytes are sent that round-trip.

A throw from either hook is swallowed, and so is the rejection of a promise it returns. A promise that the hook starts but does not return is outside the middleware's reach: `await` or return it, or handle its rejection yourself.

## Error Handling

Each failure below is reported to `onError` if configured, and no image response exposes stack traces or system paths. What happens next depends on the failure:

- **Sharp, network fetch, filesystem read, query validation**: the placeholder image is served.
- **`idHandler`**: the request continues with the raw `userId`.
- **`getUserFolder`**: the request continues with the public `baseDir`.
- **Invalid options (`schema`)**: `registerServe()` throws at startup.

The middleware itself never invokes Express's `next(error)` on the happy path. When the outermost catch is the one that ends up serving the response (a "hard" fallback — any uncaught failure reaching it, whether before source resolution, like a validation error, or after, like a Sharp encode error), the response is still a 200 and `onComplete` also fires for it, with `fallback: true`.

There are two exceptions. If the bundled placeholder itself cannot be read, `onError` fires with `phase: "fs"` and the error goes to `next(err)`: your Express error handler decides what the client sees, and Express's default one includes the stack trace unless `NODE_ENV` is `production`. And if the response was already partially flushed (`res.headersSent === true`) at the moment the outer catch fires, the middleware cannot recover into a fresh fallback without tripping `ERR_HTTP_HEADERS_SENT`. In that case it surfaces an `Error("response already flushed")` via `next(err)` and fires `onError` with `phase: "fs"` so the connection is torn down cleanly. The current happy path only flushes via `res.end` at the very end of the pipeline, so this guard is defence-in-depth for future streaming refactors that may write headers earlier.

## Performance

### Per-Request Memory Footprint

The current pipeline materializes intermediate buffers rather than streaming Sharp's output to the response. As a rough rule of thumb the in-flight memory cost of a single request is:

```text
~= source_buffer_size      (≤ maxDownloadBytes; default 5 MB)
 + processed_buffer_size   (decoded → resized → re-encoded output)
```

For most photo workloads the processed buffer is smaller than the source (re-encoding shrinks the payload). A photo requested as lossless PNG in its own size is usually larger than its source, though, and pathological inputs (e.g., a 4 MB AVIF that decodes to a 50 MP raster which then re-encodes to a larger PNG) can push the high-water mark above twice the source size. Sharp decoding itself also requires a libvips work buffer proportional to `width × height × channels` outside the Node.js heap, which is bounded by `maxInputPixels` (default 256 MP). Some images with transparency, such as a 16-bit PNG or a CMYK TIFF, are first converted to a PNG of their full size, which is one more buffer.

Practical guidance:

- **Set `maxDownloadBytes`** tightly for your traffic profile — every running request can hold up to this many bytes for the source alone.
- **Set `maxInputPixels`** to the pixel count of the largest source image you accept. It limits the input and not the output: a larger photo is replaced by the placeholder, however small the requested size. Decompression bombs are blocked, but a generous limit (e.g., 256 MP) still allocates libvips work memory proportional to the decoded raster.
- **Cap concurrency at the reverse proxy or process manager.** Sharp processing is **CPU-intensive** — the per-CPU concurrency is what bounds total memory under load, not Node's default request concurrency.

### CPU and the Cacheability Win

Sharp's decode → rotate → resize → re-encode pipeline is CPU-bound and dominates request latency when the image is not cached. To minimize cost:

- **Use `cacheControl` aggressively.** Setting `Cache-Control: public, max-age=…, stale-while-revalidate=…` lets browsers and intermediate caches serve the image without ever round-tripping back to the middleware. [Private images](#caching-private-images) have a policy of their own.
- **Put a CDN in front.** Cloudflare, CloudFront, Fastly, etc. honor `Cache-Control` and `ETag` headers and can shield the origin from repeated processing entirely. Private images pass through it and are not stored there by default.
- **Lean on the deterministic ETag short-circuit.** When `etag: true` (the default), the middleware computes a SHA-256 ETag from a stable cache key (version number + `src` + `width` + `height` + `format` + `quality` + `type` + `folder` + post-`idHandler` `userId` + source identifier) **before** any Sharp work. An `If-None-Match` request that matches a known ETag returns `304 Not Modified` immediately — **no decode, no resize, no re-encode, no allocation of the processed buffer**. This is the cheapest possible response the middleware can produce and is the primary reason origin CPU stays bounded under repeated traffic for the same image variant. It works for local files only: revalidating an external image costs a fetch and a re-encode (see [Deterministic ETag](#deterministic-etag-pre-sharp-short-circuit)), so a long `max-age` or a CDN matters most there.

> Streaming Sharp's output directly to `res` (instead of materializing the processed buffer) would further reduce the per-request high-water mark, but it is **not** currently supported — emitting an ETag requires either the hash of the processed buffer or a deterministic key. The framework prefers the key, because it preserves cacheability without forcing the full pipeline to run, but only a local file has one; an external image needs the buffer.

## Fallback Images

The package includes built-in fallback images for:

- **Normal images**: Displayed when an image cannot be loaded
- **Avatars**: Displayed when an avatar image cannot be loaded

These are automatically served when:

- The requested image doesn't exist
- The query fails validation, for example `width=5000` or a parameter that is not listed under [Query Parameters](#query-parameters), such as `v=2` (`type=avatar` still selects the avatar placeholder)
- Path validation fails
- Network fetch fails or returns invalid data
- Image processing fails

## Exports

```typescript
// Main middleware factory
import { registerServe } from "pixel-serve-server";

// Types
import type {
  PixelServeOptions,
  UserData,
  ImageFormat,
  ImageType,
  PixelServeOnError,
  PixelServeErrorContext,
  PixelServeErrorPhase,
  PixelServeOnComplete,
  PixelServeCompletionContext,
} from "pixel-serve-server";

// Zod schemas for validation
import { optionsSchema, userDataSchema } from "pixel-serve-server";

// Utility function
import { isValidPath } from "pixel-serve-server";
```

### Helpers

Thirteen additional helper functions are exported for downstream tooling — precomputing ETags for offline cache priming, sharing the SSRF/containment primitives with custom middleware, sniffing SVG inputs before they reach Sharp, and so on. They are part of the supported public API and have JSDoc + test coverage.

**Security helpers (SSRF / containment)**

- `isPrivateIp(address: string): boolean` — Returns `true` for an address that is not public. IPv4: RFC 1918, shared address space `100.64.0.0/10`, loopback, link-local (including the AWS IMDS endpoint), `0.0.0.0/8`, `192.0.0.0/24`, `192.88.99.0/24`, and the documentation, benchmarking, multicast and reserved ranges. IPv6: everything outside global unicast `2000::/3`, plus `2001::/23`, `2001:db8::/32` and `3fff::/20`; an IPv4-mapped, IPv4-compatible, NAT64 `64:ff9b::/96` or 6to4 address is judged by the IPv4 address it embeds instead (see "SSRF Redirect Protection" above). IPv6 addresses are classified from their fully-expanded numeric hextets, so the verdict is identical across every textual spelling of the same bare address (compressed, uncompressed, or with a dotted-quad IPv4 tail) — e.g. `::1` and `0:0:0:0:0:0:0:1` are both rejected. Any input the numeric parser cannot cleanly expand — including an RFC 4007 zone-id (`%scope`) suffix, which `net.isIP` still accepts as valid IPv6 — fails **closed** (returns `true`).
- `isPublicHost(hostname: string): Promise<boolean>` — Resolves a hostname via `dns.lookup` and returns `true` only when every resolved address is public, that is, `isPrivateIp` returns `false` for it. It is only a check: a request you send afterwards resolves the name again and can get another address (DNS rebinding). For outbound requests, use `resolvePinnedAddresses` and `buildPinnedAgents` instead.
- `resolvePinnedAddresses(hostname: string): Promise<Array<{ address: string, family: 4 | 6 }> | null>` — Resolves a hostname once and returns **every** validated `{ address, family }` pair so a subsequent socket connection can be pinned to the exact IPs the validator approved (DNS-rebinding mitigation) while still allowing Happy-Eyeballs to fail over across them. Returns `null` when the host is empty, resolves to no addresses, resolves to (or is) an address that `isPrivateIp` rejects (if it rejects **any** resolved address, the whole host is rejected), or DNS resolution fails.
- `resolvePinnedAddress(hostname: string): Promise<{ address: string, family: 4 | 6 } | null>` — Backward-compatible single-address variant: returns the **first** validated pair (or `null`). Prefer `resolvePinnedAddresses` so failover across all validated addresses is possible.
- `buildPinnedAgents(address: string, family: 4 | 6): { httpAgent, httpsAgent }` (also accepts a pre-validated `Array<{ address, family }>`) — Builds `http.Agent` and `https.Agent` instances whose `lookup` function is pinned to the supplied address(es). The agents deliberately leave Node's default Happy-Eyeballs enabled (no `autoSelectFamily: false`, no single pinned `family`) so the connect can fail over across the pinned addresses; the pinned `lookup` remains the sole SSRF boundary. Pass them to axios (`httpAgent` and `httpsAgent`) together with `maxRedirects: 0` and `proxy: false`, or to `http.request` / `https.request` (`agent`). They pin the lookup of a **name**: Node.js looks nothing up for a URL that contains an IP address, so before each request, the target of a redirect included, pass the hostname to `resolvePinnedAddresses` and stop if it returns `null`. The built-in `fetch` ignores these agents and resolves the name again.
- `isInsideRoot(rootDir: string, candidatePath: string, preResolvedRoot?: string): Promise<boolean>` — Realpath-resolves both inputs and returns `true` only when `candidatePath` is `rootDir` or a descendant of it. A path that does not exist yet is resolved as far as it exists. A symlink whose target does not exist counts as such a path, so check again once the target exists. `preResolvedRoot` saves resolving `rootDir` on every call and must be its real path. Useful for custom containment checks around private-folder logic.
- `resolveRootDir(rootDir: string): Promise<string>` — Realpath-resolves a configured root directory once; returns the canonical absolute path you should compare against in subsequent containment checks. For a root that does not exist yet, it returns `path.resolve(rootDir)`; do not keep that value, because the root may appear later behind a symlink.
- `looksLikeSvg(buffer: Buffer): boolean` — Magic-byte sniffer for SVG inputs (handles `<svg`, `<?xml … <svg`, `<!DOCTYPE … <svg` — including a DOCTYPE naming `svg` as its own root element, which is treated as conclusive even when an oversized entity-bomb DTD pushes the `<svg` tag itself out of the inspection window — each optionally UTF-8 BOM-, UTF-16 BOM-, or comment-prefixed). It is a heuristic on the first 4 KiB: `false` does not prove that libvips/librsvg would not decode the buffer as SVG (a long comment can come first), and other markup that contains `<svg`, such as an HTML page, can give `true`. The middleware therefore checks Sharp's `metadata().format` as well.

**ETag / source-identifier helpers**

- `buildSourceIdentifier(src: string | undefined, baseDir: string, options?: { websiteURL?: string; apiRegex?: RegExp; apiPrefix?: string; maxBytes?: number }): Promise<string | null>` — Builds the deterministic source fingerprint used inside the ETag key: `file:<mtimeMs>:<size>` for a local file (`fs.stat`, gated behind `isValidPath` so an out-of-tree/traversal `src` returns `null`; a leading `/` is ignored, as in the middleware). When `options.websiteURL` is supplied and `src` is an `http(s)://` URL resolving to that host (via `resolveInternalLocalPath`, below, then percent-decoded once), it is treated the same as a local file — stat'd against its on-disk path — so its ETag changes when the file changes rather than staying pinned to the immutable URL string. An external URL returns `url:<src>`, which the middleware does not use: it keys an external image on its processed bytes. Returns `null` (degrading the caller to the buffer-hash ETag) when no stable identifier can be derived, or when `options.maxBytes` is set and the resolved local file's size exceeds it. The `options` argument is optional and additive — existing `(src, baseDir)` call sites are unaffected.
- `buildDeterministicEtag(fields: { src, width, height, format, quality, type, folder, parsedUserId }, sourceIdentifier: string): string` — Computes the SHA-256 ETag the middleware uses for a local file, **before** any Sharp work runs. Same inputs produce the same ETag, so you can pre-warm a CDN or short-circuit an `If-None-Match` request without invoking the full pipeline. Use the helper of the release that serves the images, because a release that changes their bytes changes the ETags too. Pass the values the middleware works with: `format` in lower case, or `jpeg` if the request has none or an unsupported one, `width` and `height` after clamping, and the `quality` of the request or else `defaultQuality`, for PNG and GIF too. One made from a `url:<src>` identifier never matches an ETag of the middleware. For a [private request](#caching-private-images), the middleware adds the folder to the identifier: pass ``${identifier}|${path.resolve(folder)}``, where `folder` is what `getUserFolder` returned, or `baseDir` if that was `""` or outside `getUserFolderRootDir`, or if the call failed. Make the identifier with this `folder` as its `baseDir` too, and add the folder only if the identifier is not `null`.

**Path / API helpers**

- `stripApiPrefix(pathname: string, apiRegex: RegExp, apiPrefix: string | undefined): string` — Strips the configured API prefix from a URL pathname using the same precedence rules as the middleware (`apiPrefix` literal `startsWith` wins over `apiRegex`; when `apiPrefix` is `undefined` the `apiRegex` is applied instead).
- `resolveInternalLocalPath(src: string, websiteURL: string | undefined, apiRegex: RegExp, apiPrefix: string | undefined): string | null` — Determines whether `src` is a URL whose hostname is that of `websiteURL` (bare hostname, `host:port`, or full URL), or that one with `www.` in front, and if so returns its API-prefix-stripped local pathname (via `stripApiPrefix`), still percent-encoded and possibly with a leading `/`; returns `null` for a non-URL `src`, a parse failure, or a genuinely external host. Scheme and port of `src` are not checked. The result is untrusted: decode it once with `decodeURIComponent` (keep it unchanged if that throws), strip every leading `/`, then check it with `isValidPath` and resolve that same value. This helper is the shared primitive behind both `fetchImage`'s internal-host routing and `buildSourceIdentifier`'s ETag correctness above, so the two cannot drift apart.
- `buildFilename(src: string | undefined, format: string): { asciiFilename: string, encodedFilename: string }` — Builds the dual `filename=` / `filename*=UTF-8''…` pair used in `Content-Disposition`. Handles RFC 5987 percent-encoding, the decoding of an `http(s)://` source, truncation that never cuts through a character, and the fallback to `image` for an empty basename, or in `filename=` for one that reduces to nothing after sanitization.

```typescript
import {
  isPrivateIp,
  isPublicHost,
  resolvePinnedAddress,
  resolvePinnedAddresses,
  buildPinnedAgents,
  isInsideRoot,
  resolveRootDir,
  looksLikeSvg,
  buildSourceIdentifier,
  buildDeterministicEtag,
  stripApiPrefix,
  resolveInternalLocalPath,
  buildFilename,
} from "pixel-serve-server";
```

## Module Formats

```typescript
// ESM
import { registerServe } from "pixel-serve-server";

// CommonJS
const { registerServe } = require("pixel-serve-server");
```

## Versioning and Migration

`pixel-serve-server` follows [semantic versioning](https://semver.org). The
current major line is **2.x**; see [`MIGRATION.md`](./MIGRATION.md) for the
1.x → 2.x upgrade guide (SVG output removal, the `userDataSchema.src`
relaxation, new security-hardening defaults, etc.). Patches and minor
releases inside the 2.x line keep the API backward-compatible; changed
defaults and runtime requirements are listed in
[`CHANGELOG.md`](./CHANGELOG.md).

## Requirements

- Node.js >= 20.10
- Express 5.x (included as a dependency)

## Dependencies

- **Sharp**: High-performance image processing
- **Axios**: HTTP client for fetching network images
- **Zod**: Runtime validation for options and query params

## License

MIT

## Contributing

Issues and pull requests are welcome at [GitHub](https://github.com/Hiprax/pixel-serve-server).
See [`CONTRIBUTING.md`](./CONTRIBUTING.md) for the local development workflow,
coverage expectations, and PR guidelines.

## Security

See [`SECURITY.md`](./SECURITY.md) for the disclosure policy, supported
versions, and the in-scope / out-of-scope vulnerability classes. Please **do
not** open public GitHub issues for security reports.
