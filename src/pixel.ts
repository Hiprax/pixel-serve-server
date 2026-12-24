import path from "node:path";
import * as fs from "node:fs/promises";
import { createHash } from "node:crypto";
import sharp, { FormatEnum, ResizeOptions, SharpOptions } from "sharp";
import type { Request, Response, NextFunction } from "express";
import type {
  PixelServeOptions,
  ImageFormat,
  ImageType,
  PixelServeErrorContext,
  PixelServeOnError,
  PixelServeCompletionContext,
  PixelServeOnComplete,
} from "./types";
import {
  allowedFormats,
  API_REGEX,
  FALLBACKIMAGES,
  MAX_TIMER_MS,
  mimeTypes,
} from "./variables";
import {
  decodeOrKeep,
  fetchImage,
  internalUrlToLocalPath,
  isValidPath,
  readLocalImage,
  stripLeadingSlashes,
} from "./functions";
import { runHook } from "./hooks";
import { renderOptions, renderUserData } from "./renders";
import type { ParsedOptions } from "./schema";

/**
 * Best-effort dispatcher for the `onError` hook. `runHook` contains a throwing
 * or rejecting hook, so neither can break the request or end the process.
 */
const reportError = (
  hook: PixelServeOnError | undefined,
  err: unknown,
  context: PixelServeErrorContext,
): void => {
  if (!hook) return;
  runHook(() => hook(err, context));
};

/**
 * Best-effort dispatcher for the `onComplete` hook on the success / 304 /
 * hard-fallback paths, with the same guarantees as `reportError`.
 */
const safeOnComplete = (
  hook: PixelServeOnComplete | undefined,
  context: PixelServeCompletionContext,
): void => {
  if (!hook) return;
  runHook(() => hook(context));
};

/**
 * Computes the elapsed milliseconds between a `process.hrtime.bigint()`
 * checkpoint and now. Uses bigint math so monotonic-clock precision is
 * preserved (we lose precision when we convert back to a `Number`, but the
 * resulting ms float is plenty precise for APM latency reporting).
 */
const elapsedMs = (start: bigint): number => {
  const diff = process.hrtime.bigint() - start;
  // 1 ms = 1_000_000 ns. We do the division in bigint first to avoid
  // overflowing through Number for absurdly long latencies, then attach the
  // sub-millisecond remainder as a float.
  const whole = Number(diff / 1_000_000n);
  const remainder = Number(diff % 1_000_000n) / 1_000_000;
  return whole + remainder;
};

const FILENAME_MAX_LEN = 100;
const ASCII_FALLBACK_DEFAULT = "image";

/**
 * The Cache-Control values that do not come from the options. A soft or
 * hard fallback serves a bundled placeholder, never the requested bytes, so
 * it must never inherit the long-lived, real-image cache policy — otherwise
 * a transient failure gets cached as if it were permanent. The answer to a
 * private request depends on who asks, so even its placeholder must not be
 * stored by a shared cache.
 */
const DEFAULT_CACHE_CONTROL =
  "public, max-age=86400, stale-while-revalidate=604800";
const FALLBACK_CACHE_CONTROL = "public, max-age=60";
const PRIVATE_CACHE_CONTROL = "private, no-cache";
const PRIVATE_FALLBACK_CACHE_CONTROL = "private, max-age=60";

/**
 * The output formats that have no transparency here: JPEG never has it, and
 * Sharp compresses TIFF as JPEG by default.
 */
const FORMATS_WITHOUT_ALPHA: readonly ImageFormat[] = ["jpeg", "jpg", "tiff"];

/**
 * The number of channels, by colour space, of an image whose transparency Sharp
 * handles exactly: 8 bits a channel, with colour and one alpha channel. With a
 * further channel, such as a saved selection, `resize` takes that one for alpha
 * and `flatten` throws. In some of the colour spaces that are missing here, such
 * as Lab, white or what is blended with it comes out as another colour. A TIFF
 * with 32 bits a channel can be in these two spaces as well. Sharp handles it
 * too if its values are on a scale from 0 to 255, and misreads others, converted
 * or not.
 */
const CHANNELS_WITH_ALPHA: Readonly<Record<string, number>> = {
  srgb: 4,
  "b-w": 2,
};

/**
 * Derives an ASCII-safe filename and an RFC 5987 / RFC 6266
 * `filename*=UTF-8''<percent-encoded>` parameter for use in
 * `Content-Disposition`.
 *
 *  - Strips query strings and URL fragments before extracting basename.
 *  - Percent-decodes an `http(s)` URL once, so the name is that of the file and
 *    not its spelling in the URL.
 *  - Strips the existing extension and replaces it with the encoded output
 *    format extension supplied by the caller.
 *  - Maps every non-printable-ASCII / forbidden-header byte to `_` for the
 *    fallback `filename=` parameter (RFC 5987 prohibits raw non-ASCII bytes).
 *  - Percent-encodes the original (UTF-8) basename for the `filename*=`
 *    parameter so unicode names round-trip cleanly.
 *  - Caps both parameters to a sane length so absurd filenames cannot bloat
 *    the response header. The cap leaves room for the extension, which is never
 *    truncated, and never cuts through a character.
 */
export const buildFilename = (
  rawSrc: string | undefined,
  outputFormat: string,
): { asciiFilename: string; encodedFilename: string } => {
  const ext = outputFormat;
  // strip query + fragment, then take basename (URL or path-shaped)
  const stripped = (rawSrc ?? "").split("#")[0]!.split("?")[0]!;
  // Decoded before the basename is taken, so an encoded `/` cannot become part
  // of the name.
  const decoded =
    stripped.startsWith("http://") || stripped.startsWith("https://")
      ? decodeOrKeep(stripped)
      : stripped;
  const baseWithExt = path.basename(decoded);
  const baseNoExt =
    baseWithExt && baseWithExt !== "/" && baseWithExt !== "\\"
      ? path.basename(baseWithExt, path.extname(baseWithExt))
      : "";

  // ASCII fallback: replace any byte outside the safe printable ASCII range,
  // plus quote / backslash / control / DEL, with `_`. Collapse runs of `_`
  // into one, then strip a single leading/trailing `_` via direct string
  // ops — the regex form `/^_+|_+$/g` is flagged by CodeQL `js/polynomial-redos`
  // even though the prior collapse guarantees a single underscore in a row.
  let asciiBase = baseNoExt
    .replace(/[^\x20-\x7E]/g, "_")
    // eslint-disable-next-line no-control-regex
    .replace(/["\\\x00-\x1F\x7F]/g, "_")
    .replace(/_+/g, "_");
  if (asciiBase.startsWith("_")) asciiBase = asciiBase.slice(1);
  if (asciiBase.endsWith("_")) asciiBase = asciiBase.slice(0, -1);

  const safeAsciiBase =
    asciiBase.length > 0 ? asciiBase : ASCII_FALLBACK_DEFAULT;
  // Cap base length so the FULL filename stays under the limit including the
  // extension. +1 accounts for the dot.
  const maxBase = Math.max(1, FILENAME_MAX_LEN - ext.length - 1);
  const truncatedAscii = safeAsciiBase.slice(0, maxBase);
  const asciiFilename = `${truncatedAscii}.${ext}`;

  // RFC 5987 encoded value: percent-encode the UTF-8 bytes. We use
  // encodeURIComponent and then re-encode the few characters it leaves alone
  // that are still illegal inside a quoted parameter value per RFC 5987
  // (`'*` are reserved in attr-char; `()<>@,;:\"/[]?={}` are tspecials).
  // The same length cap applies to the encoded form. Characters are added whole
  // (`for…of` yields code points, not UTF-16 halves), so the cap cannot cut
  // through a `%XX` triplet or a multi-byte UTF-8 sequence.
  const utfBase = baseNoExt.length > 0 ? baseNoExt : ASCII_FALLBACK_DEFAULT;
  let encodedBase = "";
  for (const character of utfBase) {
    const encoded = encodeURIComponent(character).replace(
      /['()*]/g,
      (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
    );
    if (encodedBase.length + encoded.length > maxBase) break;
    encodedBase += encoded;
  }
  const encodedFilename = `${encodedBase}.${ext}`;

  return { asciiFilename, encodedFilename };
};

/**
 * Computes the `Cache-Control` of a genuine private image.
 *
 *  - `privateCacheControl` wins and is used as it is.
 *  - `cacheControl` is used as it is when it already keeps shared caches from
 *    storing the image: it has a bare `private`, or `no-store`. `private="x"`
 *    does not count, because it covers the header `x` only, and neither does
 *    `no-store` beside `must-understand`, which tells a cache to ignore it.
 *  - Otherwise the browser may keep the image but has to ask before each use, so
 *    `getUserFolder` decides again, for example after a logout. The lifetime in
 *    `cacheControl` was chosen for public images and would skip that check.
 */
export const resolvePrivateCacheControl = (
  privateCacheControl: string | undefined,
  cacheControl: string | undefined,
): string => {
  if (privateCacheControl !== undefined) return privateCacheControl;
  if (cacheControl === undefined) return PRIVATE_CACHE_CONTROL;
  // A quoted string can contain commas and directive names. One that is never
  // closed runs to the end, so nothing after it is taken for a directive.
  const directives = cacheControl
    .replace(/"(?:[^"\\]|\\.)*"?/gs, '""')
    .split(",");
  // Only spaces and tabs may surround a directive; `trim` strips more.
  const has = (name: string): boolean =>
    directives.some((directive) =>
      new RegExp(`^[ \\t]*${name}[ \\t]*$`, "i").test(directive),
    );
  return has("private") || (has("no-store") && !has("must-understand"))
    ? cacheControl
    : PRIVATE_CACHE_CONTROL;
};

/**
 * Returns a stable source identifier for the deterministic ETag.
 *
 *  - Local files contribute `mtimeMs:size`, so any edit to the underlying
 *    file invalidates the cache key. A leading `/` is ignored, as in
 *    `readLocalImage`. The local-file branch is gated behind
 *    `isValidPath` so a traversal / out-of-tree `src` is rejected BEFORE
 *    `fs.stat` ever runs — without this gate, a traversal `src` that happens
 *    to reference an existing file outside `baseDir` would still `fs.stat`
 *    successfully, turning the ETag into an oracle for that file's
 *    mtime/size and decoupling it from the fallback bytes `readLocalImage`
 *    actually serves for the same rejected path.
 *  - An `http(s)` src whose host matches the configured `options.websiteURL`
 *    (the "internal host" case) is resolved to its on-disk path via
 *    `internalUrlToLocalPath` — the same helper `fetchImage` uses to
 *    decide whether to read locally instead of over the network — and falls
 *    through to the SAME local-file branch below, so its ETag tracks the
 *    underlying file's `mtime:size` rather than the immutable URL string,
 *    which stays the same when the file behind it is overwritten.
 *  - Any other `http(s)` URL contributes the URL string (`url:<src>`), the
 *    strongest identifier available without paying for the body. It stays the
 *    same when the image behind the URL changes, so the middleware does not
 *    use it and hashes the processed bytes of an external image instead.
 *  - A local file (direct path OR resolved from an internal-host URL) whose
 *    size exceeds the optional `options.maxBytes` returns `null` instead of
 *    a `file:` identifier: `readLocalImage` refuses to serve a file that
 *    large and returns the bundled fallback buffer instead, so keying the
 *    ETag on the oversized file's stat would decouple the ETag from the
 *    bytes actually served. Mirrors the size guard in `readLocalImage`.
 *  - Anything else (missing file, out-of-tree/traversal path, fallback
 *    paths) returns `null` so the caller falls back to the post-Sharp
 *    buffer hash — which always matches the bytes actually sent.
 */
export const buildSourceIdentifier = async (
  src: string | undefined,
  baseDir: string,
  options?: {
    websiteURL?: string;
    apiRegex?: RegExp;
    apiPrefix?: string;
    maxBytes?: number;
  },
): Promise<string | null> => {
  if (!src) return null;

  const statLocalFile = async (localPath: string): Promise<string | null> => {
    const relativePath = stripLeadingSlashes(localPath);
    if (!(await isValidPath(baseDir, relativePath))) return null;
    try {
      const resolved = path.resolve(baseDir, relativePath);
      const stats = await fs.stat(resolved);
      if (options?.maxBytes !== undefined && stats.size > options.maxBytes) {
        return null;
      }
      return `file:${stats.mtimeMs}:${stats.size}`;
    } catch {
      return null;
    }
  };

  if (src.startsWith("http://") || src.startsWith("https://")) {
    const internalLocalPath = internalUrlToLocalPath(
      src,
      options?.websiteURL,
      options?.apiRegex ?? API_REGEX,
      options?.apiPrefix,
    );
    if (internalLocalPath !== null) {
      return statLocalFile(internalLocalPath);
    }
    return `url:${src}`;
  }

  return statLocalFile(src);
};

/**
 * Part of the key of every deterministic ETag. The source identifier changes with
 * the file, this number with what is made of it: raise it whenever the same file
 * and request give other bytes than before, after an upgrade of Sharp too.
 * Otherwise a client that has the old image keeps getting a `304` for it.
 */
const ETAG_KEY_VERSION = 2;

/**
 * Builds the deterministic SHA-256 ETag from the resolved user data + source
 * identifier. The result is wrapped in double-quotes per RFC 7232.
 *
 * SHA-256 is used over SHA-1 because the input contains user-controlled fields
 * (post-`idHandler` userId, src). SHA-1's collision weakness flagged by CodeQL
 * `js/weak-cryptographic-algorithm` does not affect ETag correctness in
 * practice, but a modern hash keeps static analysis green and removes any
 * theoretical concern about a third party forging a matching ETag.
 *
 * For a private request, the middleware passes the identifier of
 * `buildSourceIdentifier` followed by `|` and the resolved folder of the file.
 */
export const buildDeterministicEtag = (
  fields: {
    src: string | undefined;
    width: number | undefined;
    height: number | undefined;
    format: string;
    quality: number;
    type: ImageType;
    folder: "public" | "private";
    parsedUserId: string | undefined;
  },
  sourceIdentifier: string,
): string => {
  const key = JSON.stringify({
    v: ETAG_KEY_VERSION,
    src: fields.src ?? "",
    w: fields.width ?? "",
    h: fields.height ?? "",
    f: fields.format,
    q: fields.quality,
    t: fields.type,
    fo: fields.folder,
    u: fields.parsedUserId ?? "",
    sid: sourceIdentifier,
  });
  return `"${createHash("sha256").update(key).digest("hex")}"`;
};

/**
 * Tells whether the `If-None-Match` header of a GET or HEAD request matches
 * `etag` (RFC 9110 §13.1.2). `*` matches anything. Otherwise one tag of the list
 * has to be the same, ignoring a `W/` prefix: the comparison is weak, and a
 * proxy may have weakened the tag. Splitting on commas is safe, because `etag`
 * has none and no tag can contain the quotes that are part of it.
 *
 * With any other method the header is ignored, as Express does, because a match
 * is answered with a 304 and only GET and HEAD allow one.
 */
const etagMatches = (req: Request, etag: string): boolean => {
  if (req.method !== "GET" && req.method !== "HEAD") return false;
  const header = req.headers["if-none-match"];
  if (header === undefined) return false;
  if (header === "*") return true;
  return header
    .split(",")
    .some((tag) => tag.trim().replace(/^W\//, "") === etag);
};

/**
 * Sends a body with `res.end`. `res.send` would add an ETag where this
 * middleware sends none, and answer 304 by a check of its own.
 *
 * A HEAD response states the length but writes nothing: Node.js would drop the
 * body, or throw if the server was created with `rejectNonStandardBodyWrites`.
 */
const sendBody = (req: Request, res: Response, body: Buffer): void => {
  res.setHeader("Content-Length", body.length);
  if (req.method === "HEAD") {
    res.end();
  } else {
    res.end(body);
  }
};

/**
 * @typedef {Object} Options
 * @property {string} baseDir - The base directory for public image files.
 * @property {function(string): string} idHandler - A function to handle user IDs.
 * @property {function(Request, string): Promise<string>} getUserFolder - Asynchronous function to retrieve user-specific folders.
 * @property {string} websiteURL - The base URL of the website for internal link resolution.
 * @property {RegExp} apiRegex - Regex to parse API endpoints from URLs.
 * @property {string[]} allowedNetworkList - List of allowed network domains for external image fetching.
 */

/**
 * Races a promise against a timeout and clears the timer on settle so it
 * cannot pin the event loop after the race resolves.
 */
const raceWithTimeout = async <T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> => {
  const ms = Math.min(timeoutMs, MAX_TIMER_MS);
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${label} timed out after ${ms}ms`)),
          ms,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
};

/**
 * Resolves `target` with `fs.realpath`, even when it does not exist: the deepest
 * ancestor that can be resolved is, and the rest is appended as it is written.
 * Returns the lexical path when nothing can be resolved.
 */
const realpathOfExistingPart = async (target: string): Promise<string> => {
  const lexical = path.resolve(target);
  let existing = lexical;
  for (;;) {
    try {
      const real = await fs.realpath(existing);
      return path.join(real, path.relative(existing, lexical));
    } catch {
      const parent = path.dirname(existing);
      if (parent === existing) return lexical;
      existing = parent;
    }
  }
};

/**
 * Verifies that `candidate` is contained within `rootDir`. Used to enforce
 * `getUserFolderRootDir` containment so a buggy or malicious `getUserFolder`
 * implementation cannot expand the framework's filesystem surface area
 * beyond an opt-in root.
 *
 * Both the **root** and the **candidate** are normalized via `fs.realpath`
 * before the containment check. This catches symlink escapes (a path that
 * lexically lives inside the root but leads out of it through a symlink).
 * Nothing later would: `isValidPath` checks that a file is inside the
 * candidate, not that the candidate is inside the root.
 *
 * Neither has to exist yet, as with a lazy per-user directory or a root that
 * is still to be created. The part that exists is resolved and the rest is
 * appended, so the two are always compared in the same form. A dangling symlink
 * counts as a name that does not exist yet; once its target exists, the target
 * is what is checked.
 *
 * The optional `preResolvedRoot` parameter lets the middleware pass the real
 * path of the root once it is known and skip the per-request `fs.realpath`
 * syscall on the root side. When supplied, the function treats it as the
 * already-resolved value, so it has to be a real path.
 *
 * Returns `true` when the candidate is inside the root (or equal to it).
 * Returns `false` for empty inputs and any escape detected lexically or
 * via realpath.
 */
export const isInsideRoot = async (
  rootDir: string,
  candidate: string,
  preResolvedRoot?: string,
): Promise<boolean> => {
  if (!rootDir || !candidate) return false;
  const realRoot = preResolvedRoot ?? (await realpathOfExistingPart(rootDir));
  const realCandidate = await realpathOfExistingPart(candidate);
  if (realRoot === realCandidate) return true;
  const relative = path.relative(realRoot, realCandidate);
  if (relative === "" || relative === ".") return true;
  return !relative.startsWith("..") && !path.isAbsolute(relative);
};

/**
 * Resolves a containment root to its canonical realpath. Returns the
 * lexically-resolved path when the directory does not exist yet or
 * `fs.realpath` fails.
 *
 * Do not keep that lexical path as the root: if the directory appears later
 * behind a symlink, every folder inside it would look like an escape. The two
 * results cannot be told apart, so the middleware does not call this function.
 *
 * Exported so consumers can resolve their own roots.
 */
export const resolveRootDir = async (rootDir: string): Promise<string> => {
  try {
    return await fs.realpath(path.resolve(rootDir));
  } catch {
    return path.resolve(rootDir);
  }
};

/**
 * Matches a `<!DOCTYPE …>` declaration that names `svg` as the document's
 * root element (e.g. `<!DOCTYPE svg PUBLIC …>` or `<!DOCTYPE svg [ … ]>`).
 * ANCHORED to the start of the string it is tested against: callers first
 * strip any leading `<?xml …?>` declaration and `<!-- … -->` comment prolog
 * (via `skipXmlProlog`), so this matches a genuine top-level DOCTYPE token
 * and NOT the literal characters `<!doctype svg` appearing inside a comment's
 * prose (which would wrongly flag a non-SVG document that merely mentions the
 * phrase). The trailing `(?:[\s[>]|$)` boundary keeps it from false-matching
 * a longer root name (`<!DOCTYPE svgish>`).
 *
 * A DOCTYPE naming `svg` as its root is an unambiguous SVG signal on its own,
 * independent of where — or whether — the literal `<svg` root tag falls
 * inside the scanned window: an oversized internal-subset DTD (a
 * billion-laughs entity-bomb) can pad the `<svg` tag past the 4 KiB window,
 * so the DOCTYPE's own root name is the only reliable in-window signal.
 */
const DOCTYPE_SVG_ROOT = /^<!doctype\s+svg(?:[\s[>]|$)/;

/**
 * Skips a leading XML prolog — an optional `<?xml …?>` declaration and any
 * number of `<!-- … -->` comments, in any order, plus surrounding ASCII
 * whitespace — and returns the remainder of `s` starting at the first real
 * markup token. Uses `indexOf` only (no regex backtracking), so it stays
 * linear-time and ReDoS-free on hostile input.
 *
 * If a construct is not closed within `s` (e.g. an oversized comment padded
 * past the 4 KiB scan window so its `-->` never appears in the head),
 * skipping stops and the still-open remainder is returned as-is; that
 * remainder then fails the `<!doctype svg` check and the buffer is left to
 * Sharp's own `meta.format === "svg"` guard (the documented defense-in-depth
 * layer — see the "metadata-based Sharp guards" tests).
 */
const skipXmlProlog = (s: string): string => {
  let i = 0;
  const skipWs = (): void => {
    while (
      i < s.length &&
      (s[i] === " " || s[i] === "\t" || s[i] === "\n" || s[i] === "\r")
    ) {
      i++;
    }
  };
  for (;;) {
    skipWs();
    if (s.startsWith("<?xml", i)) {
      const end = s.indexOf("?>", i);
      if (end === -1) return s.slice(i);
      i = end + 2;
      continue;
    }
    if (s.startsWith("<!--", i)) {
      const end = s.indexOf("-->", i);
      if (end === -1) return s.slice(i);
      i = end + 3;
      continue;
    }
    return s.slice(i);
  }
};

/**
 * Classifies an already-`trimStart()`ed, lowercased head string as SVG or
 * not. Shared by the latin1/UTF-8 and UTF-16 BOM decode paths so the two
 * cannot drift. Only ever runs its scans on a head that begins with a
 * recognized XML prolog, so it never inspects arbitrary raster bytes.
 *
 *  - A leading `<svg` root tag is conclusive.
 *  - Behind a recognized prolog (`<?xml`/`<!--`/`<!doctype`): an in-window
 *    `<svg[\s>]` root tag is conclusive (the intentionally-conservative
 *    scan), AND — after skipping the leading `<?xml …?>`/comment prolog — a
 *    genuine top-level `<!DOCTYPE svg …>` declaration is conclusive even when
 *    an oversized entity-bomb DTD pushes the `<svg` root past the window.
 *    Anchoring the DOCTYPE check to the post-prolog position (rather than an
 *    unanchored substring search) avoids false-positiving a non-SVG document
 *    whose comment prose merely mentions the characters `<!doctype svg`.
 *  - Anything else is not SVG.
 */
const headLooksLikeSvg = (head: string): boolean => {
  if (head.startsWith("<svg")) return true;
  if (
    head.startsWith("<?xml") ||
    head.startsWith("<!--") ||
    head.startsWith("<!doctype")
  ) {
    if (/<svg[\s>]/.test(head)) return true;
    return DOCTYPE_SVG_ROOT.test(skipXmlProlog(head));
  }
  return false;
};

/**
 * Detects whether a buffer is an SVG by inspecting its leading bytes for
 * common SVG / XML markers. Tolerates UTF-8 BOM, UTF-16 BE/LE BOMs, leading
 * ASCII whitespace (incl. whitespace BEFORE a BOM), `<?xml` prologs, and
 * `<!--` comments preceding the `<svg` root element. Reads up to 4 KiB. An SVG
 * whose prolog is longer, such as one behind a long comment, can be missed, so
 * the pipeline checks Sharp's `metadata().format` as well. A `<!DOCTYPE …>`
 * prolog is recognized the same way — and when the prolog names `svg` as the
 * DOCTYPE's root element (`<!doctype svg`), that alone is treated as conclusive,
 * even if an oversized internal subset (a billion-laughs entity-bomb DTD) pushes
 * the `<svg` root past the 4 KiB window. This DOCTYPE-root signal fires whether
 * the buffer opens directly with `<!doctype` OR the DOCTYPE sits behind an
 * `<?xml …?>` declaration or an XML comment (see `DOCTYPE_SVG_ROOT`), so the
 * entity-bomb defense is not limited to the bare-`<!doctype`-first shape.
 *
 * The detector is intentionally conservative — any buffer that looks even
 * vaguely SVG-shaped is rejected when `allowSvgInput` is false. This guards
 * against billion-laughs / nested-use SVG bombs that libvips/librsvg parses.
 */
export const looksLikeSvg = (buf: Buffer): boolean => {
  if (!buf || buf.length === 0) return false;
  let start = 0;
  // Skip leading ASCII whitespace (tab, LF, CR, space) before checking BOMs.
  // An attacker who prefixes a single 0x20 byte before the BOM previously
  // bypassed the detector.
  while (
    start < buf.length &&
    (buf[start] === 0x09 ||
      buf[start] === 0x0a ||
      buf[start] === 0x0d ||
      buf[start] === 0x20)
  ) {
    start++;
  }

  // UTF-16 BE / LE BOMs — re-decode the head as UTF-16 then run the heuristic.
  // UTF-16 SVGs are exotic but cheap to defend against.
  if (
    buf.length >= start + 2 &&
    ((buf[start] === 0xfe && buf[start + 1] === 0xff) ||
      (buf[start] === 0xff && buf[start + 1] === 0xfe))
  ) {
    const isLe = buf[start] === 0xff;
    const sliceEnd = Math.min(buf.length, start + 2 + 4096);
    // Node's `toString("utf16le")` decodes LE bytes verbatim. For BE we swap
    // bytes pair-wise into a temp buffer so the same decoder produces the
    // intended characters.
    let head16: string;
    if (isLe) {
      head16 = buf.subarray(start + 2, sliceEnd).toString("utf16le");
    } else {
      const beSrc = buf.subarray(start + 2, sliceEnd);
      const swapped = Buffer.alloc(beSrc.length - (beSrc.length % 2));
      for (let i = 0; i + 1 < beSrc.length; i += 2) {
        swapped[i] = beSrc[i + 1]!;
        swapped[i + 1] = beSrc[i]!;
      }
      head16 = swapped.toString("utf16le");
    }
    const trimmed = head16.trimStart().toLowerCase();
    // Shared classifier — identical logic to the latin1/UTF-8 path below, so
    // the two decode paths cannot drift. Gated on a recognized XML prolog,
    // so a UTF-16 BOM-prefixed plain-text buffer that merely contains `<svg`
    // (or the phrase `<!doctype svg`) without a real prolog/DOCTYPE is not
    // over-blocked.
    return headLooksLikeSvg(trimmed);
  }

  // UTF-8 BOM.
  if (
    buf.length >= start + 3 &&
    buf[start] === 0xef &&
    buf[start + 1] === 0xbb &&
    buf[start + 2] === 0xbf
  ) {
    start += 3;
  }

  // Read up to 4 KiB (was 1 KiB) as latin1 to avoid utf8 decode cost; SVG is
  // ASCII so latin1 round-trips every meaningful byte. The wider window
  // covers longer XML prologs, with comments or a DOCTYPE before `<svg`.
  const head = buf
    .subarray(start, Math.min(buf.length, start + 4096))
    .toString("latin1")
    .trimStart()
    .toLowerCase();
  return headLooksLikeSvg(head);
};

/**
 * @function serveImage
 * @description Processes and serves an image based on user data and options.
 * @param {Request} req - The Express request object.
 * @param {Response} res - The Express response object.
 * @param {NextFunction} next - The Express next function.
 * @param {ParsedOptions} parsedOptions - Already-validated options produced
 *   once by `registerServe`. The Zod schema parse is paid at factory time
 *   so the request hot path is purely arithmetic.
 * @param {string} privateCacheControl - `Cache-Control` of a private image,
 *   computed once by `registerServe`.
 * @param {string | undefined} cachedRealRoot - Real path of
 *   `options.getUserFolderRootDir`, so the containment check does not pay a
 *   fresh `fs.realpath` syscall on the root side. `undefined` when the root
 *   could not be resolved; the check then resolves it itself.
 * @returns {Promise<void>}
 */
const serveImage = async (
  req: Request,
  res: Response,
  next: NextFunction,
  parsedOptions: ParsedOptions,
  privateCacheControl: string,
  cachedRealRoot?: string,
): Promise<void> => {
  // Monotonic timestamp captured at the top of every request so the onComplete
  // hook can report end-to-end pipeline latency regardless of which branch
  // (200 happy path, 304 cached short-circuit, or fallback path) was taken.
  const startedAt = process.hrtime.bigint();
  let requestedType: ImageType = "normal";
  let isPrivate = false;
  // Every image and every 304 takes its Cache-Control from here, so the four
  // places that send one cannot drift apart.
  const cacheControlFor = (isFallback: boolean): string => {
    if (isFallback) {
      return isPrivate
        ? PRIVATE_FALLBACK_CACHE_CONTROL
        : FALLBACK_CACHE_CONTROL;
    }
    return isPrivate
      ? privateCacheControl
      : (parsedOptions.cacheControl ?? DEFAULT_CACHE_CONTROL);
  };
  // The schema parse already ran once at factory time, so `onError` and
  // `onComplete` are already the validated function references. Aliased into
  // locals so the outer catch (and the same-named helpers below) can read
  // them without re-deriving the values on every request.
  const onError: PixelServeOnError | undefined = parsedOptions.onError;
  const onComplete: PixelServeOnComplete | undefined = parsedOptions.onComplete;
  let observedSrc: string | undefined;
  let observedUserId: string | undefined;
  try {
    let userData: ReturnType<typeof renderUserData>;
    try {
      // Reading `req.query` runs the application's query parser, which can
      // throw, so it belongs inside this `try`.
      const query = req.query;
      // Taken from the raw query, so a request that fails validation still
      // gets the placeholder of the type it asked for.
      requestedType = query.type === "avatar" ? "avatar" : "normal";
      // Stays true when `getUserFolder` fails or refuses and the public file or
      // a placeholder is served: another user may get something else. Without
      // `getUserFolder`, the folder is ignored and everyone gets the same file.
      isPrivate =
        query.folder === "private" && parsedOptions.getUserFolder !== undefined;
      // `query` is typed by Express as `ParsedQs` (recursive string /
      // string[] / nested object). Pass through as `unknown` and let the
      // Zod schema reject any shape that isn't a flat record of primitive
      // strings/numbers — the schema preprocesses `src` to reject arrays
      // (e.g., `?src[]=a&src[]=b`) with a clear error.
      userData = renderUserData(query, {
        minWidth: parsedOptions.minWidth,
        maxWidth: parsedOptions.maxWidth,
        minHeight: parsedOptions.minHeight,
        maxHeight: parsedOptions.maxHeight,
        defaultQuality: parsedOptions.defaultQuality,
      });
    } catch (err) {
      reportError(onError, err, { phase: "validation" });
      throw err;
    }

    observedSrc = userData.src;
    observedUserId = userData.userId;
    // userData.type is narrowed to `ImageType` by the schema enum default.
    requestedType = userData.type ?? "normal";

    let baseDir = parsedOptions.baseDir;
    let parsedUserId: string | undefined;

    if (userData.userId) {
      parsedUserId = userData.userId;
      if (parsedOptions.idHandler) {
        const rawUserId = userData.userId;
        const idTimeoutMs =
          parsedOptions.idHandlerTimeoutMs ?? parsedOptions.requestTimeoutMs;
        try {
          const handlerResult = Promise.resolve().then(() =>
            parsedOptions.idHandler!(rawUserId),
          );
          const candidate = await raceWithTimeout(
            handlerResult,
            idTimeoutMs,
            "idHandler",
          );
          parsedUserId = typeof candidate === "string" ? candidate : rawUserId;
          if (typeof candidate !== "string") {
            reportError(
              onError,
              new Error(
                `idHandler returned a non-string value (${typeof candidate})`,
              ),
              {
                phase: "idHandler",
                src: observedSrc,
                userId: rawUserId,
              },
            );
          }
        } catch (err) {
          // idHandler threw, rejected, or timed out — fall back to raw userId.
          parsedUserId = rawUserId;
          reportError(onError, err, {
            phase: "idHandler",
            src: observedSrc,
            userId: rawUserId,
          });
        }
        observedUserId = parsedUserId;
      }
    }

    if (userData.folder === "private" && parsedOptions.getUserFolder) {
      try {
        // Wrap the invocation in `Promise.resolve().then(...)` so a
        // synchronous throw from `getUserFolder` is captured as a rejection
        // and routed through the timeout race + onError hook.
        const folderPromise = Promise.resolve().then(() =>
          parsedOptions.getUserFolder!(req, parsedUserId),
        );
        const dir = await raceWithTimeout(
          folderPromise,
          parsedOptions.requestTimeoutMs,
          "getUserFolder",
        );
        if (dir) {
          // When the user opts into `getUserFolderRootDir`, the framework
          // validates that the returned path resolves to a descendant of the
          // configured root via realpath + path.relative. If the path
          // escapes (e.g., the user-supplied callback joined a malicious
          // `../etc` userId, or a symlink redirects outside the tree), the
          // resolver is treated as a failure: `onError` is invoked with
          // `phase: "getUserFolder"` and the request falls back to the
          // public `baseDir` configured on `PixelServeOptions`.
          if (parsedOptions.getUserFolderRootDir) {
            const inside = await isInsideRoot(
              parsedOptions.getUserFolderRootDir,
              dir,
              cachedRealRoot,
            );
            if (!inside) {
              reportError(
                onError,
                new Error(
                  `getUserFolder returned path "${dir}" outside getUserFolderRootDir "${parsedOptions.getUserFolderRootDir}"`,
                ),
                {
                  phase: "getUserFolder",
                  src: observedSrc,
                  userId: observedUserId,
                },
              );
            } else {
              baseDir = dir;
            }
          } else {
            baseDir = dir;
          }
        }
      } catch (err) {
        // getUserFolder timed out or failed — use default baseDir
        reportError(onError, err, {
          phase: "getUserFolder",
          src: observedSrc,
          userId: observedUserId,
        });
      }
    }

    // `userData.format` is narrowed to `ImageFormat` by the schema — invalid
    // formats coerce to `undefined`, the renderer fills in `"jpeg"`. The
    // `allowedFormats.includes` check is defensive in case `allowedFormats`
    // drifts away from the schema in the future.
    const outputFormat: ImageFormat = allowedFormats.includes(userData.format)
      ? userData.format
      : "jpeg";

    // ------------------------------------------------------------------
    // Deterministic ETag: built BEFORE any Sharp work so `If-None-Match`
    // can short-circuit decode + resize + re-encode entirely. The key
    // combines a version, what is asked for (src, width, height, format,
    // quality, type, folder, parsedUserId) and a source identifier
    // (mtime+size, and the folder for a private request), which only a local
    // file has. Without one there is no deterministic key, and the ETag is
    // the hash of the processed buffer instead.
    // Whether a PNG request sent `quality` changes its bytes, but not the key.
    // It is part of the URL, and an ETag only tells the versions of one URL
    // apart.
    // ------------------------------------------------------------------
    // `buildSourceIdentifier` swallows its own filesystem errors and returns
    // `null` when no stable key can be derived (missing file, etc.), so this
    // call cannot throw and does not need its own try/catch. The options
    // mirror what `resolveBuffer` below passes to `fetchImage`/
    // `readLocalImage`, so a `file:` identifier always describes the file that
    // is read there.
    let sourceIdentifier = await buildSourceIdentifier(userData.src, baseDir, {
      websiteURL: parsedOptions.websiteURL,
      apiRegex: parsedOptions.apiRegex,
      apiPrefix: parsedOptions.apiPrefix,
      maxBytes: parsedOptions.maxDownloadBytes,
    });
    // A URL says nothing about the bytes behind it. An ETag made from it would
    // answer 304 forever, even after the image changed or its host left the
    // allowlist.
    if (sourceIdentifier?.startsWith("url:")) sourceIdentifier = null;
    // `getUserFolder` can answer one URL from different folders, by a session for
    // example. Two files with the same name, size and time must not share an
    // ETag then, or one user's copy would be confirmed to the next.
    if (sourceIdentifier && isPrivate) {
      sourceIdentifier += `|${path.resolve(baseDir)}`;
    }

    let etag: string | undefined;
    if (parsedOptions.etag && sourceIdentifier) {
      etag = buildDeterministicEtag(
        {
          src: userData.src,
          width: userData.width,
          height: userData.height,
          format: outputFormat,
          quality: userData.quality,
          type: userData.type,
          folder: userData.folder,
          parsedUserId,
        },
        sourceIdentifier,
      );
      if (etagMatches(req, etag)) {
        // Short-circuit BEFORE Sharp is touched at all. RFC 9110 §15.4.5: a
        // 304 MUST carry the ETag, Cache-Control and Vary its 200 counterpart
        // would have had. A soft fallback always clears `etag`, so a client can
        // never hold a deterministic ETag for a placeholder, and `*` is
        // answered without reading the file. Cache-Control here is therefore
        // always that of an image.
        res.vary("Accept-Encoding");
        res.setHeader("Cache-Control", cacheControlFor(false));
        res.setHeader("ETag", etag);
        res.status(304).end();
        safeOnComplete(onComplete, {
          src: observedSrc,
          userId: observedUserId,
          format: outputFormat,
          outputBytes: 0,
          cached: true,
          durationMs: elapsedMs(startedAt),
          // No bytes are sent on a 304 — there is nothing to characterize as
          // fallback-or-not for this response.
          fallback: false,
        });
        return;
      }
    }

    // Set by `markSoftFallback` (threaded into `resolveBuffer` below) when
    // the resolved buffer turned out to be a bundled placeholder rather than
    // genuinely-resolved bytes (missing/invalid local file, blocked host,
    // SSRF-reject, oversized file, transport failure, etc.) — a "soft"
    // fallback that still flows through Sharp and gets re-encoded like any
    // other image. Declared fresh on every `serveImage` invocation (never
    // module- or factory-scoped) so concurrent requests cannot leak the mark
    // between each other.
    let servedSoftFallback = false;
    const markSoftFallback = (): void => {
      servedSoftFallback = true;
    };

    const resolveBuffer = async (): Promise<Buffer> => {
      if (!userData.src) {
        // userData.type is always present (schema defaults to "normal").
        markSoftFallback();
        return FALLBACKIMAGES[userData.type]();
      }
      if (
        userData.src.startsWith("http://") ||
        userData.src.startsWith("https://")
      ) {
        return fetchImage(
          userData.src,
          baseDir,
          parsedOptions.websiteURL,
          userData.type,
          parsedOptions.apiRegex,
          parsedOptions.allowedNetworkList,
          {
            timeoutMs: parsedOptions.requestTimeoutMs,
            maxBytes: parsedOptions.maxDownloadBytes,
            maxRedirects: parsedOptions.maxRedirects,
            onError,
            apiPrefix: parsedOptions.apiPrefix,
            onFallback: markSoftFallback,
          },
        );
      }
      return readLocalImage(
        userData.src,
        baseDir,
        userData.type,
        parsedOptions.maxDownloadBytes,
        onError,
        markSoftFallback,
      );
    };

    const imageBuffer = await resolveBuffer();

    // A soft fallback served a bundled placeholder, not the requested bytes.
    // Do not let it inherit the real-image cache profile: discard any
    // source-derived deterministic ETag so the response is keyed on the
    // actual placeholder bytes instead — the buffer-hash block below then
    // runs unconditionally. Without this, a local file that could be stat'ed
    // but not read would ship an ETag that names the *file*, not the
    // placeholder that was actually sent, and a client would stay 304-locked
    // onto the placeholder once the file can be read again.
    if (servedSoftFallback) {
      etag = undefined;
    }

    if (!parsedOptions.allowSvgInput && looksLikeSvg(imageBuffer)) {
      const err = new Error("svg input rejected");
      reportError(onError, err, {
        phase: "sharp",
        src: observedSrc,
        userId: observedUserId,
      });
      throw err;
    }

    let processedImage: Buffer;
    const sharpOptions: SharpOptions = {
      failOn: "warning",
      limitInputPixels: parsedOptions.maxInputPixels,
      sequentialRead: true,
      unlimited: false,
    };
    try {
      let image = sharp(imageBuffer, sharpOptions);

      // Peek metadata first to avoid the expensive decode for hostile inputs.
      const meta = await image.metadata();
      if (meta.width && meta.height) {
        if (meta.width * meta.height > parsedOptions.maxInputPixels) {
          throw new Error("input exceeds maxInputPixels");
        }
      }
      if (!parsedOptions.allowSvgInput && meta.format === "svg") {
        throw new Error("svg input rejected");
      }

      // Re-instantiate Sharp because metadata() consumed the stream state.
      image = sharp(imageBuffer, sharpOptions).rotate();

      // As a PNG, any image has the colour and alpha channels that Sharp expects.
      if (meta.hasAlpha && CHANNELS_WITH_ALPHA[meta.space] !== meta.channels) {
        image = sharp(await image.png().toBuffer(), sharpOptions);
      }

      if (userData.width || userData.height) {
        const resizeOptions: ResizeOptions = {
          width: userData.width ?? undefined,
          height: userData.height ?? undefined,
          fit: sharp.fit.cover,
          withoutEnlargement: true,
        };
        image = image.resize(resizeOptions);
      }

      // Transparent parts would turn black. An image without any is unchanged.
      if (FORMATS_WITHOUT_ALPHA.includes(outputFormat)) {
        image = image.flatten({ background: "#ffffff" });
      }

      // For PNG, any `quality` makes Sharp reduce the image to a palette of at
      // most 256 colours, so the default one is not passed on.
      const lossless = outputFormat === "png" && !userData.qualityRequested;
      processedImage = await image
        .toFormat(
          outputFormat as keyof FormatEnum,
          lossless ? {} : { quality: userData.quality },
        )
        .toBuffer();
    } catch (err) {
      reportError(onError, err, {
        phase: "sharp",
        src: observedSrc,
        userId: observedUserId,
      });
      throw err;
    }

    // Fallback ETag: if no deterministic source identifier was available, OR
    // the deterministic ETag was just discarded above because this response
    // is a soft fallback, hash the processed buffer instead. This is how an
    // external image is revalidated, since only its bytes can tell whether it
    // changed, and it keys every soft-fallback response on the placeholder
    // bytes actually sent.
    if (parsedOptions.etag && !etag) {
      etag = `"${createHash("sha256").update(processedImage).digest("hex")}"`;
      if (etagMatches(req, etag)) {
        // RFC 9110 §15.4.5: echo the same validators the 200 would have
        // sent. Unlike the pre-Sharp 304 above, `servedSoftFallback` is
        // already known here, so Cache-Control must track it too — otherwise
        // a recurring placeholder (e.g. a still-missing local file) would get
        // re-validated under the long-lived real-image policy instead of the
        // short fallback one it was originally served with.
        res.vary("Accept-Encoding");
        res.setHeader("Cache-Control", cacheControlFor(servedSoftFallback));
        res.setHeader("ETag", etag);
        res.status(304).end();
        safeOnComplete(onComplete, {
          src: observedSrc,
          userId: observedUserId,
          format: outputFormat,
          outputBytes: 0,
          cached: true,
          durationMs: elapsedMs(startedAt),
          // No bytes are sent on a 304 — there is nothing to characterize as
          // fallback-or-not for this response, even if the resolved buffer
          // (hashed above) happened to be a soft-fallback placeholder.
          fallback: false,
        });
        return;
      }
    }

    const { asciiFilename, encodedFilename } = buildFilename(
      userData.src,
      outputFormat,
    );

    res.type(mimeTypes[outputFormat]);
    res.setHeader(
      "Content-Disposition",
      `inline; filename="${asciiFilename}"; filename*=UTF-8''${encodedFilename}`,
    );
    res.vary("Accept-Encoding");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", cacheControlFor(servedSoftFallback));
    if (etag) {
      res.setHeader("ETag", etag);
    }
    sendBody(req, res, processedImage);
    safeOnComplete(onComplete, {
      src: observedSrc,
      userId: observedUserId,
      format: outputFormat,
      outputBytes: processedImage.length,
      cached: false,
      durationMs: elapsedMs(startedAt),
      fallback: servedSoftFallback,
    });
  } catch {
    // If the success path already started flushing the response (e.g., a
    // future streaming refactor calls `res.write` before `res.end`), we
    // cannot recover into a fresh fallback without tripping
    // ERR_HTTP_HEADERS_SENT. Surface to the Express error handler instead so
    // the connection is torn down cleanly. Today the happy path only flushes
    // via `res.end` at the very end, so this guard is defence-in-depth.
    if (res.headersSent) {
      const flushedError = new Error("response already flushed");
      reportError(onError, flushedError, {
        phase: "fs",
        src: observedSrc,
        userId: observedUserId,
      });
      next(flushedError);
      return;
    }
    try {
      const fallbackType = requestedType === "avatar" ? "avatar" : "normal";
      const fallback = await FALLBACKIMAGES[fallbackType]();
      // The bundled fallback assets are pre-encoded and sent here VERBATIM
      // (this error path deliberately skips Sharp re-encoding), so the
      // response Content-Type and filename extension must match the asset
      // actually served: the avatar fallback (`noavatar.png`) is a PNG while
      // the normal fallback (`noimage.jpg`) is a JPEG. Hardcoding JPEG here
      // mislabels the PNG avatar bytes as `image/jpeg`.
      const fallbackFormat = fallbackType === "avatar" ? "png" : "jpeg";
      res.type(mimeTypes[fallbackFormat]);
      res.setHeader(
        "Content-Disposition",
        `inline; filename="fallback.${fallbackFormat}"`,
      );
      res.vary("Accept-Encoding");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Cache-Control", cacheControlFor(true));
      sendBody(req, res, fallback);
      // The hard-fallback path now fires onComplete too (fallback:true) so
      // every response that resolves to a 200 fires the hook exactly once —
      // previously this catch branch left onComplete silent entirely,
      // leaving a consumer unable to distinguish "no completion signal
      // arrived" from "the pipeline is quietly serving 200s full of
      // placeholder bytes."
      safeOnComplete(onComplete, {
        src: observedSrc,
        userId: observedUserId,
        format: fallbackFormat,
        outputBytes: fallback.length,
        cached: false,
        durationMs: elapsedMs(startedAt),
        fallback: true,
      });
    } catch (fallbackError) {
      reportError(onError, fallbackError, {
        phase: "fs",
        src: observedSrc,
        userId: observedUserId,
      });
      next(fallbackError);
    }
  }
};

/**
 * @function registerServe
 * @description A function to register the serveImage function as middleware for Express.
 * @param {PixelServeOptions} options - The options object for image processing.
 * @returns {function(Request, Response, NextFunction): Promise<void>} The middleware function.
 *
 * The factory eagerly validates `options` via `optionsSchema.parse` exactly
 * **once** at registration time so the request hot path does not
 * re-run the Zod schema, refine() callbacks, regex matches, or the
 * `allowedNetworkList` trim/lowercase transform on every request. Operator
 * misconfiguration is surfaced synchronously: the eagerly-captured
 * `options.onError` hook (if any) receives `{ phase: "schema" }` and the
 * factory re-throws so the failure is loud at startup rather than silent
 * fallback noise per-request.
 *
 * The first request resolves `options.getUserFolderRootDir` via `fs.realpath`
 * and the result is cached. Every subsequent request reuses it inside
 * `isInsideRoot`, so the per-request containment check does not resolve the
 * root side again. Only a success is cached: while the root cannot be resolved, for
 * example because it does not exist yet, every request tries again, and
 * `isInsideRoot` resolves as much of its path as exists, so the check still
 * works for lazily-created trees.
 */
const registerServe = (
  options: PixelServeOptions,
): ((req: Request, res: Response, next: NextFunction) => Promise<void>) => {
  // Validate options exactly once at factory time. On failure, fire the
  // eagerly-captured onError hook with `phase: "schema"` so operators that
  // wired up observability still see the misconfiguration, then re-throw so
  // the deployment fails loudly at startup rather than serving fallback
  // images forever.
  let parsedOptions: ParsedOptions;
  try {
    parsedOptions = renderOptions(options);
  } catch (err) {
    reportError(options.onError, err, { phase: "schema" });
    throw err;
  }

  const privateCacheControl = resolvePrivateCacheControl(
    parsedOptions.privateCacheControl,
    parsedOptions.cacheControl,
  );

  // Cached real path of the configured containment root. Populated lazily on
  // the first request that needs it so the factory itself stays synchronous
  // (no awaits at module-load time). A failure is not cached: the root may
  // appear later, behind a symlink, and a path pinned before that would make
  // every folder inside it look like an escape.
  let cachedRealRoot: string | undefined;
  let pendingResolution: Promise<string | undefined> | undefined;

  // Runs outside the `try` of `serveImage`, so it must never reject.
  const ensureCachedRealRoot = async (
    rootDir: string,
  ): Promise<string | undefined> => {
    if (cachedRealRoot !== undefined) return cachedRealRoot;
    // Coalesce concurrent first-request resolutions so a burst of N requests
    // resolves the root once here rather than N times.
    if (!pendingResolution) {
      pendingResolution = Promise.resolve()
        .then(() => fs.realpath(path.resolve(rootDir)))
        .then(
          (resolved) => {
            cachedRealRoot = resolved;
            return resolved;
          },
          () => {
            pendingResolution = undefined;
            return undefined;
          },
        );
    }
    return pendingResolution;
  };

  return async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    let rootForRequest: string | undefined;
    if (parsedOptions.getUserFolderRootDir) {
      rootForRequest = await ensureCachedRealRoot(
        parsedOptions.getUserFolderRootDir,
      );
    }
    return serveImage(
      req,
      res,
      next,
      parsedOptions,
      privateCacheControl,
      rootForRequest,
    );
  };
};

export default registerServe;
