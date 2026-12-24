import path from "node:path";
import * as fs from "node:fs/promises";
import * as dns from "node:dns/promises";
import * as http from "node:http";
import * as https from "node:https";
import { isIP, type LookupFunction } from "node:net";
import axios, { AxiosError, AxiosResponse } from "axios";
import { runHook } from "./hooks";
import { FALLBACKIMAGES, MAX_TIMER_MS, mimeTypes } from "./variables";
import type { ImageType, PixelServeOnError } from "./types";

/**
 * Fires the user-supplied `onError` hook with the context known in this
 * module. `runHook` contains a throwing or rejecting hook, as it does for
 * `reportError` in `pixel.ts`.
 */
const safeOnError = (
  hook: PixelServeOnError | undefined,
  err: unknown,
  phase: string,
  src?: string,
): void => {
  if (!hook) return;
  runHook(() => hook(err, { phase, src }));
};

/**
 * @typedef {("avatar" | "normal")} ImageType
 * @description Defines the type of image being processed.
 */

/**
 * Maximum length accepted for `specifiedPath`. Both Windows (260 by default,
 * 32767 with `\\?\` LFN prefix) and POSIX (`PATH_MAX` is typically 4096) cap
 * absolute path lengths, but the input here is a relative segment joined to
 * `basePath`, so we cap defensively below the POSIX limit to avoid pathological
 * inputs forcing megabyte string allocations through `path.resolve`.
 */
const MAX_SPECIFIED_PATH_LEN = 4096;

/**
 * Checks if a specified path is valid within a base path.
 *
 * Performs shape validation first (no null bytes, no control characters
 * including `DEL`/`\x7F`, no backslashes on any platform, no absolute paths,
 * length cap), then resolves both `basePath` and the joined path via
 * `fs.realpath`, then asserts containment via `path.relative` plus a
 * prefix check.
 *
 * Cross-platform notes:
 *
 *   - Backslashes are rejected on **all** platforms (not just Windows). On
 *     POSIX, literal `\\` is a valid filename byte; on Windows it is a
 *     directory separator. Allowing the divergence silently is a security
 *     smell, so this guard rejects backslash universally to keep behavior
 *     consistent.
 *   - UNC paths (`\\server\share\...`) are caught by both the backslash
 *     check and `path.isAbsolute` on Windows.
 *   - `\x7F` (DEL) is part of the control-character regex so request paths
 *     containing it are rejected (the `Content-Disposition` sanitizer in
 *     `pixel.ts` also strips `\x7F`; keeping the two consistent here matters).
 *
 * TOCTOU caveat: this function calls `fs.realpath` to validate containment,
 * but `readLocalImage` resolves the path again and reads the file afterwards.
 * Between those two calls the filesystem could change: whoever can write to the
 * folder could swap in a symlink, and an image outside the folder would then be
 * served. This is accepted risk for the default deployment model: let nobody
 * who is not trusted create symlinks in the folder.
 *
 * @param {string} basePath - The base directory to resolve paths.
 * @param {string} specifiedPath - The path to check.
 * @returns {Promise<boolean>} True if the path is valid, false otherwise.
 */
export const isValidPath = async (
  basePath: string,
  specifiedPath: string,
): Promise<boolean> => {
  try {
    if (!basePath || !specifiedPath) return false;
    if (typeof specifiedPath !== "string") return false;
    if (specifiedPath.length > MAX_SPECIFIED_PATH_LEN) return false;
    if (specifiedPath.includes("\0")) return false;
    // Reject backslash on ALL platforms. On POSIX this is technically a
    // legal filename byte, but on Windows it is a path separator that can
    // be used for traversal. Rejecting unconditionally keeps cross-platform
    // behavior identical and removes a silent divergence.
    if (specifiedPath.includes("\\")) return false;
    if (path.isAbsolute(specifiedPath)) return false;
    // Reject every control character (`\x00`–`\x1F`) and `\x7F` (DEL).
    // eslint-disable-next-line no-control-regex
    if (!/^[^\x00-\x1F\x7F]+$/.test(specifiedPath)) return false;

    const resolvedBase = path.resolve(basePath);
    const resolvedPath = path.resolve(resolvedBase, specifiedPath);

    const [realBase, realPath] = await Promise.all([
      fs.realpath(resolvedBase),
      fs.realpath(resolvedPath),
    ]);

    const baseStats = await fs.stat(realBase);
    if (!baseStats.isDirectory()) return false;

    // The resolved path must be a regular file (or symlink to one), not a
    // directory. Image serving never returns directory listings, and
    // rejecting directories prevents callers from accidentally short-
    // circuiting fallback logic when an attacker references the root.
    const pathStats = await fs.stat(realPath);
    if (!pathStats.isFile()) return false;

    const normalizedBase = realBase + path.sep;
    const normalizedPath = realPath + path.sep;

    const isInside =
      normalizedPath.startsWith(normalizedBase) || realPath === realBase;

    const relative = path.relative(realBase, realPath);
    return !relative.startsWith("..") && !path.isAbsolute(relative) && isInside;
  } catch {
    return false;
  }
};

/**
 * A fully-expanded IPv6 address: its 8 constituent 16-bit hextets, in order.
 */
type Hextets = [number, number, number, number, number, number, number, number];

/**
 * Expands any syntactically valid IPv6 literal (already confirmed via
 * `isIP(ip) === 6`) into its 8 constituent hextets. Handles `::` zero-run
 * compression at any position and the optional trailing IPv4 dotted-quad
 * tail (RFC 4291 §2.2 item 3, e.g. `"64:ff9b::192.0.2.1"`).
 *
 * Used so every IPv6 check below is a numeric comparison rather than a string
 * match such as `startsWith("64:ff9b::")`, which would miss a fully
 * expanded or partially compressed equivalent representing the exact same
 * address — a real bypass vector for an attacker-supplied IP literal that
 * never goes through DNS. Returns `null` if the string does not decompose into
 * exactly 8 clean hextets, as with a zone id (`fe80::1%eth0`), which `isIP`
 * accepts.
 */
const expandIPv6Hextets = (ip: string): Hextets | null => {
  let body = ip;
  const lastColon = body.lastIndexOf(":");
  const tail = lastColon >= 0 ? body.slice(lastColon + 1) : body;
  if (isIP(tail) === 4) {
    const octets = tail.split(".").map(Number);
    const hi = ((octets[0]! << 8) | octets[1]!).toString(16);
    const lo = ((octets[2]! << 8) | octets[3]!).toString(16);
    body = body.slice(0, lastColon + 1) + hi + ":" + lo;
  }

  const halves = body.split("::");
  if (halves.length > 2) return null;

  // Parse a colon-separated run of hextets, failing closed (returning null) on
  // any group that is not a clean 1-4 digit hex value. Without this validation
  // `parseInt` would silently truncate a malformed group — e.g. an RFC 4007
  // zone-id suffix leaves the tail "127.0.0.1%eth0", which `parseInt(_, 16)`
  // collapses to `0x127` — producing a plausible-but-wrong tuple that shifts
  // the classifier's markers out of position and could report a private
  // address as public. `net.isIP` accepts a zone-id'd literal as valid IPv6,
  // so this parser must reject anything that is not a bare address explicitly.
  const parseGroup = (s: string): number[] | null => {
    if (s === "") return [];
    const out: number[] = [];
    for (const h of s.split(":")) {
      if (!/^[0-9a-f]{1,4}$/i.test(h)) return null;
      out.push(parseInt(h, 16));
    }
    return out;
  };

  let hextets: number[];
  if (halves.length === 1) {
    const only = parseGroup(halves[0]!);
    if (only === null) return null;
    hextets = only;
  } else {
    const left = parseGroup(halves[0]!);
    const right = parseGroup(halves[1]!);
    if (left === null || right === null) return null;
    const missing = 8 - left.length - right.length;
    if (missing < 0) return null;
    hextets = [...left, ...Array<number>(missing).fill(0), ...right];
  }

  return hextets.length === 8 ? (hextets as Hextets) : null;
};

/**
 * Determines if an IP address (v4 or v6) is private, loopback, link-local,
 * unique-local, multicast, broadcast, or otherwise unsafe to issue requests to.
 *
 * An IPv6 address passes only when it is global unicast (`2000::/3`) and not in
 * `2001::/23`, `2001:db8::/32` or `3fff::/20` (IETF protocols, documentation).
 * Four forms are judged by the IPv4 address they embed instead:
 * IPv4-compatible, IPv4-mapped, NAT64 `64:ff9b::/96` and 6to4.
 *
 * @param {string} ip - The IP address to check.
 * @returns {boolean} True if the IP is considered private/internal.
 */
export const isPrivateIp = (ip: string): boolean => {
  const family = isIP(ip);
  if (family === 0) return true; // not a valid IP — treat as unsafe

  if (family === 4) {
    const parts = ip.split(".").map((p) => Number(p));
    if (parts.length !== 4 || parts.some((p) => Number.isNaN(p))) return true;
    const [a, b] = parts;
    // 0.0.0.0/8
    if (a === 0) return true;
    // 10.0.0.0/8
    if (a === 10) return true;
    // 100.64.0.0/10 RFC 6598 shared address space (CGNAT, cloud-internal)
    if (a === 100 && b >= 64 && b <= 127) return true;
    // 127.0.0.0/8 (loopback)
    if (a === 127) return true;
    // 169.254.0.0/16 (link-local, AWS IMDS)
    if (a === 169 && b === 254) return true;
    // 172.16.0.0/12
    if (a === 172 && b >= 16 && b <= 31) return true;
    // 192.168.0.0/16
    if (a === 192 && b === 168) return true;
    // 192.0.0.0/24 (IETF Protocol Assignments) and 192.0.2.0/24 (TEST-NET-1)
    if (a === 192 && b === 0 && (parts[2] === 0 || parts[2] === 2)) return true;
    // 192.88.99.0/24 RFC 3068 6to4 anycast relay (deprecated)
    if (a === 192 && b === 88 && parts[2] === 99) return true;
    // 198.18.0.0/15 (benchmarking)
    if (a === 198 && (b === 18 || b === 19)) return true;
    // 198.51.100.0/24 (TEST-NET-2)
    if (a === 198 && b === 51 && parts[2] === 100) return true;
    // 203.0.113.0/24 (TEST-NET-3)
    if (a === 203 && b === 0 && parts[2] === 113) return true;
    // 224.0.0.0/4 (multicast)
    if (a >= 224 && a <= 239) return true;
    // 240.0.0.0/4 (reserved / 255.255.255.255 broadcast)
    if (a >= 240) return true;
    return false;
  }

  // IPv6 — classify from the fully-expanded numeric hextets rather than from
  // textual prefixes. With textual matching, the loopback ::1 written
  // uncompressed ("0:0:0:0:0:0:0:1"), the unspecified :: written uncompressed,
  // and an uncompressed IPv4-mapped address ("0:0:0:0:0:ffff:7f00:1") all
  // slipped past the exact-string / `startsWith` checks and were wrongly
  // treated as public — an SSRF bypass in the exported `isPrivateIp` guard and
  // in the DNS-validation path, since a resolver or a caller can legitimately
  // hand us an uncompressed literal. Expanding to the 8 numeric hextets first
  // (via `expandIPv6Hextets`, which also folds a trailing dotted-quad IPv4
  // tail) makes every textual representation of the same address classify
  // identically. A literal it cannot parse, such as one with a zone id, fails
  // closed (treated as unsafe).
  const hextets = expandIPv6Hextets(ip.toLowerCase());
  if (!hextets) return true;
  const [h0, h1, h2, h3, h4, h5, h6, h7] = hextets;
  const embeddedV4 = (hi: number, lo: number): string =>
    `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
  const highBitsZero = h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0;

  // ::/96 low block — the unspecified address (::), loopback (::1), and the
  // deprecated IPv4-compatible ::a.b.c.d form (RFC 4291 §2.5.5.1). Classify by
  // the embedded low-32-bit IPv4: :: maps to 0.0.0.0 and ::1 to 0.0.0.1 (both
  // in the blocked 0.0.0.0/8 range), and an embedded
  // private/loopback/link-local v4 (e.g. ::127.0.0.1, ::10.0.0.1,
  // ::169.254.169.254) is blocked, while an embedded — deprecated, non-routable
  // — public v4 passes through, mirroring the ::ffff: and NAT64 /96 branches.
  if (highBitsZero && h5 === 0) return isPrivateIp(embeddedV4(h6, h7));
  // IPv4-mapped ::ffff:a.b.c.d (RFC 4291) — recurse on the embedded IPv4 so a
  // mapped private/loopback v4 is blocked while a mapped public v4 passes.
  if (highBitsZero && h5 === 0xffff) return isPrivateIp(embeddedV4(h6, h7));
  // NAT64 (RFC 6052 / RFC 8215) — addresses that embed an IPv4 address.
  if (h0 === 0x64 && h1 === 0xff9b) {
    if (h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) {
      // 64:ff9b::/96 (RFC 6052 Well-Known Prefix) — the embedded IPv4
      // occupies the low 32 bits contiguously. Recurse so a NAT64-wrapped
      // private v4 is blocked while a NAT64-wrapped public v4 passes.
      return isPrivateIp(embeddedV4(h6, h7));
    }
    if (h2 === 1) {
      // 64:ff9b:1::/48 (RFC 8215 Local-Use Prefix) — intentionally NOT
      // unwrapped. RFC 8215 explicitly exempts this prefix from the
      // Well-Known Prefix's "embedded address must be public" restriction
      // (it may legitimately carry private IPv4 addresses) and it exists
      // only for an operator's own limited/local NAT64 domain — a
      // general-purpose fetch middleware has no legitimate reason to ever
      // see it in the wild. Its embedded IPv4 is also split
      // non-contiguously around a reserved zero octet at different bit
      // offsets than the /96 form (RFC 6052 §2.2), so a hand-rolled
      // extraction here would be new, untested, security-critical
      // bit-splicing logic. The whole range is blocked rather than risk a
      // subtly wrong decode silently opening an SSRF bypass.
      return true;
    }
  }
  // 6to4 2002::/16 (RFC 3056) — embeds a 32-bit IPv4 address in h1:h2
  // (`2002:<hi>:<lo>::/48`). Unlike the NAT64 local-use prefix above, 6to4
  // legitimately tunnels arbitrary *public* IPv4 traffic, so — mirroring the
  // NAT64 /96 handling — unwrap the embedded address and recurse rather than
  // blocking the whole range outright: a 6to4-wrapped private/loopback v4
  // (e.g. 2002:a00:1:: embedding 10.0.0.1) is blocked, while a 6to4-wrapped
  // public v4 (e.g. 2002:808:808:: embedding 8.8.8.8) still passes.
  if (h0 === 0x2002) return isPrivateIp(embeddedV4(h1, h2));
  // Only 2000::/3 is assigned as global unicast. Whatever the branches above did
  // not settle is denied outside it: link-local, unique-local, site-local,
  // multicast, the IPv4-translated ::ffff:0:a.b.c.d, and all unassigned space.
  // https://www.iana.org/assignments/ipv6-address-space
  if (h0 < 0x2000 || h0 > 0x3fff) return true;
  // Special-purpose blocks inside 2000::/3 that hold no ordinary hosts:
  // https://www.iana.org/assignments/iana-ipv6-special-registry
  // 2001::/23 (IETF protocol assignments, Teredo included)
  if (h0 === 0x2001 && h1 < 0x200) return true;
  // 2001:db8::/32 (documentation)
  if (h0 === 0x2001 && h1 === 0xdb8) return true;
  // 3fff::/20 (documentation)
  if (h0 === 0x3fff && h1 < 0x1000) return true;
  return false;
};

/**
 * Resolves a hostname via DNS and verifies every returned address is public, as
 * judged by `isPrivateIp`. If the hostname is already an IP literal, validates
 * that directly without a DNS lookup.
 *
 * Only a check: a request that is sent afterwards resolves the name again and can
 * get another address. Use `resolvePinnedAddresses` and `buildPinnedAgents` for a
 * request.
 *
 * @param {string} hostname - The hostname to validate.
 * @returns {Promise<boolean>} True if the hostname only resolves to public IPs.
 */
export const isPublicHost = async (hostname: string): Promise<boolean> => {
  if (!hostname) return false;
  // strip brackets that URL.hostname leaves around IPv6 literals
  const stripped = hostname.replace(/^\[|\]$/g, "");
  if (isIP(stripped) !== 0) return !isPrivateIp(stripped);

  try {
    const addresses = await dns.lookup(stripped, { all: true, verbatim: true });
    if (!addresses.length) return false;
    return addresses.every((a) => !isPrivateIp(a.address));
  } catch {
    return false;
  }
};

/** A validated, connectable address pinned into an agent's `lookup`. */
type PinnedAddress = { address: string; family: 4 | 6 };

/**
 * Resolves a hostname once, validates that EVERY returned address is public,
 * and returns the full list of `{ address, family }` pairs. The list is then
 * pinned into an `http.Agent`/`https.Agent`'s `lookup` function so the TCP
 * socket can only connect to an address we validated — closing the DNS-
 * rebinding window between the validation lookup and axios' subsequent
 * resolve. Returning ALL validated addresses (rather than just the first)
 * lets Node's Happy-Eyeballs (`autoSelectFamily`, on by default since Node
 * 20) fail over across families/addresses, so a host whose first-returned
 * address is an unreachable IPv6 no longer times out the whole fetch. For IP
 * literals the input is returned verbatim (still subject to `isPrivateIp`)
 * and no DNS lookup is performed.
 *
 * Returns `null` when the host is empty, resolves to no addresses, resolves
 * to (or is) an address `isPrivateIp` rejects (conservatively: if it rejects
 * ANY resolved address the whole host is rejected), or DNS resolution fails.
 * Callers fall back to the regular failure path on `null`.
 */
export const resolvePinnedAddresses = async (
  hostname: string,
): Promise<PinnedAddress[] | null> => {
  if (!hostname) return null;
  const stripped = hostname.replace(/^\[|\]$/g, "");
  if (isIP(stripped) !== 0) {
    if (isPrivateIp(stripped)) return null;
    const family = isIP(stripped) === 6 ? 6 : 4;
    return [{ address: stripped, family }];
  }
  try {
    const addresses = await dns.lookup(stripped, { all: true, verbatim: true });
    if (!addresses.length) return null;
    if (addresses.some((a) => isPrivateIp(a.address))) return null;
    return addresses.map((a) => ({
      address: a.address,
      family: a.family === 6 ? 6 : 4,
    }));
  } catch {
    return null;
  }
};

/**
 * Backward-compatible single-address resolver: returns the FIRST validated
 * `{ address, family }` pair (or `null`). Retained because it is part of the
 * package's exported surface; prefer `resolvePinnedAddresses` internally so
 * Happy-Eyeballs can fail over across every validated address.
 */
export const resolvePinnedAddress = async (
  hostname: string,
): Promise<PinnedAddress | null> => {
  const addresses = await resolvePinnedAddresses(hostname);
  return addresses ? addresses[0]! : null;
};

/**
 * Internal alias for Node's own `lookup` callback shape
 * (`net.LookupFunction`), used by `http.Agent`/`https.Agent`'s `lookup`
 * option. Node invokes this with a `{ all: true }` options object —
 * expecting `callback(err, LookupAddress[])` — whenever `autoSelectFamily`
 * is enabled (the default on Node >=20) and no `family` is pinned on the
 * connect options; otherwise it uses the legacy single-address
 * `callback(err, address, family)` form. `buildPinnedLookup` below must
 * therefore handle both callback shapes. Module-private; tests reach the
 * built function indirectly via the constructed agent's `options.lookup`.
 */
type PinnedLookup = LookupFunction;

/**
 * Builds a pinned `lookup` function that always resolves to the same
 * pre-validated address list. Used by `buildPinnedAgents` to force axios to
 * connect only to IPs we validated rather than re-resolving the hostname.
 *
 * Handles both calling conventions Node uses for an Agent's pinned `lookup`:
 * the `{ all: true }` shape (the default on Node >=20 when Happy-Eyeballs is
 * active) expects `callback(err, [{ address, family }, …])`; the legacy
 * single-address `callback(err, address, family)` form is used otherwise (it
 * receives the first validated address). Without the array branch, `net`
 * receives `undefined` from the single-address form and the socket connect
 * throws `ERR_INVALID_IP_ADDRESS`.
 */
const buildPinnedLookup =
  (addresses: PinnedAddress[]): PinnedLookup =>
  (_hostname, options, callback): void => {
    if (options?.all) {
      callback(null, addresses);
    } else {
      const first = addresses[0]!;
      callback(null, first.address, first.family);
    }
  };

/**
 * Builds `httpAgent` and `httpsAgent` instances whose internal `lookup`
 * function is pinned to a pre-validated address list. Passed to axios via the
 * per-request config so the kernel resolver is never consulted again after
 * our public-IP validation. Mitigates the classic DNS-rebinding exploit where
 * an attacker-controlled authoritative server answers the validation lookup
 * with a public IP and the subsequent connect-time lookup with
 * `127.0.0.1`/`169.254.169.254`/etc.
 *
 * Each call returns a new pair of agents (one per request); the agents are
 * not reused across requests so the pinning lifetime matches the redirect
 * loop hop that validated the IPs. Agents are not explicitly `destroy()`-ed
 * because Node garbage-collects unused agents once their sockets close.
 *
 * The agents deliberately do NOT set `autoSelectFamily: false` or pin a single
 * `family`: leaving Node's default Happy-Eyeballs enabled lets the socket
 * connect fail over across the validated addresses (e.g. try IPv4 when the
 * first-returned IPv6 is unreachable) instead of hanging until timeout. This
 * does not weaken the SSRF boundary — the socket can still only connect to an
 * address the pinned `lookup` returns, and every one of those was validated
 * public by `resolvePinnedAddresses`.
 *
 * Node calls `lookup` for names only. A URL that contains an IP address, the
 * target of a redirect included, connects to it unchecked, so check the hostname
 * of every hop with `resolvePinnedAddresses` and let the client follow no
 * redirect by itself. A proxy is not pinned either. The built-in `fetch` ignores
 * these agents.
 *
 * Accepts either the legacy `(address, family)` pair (backward-compatible with
 * external callers) or a pre-validated `PinnedAddress[]` list.
 */
export function buildPinnedAgents(
  address: string,
  family: 4 | 6,
): { httpAgent: http.Agent; httpsAgent: https.Agent };
export function buildPinnedAgents(addresses: PinnedAddress[]): {
  httpAgent: http.Agent;
  httpsAgent: https.Agent;
};
export function buildPinnedAgents(
  addressOrList: string | PinnedAddress[],
  family?: 4 | 6,
): { httpAgent: http.Agent; httpsAgent: https.Agent } {
  const addresses: PinnedAddress[] = Array.isArray(addressOrList)
    ? addressOrList
    : [{ address: addressOrList, family: family as 4 | 6 }];
  const lookup = buildPinnedLookup(addresses);
  return {
    httpAgent: new http.Agent({ lookup }),
    httpsAgent: new https.Agent({ lookup }),
  };
}

/**
 * Tests one candidate host string against one allowlist entry.
 *
 * - An exact entry (`picsum.photos`) matches only that host verbatim —
 *   identical to the previous exact-match behavior, so existing configs are
 *   unaffected.
 * - A wildcard entry (`*.picsum.photos`) matches the apex (`picsum.photos`)
 *   AND any subdomain (`fastly.picsum.photos`, `i.picsum.photos`, …). The
 *   leading dot in the suffix check (`.picsum.photos`) is load-bearing: it
 *   prevents a sibling-label bypass such as `evilpicsum.photos`, which does
 *   NOT end with `.picsum.photos`.
 *
 * SECURITY: a wildcard relaxes only the hostname allowlist. Every redirect
 * hop is still independently re-validated against the DNS public-IP guard
 * (`resolvePinnedAddresses` → `isPrivateIp`), so a wildcard can never open an
 * SSRF path to a private/loopback/link-local address.
 */
const hostMatchesEntry = (host: string, entry: string): boolean => {
  if (entry.startsWith("*.")) {
    const suffix = entry.slice(1); // "*.picsum.photos" → ".picsum.photos"
    return host === entry.slice(2) || host.endsWith(suffix);
  }
  return host === entry;
};

const isHostAllowed = (
  hostname: string,
  host: string,
  allowedNetworkList: string[],
): boolean =>
  allowedNetworkList.some(
    (entry) =>
      hostMatchesEntry(hostname, entry) || hostMatchesEntry(host, entry),
  );

/**
 * Starts `work` and settles as it does, or rejects with the reason of `signal`
 * as soon as that aborts. The work itself cannot be cancelled; whatever it still
 * delivers is ignored. An aborted signal rejects before the work is started.
 */
export const raceWithSignal = async <T>(
  work: () => Promise<T>,
  signal: AbortSignal,
): Promise<T> => {
  signal.throwIfAborted();
  let onAbort!: () => void;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = (): void => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([work(), aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
};

/** What `onError` gets when a request ends without an answer, whatever the cause. */
const noResponseError = (cause: unknown): Error =>
  new Error("network request returned no response", { cause });

/**
 * Issues a single (non-redirecting) GET request and returns the response, a
 * redirect or an HTTP error included, or the cause when there is none: the
 * reason of `signal` once that has aborted, else the error of axios. The
 * caller supplies a pinned pair of `httpAgent`/`httpsAgent` so the TCP
 * connection targets the IP that was validated by `resolvePinnedAddresses`
 * rather than whatever the kernel resolver returns at connect time.
 */
const requestNoRedirect = async (
  src: string,
  timeoutMs: number,
  maxBytes: number,
  agents: { httpAgent: http.Agent; httpsAgent: https.Agent },
  signal: AbortSignal,
): Promise<{ response: AxiosResponse } | { cause: unknown }> => {
  try {
    const response = await axios.get(src, {
      responseType: "arraybuffer",
      signal,
      timeout: timeoutMs,
      maxContentLength: maxBytes,
      maxBodyLength: maxBytes,
      maxRedirects: 0,
      httpAgent: agents.httpAgent,
      httpsAgent: agents.httpsAgent,
      // Disable axios' ambient HTTP(S)_PROXY / http(s)_proxy env-var proxy
      // detection. The allowlist + public-IP validation + DNS pinning above
      // are this request's entire security boundary, and an operator-machine
      // env proxy would silently defeat all three: an IP-literal proxy
      // connects the socket to a target we never validated, and a
      // hostname-literal proxy re-resolves at connect time through the
      // proxy's own resolver, undoing the pinned `lookup` that closes the
      // DNS-rebinding window. `proxy: false` is axios' own documented
      // mitigation for exactly this (see axios THREATMODEL.md "Proxy
      // environment variable hijack"). An operator who needs an egress proxy
      // must front this middleware with one at the network layer instead.
      proxy: false,
      validateStatus: (status) =>
        (status >= 200 && status < 300) || (status >= 300 && status < 400),
    });
    return { response };
  } catch (err) {
    // An HTTP error rejects but is an answer. A 2xx that rejects is not: its
    // body was cut short or cannot be decompressed, and there is no `data`.
    const response = (err as AxiosError | undefined)?.response;
    if (response && !(response.status >= 200 && response.status < 300)) {
      return { response };
    }
    return { cause: signal.aborted ? signal.reason : err };
  }
};

/**
 * Fetches an image from a network source with manual redirect handling.
 * Every hop re-validates the destination against the allowlist, restricts
 * the protocol to http/https, and verifies the destination hostname does
 * not resolve to a private/loopback/link-local IP (SSRF protection).
 *
 * @param {string} src - The URL of the image.
 * @param {ImageType} [type="normal"] - Type of fallback image in case of an error.
 * @returns {Promise<Buffer>} A buffer containing the image data or a fallback image.
 */
const fetchFromNetwork = async (
  src: string,
  type: ImageType = "normal",
  {
    timeoutMs,
    maxBytes,
    allowedNetworkList,
    maxRedirects,
    onError,
    onFallback,
  }: {
    timeoutMs: number;
    maxBytes: number;
    allowedNetworkList: string[];
    maxRedirects: number;
    onError?: PixelServeOnError;
    /**
     * Optional callback fired whenever this call resolves to the bundled
     * `FALLBACKIMAGES[type]()` placeholder rather than genuinely-fetched
     * bytes (blocked host, SSRF-reject, non-2xx, disallowed MIME, transport
     * failure, etc.). Trailing and optional — backward-compatible.
     */
    onFallback?: () => void;
  },
): Promise<Buffer> => {
  // Returned without `await`, so that a placeholder that cannot be read rejects
  // to the caller instead of reaching the `catch` below as a second failure.
  const fallback = async (): Promise<Buffer> => {
    onFallback?.();
    return FALLBACKIMAGES[type]();
  };
  // One deadline for the whole fetch: DNS, every hop and the body. The `timeout`
  // of axios cannot do that. It starts again with each hop and with each chunk
  // that arrives, so a slow download never reaches it.
  const deadlineMs = Math.min(timeoutMs, MAX_TIMER_MS);
  const signal = AbortSignal.timeout(deadlineMs);
  let currentUrl = src;
  try {
    for (let hop = 0; hop <= maxRedirects; hop++) {
      signal.throwIfAborted();
      let parsed: URL;
      try {
        parsed = new URL(currentUrl);
      } catch (err) {
        safeOnError(onError, err, "fetch", currentUrl);
        return fallback();
      }
      if (!["http:", "https:"].includes(parsed.protocol)) {
        safeOnError(
          onError,
          new Error(`disallowed protocol ${parsed.protocol}`),
          "fetch",
          currentUrl,
        );
        return fallback();
      }
      if (!isHostAllowed(parsed.hostname, parsed.host, allowedNetworkList)) {
        safeOnError(
          onError,
          new Error(`host ${parsed.hostname} not in allowedNetworkList`),
          "fetch",
          currentUrl,
        );
        return fallback();
      }
      // Resolve once and pin the validated addresses into the http(s) agent's
      // `lookup` function so axios connects only to IPs we validated, NOT
      // whatever the kernel resolver answers microseconds later. This closes
      // the classic DNS-rebinding TOCTOU window across the manual redirect
      // loop. The pinned-address helper also runs the `isPrivateIp`
      // validation, so a separate `isPublicHost` call is redundant here.
      // Pinning ALL validated addresses lets Happy-Eyeballs fail over across
      // families instead of hanging on an unreachable first address.
      const pinned = await raceWithSignal(
        () => resolvePinnedAddresses(parsed.hostname),
        signal,
      );
      if (!pinned) {
        safeOnError(
          onError,
          new Error(
            `host ${parsed.hostname} resolves to a private IP or DNS lookup failed`,
          ),
          "fetch",
          currentUrl,
        );
        return fallback();
      }

      const agents = buildPinnedAgents(pinned);
      const result = await requestNoRedirect(
        currentUrl,
        deadlineMs,
        maxBytes,
        agents,
        signal,
      );
      if ("cause" in result) {
        safeOnError(
          onError,
          noResponseError(result.cause),
          "fetch",
          currentUrl,
        );
        return fallback();
      }
      const { response } = result;

      if (response.status >= 300 && response.status < 400) {
        const location = response.headers?.["location"] as string | undefined;
        if (!location) {
          safeOnError(
            onError,
            new Error("redirect response missing Location header"),
            "fetch",
            currentUrl,
          );
          return fallback();
        }
        // resolve relative redirects against current URL
        try {
          currentUrl = new URL(location, currentUrl).toString();
        } catch (err) {
          safeOnError(onError, err, "fetch", location);
          return fallback();
        }
        continue;
      }

      if (response.status < 200 || response.status >= 300) {
        safeOnError(
          onError,
          new Error(`non-2xx status ${response.status}`),
          "fetch",
          currentUrl,
        );
        return fallback();
      }

      const contentType = (
        response.headers?.["content-type"] as string | undefined
      )
        ?.toLowerCase()
        ?.split(";")[0]
        ?.trim();
      const allowedMimeTypes = Object.values(mimeTypes);

      if (contentType && allowedMimeTypes.includes(contentType)) {
        return Buffer.from(response.data as ArrayBuffer);
      }
      safeOnError(
        onError,
        new Error(
          `disallowed content-type ${contentType ?? "missing"} for ${currentUrl}`,
        ),
        "fetch",
        currentUrl,
      );
      return fallback();
    }
    // exhausted redirect budget
    safeOnError(
      onError,
      new Error(`exceeded maxRedirects=${maxRedirects}`),
      "fetch",
      src,
    );
    return fallback();
  } catch (err) {
    safeOnError(
      onError,
      signal.aborted ? noResponseError(signal.reason) : err,
      "fetch",
      currentUrl,
    );
    return fallback();
  }
};

/**
 * Removes every leading `/`, so a local `src` such as `/uploads/photo.jpg`
 * names a file under the base directory instead of an absolute path.
 *
 * Whoever strips a path must pass the SAME stripped value to `isValidPath` and
 * to `path.resolve`. `path.resolve(baseDir, "/etc/x")` is `/etc/x`, so
 * validating the stripped value and resolving the original would read the
 * host's `/etc/x` as soon as `baseDir` holds an `etc/x` of its own.
 */
export const stripLeadingSlashes = (localPath: string): string =>
  localPath.replace(/^\/+/, "");

/**
 * Reads an image from the local file system.
 *
 * @param {string} filePath - Path to the image file, relative to `baseDir`. A
 *   leading `/` is ignored. Errors are reported under this value, unchanged.
 * @param {string} baseDir - Base directory to resolve paths.
 * @param {ImageType} [type="normal"] - Type of fallback image if the path is invalid.
 * @param {number} [maxBytes] - Optional max file size; larger files fall back.
 * @param {PixelServeOnError} [onError] - Optional error observability hook.
 * @param {() => void} [onFallback] - Optional callback fired whenever this
 *   call resolves to the bundled `FALLBACKIMAGES[type]()` placeholder rather
 *   than the requested file's real bytes. Lets callers (namely `serveImage`)
 *   distinguish a genuinely-served image from a placeholder without
 *   re-deriving the same validity/size checks. Trailing and optional so the
 *   exported signature stays backward-compatible.
 * @returns {Promise<Buffer>} A buffer containing the image data.
 */
export const readLocalImage = async (
  filePath: string,
  baseDir: string,
  type: ImageType = "normal",
  maxBytes?: number,
  onError?: PixelServeOnError,
  onFallback?: () => void,
): Promise<Buffer> => {
  const fallback = async (): Promise<Buffer> => {
    onFallback?.();
    return FALLBACKIMAGES[type]();
  };
  const relativePath = stripLeadingSlashes(filePath);
  const isValid = await isValidPath(baseDir, relativePath);
  if (!isValid) {
    safeOnError(
      onError,
      new Error(`invalid local path: ${filePath}`),
      "fs",
      filePath,
    );
    return await fallback();
  }
  try {
    const resolvedFile = path.resolve(baseDir, relativePath);
    if (maxBytes) {
      const stats = await fs.stat(resolvedFile);
      if (stats.size > maxBytes) {
        safeOnError(
          onError,
          new Error(
            `local file ${filePath} exceeds maxDownloadBytes (${stats.size} > ${maxBytes})`,
          ),
          "fs",
          filePath,
        );
        // Not awaited, so that a placeholder that cannot be read is not reported
        // below as a second failure of this file.
        return fallback();
      }
    }
    return await fs.readFile(resolvedFile);
  } catch (err) {
    safeOnError(onError, err, "fs", filePath);
    return await fallback();
  }
};

/**
 * Strips a leading prefix from `pathname` using either a literal-string
 * `apiPrefix` (preferred, ReDoS-free) or a user-supplied `apiRegex`. When
 * both are provided, `apiPrefix` wins — the regex is not evaluated at all,
 * so a vulnerable pattern in `apiRegex` cannot reach this code path.
 *
 * Exported for unit-testability of the precedence + prefix matching logic.
 */
export const stripApiPrefix = (
  pathname: string,
  apiRegex: RegExp,
  apiPrefix: string | undefined,
): string => {
  if (apiPrefix !== undefined) {
    return pathname.startsWith(apiPrefix)
      ? pathname.slice(apiPrefix.length)
      : pathname;
  }
  // A sticky regex resumes where its last match ended, so without this it would
  // strip the prefix from every other call only.
  if (apiRegex.sticky) apiRegex.lastIndex = 0;
  return pathname.replace(apiRegex, "");
};

/**
 * Normalizes a configured `websiteURL` (bare hostname, `host:port`, or a
 * full URL, all three accepted by `optionsSchema`) into the `{ hostname,
 * host }` pair `fetchImage` compares against `url.hostname`/`url.host`.
 *
 * `websiteURL` is parsed as a URL by prepending a placeholder `http://`
 * scheme whenever the configured value has no `://` of its own — otherwise
 * a bare `host:port` value like `"localhost:3001"` parses as the opaque-path
 * URL `{ protocol: "localhost:", pathname: "3001" }` instead of an authority
 * with a host (verified against `new URL()`'s WHATWG behavior), which is not
 * what an operator configuring `websiteURL: "localhost:3001"` means. The
 * scheme itself is discarded — only `hostname`/`host` are read.
 *
 * On parse failure (defensively — `optionsSchema` already restricts
 * `websiteURL` to values that parse cleanly this way), falls back to
 * comparing the raw configured string directly, matching this function's
 * pre-normalization behavior so a parse failure never makes a
 * previously-working exact-string config silently stop matching.
 *
 * Returns `null` when `websiteURL` is `undefined` (internal-host detection
 * disabled entirely, matching prior behavior).
 */
const normalizeWebsiteHost = (
  websiteURL: string | undefined,
): { hostname: string; host: string } | null => {
  if (websiteURL === undefined) return null;
  try {
    const parsed = new URL(
      websiteURL.includes("://") ? websiteURL : `http://${websiteURL}`,
    );
    return { hostname: parsed.hostname, host: parsed.host };
  } catch {
    return { hostname: websiteURL, host: websiteURL };
  }
};

/**
 * Resolves a URL `src` to an API-prefix-stripped local pathname when its
 * hostname matches the configured `websiteURL` (the "internal host"
 * case — the app's own image endpoint referencing itself by absolute URL).
 * Returns `null` when `src` does not parse as a URL, `websiteURL` is not
 * configured (`normalizeWebsiteHost` returns `null`), or the URL's hostname is
 * neither the configured one nor that prefixed with `www.`. Scheme and port are
 * not checked.
 *
 * Single source of truth for "is this src actually a local file reachable
 * through our own internal host". The returned pathname is still
 * percent-encoded and can start with `/`. The pipeline decodes it once, then
 * validates it, before it reads the file.
 */
export const resolveInternalLocalPath = (
  src: string,
  websiteURL: string | undefined,
  apiRegex: RegExp,
  apiPrefix: string | undefined,
): string | null => {
  let url: URL;
  try {
    url = new URL(src);
  } catch {
    return null;
  }
  const configuredHost = normalizeWebsiteHost(websiteURL);
  const isInternal =
    configuredHost !== null &&
    ([configuredHost.hostname, `www.${configuredHost.hostname}`].includes(
      url.hostname,
    ) ||
      [configuredHost.host, `www.${configuredHost.host}`].includes(url.host));
  if (!isInternal) return null;
  return stripApiPrefix(url.pathname, apiRegex, apiPrefix);
};

/**
 * Percent-decodes `value` once. A value that cannot be decoded, such as
 * `100%.jpg`, is returned as it is.
 */
export const decodeOrKeep = (value: string): string => {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
};

/**
 * Turns an internal URL `src` into the local path it names: the pathname from
 * `resolveInternalLocalPath`, percent-decoded exactly once. Returns `null` for
 * every other `src`.
 *
 * Shared by `fetchImage` (decides whether to read locally or fetch over the
 * network) and `buildSourceIdentifier` (`pixel.ts`; keys the deterministic
 * ETag on the file's `mtime:size`), so the ETag always describes the file that
 * is served.
 *
 * The result is untrusted: decoding can produce `../`, a null byte or a leading
 * `/`. Both callers hand it to code that applies `stripLeadingSlashes` and
 * `isValidPath` before touching the filesystem.
 */
export const internalUrlToLocalPath = (
  src: string,
  websiteURL: string | undefined,
  apiRegex: RegExp,
  apiPrefix: string | undefined,
): string | null => {
  const pathname = resolveInternalLocalPath(
    src,
    websiteURL,
    apiRegex,
    apiPrefix,
  );
  return pathname === null ? null : decodeOrKeep(pathname);
};

/**
 * Fetches an image from either a local file or a network source.
 *
 * @param {string} src - The URL or local path of the image.
 * @param {string} baseDir - Base directory to resolve local paths.
 * @param {string} websiteURL - The website's configured internal host —
 *   accepts a bare hostname (`"example.com"`), a `host:port` pair
 *   (`"example.com:8080"`), or a full URL (`"https://example.com:8080"`);
 *   all three are normalized to a hostname/host pair via
 *   `normalizeWebsiteHost` before comparison.
 * @param {ImageType} [type="normal"] - Type of fallback image if the path is invalid.
 * @param {string[]} [allowedNetworkList=[]] - List of allowed network hosts.
 *
 * The trailing options object also accepts an optional `onFallback: () =>
 * void` field, fired whenever this call resolves to the bundled
 * `FALLBACKIMAGES[type]()` placeholder rather than genuinely-resolved bytes —
 * whether from the internal-local, network, or exception-recovery branch.
 * Optional and additive, so the exported signature stays backward-compatible.
 * @returns {Promise<Buffer>} A buffer containing the image data or a fallback image.
 */
export const fetchImage = (
  src: string,
  baseDir: string,
  websiteURL: string | undefined,
  type: ImageType = "normal",
  apiRegex: RegExp,
  allowedNetworkList: string[] = [],
  {
    timeoutMs,
    maxBytes,
    maxRedirects = 3,
    onError,
    apiPrefix,
    onFallback,
  }: {
    timeoutMs: number;
    maxBytes: number;
    maxRedirects?: number;
    onError?: PixelServeOnError;
    apiPrefix?: string;
    onFallback?: () => void;
  },
): Promise<Buffer> => {
  try {
    const internalLocalPath = internalUrlToLocalPath(
      src,
      websiteURL,
      apiRegex,
      apiPrefix,
    );
    if (internalLocalPath !== null) {
      return readLocalImage(
        internalLocalPath,
        baseDir,
        type,
        maxBytes,
        onError,
        onFallback,
      );
    }

    const url = new URL(src);
    const allowedCondition = isHostAllowed(
      url.hostname,
      url.host,
      allowedNetworkList,
    );
    if (!allowedCondition) {
      safeOnError(
        onError,
        new Error(`host ${url.hostname} not in allowedNetworkList`),
        "fetch",
        src,
      );
      onFallback?.();
      return FALLBACKIMAGES[type]();
    }
    if (!["http:", "https:"].includes(url.protocol)) {
      safeOnError(
        onError,
        new Error(`disallowed protocol ${url.protocol}`),
        "fetch",
        src,
      );
      onFallback?.();
      return FALLBACKIMAGES[type]();
    }
    return fetchFromNetwork(src, type, {
      timeoutMs,
      maxBytes,
      allowedNetworkList,
      maxRedirects,
      onError,
      onFallback,
    });
  } catch (err) {
    safeOnError(onError, err, "fetch", src);
    // No `onError`: that there is no such local file either is the same failure.
    return readLocalImage(src, baseDir, type, maxBytes, undefined, onFallback);
  }
};
