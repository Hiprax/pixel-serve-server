import axios from "axios";
import express, { type ErrorRequestHandler } from "express";
import sharp, { type Sharp } from "sharp";
import path from "node:path";
import { createServer, type ServerOptions } from "node:http";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import type { LookupAddress } from "node:dns";
import { fileURLToPath } from "node:url";
import request from "supertest";
import type { Response } from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import registerServe, {
  buildDeterministicEtag,
  buildFilename,
  buildSourceIdentifier,
  isInsideRoot,
  looksLikeSvg,
  resolvePrivateCacheControl,
  resolveRootDir,
} from "./pixel";
import type { PixelServeOptions } from "./types";
import { mimeTypes } from "./variables";
import { FALLBACKIMAGES } from "./variables";
import { fetchImage, isValidPath, readLocalImage } from "./functions";

vi.mock("axios", () => ({
  default: {
    get: vi.fn(),
  },
}));

vi.mock("node:dns/promises", () => ({
  lookup: vi.fn(),
}));

import * as dns from "node:dns/promises";

// Partial passthrough mock so an individual test can `vi.spyOn(fsp, "…")` to
// simulate a TOCTOU failure while every other test keeps hitting the real
// filesystem (asset reads, temp dirs) untouched. Mirrors functions.test.ts.
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual };
});

import * as fsp from "node:fs/promises";

// dns.lookup is multi-overloaded; production code uses `{ all: true }` so it
// resolves to `LookupAddress[]`. The default `mocked()` typing picks the
// single-address overload, so we route through a typed helper.
const setDnsLookup = (
  impl: (hostname: string) => Promise<LookupAddress[]>,
): void => {
  vi.mocked(dns.lookup).mockImplementation(
    impl as unknown as typeof dns.lookup,
  );
};

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const assetDir = path.join(__dirname, "assets");

const bufferParser = (
  res: Response,
  callback: (err: Error | null, buffer: Buffer) => void,
): void => {
  const data: Buffer[] = [];
  res.on("data", (chunk) =>
    data.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)),
  );
  res.on("end", () => callback(null, Buffer.concat(data)));
};

const createApp = (): ReturnType<typeof express> => {
  const app = express();
  app.get(
    "/api/v1/pixel/serve",
    registerServe({
      baseDir: assetDir,
      cacheControl: "public, max-age=60",
      allowedNetworkList: ["allowed.test"],
      websiteURL: "localhost",
    }),
  );
  return app;
};

beforeEach(() => {
  vi.resetAllMocks();
  setDnsLookup(async () => [{ address: "93.184.216.34", family: 4 }]);
});

// `vi.spyOn` returns the spy that is already installed, with the calls it has
// recorded. A spy left behind would make later tests depend on their order.
afterEach(() => {
  vi.restoreAllMocks();
});

describe("isValidPath", () => {
  it("rejects traversal attempts", async () => {
    const result = await isValidPath(assetDir, "../secret.txt");
    expect(result).toBe(false);
  });

  it("accepts files within baseDir", async () => {
    const result = await isValidPath(assetDir, "noimage.jpg");
    expect(result).toBe(true);
  });
});

describe("registerServe middleware", () => {
  it("serves resized local images with correct headers", async () => {
    const app = createApp();
    const response = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "noimage.jpg", width: 120, height: 120, format: "webp" })
      .parse(bufferParser);

    expect(response.status).toBe(200);
    expect(response.headers["content-type"]).toBe(mimeTypes.webp);
    expect(Number(response.headers["content-length"]) > 0).toBe(true);
  });

  it("returns fallback when path traversal detected", async () => {
    const app = createApp();
    const response = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "../pixel.ts", format: "jpeg" })
      .parse(bufferParser);

    expect(response.status).toBe(200);
    expect(response.headers["content-type"]).toBe(mimeTypes.jpeg);
    expect(response.body.length > 0).toBe(true);
  });

  it("serves a genuine resized image for a sub-50 width (clamped to the default minWidth), not the hard fallback", async () => {
    // Regression: a width below the OLD 50 floor used to throw in the schema
    // and produce the hard-fallback placeholder (noimage.jpg served VERBATIM
    // as image/jpeg). Now the [1,4000] floor lets it validate; renderUserData
    // clamps it to the default minWidth (50), so the response is a genuinely
    // Sharp-encoded 50x50 PNG. Both signals are non-vacuous: the hard fallback
    // for a normal-type source would be image/JPEG (not the requested png) at
    // noimage.jpg's NATIVE size — never a 50x50 png.
    const app = createApp();
    const response = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "noimage.jpg", width: 32, height: 32, format: "png" })
      .parse(bufferParser);

    expect(response.status).toBe(200);
    expect(response.headers["content-type"]).toBe(mimeTypes.png); // re-encoded, not verbatim jpeg
    const meta = await sharp(response.body).metadata();
    expect(meta.width).toBe(50);
    expect(meta.height).toBe(50);
  });

  it("serves a true sub-50 image when the operator lowers minWidth/minHeight", async () => {
    // With the framework floor at 1, an operator may configure minWidth/
    // minHeight below 50 to serve genuine small images (32px avatars, icons).
    const app = express();
    app.get(
      "/api/v1/pixel/serve",
      registerServe({ baseDir: assetDir, minWidth: 16, minHeight: 16 }),
    );
    const response = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "noimage.jpg", width: 32, height: 32, format: "png" })
      .parse(bufferParser);

    expect(response.status).toBe(200);
    expect(response.headers["content-type"]).toBe(mimeTypes.png);
    const meta = await sharp(response.body).metadata();
    expect(meta.width).toBe(32);
    expect(meta.height).toBe(32);
  });

  it("returns the hard fallback (verbatim placeholder) for an above-window width", async () => {
    // The upper bound is unchanged: a width above 4000 is still rejected by
    // the schema → hard fallback (the request names no `type`, so the outer
    // catch serves the normal-type placeholder). Proof is byte-equality with
    // the raw bundled asset: the hard fallback serves it VERBATIM (no Sharp
    // re-encode), a genuine resize would never be byte-identical, and
    // width=4001 can only fall back — non-vacuous.
    const app = createApp();
    const response = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "noimage.jpg", width: 4001, format: "jpeg" })
      .parse(bufferParser);

    expect(response.status).toBe(200);
    expect(response.headers["content-type"]).toBe(mimeTypes.jpeg);
    const rawFallback = await fsp.readFile(path.join(assetDir, "noimage.jpg"));
    expect(response.body.equals(rawFallback)).toBe(true);
  });

  it("returns 304 when ETag matches, echoing ETag/Cache-Control/Vary per RFC 9110 §15.4.5", async () => {
    // Deliberately NOT createApp(): its configured cacheControl
    // ("public, max-age=60") is byte-identical to FALLBACK_CACHE_CONTROL, so
    // asserting Cache-Control against that value here would pass whether the
    // 304 echoes the operator's genuine config or the fallback constant by
    // mistake. An explicit, distinct custom value proves the 304 echoes the
    // OPERATOR'S CONFIGURED Cache-Control, not a coincidental match.
    const app = express();
    app.get(
      "/api/v1/pixel/serve",
      registerServe({ baseDir: assetDir, cacheControl: "private, no-cache" }),
    );
    const first = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "noimage.jpg", format: "jpeg" })
      .parse(bufferParser);

    const etag = first.headers.etag;
    expect(etag).toBeDefined();

    const second = await request(app)
      .get("/api/v1/pixel/serve")
      .set("If-None-Match", etag as string)
      .query({ src: "noimage.jpg", format: "jpeg" });

    expect(second.status).toBe(304);
    expect(second.headers.etag).toBe(etag);
    expect(second.headers["cache-control"]).toBe("private, no-cache");
    expect(second.headers["vary"]).toBe("Accept-Encoding");
  });

  it("uses custom private folder resolver", async () => {
    const app = express();
    const getUserFolder = vi.fn(async () => assetDir);
    app.get(
      "/api/v1/pixel/serve",
      registerServe({
        baseDir: "/tmp",
        getUserFolder,
      }),
    );

    const response = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "noavatar.png", folder: "private", userId: "123" })
      .parse(bufferParser);

    expect(getUserFolder).toHaveBeenCalled();
    expect(response.status).toBe(200);
    expect(response.headers["content-type"]).toBe(mimeTypes.jpeg);
  });

  it("blocks disallowed network hosts and serves fallback", async () => {
    const app = createApp();
    const response = await request(app)
      .get("/api/v1/pixel/serve")
      .query({
        src: "https://not-allowed.test/image.jpg",
        format: "jpeg",
      })
      .parse(bufferParser);

    expect(response.status).toBe(200);
    expect(response.headers["content-type"]).toBe(mimeTypes.jpeg);
  });

  it("fetches network images for allowed hosts", async () => {
    const imageBuffer = Buffer.from("remote-image");
    vi.mocked(axios.get).mockResolvedValue({
      data: imageBuffer,
      headers: { "content-type": mimeTypes.jpeg },
      status: 200,
      statusText: "OK",
      config: {},
    });

    const result = await fetchImage(
      "https://allowed.test/image.jpg",
      assetDir,
      "localhost",
      "normal",
      /^\/api\/v1\//,
      ["allowed.test"],
      { timeoutMs: 2000, maxBytes: 1024 },
    );

    expect(result.equals(imageBuffer)).toBe(true);
    expect(axios.get).toHaveBeenCalled();
  });

  it("falls back when network content type is invalid", async () => {
    vi.mocked(axios.get).mockResolvedValue({
      data: Buffer.from("bad"),
      headers: { "content-type": "text/plain" },
      status: 200,
      statusText: "OK",
      config: {},
    });

    const result = await fetchImage(
      "https://allowed.test/image.txt",
      assetDir,
      "localhost",
      "normal",
      /^\/api\/v1\//,
      ["allowed.test"],
      { timeoutMs: 2000, maxBytes: 1024 },
    );

    const fallback = await FALLBACKIMAGES.normal();
    expect(result.equals(fallback)).toBe(true);
  });
  it("falls back when network request fails", async () => {
    vi.mocked(axios.get).mockRejectedValue(new Error("fail"));
    const result = await fetchImage(
      "https://allowed.test/fail.jpg",
      assetDir,
      "localhost",
      "normal",
      /^\/api\/v1\//,
      ["allowed.test"],
      { timeoutMs: 2000, maxBytes: 1024 },
    );
    const fallback = await FALLBACKIMAGES.normal();
    expect(result.equals(fallback)).toBe(true);
  });

  it("falls back when URL is invalid", async () => {
    const result = await fetchImage(
      "invalid::url",
      assetDir,
      "localhost",
      "normal",
      /^\/api\/v1\//,
      ["allowed.test"],
      { timeoutMs: 2000, maxBytes: 1024 },
    );
    const fallback = await FALLBACKIMAGES.normal();
    expect(result.equals(fallback)).toBe(true);
  });

  it("falls back when protocol is not http/https", async () => {
    const result = await fetchImage(
      "ftp://allowed.test/image.jpg",
      assetDir,
      "localhost",
      "normal",
      /^\/api\/v1\//,
      ["allowed.test"],
      { timeoutMs: 2000, maxBytes: 1024 },
    );
    const fallback = await FALLBACKIMAGES.normal();
    expect(result.equals(fallback)).toBe(true);
  });

  it("reads local image when URL matches website host", async () => {
    const localUrl = "http://localhost/api/v1/noimage.jpg";
    const result = await fetchImage(
      localUrl,
      assetDir,
      "localhost",
      "normal",
      /^\/api\/v1\//,
      ["allowed.test"],
      { timeoutMs: 2000, maxBytes: 1024 },
    );
    const localFile = await readLocalImage("noimage.jpg", assetDir, "normal");
    expect(result.equals(localFile)).toBe(true);
  });

  it("falls back when local file missing", async () => {
    const fallback = await FALLBACKIMAGES.normal();
    const result = await readLocalImage("missing.jpg", assetDir, "normal");
    expect(result.equals(fallback)).toBe(true);
  });

  it("returns jpeg when format is unsupported", async () => {
    const app = createApp();
    const response = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "noimage.jpg", format: "unknown" })
      .parse(bufferParser);

    expect(response.status).toBe(200);
    expect(response.headers["content-type"]).toBe(mimeTypes.jpeg);
  });

  it("returns fallback on processing error", async () => {
    const app = express();
    app.get(
      "/api/v1/pixel/serve",
      registerServe({
        baseDir: assetDir,
        cacheControl: "public, max-age=60",
        allowedNetworkList: ["allowed.test"],
        websiteURL: "localhost",
      }),
    );

    vi.spyOn(sharp.prototype, "toBuffer").mockRejectedValueOnce(
      new Error("sharp fail"),
    );

    const response = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "noimage.jpg", format: "jpeg" })
      .parse(bufferParser);

    expect(response.status).toBe(200);
    expect(response.headers["content-type"]).toBe(mimeTypes.jpeg);
    expect(response.body.length).toBeGreaterThan(0);
  });

  it("returns fallback when fallback image read fails", async () => {
    const app = createApp();
    const fallbackSpy = vi
      .spyOn(FALLBACKIMAGES, "normal")
      .mockRejectedValueOnce(new Error("fallback fail"));
    const toBufferSpy = vi
      .spyOn(sharp.prototype, "toBuffer")
      .mockRejectedValueOnce(new Error("sharp fail"));

    const response = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "noimage.jpg", format: "jpeg" })
      .parse(bufferParser);

    expect(response.status).toBe(500); // next(error) should surface when both pipelines fail
    fallbackSpy.mockRestore();
    toBufferSpy.mockRestore();
  });

  it("serves default fallback when src missing", async () => {
    const onComplete = vi.fn();
    const app = express();
    app.get(
      "/api/v1/pixel/serve",
      registerServe({
        baseDir: assetDir,
        cacheControl: "public, max-age=60",
        allowedNetworkList: ["allowed.test"],
        websiteURL: "localhost",
        onComplete,
      }),
    );
    const response = await request(app).get("/api/v1/pixel/serve").query({});

    expect(response.status).toBe(200);
    expect(response.headers["content-type"]).toBe(mimeTypes.jpeg);
    expect(response.body.length).toBeGreaterThan(0);
    // Distinct soft-fallback trigger from the missing-local-file case covered
    // elsewhere: resolveBuffer's very first branch (no src at all) marks the
    // fallback directly, before ever calling readLocalImage/fetchImage.
    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(
      (onComplete.mock.calls[0]![0] as { fallback: boolean }).fallback,
    ).toBe(true);
  });

  it("serves image without resize when dimensions not specified", async () => {
    const app = createApp();
    const response = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "noimage.jpg", format: "jpeg" })
      .parse(bufferParser);

    expect(response.status).toBe(200);
    expect(response.headers["content-type"]).toBe(mimeTypes.jpeg);
  });

  it("serves image with only width specified", async () => {
    const app = createApp();
    const response = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "noimage.jpg", width: 200, format: "jpeg" })
      .parse(bufferParser);

    expect(response.status).toBe(200);
    expect(response.headers["content-type"]).toBe(mimeTypes.jpeg);
  });

  it("serves image with only height specified", async () => {
    const app = createApp();
    const response = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "noimage.jpg", height: 200, format: "jpeg" })
      .parse(bufferParser);

    expect(response.status).toBe(200);
    expect(response.headers["content-type"]).toBe(mimeTypes.jpeg);
  });

  it("handles custom quality setting", async () => {
    const app = createApp();
    const response = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "noimage.jpg", quality: 50, format: "webp" })
      .parse(bufferParser);

    expect(response.status).toBe(200);
    expect(response.headers["content-type"]).toBe(mimeTypes.webp);
  });

  it("uses idHandler when provided", async () => {
    const app = express();
    const idHandler = vi.fn((id: string) => `processed-${id}`);
    const getUserFolder = vi.fn(async (_req: unknown, id?: string) =>
      id ? assetDir : "/tmp",
    );

    app.get(
      "/api/v1/pixel/serve",
      registerServe({
        baseDir: "/tmp",
        idHandler,
        getUserFolder,
      }),
    );

    const response = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "noavatar.png", folder: "private", userId: "123" })
      .parse(bufferParser);

    expect(idHandler).toHaveBeenCalledWith("123");
    expect(getUserFolder).toHaveBeenCalled();
    expect(response.status).toBe(200);
  });

  it("serves with default cache control when not specified", async () => {
    const app = express();
    app.get(
      "/api/v1/pixel/serve",
      registerServe({
        baseDir: assetDir,
      }),
    );

    const response = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "noimage.jpg", format: "jpeg" })
      .parse(bufferParser);

    expect(response.status).toBe(200);
    expect(response.headers["cache-control"]).toBe(
      "public, max-age=86400, stale-while-revalidate=604800",
    );
  });

  it("serves without custom etag when etag is disabled", async () => {
    const app = express();
    app.get(
      "/api/v1/pixel/serve",
      registerServe({
        baseDir: assetDir,
        etag: false,
      }),
    );

    const response = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "noimage.jpg", format: "jpeg" })
      .parse(bufferParser);

    expect(response.status).toBe(200);
    // Express must not add one of its own either, as it does in `res.send`.
    expect(response.headers.etag).toBeUndefined();
  });

  it("serves avatar image with fallback", async () => {
    const app = createApp();
    const response = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "missing-avatar.jpg", type: "avatar", format: "png" })
      .parse(bufferParser);

    expect(response.status).toBe(200);
    expect(response.headers["content-type"]).toBe(mimeTypes.png);
  });

  it("handles avif format", async () => {
    const app = createApp();
    const response = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "noimage.jpg", format: "avif" })
      .parse(bufferParser);

    expect(response.status).toBe(200);
    expect(response.headers["content-type"]).toBe(mimeTypes.avif);
  });

  it("handles png format", async () => {
    const app = createApp();
    const response = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "noavatar.png", format: "png" })
      .parse(bufferParser);

    expect(response.status).toBe(200);
    expect(response.headers["content-type"]).toBe(mimeTypes.png);
  });

  it("private folder without getUserFolder uses baseDir", async () => {
    const app = express();
    app.get(
      "/api/v1/pixel/serve",
      registerServe({
        baseDir: assetDir,
      }),
    );

    const response = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "noimage.jpg", folder: "private", userId: "123" })
      .parse(bufferParser);

    expect(response.status).toBe(200);
  });

  it("clamps dimensions to the operator min/max bounds", async () => {
    const app = express();
    app.get(
      "/api/v1/pixel/serve",
      registerServe({
        baseDir: assetDir,
        minWidth: 100,
        maxWidth: 500,
        minHeight: 100,
        maxHeight: 500,
      }),
    );

    // Both requested dimensions lie INSIDE the framework's hard [50, 4000]
    // window — so `userDataSchema` accepts them and the request actually
    // reaches `renderUserData`'s clamp() step — but OUTSIDE the operator
    // bounds above: width 60 is below minWidth 100 → clamped UP to 100;
    // height 2000 is above maxHeight 500 → clamped DOWN to 500. (A width of
    // 10, as this test previously used, would instead be rejected by
    // `userDataSchema`'s absolute 50-px floor BEFORE clamp() ever runs, so
    // the request would serve the unresized 500×500 fallback image — which
    // vacuously satisfies a loose `<= 500` assertion without ever exercising
    // clamping.) The source asset `noimage.jpg` is 500×500, so the cover-fit
    // resize genuinely produces EXACTLY 100×500 with no enlargement.
    const response = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "noimage.jpg", width: 60, height: 2000, format: "jpeg" })
      .parse(bufferParser);

    expect(response.status).toBe(200);
    const metadata = await sharp(response.body).metadata();
    // Assert the EXACT clamped output dimensions (not a loose bound): 60 was
    // clamped up to minWidth 100, 2000 was clamped down to maxHeight 500.
    expect(metadata.width).toBe(100);
    expect(metadata.height).toBe(500);
  });

  it("serves avatar fallback when src is empty and type is avatar", async () => {
    const app = createApp();
    const response = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "", type: "avatar" })
      .parse(bufferParser);

    expect(response.status).toBe(200);
    expect(response.headers["content-type"]).toBe(mimeTypes.jpeg);
  });

  it("serves normal fallback when src is empty and type is unspecified", async () => {
    const app = createApp();
    const response = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "" })
      .parse(bufferParser);

    expect(response.status).toBe(200);
    expect(response.headers["content-type"]).toBe(mimeTypes.jpeg);
  });

  it("fallback for empty src fires from pixel.ts, NOT from schema rejection (Task 13)", async () => {
    // Task 13 regression: the schema accepts `src = ""` without throwing, so
    // the request must reach the in-pipeline `if (!userData.src)` branch
    // that serves the fallback. If the schema had rejected empty src, the
    // onError hook would fire with `phase: "validation"`. With the relaxed
    // schema, no validation phase is reported — only the normal happy path
    // continues and the empty-src branch returns the fallback buffer.
    const onError = vi.fn();
    const app = express();
    app.get(
      "/api/v1/pixel/serve",
      registerServe({
        baseDir: assetDir,
        onError,
      }),
    );

    const response = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "" })
      .parse(bufferParser);

    expect(response.status).toBe(200);
    expect(response.headers["content-type"]).toBe(mimeTypes.jpeg);
    // No validation/schema-phase errors must be reported — the schema let
    // the empty string through and pixel.ts's empty-src branch did the work.
    const validationErrors = onError.mock.calls.filter((c) => {
      const phase = (c[1] as { phase: string }).phase;
      return phase === "validation" || phase === "schema";
    });
    expect(validationErrors).toEqual([]);
  });

  it("fallback for absent src fires from pixel.ts, NOT from schema rejection (Task 13)", async () => {
    // Same as above but with the `src` query parameter completely absent.
    const onError = vi.fn();
    const app = express();
    app.get(
      "/api/v1/pixel/serve",
      registerServe({
        baseDir: assetDir,
        onError,
      }),
    );

    const response = await request(app)
      .get("/api/v1/pixel/serve")
      .parse(bufferParser);

    expect(response.status).toBe(200);
    expect(response.headers["content-type"]).toBe(mimeTypes.jpeg);
    const validationErrors = onError.mock.calls.filter((c) => {
      const phase = (c[1] as { phase: string }).phase;
      return phase === "validation" || phase === "schema";
    });
    expect(validationErrors).toEqual([]);
  });

  it("generates deterministic ETag for same input", async () => {
    const app = createApp();
    const query = { src: "noimage.jpg", width: 100, format: "jpeg" };

    const first = await request(app)
      .get("/api/v1/pixel/serve")
      .query(query)
      .parse(bufferParser);

    const second = await request(app)
      .get("/api/v1/pixel/serve")
      .query(query)
      .parse(bufferParser);

    expect(first.headers.etag).toBeDefined();
    expect(first.headers.etag).toBe(second.headers.etag);
  });

  it("generates different ETag for different quality", async () => {
    const app = createApp();

    const low = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "noimage.jpg", quality: 20, format: "jpeg" })
      .parse(bufferParser);

    const high = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "noimage.jpg", quality: 95, format: "jpeg" })
      .parse(bufferParser);

    expect(low.headers.etag).toBeDefined();
    expect(high.headers.etag).toBeDefined();
    expect(low.headers.etag).not.toBe(high.headers.etag);
  });

  it("sets Content-Disposition header with correct filename", async () => {
    const app = createApp();
    const response = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "noimage.jpg", format: "webp" })
      .parse(bufferParser);

    expect(response.headers["content-disposition"]).toBe(
      "inline; filename=\"noimage.webp\"; filename*=UTF-8''noimage.webp",
    );
  });

  it("sets Content-Length header matching body size", async () => {
    const app = createApp();
    const response = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "noimage.jpg", format: "jpeg" })
      .parse(bufferParser);

    expect(Number(response.headers["content-length"])).toBe(
      response.body.length,
    );
  });

  it("handles getUserFolder returning empty string", async () => {
    const app = express();
    const getUserFolder = vi.fn(async () => "");
    app.get(
      "/api/v1/pixel/serve",
      registerServe({
        baseDir: assetDir,
        getUserFolder,
      }),
    );

    const response = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "noimage.jpg", folder: "private", userId: "123" })
      .parse(bufferParser);

    expect(getUserFolder).toHaveBeenCalled();
    // Empty string is falsy, so baseDir should remain unchanged
    expect(response.status).toBe(200);
  });

  it("uses correct fallback type when avatar request fails in catch block", async () => {
    const app = express();
    app.get(
      "/api/v1/pixel/serve",
      registerServe({
        baseDir: assetDir,
      }),
    );

    vi.spyOn(sharp.prototype, "toBuffer").mockRejectedValueOnce(
      new Error("processing fail"),
    );

    const response = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "noimage.jpg", type: "avatar", format: "jpeg" })
      .parse(bufferParser);

    // The outer catch serves the pre-encoded AVATAR fallback asset
    // (`noavatar.png`) VERBATIM — no Sharp re-encode — so BOTH the served
    // body and the Content-Type must reflect that PNG asset, not the normal
    // JPEG fallback. Asserting the actual response BYTES (not just the
    // header) is what lets this test catch a regression in the
    // avatar-vs-normal fallback selection: the previous header-only assertion
    // passed identically whether or not that selection worked, because the
    // header was hardcoded.
    expect(response.status).toBe(200);
    expect(response.headers["content-type"]).toBe(mimeTypes.png);
    const avatarFallback = await FALLBACKIMAGES.avatar();
    const normalFallback = await FALLBACKIMAGES.normal();
    expect(avatarFallback.equals(response.body)).toBe(true);
    expect(normalFallback.equals(response.body)).toBe(false);
  });

  it("handles custom cacheControl value in response", async () => {
    const app = express();
    app.get(
      "/api/v1/pixel/serve",
      registerServe({
        baseDir: assetDir,
        cacheControl: "private, no-cache",
      }),
    );

    const response = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "noimage.jpg", format: "jpeg" })
      .parse(bufferParser);

    expect(response.status).toBe(200);
    expect(response.headers["cache-control"]).toBe("private, no-cache");
  });

  it("processes image without resize when only format specified", async () => {
    const app = createApp();
    const response = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "noimage.jpg", format: "png" })
      .parse(bufferParser);

    expect(response.status).toBe(200);
    expect(response.headers["content-type"]).toBe(mimeTypes.png);
    // Verify the image is valid by reading metadata
    const metadata = await sharp(response.body).metadata();
    expect(metadata.format).toBe("png");
  });

  it("converts between formats correctly", async () => {
    const app = createApp();
    // Request a JPEG image as WebP
    const response = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "noimage.jpg", format: "webp", width: 100, height: 100 })
      .parse(bufferParser);

    expect(response.status).toBe(200);
    expect(response.headers["content-type"]).toBe(mimeTypes.webp);
    const metadata = await sharp(response.body).metadata();
    expect(metadata.format).toBe("webp");
  });

  it("sanitizes special characters in Content-Disposition filename", async () => {
    const app = createApp();
    const response = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: 'image"with"quotes.jpg', format: "jpeg" })
      .parse(bufferParser);

    expect(response.status).toBe(200);
    const disposition = response.headers["content-disposition"] as string;
    expect(disposition).toBeDefined();
    // ASCII fallback strips quotes/backslashes/controls to underscores. The
    // RFC 5987 `filename*=UTF-8''...` parameter percent-encodes the original
    // quotes (%22) so the unicode round-trip stays faithful.
    expect(disposition).toMatch(/filename="image_with_quotes\.jpeg"/);
    expect(disposition).toMatch(
      /filename\*=UTF-8''image%22with%22quotes\.jpeg/,
    );
  });

  it("falls back to baseDir when getUserFolder times out", async () => {
    const app = express();
    // getUserFolder returns a promise that never resolves
    const getUserFolder = vi.fn(() => new Promise<string>(() => {}));
    app.get(
      "/api/v1/pixel/serve",
      registerServe({
        baseDir: assetDir,
        getUserFolder,
        requestTimeoutMs: 100,
      }),
    );

    const response = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "noimage.jpg", folder: "private", userId: "123" })
      .parse(bufferParser);

    expect(getUserFolder).toHaveBeenCalled();
    // Should still respond using baseDir as fallback after timeout
    expect(response.status).toBe(200);
    expect(response.headers["content-type"]).toBe(mimeTypes.jpeg);
  });

  it("treats 'httpfoo' as a local path, not as a URL", async () => {
    const app = createApp();
    // "httpfoo" starts with "http" but not "http://" so it should be a local path
    const response = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "httpfoo", format: "jpeg" })
      .parse(bufferParser);

    expect(response.status).toBe(200);
    expect(response.headers["content-type"]).toBe(mimeTypes.jpeg);
    // Should serve fallback since the local file doesn't exist
    expect(response.body.length).toBeGreaterThan(0);
    // Verify axios was not called — this was not treated as a network request
    expect(axios.get).not.toHaveBeenCalled();
  });

  it("returns fallback for http:// src with blocked host", async () => {
    const app = createApp();
    const response = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "http://blocked.test/image.jpg", format: "jpeg" })
      .parse(bufferParser);

    expect(response.status).toBe(200);
    expect(response.headers["content-type"]).toBe(mimeTypes.jpeg);
    expect(response.body.length).toBeGreaterThan(0);
  });

  it("returns fallback for https:// src with blocked host", async () => {
    const app = createApp();
    const response = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "https://blocked.test/image.png", format: "jpeg" })
      .parse(bufferParser);

    expect(response.status).toBe(200);
    expect(response.headers["content-type"]).toBe(mimeTypes.jpeg);
    expect(response.body.length).toBeGreaterThan(0);
  });

  it("rejects format=svg at validation and serves the jpeg fallback", async () => {
    const app = createApp();
    const response = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "noimage.jpg", format: "svg" })
      .parse(bufferParser);

    expect(response.status).toBe(200);
    // unsupported format falls through to the default "jpeg" branch
    expect(response.headers["content-type"]).toBe(mimeTypes.jpeg);
  });

  it("rejects SVG input buffers when allowSvgInput is false (server-internal)", async () => {
    // Smuggle an SVG into the pipeline by labelling the response as a PNG so
    // fetchImage doesn't reject it on MIME type. The magic-byte sniffer must
    // still flag it and bail to fallback.
    vi.mocked(axios.get).mockResolvedValue({
      data: Buffer.from(
        "<svg xmlns='http://www.w3.org/2000/svg' width='10' height='10'><circle r='5'/></svg>",
      ),
      headers: { "content-type": "image/png" }, // lie about content-type
      status: 200,
      statusText: "OK",
      config: {},
    });

    const app = express();
    app.get(
      "/api/v1/pixel/serve",
      registerServe({
        baseDir: assetDir,
        allowedNetworkList: ["allowed.test"],
      }),
    );

    const response = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "https://allowed.test/bomb.svg", format: "png" })
      .parse(bufferParser);

    // The SVG-sniffer should reject the input, the catch should serve the
    // JPEG fallback regardless of the requested format.
    expect(response.status).toBe(200);
    expect(response.headers["content-type"]).toBe(mimeTypes.jpeg);
  });

  it("rejects SVG content-type from network at the fetch layer", async () => {
    // Even allowSvgInput=true cannot help here because mimeTypes no longer
    // includes image/svg+xml.
    vi.mocked(axios.get).mockResolvedValue({
      data: Buffer.from("<svg></svg>"),
      headers: { "content-type": "image/svg+xml" },
      status: 200,
      statusText: "OK",
      config: {},
    });

    const app = express();
    app.get(
      "/api/v1/pixel/serve",
      registerServe({
        baseDir: assetDir,
        allowedNetworkList: ["allowed.test"],
        allowSvgInput: true,
      }),
    );

    const response = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "https://allowed.test/x.svg", format: "png" })
      .parse(bufferParser);

    // fetch returns the normal fallback (JPEG bytes) which then encodes to PNG.
    expect(response.status).toBe(200);
    expect(response.headers["content-type"]).toBe(mimeTypes.png);
  });

  it("looksLikeSvg detects SVG, XML-prolog SVG, BOM SVG, comment-prefixed, and rejects PNG", async () => {
    expect(looksLikeSvg(Buffer.from("<svg></svg>"))).toBe(true);
    expect(
      looksLikeSvg(Buffer.from("<?xml version='1.0'?>\n<svg xmlns='x'></svg>")),
    ).toBe(true);
    // XML prolog WITHOUT SVG content
    expect(looksLikeSvg(Buffer.from("<?xml version='1.0'?>\n<root/>"))).toBe(
      false,
    );
    // Comment-only prefix containing SVG
    expect(looksLikeSvg(Buffer.from("<!-- comment -->\n<svg></svg>"))).toBe(
      true,
    );
    // Comment-only without SVG
    expect(looksLikeSvg(Buffer.from("<!-- comment --><div/>"))).toBe(false);
    // BOM-prefixed
    const bom = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from("<svg></svg>"),
    ]);
    expect(looksLikeSvg(bom)).toBe(true);
    expect(
      looksLikeSvg(
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      ),
    ).toBe(false);
    expect(looksLikeSvg(Buffer.alloc(0))).toBe(false);
    // null buffer
    expect(looksLikeSvg(null as unknown as Buffer)).toBe(false);
  });

  it("respects allowSvgInput=true and passes SVG buffers through", async () => {
    expect(looksLikeSvg(Buffer.from("<svg></svg>"))).toBe(true);
    // Sanity: the option exists and parses; the integration path that
    // actually decodes SVG via libvips is not exercised here because the
    // server's fetch layer no longer accepts image/svg+xml MIME.
    const app = express();
    app.get(
      "/api/v1/pixel/serve",
      registerServe({
        baseDir: assetDir,
        allowSvgInput: true,
      }),
    );
    const response = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "noimage.jpg", format: "jpeg" })
      .parse(bufferParser);
    expect(response.status).toBe(200);
  });

  it("resolveBuffer returns avatar fallback when src is missing and type=avatar", async () => {
    const app = createApp();
    const response = await request(app)
      .get("/api/v1/pixel/serve")
      // src is intentionally omitted; schema defaults src to placeholder,
      // but type=avatar exercises the userData.type branch in resolveBuffer
      .query({ type: "avatar" })
      .parse(bufferParser);
    expect(response.status).toBe(200);
  });

  it("rejects images that exceed maxInputPixels via the metadata peek", async () => {
    const app = express();
    app.get(
      "/api/v1/pixel/serve",
      registerServe({
        baseDir: assetDir,
        // ridiculously low budget: any real image (including the fallback)
        // exceeds 4 pixels and must be rejected
        maxInputPixels: 4,
      }),
    );

    const response = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "noimage.jpg", format: "jpeg" })
      .parse(bufferParser);

    // We still respond 200 with the fallback (which is read fresh by the
    // catch block without the pixel cap).
    expect(response.status).toBe(200);
    expect(response.headers["content-type"]).toBe(mimeTypes.jpeg);
    expect(response.body.length).toBeGreaterThan(0);
  });

  it("rejects buffers that Sharp's metadata flags as svg", async () => {
    // Mock readLocalImage by feeding raw SVG bytes through a real fetch.
    // Easiest: stand up a server pointing at a folder that contains SVG, but
    // since assets/ has no SVG, we'll re-use the magic-byte detector path.
    // (This duplicates the looksLikeSvg test but verifies the integration.)
    const app = express();
    app.get(
      "/api/v1/pixel/serve",
      registerServe({
        baseDir: assetDir,
        allowedNetworkList: ["allowed.test"],
      }),
    );

    vi.mocked(axios.get).mockResolvedValue({
      data: Buffer.from("<?xml version='1.0'?><svg xmlns='x'></svg>"),
      headers: { "content-type": "image/svg+xml" },
      status: 200,
      statusText: "OK",
      config: {},
    });

    const response = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "https://allowed.test/bomb.svg", format: "jpeg" })
      .parse(bufferParser);

    expect(response.status).toBe(200);
    expect(response.headers["content-type"]).toBe(mimeTypes.jpeg);
  });
});

describe("defaultQuality actually governs (Phase 5)", () => {
  it("encodes at the configured defaultQuality when the request omits quality", async () => {
    const app = express();
    app.get(
      "/api/v1/pixel/serve",
      registerServe({ baseDir: assetDir, defaultQuality: 60 }),
    );
    const toFormatSpy = vi.spyOn(sharp.prototype, "toFormat");

    const response = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "noimage.jpg", format: "jpeg" })
      .parse(bufferParser);

    expect(response.status).toBe(200);
    expect(toFormatSpy).toHaveBeenCalledWith(
      "jpeg",
      expect.objectContaining({ quality: 60 }),
    );
    toFormatSpy.mockRestore();
  });

  it("still encodes at 80 when defaultQuality is left at its own default", async () => {
    const app = createApp();
    const toFormatSpy = vi.spyOn(sharp.prototype, "toFormat");

    const response = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "noimage.jpg", format: "jpeg" })
      .parse(bufferParser);

    expect(response.status).toBe(200);
    expect(toFormatSpy).toHaveBeenCalledWith(
      "jpeg",
      expect.objectContaining({ quality: 80 }),
    );
    toFormatSpy.mockRestore();
  });
});

describe("idHandler safety", () => {
  it("falls back to raw userId when idHandler throws synchronously", async () => {
    const getUserFolder = vi.fn(async (_req: unknown, id?: string) => {
      // Asserting we received the raw value, not "[object Promise]" or similar.
      expect(id).toBe("raw-id");
      return assetDir;
    });
    const idHandler = vi.fn(() => {
      throw new Error("boom");
    });
    const app = express();
    app.get(
      "/api/v1/pixel/serve",
      registerServe({ baseDir: assetDir, idHandler, getUserFolder }),
    );

    const response = await request(app)
      .get("/api/v1/pixel/serve")
      .query({
        src: "noavatar.png",
        folder: "private",
        userId: "raw-id",
        format: "png",
      })
      .parse(bufferParser);

    expect(idHandler).toHaveBeenCalledWith("raw-id");
    expect(getUserFolder).toHaveBeenCalled();
    expect(response.status).toBe(200);
    expect(response.headers["content-type"]).toBe(mimeTypes.png);
  });

  it("falls back to raw userId when idHandler returns a non-string value", async () => {
    const seen: (string | undefined)[] = [];
    const getUserFolder = vi.fn(async (_req: unknown, id?: string) => {
      seen.push(id);
      return assetDir;
    });
    // Lie about the return type to simulate a misbehaving consumer that
    // returns a number/object/undefined despite the signature.
    const idHandler = vi.fn(() => 12345 as unknown as string);
    const app = express();
    app.get(
      "/api/v1/pixel/serve",
      registerServe({ baseDir: assetDir, idHandler, getUserFolder }),
    );

    const response = await request(app)
      .get("/api/v1/pixel/serve")
      .query({
        src: "noimage.jpg",
        folder: "private",
        userId: "abc",
        format: "jpeg",
      })
      .parse(bufferParser);

    expect(idHandler).toHaveBeenCalledWith("abc");
    expect(seen).toEqual(["abc"]);
    expect(response.status).toBe(200);
  });

  it("awaits async idHandler resolutions and uses the transformed id", async () => {
    const seen: (string | undefined)[] = [];
    const idHandler = vi.fn(async (id: string) => `async-${id}`);
    const getUserFolder = vi.fn(async (_req: unknown, id?: string) => {
      seen.push(id);
      return assetDir;
    });
    const app = express();
    app.get(
      "/api/v1/pixel/serve",
      registerServe({ baseDir: assetDir, idHandler, getUserFolder }),
    );

    const response = await request(app)
      .get("/api/v1/pixel/serve")
      .query({
        src: "noimage.jpg",
        folder: "private",
        userId: "u1",
        format: "jpeg",
      })
      .parse(bufferParser);

    expect(idHandler).toHaveBeenCalledWith("u1");
    expect(seen).toEqual(["async-u1"]);
    expect(response.status).toBe(200);
  });

  it("falls back to raw userId when async idHandler rejects", async () => {
    const seen: (string | undefined)[] = [];
    const idHandler = vi.fn(async () => {
      throw new Error("async fail");
    });
    const getUserFolder = vi.fn(async (_req: unknown, id?: string) => {
      seen.push(id);
      return assetDir;
    });
    const app = express();
    app.get(
      "/api/v1/pixel/serve",
      registerServe({ baseDir: assetDir, idHandler, getUserFolder }),
    );

    const response = await request(app)
      .get("/api/v1/pixel/serve")
      .query({
        src: "noimage.jpg",
        folder: "private",
        userId: "u2",
        format: "jpeg",
      })
      .parse(bufferParser);

    expect(idHandler).toHaveBeenCalledWith("u2");
    expect(seen).toEqual(["u2"]);
    expect(response.status).toBe(200);
  });

  it("times out a slow idHandler under idHandlerTimeoutMs and uses raw id", async () => {
    const seen: (string | undefined)[] = [];
    const idHandler = vi.fn(() => new Promise<string>(() => undefined));
    const getUserFolder = vi.fn(async (_req: unknown, id?: string) => {
      seen.push(id);
      return assetDir;
    });
    const app = express();
    app.get(
      "/api/v1/pixel/serve",
      registerServe({
        baseDir: assetDir,
        idHandler,
        getUserFolder,
        idHandlerTimeoutMs: 50,
        requestTimeoutMs: 5000,
      }),
    );

    const response = await request(app)
      .get("/api/v1/pixel/serve")
      .query({
        src: "noimage.jpg",
        folder: "private",
        userId: "u3",
        format: "jpeg",
      })
      .parse(bufferParser);

    expect(idHandler).toHaveBeenCalledWith("u3");
    expect(seen).toEqual(["u3"]);
    expect(response.status).toBe(200);
  });

  it("uses requestTimeoutMs when idHandlerTimeoutMs is unset", async () => {
    const seen: (string | undefined)[] = [];
    const idHandler = vi.fn(() => new Promise<string>(() => undefined));
    const getUserFolder = vi.fn(async (_req: unknown, id?: string) => {
      seen.push(id);
      return assetDir;
    });
    const app = express();
    app.get(
      "/api/v1/pixel/serve",
      registerServe({
        baseDir: assetDir,
        idHandler,
        getUserFolder,
        requestTimeoutMs: 60,
      }),
    );

    const response = await request(app)
      .get("/api/v1/pixel/serve")
      .query({
        src: "noimage.jpg",
        folder: "private",
        userId: "u4",
        format: "jpeg",
      })
      .parse(bufferParser);

    expect(seen).toEqual(["u4"]);
    expect(response.status).toBe(200);
  });
});

describe("EXIF auto-orient applied before resize", () => {
  it("produces correct output dimensions for an EXIF orientation=6 portrait JPEG", async () => {
    // Build a tagged source: 200x400 image authored upright, then encoded
    // with EXIF orientation=6 ("rotate 90 CW"). Visually this is a 400x200
    // image.
    const baseBuffer = await sharp({
      create: {
        width: 200,
        height: 400,
        channels: 3,
        background: { r: 255, g: 0, b: 0 },
      },
    })
      .jpeg()
      .toBuffer();

    const tagged = await sharp(baseBuffer)
      .withMetadata({ orientation: 6 })
      .jpeg()
      .toBuffer();

    const meta = await sharp(tagged).metadata();
    expect(meta.orientation).toBe(6);
    // Raw raster is still 200x400 before rotation.
    expect(meta.width).toBe(200);
    expect(meta.height).toBe(400);

    // Request a SINGLE dimension (width only, no height) rather than a
    // square target. A square width+height request is vacuous here:
    // `fit: cover` crops to fill the exact box regardless of source
    // orientation, so both the raw 200x400 raster and the rotated 400x200
    // one land on the same output size whether or not `.rotate()` actually
    // ran -- the old assertion passed even with rotation silently dropped.
    // With only `width` supplied, Sharp instead scales proportionally to
    // the source aspect ratio, so the two orderings diverge and become
    // observable: rotate-before-resize operates on the post-rotation
    // 400x200 raster (height = 100 * 200/400 = 50), while a regression that
    // drops `.rotate()` would resize the raw 200x400 raster instead
    // (height = 100 * 400/200 = 200).
    const expected = await sharp(tagged)
      .rotate()
      .resize({
        width: 100,
        fit: sharp.fit.cover,
        withoutEnlargement: true,
      })
      .jpeg()
      .toBuffer();
    const expectedMeta = await sharp(expected).metadata();
    // Empirically confirmed against this fixture: correct (rotate-before-
    // resize) output is 100x50.
    expect(expectedMeta.width).toBe(100);
    expect(expectedMeta.height).toBe(50);

    // Now run the buffer through the middleware end-to-end and confirm the
    // visible output also reads as 100x50, proving rotate() ran before
    // resize() in the pipeline (a dropped `.rotate()` would yield 100x200).
    const fsmod = await import("node:fs/promises");
    const tmpDir = await fsmod.mkdtemp(
      path.join(tmpdir(), "pixel-serve-exif-"),
    );
    const tmpFile = path.join(tmpDir, "portrait-orient6.jpg");
    await fsmod.writeFile(tmpFile, tagged);

    try {
      const app = express();
      app.get("/api/v1/pixel/serve", registerServe({ baseDir: tmpDir }));

      const response = await request(app)
        .get("/api/v1/pixel/serve")
        .query({
          src: "portrait-orient6.jpg",
          width: 100,
          format: "jpeg",
        })
        .parse(bufferParser);

      expect(response.status).toBe(200);
      const outMeta = await sharp(response.body).metadata();
      expect(outMeta.format).toBe("jpeg");
      expect(outMeta.width).toBe(100);
      expect(outMeta.height).toBe(50);
      // Sharp's rotate() always strips EXIF orientation; the output should
      // carry the default orientation (undefined or 1).
      expect(
        outMeta.orientation === undefined || outMeta.orientation === 1,
      ).toBe(true);
    } finally {
      await fsmod.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("getUserFolderRootDir containment (Task 18)", () => {
  // Build a controlled subdirectory tree once per test to validate the
  // realpath + path.relative containment check used by the middleware.
  const buildTempRoot = async (): Promise<{
    rootDir: string;
    insideDir: string;
    outsideDir: string;
    cleanup: () => Promise<void>;
  }> => {
    const fsmod = await import("node:fs/promises");
    const osmod = await import("node:os");
    const rootDir = await fsmod.mkdtemp(
      path.join(osmod.tmpdir(), "pixel-serve-rootdir-"),
    );
    const insideDir = path.join(rootDir, "users", "valid");
    await fsmod.mkdir(insideDir, { recursive: true });
    const outsideDir = await fsmod.mkdtemp(
      path.join(osmod.tmpdir(), "pixel-serve-escape-"),
    );
    // Drop a recognisable image into the inside dir so we can prove which
    // baseDir the middleware actually used.
    await fsmod.copyFile(
      path.join(assetDir, "noimage.jpg"),
      path.join(insideDir, "noimage.jpg"),
    );
    // And a different image into the outside dir for the negative case.
    await fsmod.copyFile(
      path.join(assetDir, "noavatar.png"),
      path.join(outsideDir, "noimage.jpg"),
    );
    return {
      rootDir,
      insideDir,
      outsideDir,
      cleanup: async (): Promise<void> => {
        await fsmod.rm(rootDir, { recursive: true, force: true });
        await fsmod.rm(outsideDir, { recursive: true, force: true });
      },
    };
  };

  it("allows getUserFolder paths inside getUserFolderRootDir", async () => {
    const { rootDir, insideDir, cleanup } = await buildTempRoot();
    try {
      const onError = vi.fn();
      const getUserFolder = vi.fn(async () => insideDir);
      const app = express();
      app.get(
        "/api/v1/pixel/serve",
        registerServe({
          baseDir: assetDir,
          getUserFolder,
          getUserFolderRootDir: rootDir,
          onError,
        }),
      );
      const response = await request(app)
        .get("/api/v1/pixel/serve")
        .query({
          src: "noimage.jpg",
          folder: "private",
          userId: "valid",
          format: "jpeg",
        })
        .parse(bufferParser);
      expect(response.status).toBe(200);
      expect(getUserFolder).toHaveBeenCalled();
      // No containment-failure error should have fired.
      const containmentErrors = onError.mock.calls.filter(
        (c) => (c[1] as { phase: string }).phase === "getUserFolder",
      );
      expect(containmentErrors).toHaveLength(0);
    } finally {
      await cleanup();
    }
  });

  it("falls back to the public baseDir when getUserFolder escapes via ../etc", async () => {
    const { rootDir, outsideDir, cleanup } = await buildTempRoot();
    try {
      const onError = vi.fn();
      // Pretend the user-supplied callback joined a malicious userId.
      // outsideDir resolves outside the configured root.
      const getUserFolder = vi.fn(async () => outsideDir);
      const app = express();
      app.get(
        "/api/v1/pixel/serve",
        registerServe({
          baseDir: assetDir,
          getUserFolder,
          getUserFolderRootDir: rootDir,
          onError,
        }),
      );
      const response = await request(app)
        .get("/api/v1/pixel/serve")
        .query({
          src: "noimage.jpg",
          folder: "private",
          userId: "malicious",
          format: "jpeg",
        })
        .parse(bufferParser);
      expect(response.status).toBe(200);
      expect(response.headers["content-type"]).toBe(mimeTypes.jpeg);
      expect(getUserFolder).toHaveBeenCalled();
      // The containment failure must surface through onError under the
      // `getUserFolder` phase, and the middleware must NOT have read from
      // outsideDir. We confirm the latter by checking the response body is
      // the noimage.jpg payload (from assetDir/the inside dir copy uses the
      // same source asset) — but the simpler invariant is that onError was
      // called with the expected phase.
      const containmentErrors = onError.mock.calls.filter(
        (c) => (c[1] as { phase: string }).phase === "getUserFolder",
      );
      expect(containmentErrors.length).toBeGreaterThan(0);
    } finally {
      await cleanup();
    }
  });

  it("falls back to the public baseDir when getUserFolder escapes via a symlink", async () => {
    if (process.platform === "win32") {
      // Symlink creation on Win32 requires admin or developer mode; treat
      // the symlink path as a soft skip when the symlink syscall fails.
    }
    const fsmod = await import("node:fs/promises");
    const { rootDir, outsideDir, cleanup } = await buildTempRoot();
    try {
      const linkPath = path.join(rootDir, "users", "escape");
      try {
        await fsmod.symlink(outsideDir, linkPath, "dir");
      } catch {
        // Cannot create symlinks on this platform — skip gracefully.
        return;
      }
      const onError = vi.fn();
      const getUserFolder = vi.fn(async () => linkPath);
      const app = express();
      app.get(
        "/api/v1/pixel/serve",
        registerServe({
          baseDir: assetDir,
          getUserFolder,
          getUserFolderRootDir: rootDir,
          onError,
        }),
      );
      const response = await request(app)
        .get("/api/v1/pixel/serve")
        .query({
          src: "noimage.jpg",
          folder: "private",
          userId: "escape",
          format: "jpeg",
        })
        .parse(bufferParser);
      expect(response.status).toBe(200);
      const containmentErrors = onError.mock.calls.filter(
        (c) => (c[1] as { phase: string }).phase === "getUserFolder",
      );
      expect(containmentErrors.length).toBeGreaterThan(0);
    } finally {
      await cleanup();
    }
  });

  it("works without getUserFolderRootDir (opt-in feature, backward compatible)", async () => {
    // When the option is unset, the framework MUST NOT call realpath /
    // validate containment. Any path returned by getUserFolder is accepted.
    const onError = vi.fn();
    const getUserFolder = vi.fn(async () => assetDir);
    const app = express();
    app.get(
      "/api/v1/pixel/serve",
      registerServe({
        baseDir: "/tmp", // any value — getUserFolder replaces it
        getUserFolder,
        onError,
      }),
    );
    const response = await request(app)
      .get("/api/v1/pixel/serve")
      .query({
        src: "noimage.jpg",
        folder: "private",
        userId: "u",
        format: "jpeg",
      })
      .parse(bufferParser);
    expect(response.status).toBe(200);
    expect(response.headers["content-type"]).toBe(mimeTypes.jpeg);
    const containmentErrors = onError.mock.calls.filter(
      (c) => (c[1] as { phase: string }).phase === "getUserFolder",
    );
    expect(containmentErrors).toHaveLength(0);
  });

  it("isInsideRoot helper allows the root itself and a descendant", async () => {
    const fsmod = await import("node:fs/promises");
    const osmod = await import("node:os");
    const root = await fsmod.mkdtemp(
      path.join(osmod.tmpdir(), "pixel-serve-iir-"),
    );
    try {
      const child = path.join(root, "sub");
      await fsmod.mkdir(child);
      expect(await isInsideRoot(root, root)).toBe(true);
      expect(await isInsideRoot(root, child)).toBe(true);
    } finally {
      await fsmod.rm(root, { recursive: true, force: true });
    }
  });

  it("isInsideRoot helper rejects sibling directories and empty inputs (Task 7 lexical containment)", async () => {
    // NOTE (Task 7): non-existent candidates inside the root are now ACCEPTED
    // via lexical containment so lazy per-user dirs can be evaluated before
    // they exist on disk. The earlier rejection on non-existent candidates
    // was a side effect of the dual-realpath check and is no longer the
    // correct behavior. See `pixel-serve-server/CHANGELOG.md` for Task 7
    // background and the dedicated "lazy-create" coverage below.
    const fsmod = await import("node:fs/promises");
    const osmod = await import("node:os");
    const root = await fsmod.mkdtemp(
      path.join(osmod.tmpdir(), "pixel-serve-iir-"),
    );
    const sibling = await fsmod.mkdtemp(
      path.join(osmod.tmpdir(), "pixel-serve-sibling-"),
    );
    try {
      expect(await isInsideRoot(root, sibling)).toBe(false);
      // Non-existent candidates inside the root pass the lexical check.
      expect(await isInsideRoot(root, path.join(root, "does-not-exist"))).toBe(
        true,
      );
      expect(await isInsideRoot("", root)).toBe(false);
      expect(await isInsideRoot(root, "")).toBe(false);
    } finally {
      await fsmod.rm(root, { recursive: true, force: true });
      await fsmod.rm(sibling, { recursive: true, force: true });
    }
  });
});

describe("query schema robustness (Task 25)", () => {
  it("serves a fallback when src arrives as an array (?src[]=a&src[]=b)", async () => {
    const onError = vi.fn();
    const app = express();
    app.get(
      "/api/v1/pixel/serve",
      registerServe({ baseDir: assetDir, onError }),
    );
    // supertest's query() with an array produces ?src[]=a&src[]=b. Express
    // parses this into an array, which the schema must reject cleanly.
    const response = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ "src[]": ["a", "b"], format: "jpeg" })
      .parse(bufferParser);
    expect(response.status).toBe(200);
    expect(response.headers["content-type"]).toBe(mimeTypes.jpeg);
    const validationErrors = onError.mock.calls.filter(
      (c) => (c[1] as { phase: string }).phase === "validation",
    );
    expect(validationErrors.length).toBeGreaterThan(0);
  });

  it("serves a fallback when src arrives as a nested object (?src[key]=v)", async () => {
    const onError = vi.fn();
    const app = express();
    app.get(
      "/api/v1/pixel/serve",
      registerServe({ baseDir: assetDir, onError }),
    );
    const response = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ "src[key]": "value", format: "jpeg" })
      .parse(bufferParser);
    expect(response.status).toBe(200);
    expect(response.headers["content-type"]).toBe(mimeTypes.jpeg);
    const validationErrors = onError.mock.calls.filter(
      (c) => (c[1] as { phase: string }).phase === "validation",
    );
    expect(validationErrors.length).toBeGreaterThan(0);
  });
});

describe("deterministic ETag (Task 6)", () => {
  it("short-circuits with 304 BEFORE invoking Sharp when If-None-Match matches a pre-computed key", async () => {
    // Pre-compute the deterministic ETag for a request without ever issuing
    // it. We use the exported helpers to do so. Then send the request with
    // If-None-Match SET — the server must return 304 without touching Sharp.
    const sid = await buildSourceIdentifier("noimage.jpg", assetDir);
    expect(sid).not.toBeNull();
    const etag = buildDeterministicEtag(
      {
        src: "noimage.jpg",
        width: undefined,
        height: undefined,
        format: "jpeg",
        quality: 80,
        type: "normal",
        folder: "public",
        parsedUserId: undefined,
      },
      sid as string,
    );

    const sharpSpy = vi.spyOn(sharp.prototype, "toBuffer");
    const app = createApp();
    const response = await request(app)
      .get("/api/v1/pixel/serve")
      .set("If-None-Match", etag)
      .query({ src: "noimage.jpg", format: "jpeg" });

    expect(response.status).toBe(304);
    expect(sharpSpy).not.toHaveBeenCalled();
    sharpSpy.mockRestore();
  });

  it("emits a SHA-256-shaped ETag (CodeQL js/weak-cryptographic-algorithm fix)", () => {
    // Direct assertion that the deterministic ETag is SHA-256 (64 hex chars
    // wrapped in double-quotes), not the older SHA-1 form (40 hex chars). A
    // future regression that flips back to a weaker hash will be caught here
    // before it ships.
    const etag = buildDeterministicEtag(
      {
        src: "noimage.jpg",
        width: 100,
        height: 100,
        format: "jpeg",
        quality: 80,
        type: "normal",
        folder: "public",
        parsedUserId: undefined,
      },
      "fixture-source-id",
    );
    expect(etag).toMatch(/^"[0-9a-f]{64}"$/);
  });

  it("first request returns 200 + ETag, second with If-None-Match returns 304 without Sharp", async () => {
    const app = createApp();
    const first = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "noimage.jpg", format: "jpeg" })
      .parse(bufferParser);
    expect(first.status).toBe(200);
    const etag = first.headers.etag as string;
    expect(etag).toBeDefined();

    // Now send the same request with If-None-Match and assert Sharp is never
    // called. We spy on toBuffer because it's the universal terminal call.
    const sharpSpy = vi.spyOn(sharp.prototype, "toBuffer");
    const second = await request(app)
      .get("/api/v1/pixel/serve")
      .set("If-None-Match", etag)
      .query({ src: "noimage.jpg", format: "jpeg" });
    expect(second.status).toBe(304);
    expect(sharpSpy).not.toHaveBeenCalled();
    sharpSpy.mockRestore();
  });

  it("produces different ETags for different dimensions and qualities (deterministic key sensitivity)", async () => {
    const app = createApp();
    const baseline = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "noimage.jpg", format: "jpeg" })
      .parse(bufferParser);
    const withWidth = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "noimage.jpg", width: 120, format: "jpeg" })
      .parse(bufferParser);
    const withHeight = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "noimage.jpg", height: 120, format: "jpeg" })
      .parse(bufferParser);
    const withQuality = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "noimage.jpg", quality: 95, format: "jpeg" })
      .parse(bufferParser);

    const tags = new Set([
      baseline.headers.etag,
      withWidth.headers.etag,
      withHeight.headers.etag,
      withQuality.headers.etag,
    ]);
    expect(tags.size).toBe(4);
  });

  it("produces different ETags for different formats even with identical source", async () => {
    const app = createApp();
    const asJpeg = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "noimage.jpg", format: "jpeg" })
      .parse(bufferParser);
    const asPng = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "noimage.jpg", format: "png" })
      .parse(bufferParser);
    expect(asJpeg.headers.etag).toBeDefined();
    expect(asPng.headers.etag).toBeDefined();
    expect(asJpeg.headers.etag).not.toBe(asPng.headers.etag);
  });

  it("invalidates the deterministic ETag when the underlying file changes", async () => {
    // Use a tmp file so we can rewrite it to change mtimeMs/size.
    const fsmod = await import("node:fs/promises");
    const tmpDir = await fsmod.mkdtemp(
      path.join(tmpdir(), "pixel-serve-etag-"),
    );
    const tmpName = "shifty.png";
    const tmpFile = path.join(tmpDir, tmpName);
    const v1 = await sharp({
      create: {
        width: 80,
        height: 80,
        channels: 3,
        background: { r: 0, g: 0, b: 255 },
      },
    })
      .png()
      .toBuffer();
    await fsmod.writeFile(tmpFile, v1);
    await fsmod.utimes(tmpFile, 1, 1);

    try {
      const app = express();
      app.get("/api/v1/pixel/serve", registerServe({ baseDir: tmpDir }));
      const first = await request(app)
        .get("/api/v1/pixel/serve")
        .query({ src: tmpName, format: "png" })
        .parse(bufferParser);
      const initialEtag = first.headers.etag as string;
      expect(initialEtag).toBeDefined();

      // Rewrite with different content -> mtime/size change.
      const v2 = await sharp({
        create: {
          width: 80,
          height: 80,
          channels: 3,
          background: { r: 0, g: 255, b: 0 },
        },
      })
        .png()
        .toBuffer();
      await fsmod.writeFile(tmpFile, v2);
      // Two writes in quick succession can get the same mtime, and both images
      // can have the same size, so the time is set rather than waited for. It
      // differs by half a second, because an edit within the same second counts.
      await fsmod.utimes(tmpFile, 1, 1.5);

      const second = await request(app)
        .get("/api/v1/pixel/serve")
        .query({ src: tmpName, format: "png" })
        .parse(bufferParser);
      const newEtag = second.headers.etag as string;
      expect(newEtag).toBeDefined();
      expect(newEtag).not.toBe(initialEtag);
    } finally {
      await fsmod.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("buildSourceIdentifier returns null for empty src and url-prefixed strings produce a url identifier", async () => {
    expect(await buildSourceIdentifier(undefined, assetDir)).toBeNull();
    expect(await buildSourceIdentifier("", assetDir)).toBeNull();
    expect(
      await buildSourceIdentifier("https://example.com/x.jpg", assetDir),
    ).toBe("url:https://example.com/x.jpg");
    // missing local file falls through to null
    expect(
      await buildSourceIdentifier("does-not-exist.jpg", assetDir),
    ).toBeNull();
    // existing local file returns mtime+size identifier
    const sid = await buildSourceIdentifier("noimage.jpg", assetDir);
    expect(sid).toMatch(/^file:\d+(?:\.\d+)?:\d+$/);
  });

  it("buildSourceIdentifier returns null when fs.stat rejects AFTER isValidPath passed (TOCTOU race)", async () => {
    // isValidPath performs two real fs.stat calls (base dir, then resolved
    // file) before returning true; buildSourceIdentifier then performs a
    // THIRD, independent fs.stat on the same file. In production that third
    // call can only fail via a genuine TOCTOU race — reproduced here by
    // letting the first two (real) stats succeed and rejecting the third,
    // driving the catch that degrades the ETag to the buffer hash.
    let statCalls = 0;
    const realStat = fsp.stat;
    const statSpy = vi.spyOn(fsp, "stat").mockImplementation(((
      ...args: unknown[]
    ): Promise<unknown> => {
      statCalls++;
      if (statCalls > 2) {
        return Promise.reject(new Error("simulated ENOENT after isValidPath"));
      }
      return (realStat as unknown as (...a: unknown[]) => Promise<unknown>)(
        ...args,
      );
    }) as typeof fsp.stat);

    try {
      const id = await buildSourceIdentifier("noimage.jpg", assetDir);
      expect(id).toBeNull();
      expect(statCalls).toBeGreaterThan(2);
    } finally {
      statSpy.mockRestore();
    }
  });

  it("falls back to buffer-hash ETag when no deterministic source identifier is available", async () => {
    // Use a missing src so readLocalImage returns the fallback. Source
    // identifier is null, so the pipeline must still produce an ETag from
    // the processed buffer hash.
    const app = createApp();
    const response = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "missing-file.jpg", format: "jpeg" })
      .parse(bufferParser);
    expect(response.status).toBe(200);
    expect(response.headers.etag).toBeDefined();
    // Send the same request a second time — the fallback path goes through
    // the same code so the buffer hash stays stable.
    const repeat = await request(app)
      .get("/api/v1/pixel/serve")
      .set("If-None-Match", response.headers.etag as string)
      .query({ src: "missing-file.jpg", format: "jpeg" });
    expect(repeat.status).toBe(304);
  });

  it("post-Sharp 304 on a recurring soft fallback (missing local file) echoes the fallback Cache-Control, not the operator's configured value", async () => {
    // Deliberately NOT createApp(): its configured cacheControl
    // ("public, max-age=60") is byte-identical to FALLBACK_CACHE_CONTROL, so
    // asserting the 304's Cache-Control against that value would pass
    // whether or not the post-Sharp 304 site actually reads
    // `servedSoftFallback` — it would look identical to simply echoing the
    // operator's config unconditionally. An explicit, distinct custom value
    // proves the fallback policy wins over the operator's own setting.
    const app = express();
    app.get(
      "/api/v1/pixel/serve",
      registerServe({ baseDir: assetDir, cacheControl: "private, no-cache" }),
    );
    const first = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "missing-file.jpg", format: "jpeg" })
      .parse(bufferParser);
    expect(first.status).toBe(200);
    expect(first.headers["cache-control"]).toBe("public, max-age=60");
    const etag = first.headers.etag as string;
    expect(etag).toBeDefined();

    // Same request again, presenting the buffer-hash ETag captured above —
    // this is the post-Sharp 304 short-circuit (no deterministic source
    // identifier exists for a missing file), and the file is STILL missing,
    // so this is still a soft fallback.
    const second = await request(app)
      .get("/api/v1/pixel/serve")
      .set("If-None-Match", etag)
      .query({ src: "missing-file.jpg", format: "jpeg" });
    expect(second.status).toBe(304);
    expect(second.headers.etag).toBe(etag);
    expect(second.headers["cache-control"]).toBe("public, max-age=60");
    expect(second.headers["vary"]).toBe("Accept-Encoding");
  });

  it("buildSourceIdentifier returns null for a traversal src referencing an existing out-of-tree file (Task 4 containment gate)", async () => {
    // "../pixel.ts" resolves outside assetDir to this package's own real
    // source file, which exists on disk. Before the isValidPath gate, the
    // local-file branch would fs.stat this out-of-tree file directly and
    // return a deterministic `file:<mtimeMs>:<size>` identifier — an ETag
    // oracle for a file having nothing to do with the request. isValidPath
    // now rejects the traversal before fs.stat ever runs, so the identifier
    // degrades to null.
    const result = await buildSourceIdentifier("../pixel.ts", assetDir);
    expect(result).toBeNull();
  });

  it("a traversal src produces a response ETag equal to the buffer-hash of the SERVED bytes, not a file:-derived identifier (Task 4)", async () => {
    const app = createApp();
    const response = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "../pixel.ts", format: "jpeg" })
      .parse(bufferParser);
    expect(response.status).toBe(200);
    const etag = response.headers.etag as string;
    expect(etag).toBeDefined();
    // readLocalImage independently rejects the same traversal via its own
    // isValidPath check and serves FALLBACKIMAGES.normal(), reprocessed by
    // Sharp per the request. The ETag must be the sha256 buffer-hash of
    // exactly those served bytes, proving the deterministic file:-identifier
    // short-circuit never fired for this request (it would otherwise encode
    // pixel.ts's own mtime/size instead).
    const expectedBufferHashEtag = `"${createHash("sha256")
      .update(response.body as Buffer)
      .digest("hex")}"`;
    expect(etag).toBe(expectedBufferHashEtag);

    // A second request with If-None-Match set to that ETag must 304,
    // confirming the buffer-hash ETag is stable/reproducible and not an
    // artifact of the first request only.
    const repeat = await request(app)
      .get("/api/v1/pixel/serve")
      .set("If-None-Match", etag)
      .query({ src: "../pixel.ts", format: "jpeg" });
    expect(repeat.status).toBe(304);
  });

  it("keys the source identifier for an internal-host URL src on the underlying file, matching the direct-local-path identifier (Phase 3)", async () => {
    // `buildSourceIdentifier` must resolve an internal-host URL (one whose
    // host matches the configured websiteURL) to the SAME file:mtimeMs:size
    // identifier as requesting the underlying local path directly — proving
    // the ETag is keyed on the on-disk file, not the immutable URL string.
    const directSid = await buildSourceIdentifier("noimage.jpg", assetDir, {
      websiteURL: "localhost",
    });
    const internalSid = await buildSourceIdentifier(
      "http://localhost/api/v1/noimage.jpg",
      assetDir,
      { websiteURL: "localhost" },
    );
    expect(directSid).not.toBeNull();
    expect(directSid).toMatch(/^file:\d+(?:\.\d+)?:\d+$/);
    expect(internalSid).toBe(directSid);
  });

  it("invalidates the response ETag for an internal-host URL src when the underlying file changes (Phase 3)", async () => {
    // Mirrors "invalidates the deterministic ETag when the underlying file
    // changes" above, but the request src is an internal-host URL
    // (`http://localhost/api/v1/<asset>`) rather than a direct local path.
    // Use a tmp file so we can rewrite it to change mtimeMs/size.
    const fsmod = await import("node:fs/promises");
    const tmpDir = await fsmod.mkdtemp(
      path.join(tmpdir(), "pixel-serve-etag-internal-"),
    );
    const tmpName = "shifty-internal.png";
    const tmpFile = path.join(tmpDir, tmpName);
    const v1 = await sharp({
      create: {
        width: 80,
        height: 80,
        channels: 3,
        background: { r: 0, g: 0, b: 255 },
      },
    })
      .png()
      .toBuffer();
    await fsmod.writeFile(tmpFile, v1);
    await fsmod.utimes(tmpFile, 1, 1);

    try {
      const app = express();
      app.get(
        "/api/v1/pixel/serve",
        registerServe({ baseDir: tmpDir, websiteURL: "localhost" }),
      );
      const internalSrc = `http://localhost/api/v1/${tmpName}`;

      const first = await request(app)
        .get("/api/v1/pixel/serve")
        .query({ src: internalSrc, format: "png" })
        .parse(bufferParser);
      expect(first.status).toBe(200);
      // Confirms the request was served from local disk (internal-host
      // branch), not the network branch.
      expect(axios.get).not.toHaveBeenCalled();
      const initialEtag = first.headers.etag as string;
      expect(initialEtag).toBeDefined();

      // Rewrite with different content -> mtime/size change.
      const v2 = await sharp({
        create: {
          width: 80,
          height: 80,
          channels: 3,
          background: { r: 0, g: 255, b: 0 },
        },
      })
        .png()
        .toBuffer();
      await fsmod.writeFile(tmpFile, v2);
      // Two writes in quick succession can get the same mtime, and both images
      // can have the same size, so the time is set rather than waited for. It
      // differs by half a second, because an edit within the same second counts.
      await fsmod.utimes(tmpFile, 1, 1.5);

      const second = await request(app)
        .get("/api/v1/pixel/serve")
        .query({ src: internalSrc, format: "png" })
        .parse(bufferParser);
      const newEtag = second.headers.etag as string;
      expect(newEtag).toBeDefined();
      expect(newEtag).not.toBe(initialEtag);

      // The stale (pre-change) ETag must no longer satisfy If-None-Match. One
      // made from the URL string would match forever, since the string itself
      // never changes.
      const staleCheck = await request(app)
        .get("/api/v1/pixel/serve")
        .set("If-None-Match", initialEtag)
        .query({ src: internalSrc, format: "png" });
      expect(staleCheck.status).toBe(200);
    } finally {
      await fsmod.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("returns null for a local file exceeding maxBytes; the live response ETag is a stable buffer-hash, not a file:-derived identifier (Phase 3)", async () => {
    const fsmod = await import("node:fs/promises");
    const stats = await fsmod.stat(path.join(assetDir, "noimage.jpg"));
    const tinyMax = stats.size - 1;

    // Direct proof: the oversized-file guard degrades buildSourceIdentifier
    // to null, mirroring readLocalImage's own size guard (which serves the
    // fallback buffer instead) so the two never decouple.
    const sid = await buildSourceIdentifier("noimage.jpg", assetDir, {
      maxBytes: tinyMax,
    });
    expect(sid).toBeNull();

    const app = express();
    app.get(
      "/api/v1/pixel/serve",
      registerServe({ baseDir: assetDir, maxDownloadBytes: tinyMax }),
    );
    const first = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "noimage.jpg", format: "jpeg" })
      .parse(bufferParser);
    expect(first.status).toBe(200);
    const etag = first.headers.etag as string;
    expect(etag).toBeDefined();
    // With no deterministic identifier available, the pipeline must fall
    // back to hashing the actually-served (fallback) bytes.
    const expectedBufferHashEtag = `"${createHash("sha256")
      .update(first.body as Buffer)
      .digest("hex")}"`;
    expect(etag).toBe(expectedBufferHashEtag);

    // Stable / reproducible across a second identical request.
    const repeat = await request(app)
      .get("/api/v1/pixel/serve")
      .set("If-None-Match", etag)
      .query({ src: "noimage.jpg", format: "jpeg" });
    expect(repeat.status).toBe(304);
  });
});

describe("Content-Disposition hardening (Task 7)", () => {
  it("uses RFC 5987 filename* parameter with percent-encoded unicode (Arabic)", async () => {
    const app = createApp();
    const response = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "صورة.jpg", format: "jpeg" })
      .parse(bufferParser);
    const disposition = response.headers["content-disposition"] as string;
    // ASCII fallback maps all non-ASCII bytes to "_" then collapses runs and
    // trims, leaving the default "image" base.
    expect(disposition).toMatch(/filename="image\.jpeg"/);
    // filename* must percent-encode the original UTF-8 bytes.
    expect(disposition).toMatch(/filename\*=UTF-8''[%0-9A-Fa-f]+\.jpeg/);
  });

  it("uses RFC 5987 filename* with percent-encoded unicode (CJK)", async () => {
    const app = createApp();
    const response = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "图片.png", format: "png" })
      .parse(bufferParser);
    const disposition = response.headers["content-disposition"] as string;
    expect(disposition).toMatch(/filename="image\.png"/);
    expect(disposition).toMatch(/filename\*=UTF-8''[%0-9A-Fa-f]+\.png/);
  });

  it("strips query strings and fragments before deriving filename", async () => {
    const app = createApp();
    const response = await request(app)
      .get("/api/v1/pixel/serve")
      .query({
        src: "http://allowed.test/img.jpg?v=2&t=abc#frag",
        format: "jpeg",
      })
      .parse(bufferParser);
    const disposition = response.headers["content-disposition"] as string;
    // The basename "img" survives; the ?v=2 and #frag are stripped.
    expect(disposition).toMatch(/filename="img\.jpeg"/);
    expect(disposition).toMatch(/filename\*=UTF-8''img\.jpeg/);
    // The query string fragments must not appear anywhere in the disposition.
    expect(disposition).not.toMatch(/v=2/);
    expect(disposition).not.toMatch(/frag/);
  });

  it("falls back to 'image' when the basename is only punctuation", async () => {
    const app = createApp();
    const response = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: '""""', format: "jpeg" })
      .parse(bufferParser);
    const disposition = response.headers["content-disposition"] as string;
    // All four quotes collapse to "_" then get trimmed, leaving the default.
    expect(disposition).toMatch(/filename="image\.jpeg"/);
  });

  it("caps absurdly long filenames so the header stays bounded", async () => {
    const app = createApp();
    const huge = "a".repeat(2000);
    const response = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: `${huge}.jpg`, format: "jpeg" })
      .parse(bufferParser);
    const disposition = response.headers["content-disposition"] as string;
    expect(disposition).toBeDefined();
    // Sanity: the entire header must be well under the 2000-char src length.
    expect(disposition.length).toBeLessThan(500);
    expect(disposition).toMatch(/filename="a+\.jpeg"/);
  });

  it("emits Vary: Accept-Encoding on successful responses", async () => {
    const app = createApp();
    const response = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "noimage.jpg", format: "jpeg" })
      .parse(bufferParser);
    expect(response.headers["vary"]).toBe("Accept-Encoding");
  });

  it("emits Vary: Accept-Encoding on the fallback path too", async () => {
    const app = createApp();
    const toBufferSpy = vi
      .spyOn(sharp.prototype, "toBuffer")
      .mockRejectedValueOnce(new Error("forced sharp failure"));
    const response = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "noimage.jpg", format: "jpeg" })
      .parse(bufferParser);
    expect(response.status).toBe(200);
    expect(response.headers["vary"]).toBe("Accept-Encoding");
    toBufferSpy.mockRestore();
  });

  it("buildFilename unit: ASCII / unicode / query / punctuation / long names", async () => {
    expect(buildFilename("photo.jpg", "webp")).toEqual({
      asciiFilename: "photo.webp",
      encodedFilename: "photo.webp",
    });
    // Unicode collapses ASCII fallback to "image"
    const cn = buildFilename("图片.png", "png");
    expect(cn.asciiFilename).toBe("image.png");
    expect(cn.encodedFilename).toMatch(/^%[0-9A-F]{2}.*\.png$/);
    // Query/fragment stripping
    const q = buildFilename("http://x/a.jpg?u=1#f", "jpeg");
    expect(q.asciiFilename).toBe("a.jpeg");
    expect(q.encodedFilename).toBe("a.jpeg");
    // Only punctuation
    const p = buildFilename('""""', "jpeg");
    expect(p.asciiFilename).toBe("image.jpeg");
    expect(p.encodedFilename).toMatch(/^%22.*\.jpeg$/);
    // Long
    const long = buildFilename("a".repeat(2000) + ".jpg", "jpeg");
    expect(long.asciiFilename.length).toBeLessThanOrEqual(100);
    expect(long.encodedFilename.length).toBeLessThanOrEqual(100);
    // Undefined src falls back
    const u = buildFilename(undefined, "jpeg");
    expect(u.asciiFilename).toBe("image.jpeg");
    expect(u.encodedFilename).toBe("image.jpeg");

    // Leading/trailing chars that get replaced with `_` are stripped. The
    // implementation does this via two string slices (instead of the
    // CodeQL-flagged `/^_+|_+$/g` regex), so a mixed sequence at each end
    // must still collapse cleanly.
    const wrapped = buildFilename("photo", "jpeg");
    expect(wrapped.asciiFilename).toBe("photo.jpeg");
  });

  it("buildFilename percent-encodes RFC 5987 chars encodeURIComponent leaves bare ( ' ( ) * )", () => {
    // encodeURIComponent does NOT escape ' ( ) * ; the extra
    // .replace(/['()*]/g, …) re-encodes them so none can prematurely
    // terminate the quoted filename* parameter. Without a filename carrying
    // one of these characters, that replace callback is never exercised.
    const r = buildFilename("a'(b)*c.jpg", "jpeg");
    expect(r.encodedFilename).toBe("a%27%28b%29%2Ac.jpeg");
    // ' ( ) * are printable, non-quote ASCII, so the filename= (ascii) form
    // keeps them verbatim.
    expect(r.asciiFilename).toBe("a'(b)*c.jpeg");
  });

  it.each([
    ["café.png", "café", "caf"],
    ["中.png", "中", "image"],
    ["图片.png", "图片", "image"],
    ["😀.png", "😀", "image"],
    ["été 1.png", "été 1", "t_ 1"],
  ])("buildFilename keeps every character of %s", (src, name, asciiName) => {
    const { asciiFilename, encodedFilename } = buildFilename(src, "webp");

    expect(decodeURIComponent(encodedFilename)).toBe(`${name}.webp`);
    expect(asciiFilename).toBe(`${asciiName}.webp`);
  });

  // 95 characters are left for the name beside ".jpeg". One 中 takes 9 of them
  // and one 😀 takes 12.
  it.each([
    ["中".repeat(10), "中".repeat(10)],
    ["中".repeat(11), "中".repeat(10)],
    ["a".repeat(5) + "中".repeat(10), "a".repeat(5) + "中".repeat(10)],
    ["a".repeat(6) + "中".repeat(10), "a".repeat(6) + "中".repeat(9)],
    ["😀".repeat(8), "😀".repeat(7)],
    ["a".repeat(95), "a".repeat(95)],
    ["a".repeat(96), "a".repeat(95)],
    ["a".repeat(94) + "'b", "a".repeat(94)],
  ])(
    "buildFilename keeps the whole characters of %s that fit",
    (name, kept) => {
      const { encodedFilename } = buildFilename(`${name}.png`, "jpeg");

      expect(decodeURIComponent(encodedFilename)).toBe(`${kept}.jpeg`);
      expect(encodedFilename.length).toBeLessThanOrEqual(100);
    },
  );

  it.each([
    ["http://localhost/api/v1/my%20photo.png", "my photo", "my photo"],
    ["https://cdn.test/caf%C3%A9.png?v=1#top", "café", "caf"],
    ["https://cdn.test/a%2520b.png", "a%20b", "a%20b"],
    // What is decoded is a path, of which only the last segment is a name.
    ["https://cdn.test/a%2F..%2Fsecret.png", "secret", "secret"],
    ["https://cdn.test/a%22%0D%0Ab.png", 'a"\r\nb', "a_b"],
    ["https://cdn.test/a%5Cb%00.png", "a\\b\0", "a_b"],
    ["https://cdn.test/a%3Fb%23c.png", "a?b#c", "a?b#c"],
    // These cannot be decoded, so they are taken as they stand, also when only
    // a folder is malformed: that is the path an internal URL is read from.
    ["https://cdn.test/100%.png", "100%", "100%"],
    ["https://cdn.test/a%20100%.png", "a%20100%", "a%20100%"],
    ["https://cdn.test/100%/my%20photo.png", "my%20photo", "my%20photo"],
    // Not a URL, so the escape is part of the file's name.
    ["my%20photo.png", "my%20photo", "my%20photo"],
    ["/my%20photo.png", "my%20photo", "my%20photo"],
  ])(
    "buildFilename names %s after the file it asks for",
    (src, name, asciiName) => {
      const { asciiFilename, encodedFilename } = buildFilename(src, "webp");

      expect(decodeURIComponent(encodedFilename)).toBe(`${name}.webp`);
      expect(encodedFilename).toMatch(/^[\w.!~%-]+$/);
      expect(asciiFilename).toBe(`${asciiName}.webp`);
    },
  );

  it("buildFilename does not truncate mid-percent-encoded byte for long CJK names (Task 5)", () => {
    // Each `中` is three UTF-8 bytes that encodeURIComponent expands into
    // `%E4%B8%AD` (9 chars). Forty CJK characters produce a 360-char
    // encoded base — the naive `.slice(0, 95)` cut used to land inside a
    // triplet (e.g., `%E4%B`), producing a malformed RFC 5987 parameter.
    const result = buildFilename("中".repeat(40), "jpeg");

    // Header parameter must not end in `%`, `%X`, or any partial triplet.
    expect(result.encodedFilename).toMatch(/\.jpeg$/);
    const encodedPortion = result.encodedFilename.replace(/\.jpeg$/, "");
    expect(encodedPortion).not.toMatch(/%$/);
    expect(encodedPortion).not.toMatch(/%[0-9A-Fa-f]$/);
    // Every `%` must be followed by exactly two hex digits.
    expect(encodedPortion).toMatch(/^(?:[^%]|%[0-9A-Fa-f]{2})*$/);
    // Round-trip: the encoded portion must decode without throwing and the
    // decoded text must be a non-empty prefix of the original `中` repetition.
    const decoded = decodeURIComponent(encodedPortion);
    expect(decoded.length).toBeGreaterThan(0);
    expect("中".repeat(40).startsWith(decoded)).toBe(true);
    // The overall filename still respects the length cap.
    expect(result.encodedFilename.length).toBeLessThanOrEqual(100);
  });
});

describe("onError observability hook (Task 19)", () => {
  it("invokes onError with phase=fetch when the host is not in the allowlist", async () => {
    const onError = vi.fn();
    const app = express();
    app.get(
      "/api/v1/pixel/serve",
      registerServe({
        baseDir: assetDir,
        allowedNetworkList: ["allowed.test"],
        onError,
      }),
    );
    await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "https://blocked.test/x.jpg", format: "jpeg" })
      .parse(bufferParser);
    expect(onError).toHaveBeenCalled();
    const phases = onError.mock.calls.map(
      (c) => (c[1] as { phase: string }).phase,
    );
    expect(phases).toContain("fetch");
  });

  it("invokes onError with phase=fetch when DNS resolves to a private IP (SSRF guard)", async () => {
    const onError = vi.fn();
    setDnsLookup(async () => [{ address: "127.0.0.1", family: 4 }]);
    const app = express();
    app.get(
      "/api/v1/pixel/serve",
      registerServe({
        baseDir: assetDir,
        allowedNetworkList: ["allowed.test"],
        onError,
      }),
    );
    await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "https://allowed.test/x.jpg", format: "jpeg" })
      .parse(bufferParser);
    expect(onError).toHaveBeenCalled();
    const fetchCalls = onError.mock.calls.filter(
      (c) => (c[1] as { phase: string }).phase === "fetch",
    );
    expect(fetchCalls.length).toBeGreaterThan(0);
  });

  it("invokes onError with phase=fs when the local file is missing", async () => {
    const onError = vi.fn();
    const app = express();
    app.get(
      "/api/v1/pixel/serve",
      registerServe({ baseDir: assetDir, onError }),
    );
    await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "does-not-exist.jpg", format: "jpeg" })
      .parse(bufferParser);
    expect(onError).toHaveBeenCalled();
    const fsCalls = onError.mock.calls.filter(
      (c) => (c[1] as { phase: string }).phase === "fs",
    );
    expect(fsCalls.length).toBeGreaterThan(0);
    // Context must include the offending src.
    expect((fsCalls[0]![1] as { src?: string }).src).toBe("does-not-exist.jpg");
  });

  it("invokes onError with phase=idHandler when the handler throws", async () => {
    const onError = vi.fn();
    const idHandler = vi.fn(() => {
      throw new Error("idHandler boom");
    });
    const getUserFolder = vi.fn(async () => assetDir);
    const app = express();
    app.get(
      "/api/v1/pixel/serve",
      registerServe({
        baseDir: assetDir,
        idHandler,
        getUserFolder,
        onError,
      }),
    );
    await request(app)
      .get("/api/v1/pixel/serve")
      .query({
        src: "noimage.jpg",
        folder: "private",
        userId: "id1",
        format: "jpeg",
      })
      .parse(bufferParser);
    const idCalls = onError.mock.calls.filter(
      (c) => (c[1] as { phase: string }).phase === "idHandler",
    );
    expect(idCalls.length).toBeGreaterThan(0);
    expect((idCalls[0]![1] as { userId?: string }).userId).toBe("id1");
  });

  it("invokes onError with phase=idHandler when the handler returns a non-string value", async () => {
    const onError = vi.fn();
    const idHandler = vi.fn(() => 99 as unknown as string);
    const getUserFolder = vi.fn(async () => assetDir);
    const app = express();
    app.get(
      "/api/v1/pixel/serve",
      registerServe({
        baseDir: assetDir,
        idHandler,
        getUserFolder,
        onError,
      }),
    );
    await request(app)
      .get("/api/v1/pixel/serve")
      .query({
        src: "noimage.jpg",
        folder: "private",
        userId: "id-nonstr",
        format: "jpeg",
      })
      .parse(bufferParser);
    const idCalls = onError.mock.calls.filter(
      (c) => (c[1] as { phase: string }).phase === "idHandler",
    );
    expect(idCalls.length).toBeGreaterThan(0);
  });

  it("invokes onError with phase=getUserFolder when the resolver times out", async () => {
    const onError = vi.fn();
    const getUserFolder = vi.fn(() => new Promise<string>(() => undefined));
    const app = express();
    app.get(
      "/api/v1/pixel/serve",
      registerServe({
        baseDir: assetDir,
        getUserFolder,
        requestTimeoutMs: 50,
        onError,
      }),
    );
    await request(app)
      .get("/api/v1/pixel/serve")
      .query({
        src: "noimage.jpg",
        folder: "private",
        userId: "u-tmo",
        format: "jpeg",
      })
      .parse(bufferParser);
    const gufCalls = onError.mock.calls.filter(
      (c) => (c[1] as { phase: string }).phase === "getUserFolder",
    );
    expect(gufCalls.length).toBeGreaterThan(0);
  });

  it("invokes onError with phase=sharp when the Sharp pipeline throws", async () => {
    const onError = vi.fn();
    const app = express();
    app.get(
      "/api/v1/pixel/serve",
      registerServe({ baseDir: assetDir, onError }),
    );
    const toBufferSpy = vi
      .spyOn(sharp.prototype, "toBuffer")
      .mockRejectedValueOnce(new Error("sharp failure"));
    await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "noimage.jpg", format: "jpeg" })
      .parse(bufferParser);
    toBufferSpy.mockRestore();
    const sharpCalls = onError.mock.calls.filter(
      (c) => (c[1] as { phase: string }).phase === "sharp",
    );
    expect(sharpCalls.length).toBeGreaterThan(0);
  });

  it("invokes onError with phase=sharp for SVG-input rejection", async () => {
    const onError = vi.fn();
    vi.mocked(axios.get).mockResolvedValue({
      data: Buffer.from("<svg></svg>"),
      headers: { "content-type": "image/png" },
      status: 200,
      statusText: "OK",
      config: {},
    });
    const app = express();
    app.get(
      "/api/v1/pixel/serve",
      registerServe({
        baseDir: assetDir,
        allowedNetworkList: ["allowed.test"],
        onError,
      }),
    );
    await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "https://allowed.test/bomb.svg", format: "png" })
      .parse(bufferParser);
    const sharpCalls = onError.mock.calls.filter(
      (c) => (c[1] as { phase: string }).phase === "sharp",
    );
    expect(sharpCalls.length).toBeGreaterThan(0);
  });

  it("invokes onError with phase=fetch on raw-network failures and reports through to the response", async () => {
    const onError = vi.fn();
    vi.mocked(axios.get).mockRejectedValue(new Error("network down"));
    const app = express();
    app.get(
      "/api/v1/pixel/serve",
      registerServe({
        baseDir: assetDir,
        allowedNetworkList: ["allowed.test"],
        onError,
      }),
    );
    const response = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "https://allowed.test/down.jpg", format: "jpeg" })
      .parse(bufferParser);
    expect(response.status).toBe(200);
    const fetchCalls = onError.mock.calls.filter(
      (c) => (c[1] as { phase: string }).phase === "fetch",
    );
    expect(fetchCalls.length).toBeGreaterThan(0);
  });

  it("swallows throws from onError so a buggy hook never breaks the response", async () => {
    const onError = vi.fn(() => {
      throw new Error("logger blew up");
    });
    const app = express();
    app.get(
      "/api/v1/pixel/serve",
      registerServe({ baseDir: assetDir, onError }),
    );
    const response = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "missing.jpg", format: "jpeg" })
      .parse(bufferParser);
    expect(response.status).toBe(200);
    expect(onError).toHaveBeenCalled();
  });

  it("does not invoke onError for a successful happy-path request", async () => {
    const onError = vi.fn();
    const app = express();
    app.get(
      "/api/v1/pixel/serve",
      registerServe({ baseDir: assetDir, onError }),
    );
    const response = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "noimage.jpg", format: "jpeg" })
      .parse(bufferParser);
    expect(response.status).toBe(200);
    expect(onError).not.toHaveBeenCalled();
  });

  it("invokes onError with phase=getUserFolder when the resolver throws synchronously", async () => {
    const onError = vi.fn();
    const getUserFolder = vi.fn(() => {
      throw new Error("getUserFolder boom");
    });
    const app = express();
    app.get(
      "/api/v1/pixel/serve",
      registerServe({ baseDir: assetDir, getUserFolder, onError }),
    );
    await request(app)
      .get("/api/v1/pixel/serve")
      .query({
        src: "noimage.jpg",
        folder: "private",
        userId: "gid",
        format: "jpeg",
      })
      .parse(bufferParser);
    const calls = onError.mock.calls.filter(
      (c) => (c[1] as { phase: string }).phase === "getUserFolder",
    );
    expect(calls.length).toBeGreaterThan(0);
  });

  it("invokes onError with phase=schema and re-throws when registerServe is given invalid options", () => {
    const onError = vi.fn();
    // baseDir is required; supplying an empty string fails the schema. After
    // Task 4 the schema parse runs ONCE at factory time, so the failure
    // surfaces synchronously: onError fires with phase: "schema" and the
    // factory re-throws so the deployment fails loudly rather than serving
    // fallback images forever.
    expect(() => registerServe({ baseDir: "", onError } as never)).toThrow();
    const schemaCalls = onError.mock.calls.filter(
      (c) => (c[1] as { phase: string }).phase === "schema",
    );
    expect(schemaCalls.length).toBeGreaterThan(0);
  });

  it("invokes onError with phase=validation when the query is rejected by the userData schema", async () => {
    const onError = vi.fn();
    const app = express();
    app.get(
      "/api/v1/pixel/serve",
      registerServe({ baseDir: assetDir, onError }),
    );
    // Sending an unknown query field triggers strict() schema rejection.
    const response = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "noimage.jpg", format: "jpeg", unknownField: "x" });
    expect(response.status).toBe(200);
    const calls = onError.mock.calls.filter(
      (c) => (c[1] as { phase: string }).phase === "validation",
    );
    expect(calls.length).toBeGreaterThan(0);
  });

  it("does not re-run optionsSchema.parse on subsequent requests (Task 4)", async () => {
    // After Task 4 the options schema is parsed exactly once at factory time.
    // To prove the hot path is free of the Zod call we monkey-patch
    // `optionsSchema.parse` AFTER `registerServe` has already produced its
    // middleware. If the production code ever regresses to per-request
    // parsing the spy would fire — and this assertion would catch it.
    const schemaModule = await import("./schema");
    const app = express();
    app.get("/api/v1/pixel/serve", registerServe({ baseDir: assetDir }));
    const parseSpy = vi.spyOn(schemaModule.optionsSchema, "parse");
    try {
      for (let i = 0; i < 3; i++) {
        const response = await request(app)
          .get("/api/v1/pixel/serve")
          .query({ src: "noimage.jpg", format: "jpeg" })
          .parse(bufferParser);
        expect(response.status).toBe(200);
      }
      expect(parseSpy).not.toHaveBeenCalled();
    } finally {
      parseSpy.mockRestore();
    }
  });
});

describe("looksLikeSvg hardening (Task 4)", () => {
  it("detects SVG after leading ASCII whitespace before a UTF-8 BOM", () => {
    // 0x20 0xEF 0xBB 0xBF <svg ...>  — the old detector only checked BOM at
    // offset 0, so a single leading space byte slipped past.
    const buf = Buffer.concat([
      Buffer.from([0x20, 0x20, 0x09, 0xef, 0xbb, 0xbf]),
      Buffer.from("<svg></svg>"),
    ]);
    expect(looksLikeSvg(buf)).toBe(true);
  });

  it("detects SVG when the buffer starts with leading whitespace only", () => {
    const buf = Buffer.concat([
      Buffer.from([0x09, 0x20, 0x0a, 0x0d, 0x20]),
      Buffer.from("<svg/>"),
    ]);
    expect(looksLikeSvg(buf)).toBe(true);
  });

  it("detects a UTF-16 LE BOM-prefixed SVG", () => {
    // BOM = 0xFF 0xFE; "<svg></svg>" encoded as UTF-16 LE.
    const text = "<svg></svg>";
    const utf16 = Buffer.alloc(text.length * 2);
    for (let i = 0; i < text.length; i++) {
      utf16.writeUInt16LE(text.charCodeAt(i), i * 2);
    }
    const buf = Buffer.concat([Buffer.from([0xff, 0xfe]), utf16]);
    expect(looksLikeSvg(buf)).toBe(true);
  });

  it("detects a UTF-16 BE BOM-prefixed SVG", () => {
    // BOM = 0xFE 0xFF; "<svg></svg>" encoded as UTF-16 BE.
    const text = "<svg></svg>";
    const utf16 = Buffer.alloc(text.length * 2);
    for (let i = 0; i < text.length; i++) {
      utf16.writeUInt16BE(text.charCodeAt(i), i * 2);
    }
    const buf = Buffer.concat([Buffer.from([0xfe, 0xff]), utf16]);
    expect(looksLikeSvg(buf)).toBe(true);
  });

  it("detects a UTF-16 LE BOM-prefixed SVG with an XML prolog", () => {
    const text = "<?xml version='1.0'?><svg xmlns='x'></svg>";
    const utf16 = Buffer.alloc(text.length * 2);
    for (let i = 0; i < text.length; i++) {
      utf16.writeUInt16LE(text.charCodeAt(i), i * 2);
    }
    const buf = Buffer.concat([Buffer.from([0xff, 0xfe]), utf16]);
    expect(looksLikeSvg(buf)).toBe(true);
  });

  it("does not flag non-SVG UTF-16 BE content", () => {
    const text = "<root></root>";
    const utf16 = Buffer.alloc(text.length * 2);
    for (let i = 0; i < text.length; i++) {
      utf16.writeUInt16BE(text.charCodeAt(i), i * 2);
    }
    const buf = Buffer.concat([Buffer.from([0xfe, 0xff]), utf16]);
    expect(looksLikeSvg(buf)).toBe(false);
  });

  it("finds <svg> after a 2 KiB XML prolog padded with comments", () => {
    // The old detector capped the inspection window at 1 KiB so a 2 KiB
    // prolog of comments before `<svg>` would slip past undetected.
    const filler = "<!--" + "x".repeat(2048) + "-->";
    const buf = Buffer.from(
      `<?xml version="1.0" encoding="UTF-8"?>\n${filler}\n<svg xmlns="x"></svg>`,
    );
    expect(buf.length).toBeGreaterThan(2048);
    expect(looksLikeSvg(buf)).toBe(true);
  });

  it("still rejects buffers that contain no SVG even after a long XML prolog", () => {
    const filler = "<!--" + "x".repeat(2048) + "-->";
    const buf = Buffer.from(
      `<?xml version="1.0" encoding="UTF-8"?>\n${filler}\n<root></root>`,
    );
    expect(looksLikeSvg(buf)).toBe(false);
  });
});

describe("looksLikeSvg BOM/whitespace/comment combinations (Phase 6 Task 6.1)", () => {
  it("detects a UTF-8 BOM followed by whitespace followed by <svg> (whitespace AFTER the BOM)", () => {
    // Distinct from the existing "whitespace before a UTF-8 BOM" case: here
    // the BOM comes first and the tolerated whitespace sits between the BOM
    // and the root element.
    const buf = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from("   \t\n<svg></svg>"),
    ]);
    expect(looksLikeSvg(buf)).toBe(true);
  });

  it("detects a UTF-16 LE BOM-prefixed, comment-prefixed SVG (real-world input shape distinct from the existing XML-prolog case)", () => {
    // Note: `<?xml` and `<!--` prefixes both funnel into the identical
    // `/<svg[\s>]/.test(trimmed)` statement in looksLikeSvg's UTF-16 branch,
    // so this does not add NEW branch coverage on top of the pre-existing
    // XML-prolog UTF-16 case — it pins a genuinely different real-world
    // input shape (a comment-only preamble, no XML declaration) that a
    // future refactor separating the two prefixes could otherwise regress
    // silently.
    const text = "<!-- c --><svg></svg>";
    const utf16 = Buffer.alloc(text.length * 2);
    for (let i = 0; i < text.length; i++) {
      utf16.writeUInt16LE(text.charCodeAt(i), i * 2);
    }
    const buf = Buffer.concat([Buffer.from([0xff, 0xfe]), utf16]);
    expect(looksLikeSvg(buf)).toBe(true);
  });

  it("allows a UTF-8 BOM followed by ordinary plain text (negative — no false positive from the BOM alone)", () => {
    const buf = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from("just a regular caption, not markup at all"),
    ]);
    expect(looksLikeSvg(buf)).toBe(false);
  });

  it("does not over-block a UTF-16 BOM-prefixed plain-text buffer that merely contains the substring <svg> without a recognized prolog", () => {
    // The UTF-16 branch must behave identically to the latin1/UTF-8 branch:
    // its `<svg` window scan (and DOCTYPE-svg-root check) is gated on a
    // recognized XML prolog (`<svg`/`<?xml`/`<!--`/`<!doctype`), NOT run
    // unconditionally. Without that gate a UTF-16-encoded text/JSON/log file
    // whose content happened to include the characters `<svg>` was wrongly
    // classified as SVG (a false positive / over-block). The byte-identical
    // content without a BOM (latin1 path) already returns false, so this
    // pins the two branches to the same behavior.
    const text = "caption for a diagram: see the <svg> tag reference below";
    const utf16 = Buffer.alloc(text.length * 2);
    for (let i = 0; i < text.length; i++) {
      utf16.writeUInt16LE(text.charCodeAt(i), i * 2);
    }
    const utf16Bom = Buffer.concat([Buffer.from([0xff, 0xfe]), utf16]);
    expect(looksLikeSvg(utf16Bom)).toBe(false);
    // Symmetry check: the same text through the latin1/UTF-8 path (no BOM)
    // is also not SVG — neither branch may blanket-scan for `<svg`.
    expect(looksLikeSvg(Buffer.from(text))).toBe(false);
  });
});

describe("metadata-based Sharp guards (Phase 6 Task 6.1)", () => {
  it("rejects a buffer that evades the magic-byte sniffer but Sharp's own metadata still identifies it as SVG (defense in depth)", async () => {
    // looksLikeSvg only inspects the first 4 KiB of the buffer. A real SVG
    // document can pad its prolog (e.g. a huge comment) past that window so
    // the app-level sniffer never sees the `<svg` tag. Verified empirically
    // that Sharp/libvips' own loader dispatch is NOT bound by the same 4 KiB
    // cap and still recognizes and parses such a buffer as format "svg" —
    // the independent `meta.format === "svg"` guard inside the Sharp
    // pipeline is what catches this case, proving the second layer of
    // defense has real (not merely theoretical) value.
    const filler = "<!--" + "x".repeat(5000) + "-->";
    const svgText = `<?xml version="1.0" encoding="UTF-8"?>\n${filler}\n<svg xmlns="http://www.w3.org/2000/svg" width="50" height="50"><rect width="50" height="50"/></svg>`;
    const svgBuffer = Buffer.from(svgText);
    expect(svgBuffer.length).toBeGreaterThan(4096);
    // Confirm the app-level sniffer genuinely misses this buffer — otherwise
    // this test would be exercising the wrong guard entirely.
    expect(looksLikeSvg(svgBuffer)).toBe(false);

    const fsmod = await import("node:fs/promises");
    const tmpDir = await fsmod.mkdtemp(
      path.join(tmpdir(), "pixel-serve-svg-bypass-"),
    );
    const tmpFile = path.join(tmpDir, "padded.svg");
    await fsmod.writeFile(tmpFile, svgBuffer);

    try {
      const onError = vi.fn();
      const app = express();
      app.get(
        "/api/v1/pixel/serve",
        registerServe({ baseDir: tmpDir, onError }),
      );
      const response = await request(app)
        .get("/api/v1/pixel/serve")
        .query({ src: "padded.svg", format: "jpeg" })
        .parse(bufferParser);
      expect(response.status).toBe(200);
      expect(response.headers["content-type"]).toBe(mimeTypes.jpeg);
      const sharpErrors = onError.mock.calls.filter(
        (c) => (c[1] as { phase: string }).phase === "sharp",
      );
      expect(sharpErrors.length).toBeGreaterThan(0);
      expect(
        sharpErrors.some((c) => (c[0] as Error).message.includes("svg")),
      ).toBe(true);
    } finally {
      await fsmod.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("rejects when Sharp's metadata peek reports a pixel count exceeding maxInputPixels (manual re-check)", async () => {
    // Sharp's OWN `limitInputPixels` constructor option already throws
    // directly inside `metadata()` for any real oversized image at the
    // configured threshold (verified empirically across jpeg/png/webp/
    // tiff/gif/avif/svg) — so the manual
    // `meta.width * meta.height > maxInputPixels` re-check in pixel.ts can
    // never fire via a real image at the SAME threshold; it is a
    // defense-in-depth guard for a metadata() implementation that reports
    // oversized dimensions without itself throwing (e.g. a future libvips
    // change that defers enforcement to decode time). Pinned directly by
    // mocking the metadata peek's return value, exactly as the existing
    // Sharp-processing-error tests in this file already do for `toBuffer`.
    const onError = vi.fn();
    const app = express();
    app.get(
      "/api/v1/pixel/serve",
      registerServe({ baseDir: assetDir, onError }),
    );

    type SharpMetadataResult = Awaited<
      ReturnType<typeof sharp.prototype.metadata>
    >;
    const metaSpy = vi
      .spyOn(sharp.prototype, "metadata")
      .mockResolvedValueOnce({
        width: 99999,
        height: 99999,
        format: "jpeg",
      } as unknown as SharpMetadataResult);

    try {
      const response = await request(app)
        .get("/api/v1/pixel/serve")
        .query({ src: "noimage.jpg", format: "jpeg" })
        .parse(bufferParser);
      expect(response.status).toBe(200);
      expect(response.headers["content-type"]).toBe(mimeTypes.jpeg);
      const sharpErrors = onError.mock.calls.filter(
        (c) => (c[1] as { phase: string }).phase === "sharp",
      );
      expect(sharpErrors.length).toBeGreaterThan(0);
      expect(
        sharpErrors.some((c) =>
          (c[0] as Error).message.includes("exceeds maxInputPixels"),
        ),
      ).toBe(true);
    } finally {
      metaSpy.mockRestore();
    }
  });

  it("skips the pixel-count guard when metadata reports no width/height, and still serves a genuinely re-encoded image", async () => {
    const app = express();
    app.get("/api/v1/pixel/serve", registerServe({ baseDir: assetDir }));

    type SharpMetadataResult = Awaited<
      ReturnType<typeof sharp.prototype.metadata>
    >;
    const metaSpy = vi
      .spyOn(sharp.prototype, "metadata")
      .mockResolvedValueOnce({
        width: undefined,
        height: undefined,
        format: "jpeg",
      } as unknown as SharpMetadataResult);

    try {
      const response = await request(app)
        .get("/api/v1/pixel/serve")
        .query({ src: "noimage.jpg", format: "jpeg" })
        .parse(bufferParser);
      expect(response.status).toBe(200);
      expect(response.headers["content-type"]).toBe(mimeTypes.jpeg);
      // `noimage.jpg` is ALSO the "normal"-type fallback asset, so a
      // 200/jpeg/non-empty response is satisfied identically whether the
      // guard was correctly skipped (real pipeline success) OR whether it
      // wrongly threw and the outer catch-all served the fallback instead —
      // both paths process/serve that same file. The catch-all fallback
      // path hardcodes `Content-Disposition: filename="fallback.jpeg"`
      // (pixel.ts's outer catch), while the real pipeline derives the
      // filename from `userData.src` via `buildFilename` — "noimage.jpeg".
      // Asserting the LATTER is what actually distinguishes "guard skipped,
      // pipeline ran to completion" from "guard broke and the response only
      // LOOKS like success" (a regression this test would otherwise miss
      // entirely, since both paths independently render as 200/jpeg/
      // non-empty/valid-JPEG bytes).
      expect(response.headers["content-disposition"]).toMatch(
        /filename="noimage\.jpeg"/,
      );
      expect(response.body.length).toBeGreaterThan(0);
      const metadata = await sharp(response.body as Buffer).metadata();
      expect(metadata.format).toBe("jpeg");
    } finally {
      metaSpy.mockRestore();
    }
  });
});

describe("res.headersSent guard in outer catch (Task 5)", () => {
  it("calls next(error) when response was already flushed before the catch", async () => {
    // Plant a middleware that flips `res.headersSent` to true (via calling
    // res.flushHeaders after explicitly writing the head). Then force the
    // pipeline to throw by mocking sharp.toBuffer. The outer catch must
    // detect the flushed state and route to next(error) WITHOUT attempting
    // to write a fresh fallback header (which would trip ERR_HTTP_HEADERS_SENT).
    const app = express();
    app.use((_req, res, next) => {
      // Write a partial response so headersSent becomes true. The framework's
      // outer catch must NOT attempt to re-send headers after this.
      res.status(200).set("content-type", "image/jpeg");
      res.flushHeaders();
      next();
    });
    app.get("/api/v1/pixel/serve", registerServe({ baseDir: assetDir }));
    // Use an Express-level error handler to capture the next(error) signal.
    const seenErrors: unknown[] = [];
    app.use(
      (
        err: unknown,
        _req: express.Request,
        res: express.Response,
        // eslint-disable-next-line @typescript-eslint/no-unused-vars
        _next: express.NextFunction,
      ) => {
        seenErrors.push(err);
        // Express will end the (already-started) response. We just need to
        // observe that the error handler was reached.
        res.end();
      },
    );

    // Force sharp.toBuffer to throw so the outer catch fires.
    vi.spyOn(sharp.prototype, "toBuffer").mockRejectedValueOnce(
      new Error("force outer catch"),
    );

    await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "noimage.jpg", format: "jpeg" });

    expect(seenErrors.length).toBeGreaterThan(0);
    const err = seenErrors[0] as Error;
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toBe("response already flushed");
  });

  it("reports the flushed error through onError with phase=fs", async () => {
    const onError = vi.fn();
    const app = express();
    app.use((_req, res, next) => {
      res.status(200).set("content-type", "image/jpeg");
      res.flushHeaders();
      next();
    });
    app.get(
      "/api/v1/pixel/serve",
      registerServe({ baseDir: assetDir, onError }),
    );
    app.use(
      (
        _err: unknown,
        _req: express.Request,
        res: express.Response,
        // eslint-disable-next-line @typescript-eslint/no-unused-vars
        _next: express.NextFunction,
      ) => {
        res.end();
      },
    );

    vi.spyOn(sharp.prototype, "toBuffer").mockRejectedValueOnce(
      new Error("force outer catch"),
    );

    await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "noimage.jpg", format: "jpeg" });

    const flushedCalls = onError.mock.calls.filter((c) => {
      const ctx = c[1] as { phase: string };
      const err = c[0] as Error | undefined;
      return ctx.phase === "fs" && err?.message === "response already flushed";
    });
    expect(flushedCalls.length).toBeGreaterThan(0);
  });
});

describe("fetchFromNetwork extra coverage for new safeOnError paths", () => {
  it("invokes onError with phase=fetch when a redirect Location is malformed", async () => {
    const onError = vi.fn();
    vi.mocked(axios.get).mockResolvedValueOnce({
      data: Buffer.alloc(0),
      headers: { location: "::::not-a-url" },
      status: 302,
      statusText: "Found",
      config: {},
    });
    const app = express();
    app.get(
      "/api/v1/pixel/serve",
      registerServe({
        baseDir: assetDir,
        allowedNetworkList: ["allowed.test"],
        onError,
      }),
    );
    await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "https://allowed.test/img.jpg", format: "jpeg" })
      .parse(bufferParser);
    const fetchCalls = onError.mock.calls.filter(
      (c) => (c[1] as { phase: string }).phase === "fetch",
    );
    expect(fetchCalls.length).toBeGreaterThan(0);
  });

  it("invokes onError with phase=fetch when the redirect target switches protocol", async () => {
    const onError = vi.fn();
    vi.mocked(axios.get).mockResolvedValueOnce({
      data: Buffer.alloc(0),
      headers: { location: "file:///etc/passwd" },
      status: 302,
      statusText: "Found",
      config: {},
    });
    const app = express();
    app.get(
      "/api/v1/pixel/serve",
      registerServe({
        baseDir: assetDir,
        allowedNetworkList: ["allowed.test"],
        onError,
      }),
    );
    await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "https://allowed.test/img.jpg", format: "jpeg" })
      .parse(bufferParser);
    const fetchCalls = onError.mock.calls.filter(
      (c) => (c[1] as { phase: string }).phase === "fetch",
    );
    expect(fetchCalls.length).toBeGreaterThan(0);
  });
});

describe("input edge cases (Task 14)", () => {
  it("serves the fallback when src exceeds 4096 characters", async () => {
    // isValidPath caps `specifiedPath` at 4096; the pipeline must degrade
    // gracefully to the fallback image rather than crashing or hanging on
    // a multi-megabyte path string.
    const onError = vi.fn();
    const app = express();
    app.get(
      "/api/v1/pixel/serve",
      registerServe({ baseDir: assetDir, onError }),
    );
    const longSrc = "a".repeat(5000) + ".jpg";
    const response = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: longSrc, format: "jpeg" })
      .parse(bufferParser);
    expect(response.status).toBe(200);
    expect(response.headers["content-type"]).toBe(mimeTypes.jpeg);
    expect(response.body.length).toBeGreaterThan(0);
    // The path validator must report the failure through the fs phase.
    const fsCalls = onError.mock.calls.filter(
      (c) => (c[1] as { phase: string }).phase === "fs",
    );
    expect(fsCalls.length).toBeGreaterThan(0);
  });

  it("derives a clean filename when src has complex query strings + fragments", async () => {
    const app = createApp();
    const response = await request(app)
      .get("/api/v1/pixel/serve")
      .query({
        // multi-pair query, semicolons, fragment — buildFilename strips all of
        // these and only keeps the basename.
        src: "complex.png?a=1&b=2;c=3&d[]=x#frag-x",
        format: "png",
      })
      .parse(bufferParser);
    expect(response.status).toBe(200);
    const disposition = response.headers["content-disposition"] as string;
    expect(disposition).toMatch(/filename="complex\.png"/);
    expect(disposition).toMatch(/filename\*=UTF-8''complex\.png/);
    // None of the query metadata may bleed into the filename header.
    expect(disposition).not.toMatch(/a=1/);
    expect(disposition).not.toMatch(/frag-x/);
  });

  it("serves the fallback for non-ASCII unicode src (Arabic + CJK)", async () => {
    const app = createApp();
    const arabicResponse = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "صورة-عربية.jpg", format: "jpeg" })
      .parse(bufferParser);
    expect(arabicResponse.status).toBe(200);
    expect(arabicResponse.headers["content-type"]).toBe(mimeTypes.jpeg);
    expect(arabicResponse.body.length).toBeGreaterThan(0);
    // RFC 5987 filename* carries the original UTF-8 bytes, percent-encoded.
    // Allow hyphens / underscores in the encoded segment because they are
    // unreserved per RFC 3986 and survive encodeURIComponent untouched.
    const arabicDisp = arabicResponse.headers["content-disposition"] as string;
    expect(arabicDisp).toMatch(/filename\*=UTF-8''[%0-9A-Fa-f\-_.]+\.jpeg/);
    // Confirm at least one percent-encoded byte from the original UTF-8 src
    // made it through the encoder.
    expect(arabicDisp).toMatch(/filename\*=UTF-8''[^"]*%[0-9A-Fa-f]{2}/);

    const cjkResponse = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "中文图片.png", format: "png" })
      .parse(bufferParser);
    expect(cjkResponse.status).toBe(200);
    expect(cjkResponse.headers["content-type"]).toBe(mimeTypes.png);
    const cjkDisp = cjkResponse.headers["content-disposition"] as string;
    expect(cjkDisp).toMatch(/filename\*=UTF-8''[%0-9A-Fa-f\-_.]+\.png/);
    expect(cjkDisp).toMatch(/filename\*=UTF-8''[^"]*%[0-9A-Fa-f]{2}/);
  });

  it("invokes onError from isValidPath when getUserFolder points outside baseDir (no root option)", async () => {
    // When `getUserFolderRootDir` is unset the framework does NOT proactively
    // block the returned path — but a subsequent isValidPath check inside
    // readLocalImage still rejects any path that does not resolve as a child
    // of the returned baseDir. The onError fs ping is the observable signal.
    const fsmod = await import("node:fs/promises");
    const osmod = await import("node:os");
    const farAwayDir = await fsmod.mkdtemp(
      path.join(osmod.tmpdir(), "pixel-serve-faraway-"),
    );
    try {
      const onError = vi.fn();
      const app = express();
      app.get(
        "/api/v1/pixel/serve",
        registerServe({
          baseDir: assetDir,
          getUserFolder: async () => farAwayDir,
          onError,
        }),
      );
      // The getUserFolder return value REPLACES baseDir for this request.
      // The request asks for `noimage.jpg` which does not exist in the
      // far-away dir, so isValidPath fails and a phase=fs onError fires.
      const response = await request(app)
        .get("/api/v1/pixel/serve")
        .query({
          src: "noimage.jpg",
          folder: "private",
          userId: "u1",
          format: "jpeg",
        })
        .parse(bufferParser);
      expect(response.status).toBe(200);
      expect(response.headers["content-type"]).toBe(mimeTypes.jpeg);
      const fsCalls = onError.mock.calls.filter(
        (c) => (c[1] as { phase: string }).phase === "fs",
      );
      expect(fsCalls.length).toBeGreaterThan(0);
    } finally {
      await fsmod.rm(farAwayDir, { recursive: true, force: true });
    }
  });

  it("falls back gracefully when Sharp encounters a truncated/corrupt buffer", async () => {
    // A real-world failure mode: an upstream returns a buffer that LOOKS like
    // an image (passes content-type + magic bytes) but is truncated mid-IDAT.
    // With `failOn: "warning"` the decoder bails — the pipeline must catch
    // and serve the JPEG fallback, fire onError with phase=sharp.
    const truncatedPng = Buffer.concat([
      Buffer.from([
        0x89,
        0x50,
        0x4e,
        0x47,
        0x0d,
        0x0a,
        0x1a,
        0x0a, // PNG signature
      ]),
      // IHDR chunk header + a few bytes; deliberately incomplete so libvips
      // throws while decoding.
      Buffer.from([0x00, 0x00, 0x00, 0x0d]),
      Buffer.from("IHDR"),
      Buffer.from([0x00, 0x00, 0x00, 0x10, 0x00, 0x00, 0x00, 0x10]),
    ]);
    vi.mocked(axios.get).mockResolvedValue({
      data: truncatedPng,
      headers: { "content-type": "image/png" },
      status: 200,
      statusText: "OK",
      config: {},
    });
    const onError = vi.fn();
    const app = express();
    app.get(
      "/api/v1/pixel/serve",
      registerServe({
        baseDir: assetDir,
        allowedNetworkList: ["allowed.test"],
        onError,
      }),
    );
    const response = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "https://allowed.test/truncated.png", format: "png" })
      .parse(bufferParser);
    // Response is always a 200 fallback; the failure surfaces via onError.
    expect(response.status).toBe(200);
    expect(response.body.length).toBeGreaterThan(0);
    const sharpCalls = onError.mock.calls.filter(
      (c) => (c[1] as { phase: string }).phase === "sharp",
    );
    expect(sharpCalls.length).toBeGreaterThan(0);
  });
});

describe("onComplete observability hook (Task 6)", () => {
  it("fires after a successful 200 response with format / outputBytes / durationMs", async () => {
    const onComplete = vi.fn();
    const app = express();
    app.get(
      "/api/v1/pixel/serve",
      registerServe({
        baseDir: assetDir,
        onComplete,
      }),
    );

    const response = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "noimage.jpg", format: "webp", width: 100 })
      .parse(bufferParser);

    expect(response.status).toBe(200);
    expect(onComplete).toHaveBeenCalledTimes(1);
    const ctx = onComplete.mock.calls[0]![0] as {
      src?: string;
      userId?: string;
      format: string;
      outputBytes: number;
      cached: boolean;
      durationMs: number;
      fallback: boolean;
    };
    expect(ctx.src).toBe("noimage.jpg");
    expect(ctx.userId).toBeUndefined();
    expect(ctx.format).toBe("webp");
    expect(ctx.cached).toBe(false);
    // A genuinely resolved-and-encoded image (not a bundled placeholder).
    expect(ctx.fallback).toBe(false);
    // outputBytes should match the response body length exactly.
    expect(ctx.outputBytes).toBe(response.body.length);
    expect(ctx.outputBytes).toBeGreaterThan(0);
    expect(ctx.durationMs).toBeGreaterThanOrEqual(0);
    // Sanity bound — the test request should not take more than ~30s.
    expect(ctx.durationMs).toBeLessThan(30_000);
  });

  it("fires with cached=true on the 304 short-circuit (deterministic ETag)", async () => {
    const onComplete = vi.fn();
    const app = express();
    app.get(
      "/api/v1/pixel/serve",
      registerServe({
        baseDir: assetDir,
        onComplete,
      }),
    );

    // First request — capture the deterministic ETag.
    const first = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "noimage.jpg", format: "jpeg" })
      .parse(bufferParser);
    expect(first.status).toBe(200);
    const etag = first.headers.etag as string;
    expect(etag).toBeDefined();

    onComplete.mockClear();

    // Second request — sends If-None-Match -> 304.
    const second = await request(app)
      .get("/api/v1/pixel/serve")
      .set("If-None-Match", etag)
      .query({ src: "noimage.jpg", format: "jpeg" });
    expect(second.status).toBe(304);

    expect(onComplete).toHaveBeenCalledTimes(1);
    const ctx = onComplete.mock.calls[0]![0] as {
      cached: boolean;
      outputBytes: number;
      format: string;
      durationMs: number;
      fallback: boolean;
    };
    expect(ctx.cached).toBe(true);
    expect(ctx.outputBytes).toBe(0);
    expect(ctx.format).toBe("jpeg");
    expect(ctx.durationMs).toBeGreaterThanOrEqual(0);
    // No bytes are sent on a 304 — fallback is always reported false.
    expect(ctx.fallback).toBe(false);
  });

  it("fires with cached=true on the 304 short-circuit (buffer-hash ETag, no deterministic source identifier)", async () => {
    // Distinct code path from the deterministic-ETag test above: when
    // buildSourceIdentifier cannot derive a stable key (e.g. a missing
    // local file, which still serves a valid fallback buffer), the ETag is
    // instead computed AFTER Sharp processing by hashing the output buffer
    // (pixel.ts's second `if (parsedOptions.etag && !etag)` branch). That
    // 304 short-circuit and its onComplete dispatch are a physically
    // different code location from the deterministic-ETag 304 above and
    // must be pinned independently.
    const onComplete = vi.fn();
    const app = express();
    app.get(
      "/api/v1/pixel/serve",
      registerServe({
        baseDir: assetDir,
        onComplete,
      }),
    );

    // "missing-file.jpg" does not exist -> buildSourceIdentifier returns
    // null -> the pipeline falls back to the buffer-hash ETag. It also means
    // resolveBuffer's readLocalImage call resolves to the bundled fallback
    // (a "soft" fallback, still re-encoded through Sharp), so this doubles
    // as the soft-fallback `fallback:true` coverage on a live 200 response.
    const first = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "missing-file.jpg", format: "jpeg" })
      .parse(bufferParser);
    expect(first.status).toBe(200);
    const etag = first.headers.etag as string;
    expect(etag).toBeDefined();
    expect(onComplete).toHaveBeenCalledTimes(1);
    const firstCtx = onComplete.mock.calls[0]![0] as {
      cached: boolean;
      fallback: boolean;
    };
    expect(firstCtx.cached).toBe(false);
    expect(firstCtx.fallback).toBe(true);

    onComplete.mockClear();

    const second = await request(app)
      .get("/api/v1/pixel/serve")
      .set("If-None-Match", etag)
      .query({ src: "missing-file.jpg", format: "jpeg" });
    expect(second.status).toBe(304);

    expect(onComplete).toHaveBeenCalledTimes(1);
    const ctx = onComplete.mock.calls[0]![0] as {
      cached: boolean;
      outputBytes: number;
      format: string;
      durationMs: number;
      fallback: boolean;
    };
    expect(ctx.cached).toBe(true);
    expect(ctx.outputBytes).toBe(0);
    expect(ctx.format).toBe("jpeg");
    expect(ctx.durationMs).toBeGreaterThanOrEqual(0);
    // Still false on the 304 even though the underlying resource IS a
    // fallback — no bytes are sent this round-trip, so there's nothing to
    // characterize as fallback-or-not.
    expect(ctx.fallback).toBe(false);
  });

  it("swallows throws from the onComplete hook so the response is unaffected", async () => {
    // Best-effort dispatch contract: a buggy onComplete must not crash the
    // response. The 200 must still flush its image body.
    const onComplete = vi.fn(() => {
      throw new Error("logger blew up");
    });
    const app = express();
    app.get(
      "/api/v1/pixel/serve",
      registerServe({
        baseDir: assetDir,
        onComplete,
      }),
    );

    const response = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "noimage.jpg", format: "jpeg" })
      .parse(bufferParser);

    expect(response.status).toBe(200);
    expect(response.headers["content-type"]).toBe(mimeTypes.jpeg);
    expect(response.body.length).toBeGreaterThan(0);
    expect(onComplete).toHaveBeenCalledTimes(1);
  });

  it("fires with fallback:true on the outer hard-fallback path (Phase 8: previously silent)", async () => {
    // A pipeline failure AFTER the source buffer is resolved (e.g. a Sharp
    // encode failure) routes through the outer catch, which serves the
    // bundled placeholder verbatim (skipping Sharp re-encoding entirely) —
    // the "hard" fallback, distinct from the "soft" fallback the happy path
    // can also report. Before Phase 8 this branch left onComplete silent;
    // it now fires exactly once with fallback:true so every 200 fires the
    // hook, and a consumer can tell "real image" from "placeholder" purely
    // from the hook without inspecting response bytes.
    const onComplete = vi.fn();
    const onError = vi.fn();
    const app = express();
    app.get(
      "/api/v1/pixel/serve",
      registerServe({
        baseDir: assetDir,
        onComplete,
        onError,
      }),
    );

    vi.spyOn(sharp.prototype, "toBuffer").mockRejectedValueOnce(
      new Error("sharp blew up"),
    );

    const response = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "noimage.jpg", format: "jpeg" })
      .parse(bufferParser);

    // Fallback path always returns 200.
    expect(response.status).toBe(200);
    // onError fired with phase=sharp.
    expect(onError).toHaveBeenCalled();
    // onComplete now fires exactly once from the hard-fallback catch branch.
    expect(onComplete).toHaveBeenCalledTimes(1);
    const ctx = onComplete.mock.calls[0]![0] as {
      cached: boolean;
      outputBytes: number;
      format: string;
      durationMs: number;
      fallback: boolean;
    };
    expect(ctx.fallback).toBe(true);
    expect(ctx.cached).toBe(false);
    // requestedType defaults to "normal" -> the bundled fallback is the
    // pre-encoded JPEG asset, sent verbatim (no Sharp re-encode on this path).
    expect(ctx.format).toBe("jpeg");
    expect(ctx.outputBytes).toBe(response.body.length);
    expect(ctx.outputBytes).toBeGreaterThan(0);
    expect(ctx.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("fires with fallback:true and format:png on the outer hard-fallback path for an avatar request", async () => {
    // Distinct fallbackType branch from the test above: an avatar-type
    // request's hard fallback is the bundled PNG asset, not the normal-type
    // JPEG — pins that `format`/`outputBytes` are derived from the actual
    // bytes served on THIS branch, not copy-pasted from the normal case.
    const onComplete = vi.fn();
    const app = express();
    app.get(
      "/api/v1/pixel/serve",
      registerServe({
        baseDir: assetDir,
        onComplete,
      }),
    );

    vi.spyOn(sharp.prototype, "toBuffer").mockRejectedValueOnce(
      new Error("sharp blew up"),
    );

    const response = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "noimage.jpg", format: "jpeg", type: "avatar" })
      .parse(bufferParser);

    expect(response.status).toBe(200);
    expect(onComplete).toHaveBeenCalledTimes(1);
    const ctx = onComplete.mock.calls[0]![0] as {
      format: string;
      outputBytes: number;
      fallback: boolean;
    };
    expect(ctx.fallback).toBe(true);
    expect(ctx.format).toBe("png");
    expect(ctx.outputBytes).toBe(response.body.length);
  });
});

describe("getUserFolderRootDir lazy-create + cached realpath (Tasks 7, 8)", () => {
  it("accepts a not-yet-created candidate dir whose parent is inside the root (Task 7)", async () => {
    // The lazy per-user dir does NOT exist on disk yet. The parent (the
    // configured root) does. Previously, `isInsideRoot` required BOTH paths
    // to resolve via realpath, so legitimate first-time requests silently
    // failed the containment check and fell back to the public baseDir.
    // Now as much of the candidate as exists is resolved.
    const fsmod = await import("node:fs/promises");
    const osmod = await import("node:os");
    const rootDir = await fsmod.mkdtemp(
      path.join(osmod.tmpdir(), "pixel-serve-lazy-"),
    );
    try {
      // Direct unit-level assertion on the helper.
      const lazyChild = path.join(rootDir, "future-user-123");
      expect(await isInsideRoot(rootDir, lazyChild)).toBe(true);

      // Deeper lazy paths still resolve.
      const lazyNested = path.join(rootDir, "future-user-123", "uploads");
      expect(await isInsideRoot(rootDir, lazyNested)).toBe(true);

      // Lexical escape still rejected even when the candidate does not exist.
      const escape = path.resolve(rootDir, "..", "elsewhere");
      expect(await isInsideRoot(rootDir, escape)).toBe(false);
    } finally {
      await fsmod.rm(rootDir, { recursive: true, force: true });
    }
  });

  it("isInsideRoot still allows real descendants (regression for Task 7)", async () => {
    const fsmod = await import("node:fs/promises");
    const osmod = await import("node:os");
    const rootDir = await fsmod.mkdtemp(
      path.join(osmod.tmpdir(), "pixel-serve-regress-"),
    );
    try {
      const child = path.join(rootDir, "real-child");
      await fsmod.mkdir(child);
      // Existing root + existing descendant must keep returning true.
      expect(await isInsideRoot(rootDir, rootDir)).toBe(true);
      expect(await isInsideRoot(rootDir, child)).toBe(true);
      // Sibling outside root still rejected.
      const sibling = await fsmod.mkdtemp(
        path.join(osmod.tmpdir(), "pixel-serve-sibling-"),
      );
      try {
        expect(await isInsideRoot(rootDir, sibling)).toBe(false);
      } finally {
        await fsmod.rm(sibling, { recursive: true, force: true });
      }
    } finally {
      await fsmod.rm(rootDir, { recursive: true, force: true });
    }
  });

  it("isInsideRoot rejects symlink escapes from the candidate side via fs.realpath (Task 7)", async () => {
    // A path that is *lexically* a descendant of root but whose final
    // segment is a symlink pointing outside root MUST be rejected here: the
    // later isValidPath() only checks that a file is inside this folder. The
    // realpath of the candidate is compared against the realpath of the
    // root; a target outside the root returns `false`.
    if (process.platform === "win32") {
      // Symlink creation on Win32 requires admin / developer mode. Skip
      // gracefully on Windows — Linux CI exercises this property.
      return;
    }
    const fsmod = await import("node:fs/promises");
    const osmod = await import("node:os");
    const rootDir = await fsmod.mkdtemp(
      path.join(osmod.tmpdir(), "pixel-serve-symlink-"),
    );
    const outside = await fsmod.mkdtemp(
      path.join(osmod.tmpdir(), "pixel-serve-outside-"),
    );
    try {
      const linkPath = path.join(rootDir, "shortcut");
      try {
        await fsmod.symlink(outside, linkPath, "dir");
      } catch {
        return; // unsupported platform
      }
      // realpath(linkPath) === outside, which is not inside rootDir.
      expect(await isInsideRoot(rootDir, linkPath)).toBe(false);
    } finally {
      await fsmod.rm(rootDir, { recursive: true, force: true });
      await fsmod.rm(outside, { recursive: true, force: true });
    }
  });

  it("middleware accepts lazy per-user dirs from getUserFolder (Task 7 end-to-end)", async () => {
    // Wire up a real-world scenario: a getUserFolder that points at a path
    // that does not yet exist (lazy create). The middleware must accept the
    // containment (no onError ping for `phase: "getUserFolder"`) and fall
    // through to the standard image-read pipeline, which then serves the
    // fallback because the file inside the lazy dir does not exist.
    const fsmod = await import("node:fs/promises");
    const osmod = await import("node:os");
    const rootDir = await fsmod.mkdtemp(
      path.join(osmod.tmpdir(), "pixel-serve-mw-lazy-"),
    );
    try {
      // NOTE: lazy child is NEVER created.
      const lazyChild = path.join(rootDir, "user-lazy");
      const onError = vi.fn();
      const getUserFolder = vi.fn(async () => lazyChild);
      const app = express();
      app.get(
        "/api/v1/pixel/serve",
        registerServe({
          baseDir: assetDir,
          getUserFolder,
          getUserFolderRootDir: rootDir,
          onError,
        }),
      );
      const response = await request(app)
        .get("/api/v1/pixel/serve")
        .query({
          src: "noimage.jpg",
          folder: "private",
          userId: "u",
          format: "jpeg",
        })
        .parse(bufferParser);
      expect(response.status).toBe(200);
      expect(getUserFolder).toHaveBeenCalled();
      // No containment failure should have been recorded.
      const containmentErrors = onError.mock.calls.filter(
        (c) => (c[1] as { phase: string }).phase === "getUserFolder",
      );
      expect(containmentErrors).toHaveLength(0);
    } finally {
      await fsmod.rm(rootDir, { recursive: true, force: true });
    }
  });

  it("realpath(rootDir) is invoked exactly once across many requests (Task 8 cache)", async () => {
    // The middleware keeps the real path of the root once it has been
    // resolved. Across N requests we expect exactly ONE realpath call on the
    // root — subsequent requests reuse the cached value, so `isInsideRoot`
    // does not pay a root-side realpath syscall. We assert by intercepting the
    // module-level realpath at vi.mock time and counting calls whose first
    // argument is the configured root.
    //
    // We use a scoped sub-describe with a fresh module + a partial mock so
    // the spy can be attached BEFORE the SUT imports `node:fs/promises`.
    const fsmod = await import("node:fs/promises");
    const osmod = await import("node:os");
    const rootDir = await fsmod.mkdtemp(
      path.join(osmod.tmpdir(), "pixel-serve-cache-"),
    );
    const childDir = path.join(rootDir, "user-x");
    await fsmod.mkdir(childDir, { recursive: true });
    await fsmod.copyFile(
      path.join(assetDir, "noimage.jpg"),
      path.join(childDir, "noimage.jpg"),
    );

    // Capture the canonical realpath of the configured root so we can match
    // both `rootDir` and its macOS-resolved equivalent (`/tmp` -> `/private/tmp`).
    const realRoot = await fsmod.realpath(rootDir);

    // Build a counting wrapper that we install via vi.doMock + a fresh
    // module instance import. The wrapper delegates to the real
    // `node:fs/promises` so all other operations behave normally; only the
    // realpath calls are observable.
    let rootRealpathCalls = 0;
    vi.doMock("node:fs/promises", async () => {
      const actual =
        await vi.importActual<typeof import("node:fs/promises")>(
          "node:fs/promises",
        );
      return {
        ...actual,
        default: actual,
        realpath: ((target: string, ...rest: unknown[]): Promise<string> => {
          if (
            typeof target === "string" &&
            (target === rootDir || target === realRoot)
          ) {
            rootRealpathCalls++;
          }
          // The realpath signature has overloads; we delegate verbatim via
          // a typed thunk so the wrapper preserves behavior for every shape.
          return (
            actual.realpath as unknown as (...a: unknown[]) => Promise<string>
          )(target, ...rest);
        }) as typeof actual.realpath,
      };
    });

    try {
      // Re-import the SUT against the mocked module graph. Vite/Vitest
      // resolves the `?cache-test` query-string suffix to a fresh module
      // instance so the factory closure rebinds against the mocked
      // `node:fs/promises`. The specifier is built dynamically so the TS
      // compiler does not attempt to resolve `./pixel?cache-test` as a
      // static path (it isn't one).
      const specifier = "./pixel" + "?cache-test";
      const freshPixel = (await import(specifier)) as {
        default: typeof registerServe;
      };
      const freshRegister = freshPixel.default;

      const getUserFolder = vi.fn(async () => childDir);
      const app = express();
      app.get(
        "/api/v1/pixel/serve",
        freshRegister({
          baseDir: assetDir,
          getUserFolder,
          getUserFolderRootDir: rootDir,
        }),
      );

      // Fire several requests in sequence.
      for (let i = 0; i < 5; i++) {
        const response = await request(app)
          .get("/api/v1/pixel/serve")
          .query({
            src: "noimage.jpg",
            folder: "private",
            userId: `u-${i}`,
            format: "jpeg",
          })
          .parse(bufferParser);
        expect(response.status).toBe(200);
      }

      // Strict-equality: exactly ONE realpath call against the configured
      // root across all five requests proves the factory-level cache holds.
      expect(rootRealpathCalls).toBe(1);
    } finally {
      vi.doUnmock("node:fs/promises");
      await fsmod.rm(rootDir, { recursive: true, force: true });
    }
  });

  it("falls back to lexical resolve when rootDir does not exist at startup (Task 7 + 8)", async () => {
    // The middleware must tolerate a not-yet-created root — the factory must
    // not throw, and proper descendants must be allowed. Once the directory
    // is later created and a request fires, containment still works.
    const osmod = await import("node:os");
    const rootDir = path.join(
      osmod.tmpdir(),
      `pixel-serve-missing-${Date.now()}`,
    );
    // Confirm absent.
    const fsmod = await import("node:fs/promises");
    await fsmod.rm(rootDir, { recursive: true, force: true }).catch(() => {});

    const childDir = path.join(rootDir, "lazy-user");
    const onError = vi.fn();
    const getUserFolder = vi.fn(async () => childDir);
    const app = express();
    expect(() =>
      app.get(
        "/api/v1/pixel/serve",
        registerServe({
          baseDir: assetDir,
          getUserFolder,
          getUserFolderRootDir: rootDir,
          onError,
        }),
      ),
    ).not.toThrow();

    try {
      const response = await request(app)
        .get("/api/v1/pixel/serve")
        .query({
          src: "noimage.jpg",
          folder: "private",
          userId: "x",
          format: "jpeg",
        })
        .parse(bufferParser);
      expect(response.status).toBe(200);
      // Containment passed — no `phase: "getUserFolder"` ping.
      const containmentErrors = onError.mock.calls.filter(
        (c) => (c[1] as { phase: string }).phase === "getUserFolder",
      );
      expect(containmentErrors).toHaveLength(0);
    } finally {
      await fsmod.rm(rootDir, { recursive: true, force: true }).catch(() => {});
    }
  });
});

describe("getUserFolderRootDir", () => {
  let parent: string;
  let rootDir: string;
  let onRequest: () => void;
  let get: Get;

  type Get = (userId: string) => Promise<{
    width: number | undefined;
    fallback: boolean;
    failedPhases: string[];
  }>;

  // The width of an image tells which folder it was read from.
  const writePhoto = async (folder: string, width: number): Promise<void> => {
    await fsp.mkdir(folder, { recursive: true });
    await sharp({
      create: { width, height: 10, channels: 3, background: "#336699" },
    })
      .png()
      .toFile(path.join(folder, "photo.png"));
  };

  beforeEach(async () => {
    parent = await fsp.realpath(
      await fsp.mkdtemp(path.join(tmpdir(), "pixel-serve-late-root-")),
    );
    rootDir = path.join(parent, "private");
    await writePhoto(path.join(parent, "public"), 30);
    await writePhoto(path.join(parent, "storage", "user"), 31);
    await writePhoto(path.join(parent, "outside"), 32);

    onRequest = (): void => {};
    get = serveFrom(rootDir);
  });

  const serveFrom = (getUserFolderRootDir: string): Get => {
    let failedPhases: string[] = [];
    let fallback = false;
    const app = express();
    app.use((_req, _res, next) => {
      onRequest();
      next();
    });
    app.get(
      "/image",
      registerServe({
        baseDir: path.join(parent, "public"),
        getUserFolder: (_req, id) =>
          id === "outside"
            ? path.join(parent, "outside")
            : path.join(rootDir, id as string),
        getUserFolderRootDir,
        onError: (_error, { phase }) => {
          failedPhases.push(phase);
        },
        onComplete: (context) => {
          fallback = context.fallback;
        },
      }),
    );
    return async (userId): ReturnType<Get> => {
      failedPhases = [];
      const response = await request(app)
        .get("/image")
        .query({ src: "photo.png", format: "png", folder: "private", userId })
        .parse(bufferParser);
      expect(response.status).toBe(200);
      const { width } = await sharp(response.body as Buffer).metadata();
      return { width, fallback, failedPhases };
    };
  };

  afterEach(async () => {
    await fsp.rm(parent, { recursive: true, force: true });
  });

  const createRootAsLink = async (): Promise<void> =>
    fsp.symlink(path.join(parent, "storage"), rootDir, "junction");

  it("can be missing at first: its folders are served once it appears as a symlink", async () => {
    expect(await get("user")).toMatchObject({
      fallback: true,
      // The folder was accepted, and only the file in it was not found.
      failedPhases: ["fs"],
    });

    await createRootAsLink();

    expect(await get("user")).toEqual({
      width: 31,
      fallback: false,
      failedPhases: [],
    });
  });

  // The public photo is served, as for any folder that is refused.
  const refused = {
    width: 30,
    fallback: false,
    failedPhases: ["getUserFolder"],
  };

  it("refuses a folder outside it, before and after it appears", async () => {
    expect(await get("outside")).toEqual(refused);

    await createRootAsLink();

    expect(await get("outside")).toEqual(refused);
  });

  it.each<[string, () => Promise<unknown>]>([
    [
      "was there at the first request",
      (): Promise<unknown> => Promise.resolve(),
    ],
    ["appeared after it", (): Promise<unknown> => get("user")],
  ])(
    "can be a symlink that %s: the folder of a new user need not exist yet",
    async (_when, sendFirstRequest) => {
      await sendFirstRequest();
      await createRootAsLink();

      expect(await get("newcomer")).toMatchObject({
        fallback: true,
        failedPhases: ["fs"],
      });

      await writePhoto(path.join(parent, "storage", "newcomer"), 33);

      expect(await get("newcomer")).toEqual({
        width: 33,
        fallback: false,
        failedPhases: [],
      });
    },
  );

  it("refuses a missing folder behind a symlink that leads outside", async () => {
    await fsp.mkdir(rootDir);
    await fsp.symlink(
      path.join(parent, "outside"),
      path.join(rootDir, "exit"),
      "junction",
    );

    expect(await get("exit/newcomer")).toEqual(refused);
  });

  it("refuses a folder, without failing the request, when it is relative and the working directory is gone", async () => {
    await createRootAsLink();
    const getFromRelative = serveFrom(path.relative(process.cwd(), rootDir));
    vi.spyOn(process, "cwd").mockImplementation(() => {
      throw new Error("ENOENT: uv_cwd");
    });

    expect(await getFromRelative("user")).toEqual(refused);
  });

  it("is resolved once more when it has appeared, then never again", async () => {
    await get("user");
    await createRootAsLink();
    const realpath = vi.spyOn(fsp, "realpath");

    for (let i = 0; i < 3; i++) {
      expect((await get("user")).width).toBe(31);
    }

    expect(
      realpath.mock.calls.filter(([target]) => target === rootDir),
    ).toHaveLength(1);
  });

  it("is resolved once for requests that arrive together", async () => {
    await createRootAsLink();
    // The first resolution ends only when every request has arrived, so all of
    // them find it still pending.
    let waiting = 3;
    const allArrived = new Promise<void>((resolve) => {
      onRequest = (): void => {
        if (--waiting === 0) resolve();
      };
    });
    const { realpath } = fsp;
    const spy = vi.spyOn(fsp, "realpath").mockImplementation((async (
      target: string,
    ): Promise<string> => {
      if (target === rootDir) await allArrived;
      return realpath(target);
    }) as typeof fsp.realpath);

    const results = await Promise.all([get("user"), get("user"), get("user")]);

    expect(results.map(({ width }) => width)).toEqual([31, 31, 31]);
    expect(
      spy.mock.calls.filter(([target]) => target === rootDir),
    ).toHaveLength(1);
  });
});

describe("isInsideRoot for a path that does not exist", () => {
  let parent: string;

  beforeEach(async () => {
    parent = await fsp.realpath(
      await fsp.mkdtemp(path.join(tmpdir(), "pixel-serve-missing-path-")),
    );
    await fsp.mkdir(path.join(parent, "storage", "user"), { recursive: true });
    await fsp.mkdir(path.join(parent, "outside"));
    await fsp.writeFile(path.join(parent, "storage", "file"), "");
    for (const [link, target] of [
      ["private", "storage"],
      ["storage/exit", "outside"],
      ["storage/alias", "storage/user"],
      ["storage/later", "outside/later"],
      ["storage/loop", "storage/loop"],
      ["dangling", "nowhere"],
    ] as const) {
      await fsp.symlink(
        path.join(parent, target),
        path.join(parent, link),
        "junction",
      );
    }
  });

  afterEach(async () => {
    await fsp.rm(parent, { recursive: true, force: true });
  });

  const inside = (root: string, candidate: string): Promise<boolean> =>
    isInsideRoot(path.join(parent, root), path.join(parent, candidate));

  it.each([
    // The root is a symlink.
    ["private", "private/new", true],
    ["private", "private/new/a/b", true],
    ["private", "storage/new", true],
    ["private", "private-2/new", false],
    ["private", "outside/new", false],
    // A symlink on the way leads out of the root, or stays in it.
    ["storage", "storage/exit/new", false],
    ["storage", "storage/exit/new/a/b", false],
    ["storage", "storage/alias/new", true],
    // The root is missing too: under a symlink, or as the target of one.
    ["private/root", "private/root/new", true],
    ["private/root", "storage/root/new", true],
    ["private/root", "private/new", false],
    ["dangling", "dangling/new", true],
    ["dangling", "new", false],
    // Neither a file nor a symlink to itself can hold a folder.
    ["storage", "storage/file/new", true],
    ["storage", "storage/loop/new", true],
  ])("root %s, candidate %s: %s", async (root, candidate, expected) => {
    expect(await inside(root, candidate)).toBe(expected);
  });

  it("goes by the name of a dangling symlink, and by its target once that exists", async () => {
    expect(await inside("storage", "storage/later")).toBe(true);

    await fsp.mkdir(path.join(parent, "outside", "later"));

    expect(await inside("storage", "storage/later")).toBe(false);
  });

  it("compares the paths as they are written when nothing can be resolved", async () => {
    vi.spyOn(fsp, "realpath").mockRejectedValue(new Error("no realpath"));

    expect(await inside("private", "private/user")).toBe(true);
    expect(await inside("private", "storage/user")).toBe(false);
  });
});

describe("resolveRootDir", () => {
  let parent: string;

  beforeEach(async () => {
    parent = await fsp.realpath(
      await fsp.mkdtemp(path.join(tmpdir(), "pixel-serve-resolve-root-")),
    );
  });

  afterEach(async () => {
    await fsp.rm(parent, { recursive: true, force: true });
  });

  it("gives the real path of a root that is a symlink", async () => {
    const target = path.join(parent, "target");
    const link = path.join(parent, "link");
    await fsp.mkdir(target);
    await fsp.symlink(target, link, "junction");

    expect(await resolveRootDir(link)).toBe(target);
  });

  it("gives the normalized absolute path of a root that does not exist", async () => {
    const missing = path.join(parent, "missing");

    expect(await resolveRootDir(`${parent}/a/../missing/`)).toBe(missing);
    expect(await resolveRootDir(path.relative(process.cwd(), missing))).toBe(
      missing,
    );
  });
});

describe("isInsideRoot preResolvedRoot parameter (Phase 6 Task 6.2 direct unit coverage)", () => {
  it("trusts a supplied preResolvedRoot verbatim instead of re-resolving rootDir", async () => {
    // Every existing isInsideRoot call in this file omits the third
    // argument, so a supplied `preResolvedRoot` is only ever exercised
    // indirectly through the middleware's own cache (see "realpath(rootDir) is invoked exactly once..." above).
    // This test drives the exported parameter directly and proves the
    // fast path genuinely SKIPS re-deriving rootDir's realpath — it uses
    // whatever value the caller hands it, even when that value does not
    // match `rootDir`'s own real location.
    const fsmod = await import("node:fs/promises");
    const osmod = await import("node:os");
    const root = await fsmod.mkdtemp(
      path.join(osmod.tmpdir(), "pixel-serve-preres-"),
    );
    const other = await fsmod.mkdtemp(
      path.join(osmod.tmpdir(), "pixel-serve-preres-other-"),
    );
    try {
      const child = path.join(root, "sub");
      await fsmod.mkdir(child);

      // Sanity baseline (no preResolvedRoot override): child is inside
      // root and NOT inside other.
      expect(await isInsideRoot(root, child)).toBe(true);
      expect(await isInsideRoot(other, child)).toBe(false);

      // Passing `other`'s realpath AS the preResolvedRoot for a call whose
      // `rootDir` argument is `root` proves the function trusts the
      // supplied value verbatim rather than re-deriving it from `rootDir`:
      // `child` is not inside `other`, so this must now report false even
      // though the `rootDir` argument is `root` (which DOES contain child).
      const realOther = await fsmod.realpath(other);
      expect(await isInsideRoot(root, child, realOther)).toBe(false);

      // And the inverse sanity check: pre-resolving to root's OWN realpath
      // keeps the expected true result — the fast path is behaviorally
      // identical to the self-resolved path when given the correct value.
      const realRoot = await fsmod.realpath(root);
      expect(await isInsideRoot(root, child, realRoot)).toBe(true);
      expect(await isInsideRoot(root, root, realRoot)).toBe(true);
    } finally {
      await fsmod.rm(root, { recursive: true, force: true });
      await fsmod.rm(other, { recursive: true, force: true });
    }
  });

  it("evaluates a rootDir that does not exist yet (no preResolvedRoot)", async () => {
    // The middleware supplies no preResolvedRoot while the configured root
    // cannot be resolved, so this is what decides until the root exists: a
    // descendant is contained, a sibling is not.
    const fsmod = await import("node:fs/promises");
    const osmod = await import("node:os");
    const parent = await fsmod.mkdtemp(
      path.join(osmod.tmpdir(), "pixel-serve-noroot-"),
    );
    try {
      const missingRoot = path.join(parent, "not-created-yet");
      expect(
        await isInsideRoot(
          missingRoot,
          path.join(missingRoot, "user", "a.jpg"),
        ),
      ).toBe(true);
      expect(
        await isInsideRoot(missingRoot, path.join(parent, "elsewhere.jpg")),
      ).toBe(false);
    } finally {
      await fsmod.rm(parent, { recursive: true, force: true });
    }
  });
});

describe("looksLikeSvg: DOCTYPE-prefixed SVG and entity-bomb detection", () => {
  it("detects a plain <!DOCTYPE svg …> SVG with the root element inside the scan window", () => {
    const buf = Buffer.from(
      '<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">\n<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>',
    );
    expect(looksLikeSvg(buf)).toBe(true);
  });

  it("detects a minimal <!DOCTYPE svg> with no external identifier", () => {
    expect(looksLikeSvg(Buffer.from("<!DOCTYPE svg><svg></svg>"))).toBe(true);
  });

  it("does not false-positive on an unrelated DOCTYPE (e.g. html) even when the document mentions svg", () => {
    const buf = Buffer.from(
      "<!DOCTYPE html><html><body>renders an svg icon</body></html>",
    );
    expect(looksLikeSvg(buf)).toBe(false);
  });

  it("does not false-positive on a DOCTYPE root name that merely starts with 'svg' (prefix trap)", () => {
    expect(looksLikeSvg(Buffer.from("<!DOCTYPE svgish><svgish/>"))).toBe(false);
  });

  it("detects a <!DOCTYPE svg [ <!ENTITY …> ]> billion-laughs bomb even when the <svg> root is pushed past the 4 KiB scan window", () => {
    // Structurally a genuine nested-entity ("billion laughs") DOCTYPE — each
    // entity references the previous one 3 times — but kept to a tiny depth
    // / multiplier so a full expansion is only a few hundred bytes. This test
    // must stay safe to run even if the fix under test has a bug and the
    // buffer reaches a real XML/DTD parser; the actual DoS vector (an
    // exponential-expansion bomb) is never exercised here, only sniffed.
    // A separate, inert (non-recursive) filler entity pads the DOCTYPE's raw
    // byte size well past the 4 KiB window without contributing to any
    // expansion — this is what stands in for an attacker padding the
    // internal subset with many real entity definitions.
    const entities =
      '<!ENTITY lol0 "lol">\n' +
      '<!ENTITY lol1 "&lol0;&lol0;&lol0;">\n' +
      '<!ENTITY lol2 "&lol1;&lol1;&lol1;">\n' +
      `<!ENTITY filler "${"x".repeat(4500)}">\n`;
    const buf = Buffer.from(
      `<!DOCTYPE svg [\n${entities}]>\n<svg><text>&lol2;</text></svg>`,
    );
    expect(buf.length).toBeGreaterThan(4096);
    // Confirm the root <svg> tag itself is genuinely outside the scanned
    // window — otherwise this test would exercise the ordinary window scan
    // added alongside it, not the entity-bomb-specific defense.
    const svgTagIndex = buf.toString("latin1").indexOf("<svg>");
    expect(svgTagIndex).toBeGreaterThan(4096);
    expect(looksLikeSvg(buf)).toBe(true);
  });

  it("does not false-positive on a real raster (JPEG) fixture", async () => {
    const jpegBytes = await FALLBACKIMAGES.normal();
    expect(looksLikeSvg(jpegBytes)).toBe(false);
  });

  it("does not false-positive on plain text that merely contains the word svg without an SVG root or prolog", () => {
    const buf = Buffer.from(
      "This changelog entry documents svg handling improvements but is not markup at all.",
    );
    expect(looksLikeSvg(buf)).toBe(false);
  });

  it("rejects a DOCTYPE-bomb-shaped SVG buffer BEFORE Sharp ever parses it, when allowSvgInput is false (default)", async () => {
    // End-to-end confirmation that the sniffer fix actually prevents the
    // buffer from ever reaching Sharp/librsvg's DTD parser. This must NOT be
    // asserted via response status/content-type alone: Sharp's own
    // metadata-based `format === "svg"` guard (see "metadata-based Sharp
    // guards" above) is a SEPARATE defense-in-depth layer that empirically
    // also recognizes this exact buffer shape as SVG and rejects it with an
    // identical 200/fallback/onError outcome — so a response-shape
    // assertion alone would pass unchanged whether or not the Task 4.1 fix
    // exists, making it vacuous. That second guard only fires AFTER Sharp's
    // own parser has already processed the DTD far enough to identify the
    // format — exactly the DTD-parsing exposure the sniff-level guard exists
    // to avoid entirely. `sharp.prototype.metadata` is spied and asserted
    // NEVER called (it is the package's only call site, confirmed via
    // `grep -rn "\.metadata("` across src/) to prove the rejection happens
    // at the sniff stage, before any Sharp instance is even asked to parse
    // the buffer.
    const entities =
      '<!ENTITY lol0 "lol">\n' +
      '<!ENTITY lol1 "&lol0;&lol0;&lol0;">\n' +
      '<!ENTITY lol2 "&lol1;&lol1;&lol1;">\n' +
      `<!ENTITY filler "${"x".repeat(4500)}">\n`;
    const bombBuffer = Buffer.from(
      `<!DOCTYPE svg [\n${entities}]>\n<svg><text>&lol2;</text></svg>`,
    );

    const fsmod = await import("node:fs/promises");
    const tmpDir = await fsmod.mkdtemp(
      path.join(tmpdir(), "pixel-serve-svg-doctype-"),
    );
    const tmpFile = path.join(tmpDir, "bomb.svg");
    await fsmod.writeFile(tmpFile, bombBuffer);

    const metadataSpy = vi.spyOn(sharp.prototype, "metadata");
    try {
      const onError = vi.fn();
      const app = express();
      app.get(
        "/api/v1/pixel/serve",
        registerServe({ baseDir: tmpDir, onError }),
      );
      const response = await request(app)
        .get("/api/v1/pixel/serve")
        .query({ src: "bomb.svg", format: "jpeg" })
        .parse(bufferParser);
      expect(response.status).toBe(200);
      expect(response.headers["content-type"]).toBe(mimeTypes.jpeg);
      expect(metadataSpy).not.toHaveBeenCalled();
      const rejectionErrors = onError.mock.calls.filter(
        (c) => (c[1] as { phase: string }).phase === "sharp",
      );
      expect(rejectionErrors.length).toBeGreaterThan(0);
      expect(
        rejectionErrors.some((c) => (c[0] as Error).message.includes("svg")),
      ).toBe(true);
    } finally {
      metadataSpy.mockRestore();
      await fsmod.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("detects a UTF-16 LE BOM-prefixed billion-laughs DOCTYPE bomb pushed past the scan window", () => {
    // Mirrors the latin1/UTF-8 entity-bomb case above but through the
    // UTF-16 BOM branch, which has its own separate entity-bomb fallback.
    const entities =
      '<!ENTITY lol0 "lol">\n' +
      '<!ENTITY lol1 "&lol0;&lol0;&lol0;">\n' +
      `<!ENTITY filler "${"x".repeat(4500)}">\n`;
    const text = `<!DOCTYPE svg [\n${entities}]>\n<svg><text>&lol1;</text></svg>`;
    const utf16 = Buffer.alloc(text.length * 2);
    for (let i = 0; i < text.length; i++) {
      utf16.writeUInt16LE(text.charCodeAt(i), i * 2);
    }
    const buf = Buffer.concat([Buffer.from([0xff, 0xfe]), utf16]);
    // Confirm the root <svg> tag is genuinely outside the scanned window
    // (start + 2-byte BOM + 4096 bytes of UTF-16 code units).
    const svgTagIndex = text.indexOf("<svg>");
    expect(svgTagIndex).toBeGreaterThan(2048);
    expect(looksLikeSvg(buf)).toBe(true);
  });

  // The DOCTYPE-svg-root entity-bomb defense must also fire when the hostile
  // DOCTYPE sits BEHIND an `<?xml …?>` declaration or `<!-- … -->` comment
  // prolog — `<?xml version="1.0"?>` is in fact the most common real-world
  // SVG opening. Before this was closed, only a bare-`<!doctype`-first head
  // got the unconditional DOCTYPE fallback; a `<?xml`/comment-prefixed bomb
  // DOCTYPE returned false and leaked the DTD to librsvg.
  const bombEntities =
    '<!ENTITY lol0 "lol">\n' +
    '<!ENTITY lol1 "&lol0;&lol0;&lol0;">\n' +
    '<!ENTITY lol2 "&lol1;&lol1;&lol1;">\n' +
    `<!ENTITY filler "${"x".repeat(4500)}">\n`;

  it("detects an <?xml …?>-prefixed <!DOCTYPE svg [entity-bomb]> even when the <svg> root is pushed past the 4 KiB window (latin1)", () => {
    const buf = Buffer.from(
      `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE svg [\n${bombEntities}]>\n<svg><text>&lol2;</text></svg>`,
    );
    expect(buf.length).toBeGreaterThan(4096);
    // The literal <svg> tag must genuinely be outside the scanned window, so
    // this exercises the DOCTYPE-root fallback and not the ordinary <svg scan.
    const svgTagIndex = buf.toString("latin1").indexOf("<svg>");
    expect(svgTagIndex).toBeGreaterThan(4096);
    expect(looksLikeSvg(buf)).toBe(true);
  });

  it("detects a <!-- comment -->-prefixed <!DOCTYPE svg [entity-bomb]> pushed past the 4 KiB window (latin1)", () => {
    const buf = Buffer.from(
      `<!-- generated by design tool -->\n<!DOCTYPE svg [\n${bombEntities}]>\n<svg><text>&lol2;</text></svg>`,
    );
    expect(buf.length).toBeGreaterThan(4096);
    const svgTagIndex = buf.toString("latin1").indexOf("<svg>");
    expect(svgTagIndex).toBeGreaterThan(4096);
    expect(looksLikeSvg(buf)).toBe(true);
  });

  it("detects a UTF-16 LE BOM + <?xml …?>-prefixed <!DOCTYPE svg [entity-bomb]> pushed past the scan window", () => {
    const text = `<?xml version="1.0" encoding="UTF-16"?>\n<!DOCTYPE svg [\n${bombEntities}]>\n<svg><text>&lol2;</text></svg>`;
    const utf16 = Buffer.alloc(text.length * 2);
    for (let i = 0; i < text.length; i++) {
      utf16.writeUInt16LE(text.charCodeAt(i), i * 2);
    }
    const buf = Buffer.concat([Buffer.from([0xff, 0xfe]), utf16]);
    const svgTagIndex = text.indexOf("<svg>");
    expect(svgTagIndex).toBeGreaterThan(2048);
    expect(looksLikeSvg(buf)).toBe(true);
  });

  it("does not false-positive on an <?xml …?>-prefixed non-SVG DOCTYPE (e.g. html) even with an oversized DTD", () => {
    // Same prolog+oversized-DTD shape as the bomb cases, but the DOCTYPE
    // names `html`, not `svg`. The prolog-gated scan must NOT blanket-accept
    // every prolog+DTD buffer — only ones whose DOCTYPE root is `svg` (or
    // that carry an in-window `<svg` tag).
    const buf = Buffer.from(
      `<?xml version="1.0"?>\n<!DOCTYPE html [\n<!ENTITY filler "${"x".repeat(
        4500,
      )}">\n]>\n<html><body>an svg icon lives here</body></html>`,
    );
    expect(buf.length).toBeGreaterThan(4096);
    expect(looksLikeSvg(buf)).toBe(false);
  });

  it("does not false-positive on an <?xml …?>-prefixed DOCTYPE whose root merely starts with 'svg' (prefix trap behind a prolog)", () => {
    expect(
      looksLikeSvg(
        Buffer.from(
          `<?xml version="1.0"?>\n<!DOCTYPE svgish [\n<!ENTITY filler "${"x".repeat(
            4500,
          )}">\n]>\n<svgish/>`,
        ),
      ),
    ).toBe(false);
  });

  it("rejects an <?xml …?>-prefixed DOCTYPE-bomb SVG BEFORE Sharp ever parses it, when allowSvgInput is false (default)", async () => {
    // End-to-end analogue of the bare-DOCTYPE metadata-spy test above, but
    // for the `<?xml`-prefixed shape that previously leaked. Proves the fix
    // stops the buffer at the sniff stage: sharp.prototype.metadata (the
    // package's only .metadata() call site) is asserted NEVER invoked, so the
    // hostile DTD never reaches librsvg's parser.
    const bombBuffer = Buffer.from(
      `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE svg [\n${bombEntities}]>\n<svg><text>&lol2;</text></svg>`,
    );

    const fsmod = await import("node:fs/promises");
    const tmpDir = await fsmod.mkdtemp(
      path.join(tmpdir(), "pixel-serve-svg-xml-doctype-"),
    );
    const tmpFile = path.join(tmpDir, "xmlbomb.svg");
    await fsmod.writeFile(tmpFile, bombBuffer);

    const metadataSpy = vi.spyOn(sharp.prototype, "metadata");
    try {
      const onError = vi.fn();
      const app = express();
      app.get(
        "/api/v1/pixel/serve",
        registerServe({ baseDir: tmpDir, onError }),
      );
      const response = await request(app)
        .get("/api/v1/pixel/serve")
        .query({ src: "xmlbomb.svg", format: "jpeg" })
        .parse(bufferParser);
      expect(response.status).toBe(200);
      expect(response.headers["content-type"]).toBe(mimeTypes.jpeg);
      expect(metadataSpy).not.toHaveBeenCalled();
      const rejectionErrors = onError.mock.calls.filter(
        (c) => (c[1] as { phase: string }).phase === "sharp",
      );
      expect(rejectionErrors.length).toBeGreaterThan(0);
      expect(
        rejectionErrors.some((c) => (c[0] as Error).message.includes("svg")),
      ).toBe(true);
    } finally {
      metadataSpy.mockRestore();
      await fsmod.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("does not false-positive on a prolog-prefixed non-SVG document whose comment prose merely mentions the phrase <!doctype svg", () => {
    // The DOCTYPE-svg-root check is anchored to a genuine top-level DOCTYPE
    // token (reached by skipping the leading `<?xml …?>`/comment prolog), NOT
    // an unanchored substring search over the whole window. A non-SVG
    // document that merely *mentions* the characters `<!doctype svg` inside a
    // comment must NOT be classified as SVG.
    expect(
      looksLikeSvg(
        Buffer.from(
          "<!-- this file demonstrates <!doctype svg usage in other docs -->\n<!DOCTYPE html><html><body>hi</body></html>",
        ),
      ),
    ).toBe(false);
    expect(
      looksLikeSvg(
        Buffer.from(
          '<?xml version="1.0"?>\n<!-- see <!doctype svg for reference -->\n<!DOCTYPE root><root/>',
        ),
      ),
    ).toBe(false);
  });

  it("still detects a real <!DOCTYPE svg entity bomb that sits behind BOTH an <?xml declaration AND a comment", () => {
    // The prolog skipper must strip an `<?xml …?>` declaration followed by one
    // or more `<!-- … -->` comments (in that order) and still reach the
    // genuine DOCTYPE, even though the DOCTYPE-root regex is anchored.
    const entities =
      '<!ENTITY lol0 "lol">\n' +
      '<!ENTITY lol1 "&lol0;&lol0;&lol0;">\n' +
      `<!ENTITY filler "${"x".repeat(4500)}">\n`;
    const buf = Buffer.from(
      `<?xml version="1.0"?>\n<!-- generated -->\n<!-- second comment -->\n<!DOCTYPE svg [\n${entities}]>\n<svg><text>&lol1;</text></svg>`,
    );
    expect(buf.length).toBeGreaterThan(4096);
    const svgTagIndex = buf.toString("latin1").indexOf("<svg>");
    expect(svgTagIndex).toBeGreaterThan(4096);
    expect(looksLikeSvg(buf)).toBe(true);
  });
});

describe("Phase 1 (server-fallback-cache): soft-fallback-aware Cache-Control + ETag", () => {
  it("soft fallback (missing local file) is served with the short fallback Cache-Control, not the real-image default", async () => {
    // Deliberately NOT createApp(): its configured cacheControl
    // ("public, max-age=60") happens to equal the fallback policy, which
    // would make a Cache-Control assertion pass whether or not the fix is
    // actually implemented. A fresh app with no override makes the
    // DEFAULT_CACHE_CONTROL ("public, max-age=86400,…") vs
    // FALLBACK_CACHE_CONTROL ("public, max-age=60") distinction meaningful.
    const app = express();
    app.get("/api/v1/pixel/serve", registerServe({ baseDir: assetDir }));

    const response = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "missing-file.jpg", format: "jpeg" })
      .parse(bufferParser);

    expect(response.status).toBe(200);
    expect(response.headers["cache-control"]).toBe("public, max-age=60");
    expect(response.headers.etag).toBeDefined();
  });

  it("soft fallback overrides even an operator-configured custom Cache-Control, not just an unset default", async () => {
    const app = express();
    app.get(
      "/api/v1/pixel/serve",
      registerServe({ baseDir: assetDir, cacheControl: "private, no-cache" }),
    );

    const response = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "missing-file.jpg", format: "jpeg" })
      .parse(bufferParser);

    expect(response.status).toBe(200);
    // The soft-fallback policy wins over the operator's own explicit,
    // non-default configuration — proving the branch is keyed on
    // servedSoftFallback, not merely "whatever the unset default would be."
    expect(response.headers["cache-control"]).toBe("public, max-age=60");
  });

  it("soft fallback (blocked external host) is served with the short fallback Cache-Control and a buffer-hash ETag, not one made from its URL", async () => {
    const app = express();
    app.get(
      "/api/v1/pixel/serve",
      registerServe({
        baseDir: assetDir,
        allowedNetworkList: ["allowed.test"],
      }),
    );

    const response = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "https://blocked.test/image.jpg", format: "jpeg" })
      .parse(bufferParser);

    expect(response.status).toBe(200);
    expect(response.headers["cache-control"]).toBe("public, max-age=60");
    const etag = response.headers.etag as string;
    expect(etag).toBeDefined();

    // buildSourceIdentifier returns `url:<src>` for this src before any fetch
    // is attempted, and the middleware must not use it. Prove the response
    // ETag is instead the buffer-hash of the bytes actually sent — the same
    // positive-proof technique the traversal-ETag test above uses.
    const expectedBufferHashEtag = `"${createHash("sha256")
      .update(response.body as Buffer)
      .digest("hex")}"`;
    expect(etag).toBe(expectedBufferHashEtag);
  });

  it("an external transient failure does not permanently 304-lock a client onto the placeholder — recovery after the ETag was captured returns 200 with the real image", async () => {
    // First request: the allowed host is transiently unreachable. axios.get
    // rejects, so fetchImage's onFallback marks this a soft fallback and the
    // response ships the bundled placeholder with a buffer-hash ETag (proved
    // by the tests above).
    vi.mocked(axios.get).mockRejectedValueOnce(new Error("ECONNREFUSED"));

    const app = express();
    app.get(
      "/api/v1/pixel/serve",
      registerServe({
        baseDir: assetDir,
        allowedNetworkList: ["allowed.test"],
      }),
    );

    const query = { src: "https://allowed.test/down.jpg", format: "jpeg" };

    const first = await request(app)
      .get("/api/v1/pixel/serve")
      .query(query)
      .parse(bufferParser);
    expect(first.status).toBe(200);
    expect(first.headers["cache-control"]).toBe("public, max-age=60");
    const capturedEtag = first.headers.etag as string;
    expect(capturedEtag).toBeDefined();

    // Host "recovers": axios.get now resolves with a genuine, Sharp-decodable
    // image, distinguishable from the JPEG placeholder by its pixel
    // dimensions once decoded.
    const recoveredImage = await sharp({
      create: {
        width: 40,
        height: 40,
        channels: 3,
        background: { r: 10, g: 200, b: 10 },
      },
    })
      .png()
      .toBuffer();
    vi.mocked(axios.get).mockResolvedValueOnce({
      data: recoveredImage,
      headers: { "content-type": mimeTypes.png },
      status: 200,
      statusText: "OK",
      config: {},
    });

    // Present the ETag captured from the FIRST (placeholder) response. It is
    // the buffer-hash of the placeholder bytes. An ETag made from the URL would
    // match forever and hide the recovered image behind a 304. This one is
    // compared only after the source has been fetched again, and it cannot
    // match the hash of the recovered image, so that image is served.
    const second = await request(app)
      .get("/api/v1/pixel/serve")
      .set("If-None-Match", capturedEtag)
      .query(query)
      .parse(bufferParser);

    expect(second.status).toBe(200);
    expect(second.headers["content-type"]).toBe(mimeTypes.jpeg);
    expect(second.headers["cache-control"]).toBe(
      "public, max-age=86400, stale-while-revalidate=604800",
    );

    const firstMeta = await sharp(first.body as Buffer).metadata();
    const secondMeta = await sharp(second.body as Buffer).metadata();
    expect(secondMeta.width).toBe(40);
    expect(secondMeta.height).toBe(40);
    expect(
      secondMeta.width === firstMeta.width &&
        secondMeta.height === firstMeta.height,
    ).toBe(false);
  });
});

describe("Phase 3 (server-hardening): X-Content-Type-Options nosniff", () => {
  it("genuine image response carries X-Content-Type-Options: nosniff", async () => {
    const app = createApp();
    const response = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "noimage.jpg", format: "jpeg" })
      .parse(bufferParser);

    expect(response.status).toBe(200);
    expect(response.headers["x-content-type-options"]).toBe("nosniff");
  });

  it("soft-fallback response (missing local file) carries X-Content-Type-Options: nosniff", async () => {
    const app = createApp();
    const response = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "missing-file.jpg", format: "jpeg" })
      .parse(bufferParser);

    expect(response.status).toBe(200);
    expect(response.headers["x-content-type-options"]).toBe("nosniff");
  });

  it("hard-fallback response (Sharp throw, outer catch) carries X-Content-Type-Options: nosniff", async () => {
    // Same forced-failure technique as "emits Vary: Accept-Encoding on the
    // fallback path too" above: resolveBuffer() succeeds (a real local file),
    // so servedSoftFallback is false, and the throw during Sharp encoding is
    // only caught by the outer catch — the hard-fallback branch.
    const app = createApp();
    const toBufferSpy = vi
      .spyOn(sharp.prototype, "toBuffer")
      .mockRejectedValueOnce(new Error("forced sharp failure"));
    const response = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src: "noimage.jpg", format: "jpeg" })
      .parse(bufferParser);

    expect(response.status).toBe(200);
    expect(response.headers["x-content-type-options"]).toBe("nosniff");
    toBufferSpy.mockRestore();
  });
});

describe("failing observability hooks", () => {
  type Hook = (...args: unknown[]) => unknown;

  // One entry per dispatcher, plus a failure the pipeline recovers from: there,
  // an escaping hook error would replace a genuine image with the placeholder.
  const hookSites = [
    {
      site: "onError for a query that fails validation",
      withHook: (hook: Hook): Partial<PixelServeOptions> => ({ onError: hook }),
      query: { src: "noimage.jpg", width: "5000" },
      expectedArgs: [
        expect.objectContaining({ name: "ZodError" }),
        { phase: "validation" },
      ],
    },
    {
      site: "onError for a failing idHandler",
      withHook: (hook: Hook): Partial<PixelServeOptions> => ({ onError: hook }),
      query: { src: "noimage.jpg", format: "png", userId: "7" },
      expectedArgs: [
        new Error("idHandler failed"),
        { phase: "idHandler", src: "noimage.jpg", userId: "7" },
      ],
    },
    {
      site: "onError for a missing file",
      withHook: (hook: Hook): Partial<PixelServeOptions> => ({ onError: hook }),
      query: { src: "missing.jpg", format: "png" },
      expectedArgs: [
        new Error("invalid local path: missing.jpg"),
        { phase: "fs", src: "missing.jpg" },
      ],
    },
    {
      site: "onComplete for a served image",
      withHook: (hook: Hook): Partial<PixelServeOptions> => ({
        onComplete: hook,
      }),
      query: { src: "noimage.jpg", format: "webp", width: "100" },
      expectedArgs: [
        {
          src: "noimage.jpg",
          userId: undefined,
          format: "webp",
          outputBytes: expect.any(Number),
          cached: false,
          durationMs: expect.any(Number),
          fallback: false,
        },
      ],
    },
  ];

  const send = async (
    query: object,
    hookOptions: Partial<PixelServeOptions>,
  ): Promise<{
    status: number;
    headers: unknown;
    bodyHash: string;
    errorsPassedToExpress: unknown[];
  }> => {
    const errorsPassedToExpress: unknown[] = [];
    const recordError: ErrorRequestHandler = (err, _req, _res, next) => {
      errorsPassedToExpress.push(err);
      next(err);
    };
    const app = express();
    app.get(
      "/api/v1/pixel/serve",
      registerServe({
        baseDir: assetDir,
        idHandler: () => {
          throw new Error("idHandler failed");
        },
        ...hookOptions,
      }),
    );
    app.use(recordError);
    const response = await request(app)
      .get("/api/v1/pixel/serve")
      .query(query)
      .parse(bufferParser);
    return {
      status: response.status,
      headers: { ...response.headers, date: undefined },
      bodyHash: createHash("sha256")
        .update(response.body as Buffer)
        .digest("hex"),
      errorsPassedToExpress,
    };
  };

  // The hooks are plain functions on purpose: `vi.fn` attaches its own handler
  // to a returned promise, which would hide an unhandled rejection.
  describe.each(hookSites.map((entry) => [entry.site, entry] as const))(
    "%s",
    (_site, { withHook, query, expectedArgs }) => {
      it.each([
        [
          "throws",
          (): never => {
            throw new Error("hook failed");
          },
        ],
        [
          "returns a promise that rejects",
          async (): Promise<never> => {
            throw new Error("hook failed");
          },
        ],
      ])(
        "leaves the response unchanged and no unhandled rejection when it %s",
        async (_failure, fail) => {
          const calls: unknown[][] = [];
          const unhandled: unknown[] = [];
          const recordUnhandled = (reason: unknown): void => {
            unhandled.push(reason);
          };
          const responseWithoutHook = await send(query, {});

          process.on("unhandledRejection", recordUnhandled);
          try {
            const response = await send(
              query,
              withHook((...args) => {
                calls.push(args);
                return fail();
              }),
            );
            // Node.js reports an unhandled rejection before the next turn of the
            // event loop.
            await new Promise((resolve) => setImmediate(resolve));

            expect(response).toEqual(responseWithoutHook);
          } finally {
            process.off("unhandledRejection", recordUnhandled);
          }

          expect(calls).toEqual([expectedArgs]);
          expect(unhandled).toEqual([]);
        },
      );
    },
  );

  it.each([
    ["failed validation", { src: "noimage.jpg", width: "5000" }],
    ["a missing file", { src: "missing.jpg", format: "png" }],
  ])(
    "sends the response without waiting for an async onError after %s",
    async (_reason, query) => {
      const neverSettles = (): Promise<void> => new Promise(() => {});

      const response = await send(query, { onError: neverSettles });

      expect(response).toEqual(await send(query, {}));
    },
  );
});

describe("placeholder for a request that fails validation", () => {
  const send = async (
    queryString: string,
    configure: (app: ReturnType<typeof express>) => void = () => {},
  ): Promise<{
    response: Response;
    errors: unknown[][];
    done: unknown[][];
  }> => {
    const errors: unknown[][] = [];
    const done: unknown[][] = [];
    const app = express();
    configure(app);
    app.get(
      "/api/v1/pixel/serve",
      registerServe({
        baseDir: assetDir,
        onError: (...args) => {
          errors.push(args);
        },
        onComplete: (...args) => {
          done.push(args);
        },
      }),
    );
    const response = await request(app)
      .get(`/api/v1/pixel/serve?${queryString}`)
      .parse(bufferParser);
    return { response, errors, done };
  };

  const completion = (format: string, outputBytes: number): unknown => ({
    src: undefined,
    userId: undefined,
    format,
    outputBytes,
    cached: false,
    durationMs: expect.any(Number),
    fallback: true,
  });

  it("is the avatar placeholder, byte for byte, when type=avatar", async () => {
    const avatar = await fsp.readFile(path.join(assetDir, "noavatar.png"));

    const { response, errors, done } = await send(
      "src=a.jpg&type=avatar&width=5000",
    );

    expect(response.status).toBe(200);
    expect(response.headers["content-type"]).toBe("image/png");
    expect(response.headers["content-disposition"]).toBe(
      'inline; filename="fallback.png"',
    );
    expect(response.headers["cache-control"]).toBe("public, max-age=60");
    expect(avatar.equals(response.body as Buffer)).toBe(true);
    expect(done).toEqual([[completion("png", avatar.length)]]);
    expect(errors).toEqual([
      [expect.objectContaining({ name: "ZodError" }), { phase: "validation" }],
    ]);
  });

  const useExtendedParser = (app: ReturnType<typeof express>): void => {
    app.set("query parser", "extended");
  };

  it.each<[string, string, ((app: ReturnType<typeof express>) => void)?]>([
    ["type is absent", "src=a.jpg&width=5000"],
    ["type is unknown", "src=a.jpg&type=bogus"],
    ["type is repeated", "src=a.jpg&type=avatar&type=avatar"],
    ["type[]=avatar is an unknown key", "src=a.jpg&type[]=avatar"],
    // Only here is `type` the array ["avatar"], which `==` equals to "avatar".
    ["type[]=avatar is an array", "src=a.jpg&type[]=avatar", useExtendedParser],
  ])("is the normal placeholder when %s", async (_case, query, configure) => {
    const normal = await fsp.readFile(path.join(assetDir, "noimage.jpg"));

    const { response, errors, done } = await send(query, configure);

    expect(response.status).toBe(200);
    expect(response.headers["content-type"]).toBe("image/jpeg");
    expect(normal.equals(response.body as Buffer)).toBe(true);
    expect(done).toEqual([[completion("jpeg", normal.length)]]);
    expect(errors).toEqual([
      [expect.objectContaining({ name: "ZodError" }), { phase: "validation" }],
    ]);
  });

  it("is still reported to onError when the application's query parser throws", async () => {
    const normal = await fsp.readFile(path.join(assetDir, "noimage.jpg"));
    const parserError = new RangeError("too many parameters");

    const { response, errors, done } = await send("type=avatar", (app) => {
      app.set("query parser", () => {
        throw parserError;
      });
    });

    expect(response.status).toBe(200);
    expect(normal.equals(response.body as Buffer)).toBe(true);
    expect(done).toEqual([[completion("jpeg", normal.length)]]);
    expect(errors).toEqual([[parserError, { phase: "validation" }]]);
  });
});

describe("where a local src is read from", () => {
  const imagePolicy = "public, max-age=86400, stale-while-revalidate=604800";
  const placeholderPolicy = "public, max-age=60";

  let root: string;
  let baseDir: string;

  beforeEach(async () => {
    root = await fsp.realpath(
      await fsp.mkdtemp(path.join(tmpdir(), "pixel-serve-local-src-")),
    );
    baseDir = path.join(root, "images", "public");
    await fsp.mkdir(baseDir, { recursive: true });
  });

  afterEach(async () => {
    await fsp.rm(root, { recursive: true, force: true });
  });

  // Every fixture gets its own width and modification time. The width survives
  // the re-encoding, so the response tells which file it came from; the time
  // does the same for a source identifier.
  const writeImage = async (file: string, width: number): Promise<void> => {
    const image = await sharp({
      create: { width, height: 10, channels: 3, background: "#336699" },
    })
      .png()
      .toBuffer();
    await fsp.mkdir(path.dirname(file), { recursive: true });
    await fsp.writeFile(file, image);
    await fsp.utimes(file, width, width);
  };

  const widthOf = async (response: Response): Promise<number | undefined> =>
    (await sharp(response.body as Buffer).metadata()).width;

  const identifierOf = async (file: string): Promise<string> => {
    const { mtimeMs, size } = await fsp.stat(file);
    return `file:${mtimeMs}:${size}`;
  };

  const send = async (
    query: Record<string, string>,
    {
      options = {},
      ifNoneMatch,
    }: { options?: Partial<PixelServeOptions>; ifNoneMatch?: string } = {},
  ): Promise<{ response: Response; errors: unknown[][] }> => {
    const errors: unknown[][] = [];
    const app = express();
    app.get(
      "/api/v1/pixel/serve",
      registerServe({
        baseDir,
        onError: (...args) => {
          errors.push(args);
        },
        ...options,
      }),
    );
    const pending = request(app)
      .get("/api/v1/pixel/serve")
      .query({ format: "png", ...query });
    if (ifNoneMatch) pending.set("If-None-Match", ifNoneMatch);
    return { response: await pending.parse(bufferParser), errors };
  };

  const expectImage = async (
    { response, errors }: { response: Response; errors: unknown[][] },
    width: number,
  ): Promise<void> => {
    expect(errors).toEqual([]);
    expect(response.status).toBe(200);
    expect(response.headers["cache-control"]).toBe(imagePolicy);
    expect(await widthOf(response)).toBe(width);
  };

  const expectPlaceholder = async ({
    response,
  }: {
    response: Response;
  }): Promise<void> => {
    const placeholder = await sharp(await FALLBACKIMAGES.normal()).metadata();
    expect(response.status).toBe(200);
    expect(response.headers["cache-control"]).toBe(placeholderPolicy);
    expect(await widthOf(response)).toBe(placeholder.width);
    // Keyed on the bytes sent, so it says nothing about a file on the host.
    expect(response.headers.etag).toBe(
      `"${createHash("sha256")
        .update(response.body as Buffer)
        .digest("hex")}"`,
    );
  };

  const expectEtagToFollowFile = async (
    src: string,
    name: string,
    options: Partial<PixelServeOptions> = {},
  ): Promise<void> => {
    const file = path.join(baseDir, name);
    await writeImage(file, 38);
    const etagFor = async (): Promise<string> =>
      buildDeterministicEtag(
        {
          src,
          width: undefined,
          height: undefined,
          format: "png",
          quality: 80,
          type: "normal",
          folder: "public",
          parsedUserId: undefined,
        },
        await identifierOf(file),
      );

    const before = await etagFor();
    const first = await send({ src }, { options });
    expect(first.response.headers.etag).toBe(before);

    // Only the modification time changes, so a hash of the bytes would not.
    await fsp.utimes(file, 1, 1);
    const after = await etagFor();
    expect(after).not.toBe(before);

    const stale = await send({ src }, { options, ifNoneMatch: before });
    await expectImage(stale, 38);
    expect(stale.response.headers.etag).toBe(after);

    const encode = vi.spyOn(sharp.prototype, "toBuffer");
    try {
      const current = await send({ src }, { options, ifNoneMatch: after });
      expect(current.response.status).toBe(304);
      expect(encode).not.toHaveBeenCalled();
    } finally {
      encode.mockRestore();
    }
  };

  describe("a path with a leading slash", () => {
    it.each(["/photo.png", "//photo.png"])(
      "reads %s from baseDir",
      async (src) => {
        await writeImage(path.join(baseDir, "photo.png"), 31);

        await expectImage(await send({ src }), 31);
      },
    );

    it("reads from the private folder when that is where the request points", async () => {
      const userDir = path.join(root, "private", "7");
      await writeImage(path.join(baseDir, "photo.png"), 31);
      await writeImage(path.join(userDir, "photo.png"), 32);

      const result = await send(
        { src: "/photo.png", folder: "private", userId: "7" },
        { options: { getUserFolder: () => userDir } },
      );

      expect(result.errors).toEqual([]);
      expect(result.response.status).toBe(200);
      expect(await widthOf(result.response)).toBe(32);
    });

    it("reads the file under baseDir, not the one at that absolute path on the host", async () => {
      const onHost = path.join(root, "outside", "photo.png");
      const underBase = path.join(baseDir, onHost);
      await writeImage(onHost, 33);

      await expectPlaceholder(await send({ src: onHost }));
      expect(await buildSourceIdentifier(onHost, baseDir)).toBeNull();

      await writeImage(underBase, 34);

      await expectImage(await send({ src: onHost }), 34);
      expect(await buildSourceIdentifier(onHost, baseDir)).toBe(
        await identifierOf(underBase),
      );
    });

    it.each(["/etc/passwd", "/../secret.png", "/link.png", "/", "//"])(
      "serves the placeholder for %s, which names no file under baseDir",
      async (src) => {
        const secret = path.join(root, "images", "secret.png");
        await writeImage(secret, 35);
        await fsp.symlink(secret, path.join(baseDir, "link.png"));

        const result = await send({ src });

        await expectPlaceholder(result);
        expect(result.errors).toEqual([
          [new Error(`invalid local path: ${src}`), { phase: "fs", src }],
        ]);
        expect(await buildSourceIdentifier(src, baseDir)).toBeNull();
      },
    );

    it("reports an oversized file under the path the client sent", async () => {
      const file = path.join(baseDir, "photo.png");
      await writeImage(file, 37);
      const { size } = await fsp.stat(file);

      const result = await send(
        { src: "/photo.png" },
        { options: { maxDownloadBytes: size - 1 } },
      );

      await expectPlaceholder(result);
      expect(result.errors).toEqual([
        [
          new Error(
            `local file /photo.png exceeds maxDownloadBytes (${size} > ${size - 1})`,
          ),
          { phase: "fs", src: "/photo.png" },
        ],
      ]);
    });

    it("reports a failed read under the path the client sent", async () => {
      await writeImage(path.join(baseDir, "photo.png"), 39);
      const readError = new Error("read failed");
      const read = vi.spyOn(fsp, "readFile").mockRejectedValueOnce(readError);

      try {
        const result = await send({ src: "/photo.png" });

        await expectPlaceholder(result);
        expect(result.errors).toEqual([
          [readError, { phase: "fs", src: "/photo.png" }],
        ]);
      } finally {
        read.mockRestore();
      }
    });

    it("has an ETag that follows the file", async () => {
      await expectEtagToFollowFile("/photo.png", "photo.png");
    });
  });

  // `new URL` rejects this host, so the whole value is taken as a path. As such
  // it names a file under baseDir, although it starts like a URL.
  it("a changed file is sent again when src is a URL that cannot be parsed", async () => {
    const src = "http://%/../../photo.png";
    const file = path.join(baseDir, "photo.png");
    await writeImage(file, 49);
    const first = await send({ src });
    expect(await widthOf(first.response)).toBe(49);
    const ifNoneMatch = first.response.headers.etag as string;
    expect((await send({ src }, { ifNoneMatch })).response.status).toBe(304);

    await writeImage(file, 50);

    const { response } = await send({ src }, { ifNoneMatch });
    expect(response.status).toBe(200);
    expect(await widthOf(response)).toBe(50);
    expect(response.headers.etag).not.toBe(ifNoneMatch);
  });

  describe("an internal URL", () => {
    // The host is also on the allowlist, so a URL that is not recognised as
    // internal would really be fetched.
    const options = {
      websiteURL: "localhost",
      allowedNetworkList: ["localhost"],
    };

    it.each([
      ["my photo.png", "/api/v1/my%20photo.png"],
      ["café 写真.png", "/api/v1/caf%C3%A9%20%E5%86%99%E7%9C%9F.png"],
      ["100%.png", "/api/v1/100%25.png"],
      // These cannot be decoded, so they are taken as they stand.
      ["100%.png", "/api/v1/100%.png"],
      ["a%20100%.png", "/api/v1/a%20100%.png"],
      ["photo.png", "/api/v1//photo.png"],
      ["photo.png", "/api/v1/%2Fphoto.png"],
      // No API prefix to strip: the whole path is read from baseDir.
      ["photos/photo.png", "/photos/photo.png"],
      // The prefix is looked for before decoding, so this has none either.
      ["api/v1/photo.png", "/api%2Fv1/photo.png"],
    ])("reads %s from baseDir for %s", async (name, pathname) => {
      const src = `http://localhost${pathname}`;
      const file = path.join(baseDir, name);
      await writeImage(file, 41);

      await expectImage(await send({ src }, { options }), 41);
      expect(await buildSourceIdentifier(src, baseDir, options)).toBe(
        await identifierOf(file),
      );
      expect(axios.get).not.toHaveBeenCalled();
    });

    it("loses its prefix on every request when apiRegex is sticky", async () => {
      const src = "http://localhost/api/v1/photo.png";
      const sticky = { ...options, apiRegex: /\/api\/v1\//y };
      const file = path.join(baseDir, "photo.png");
      await writeImage(file, 48);

      // One request strips the prefix twice: for the ETag, then for the read.
      await expectImage(await send({ src }, { options: sticky }), 48);
      for (let call = 0; call < 2; call++) {
        expect(await buildSourceIdentifier(src, baseDir, sticky)).toBe(
          await identifierOf(file),
        );
      }
    });

    it("is decoded exactly once, and a direct path never", async () => {
      const spaced = path.join(baseDir, "a b.png");
      const literal = path.join(baseDir, "a%20b.png");
      await writeImage(spaced, 42);
      await writeImage(literal, 43);

      for (const [src, file, width] of [
        ["http://localhost/api/v1/a%20b.png", spaced, 42],
        ["http://localhost/api/v1/a%2520b.png", literal, 43],
        ["a b.png", spaced, 42],
        ["a%20b.png", literal, 43],
        ["/a%20b.png", literal, 43],
      ] as const) {
        await expectImage(await send({ src }, { options }), width);
        expect(await buildSourceIdentifier(src, baseDir, options)).toBe(
          await identifierOf(file),
        );
      }
    });

    it.each([
      ["/api/v1/..%2fsecret.png", "../secret.png"],
      ["/api/v1/..%2f..%2fsecret.png", "../../secret.png"],
      ["/api/v1/%252e%252e%252fsecret.png", "%2e%2e%2fsecret.png"],
      ["/api/v1/photo.png%00", "photo.png\0"],
      ["/api/v1/sub%5Cphoto.png", "sub\\photo.png"],
      ["/api/v1/missing%20photo.png", "missing photo.png"],
      ["/api/v1/", ""],
      ["/", "/"],
    ])("serves the placeholder for %s", async (pathname, localPath) => {
      await writeImage(path.join(root, "secret.png"), 44);
      await writeImage(path.join(root, "images", "secret.png"), 45);
      await writeImage(path.join(baseDir, "photo.png"), 46);
      // A real file on POSIX, so only the rule against backslashes refuses it.
      await writeImage(`${baseDir}/sub\\photo.png`, 47);
      const src = `http://localhost${pathname}`;

      const result = await send({ src }, { options });

      await expectPlaceholder(result);
      expect(result.errors).toEqual([
        [
          new Error(`invalid local path: ${localPath}`),
          { phase: "fs", src: localPath },
        ],
      ]);
      expect(await buildSourceIdentifier(src, baseDir, options)).toBeNull();
      expect(axios.get).not.toHaveBeenCalled();
    });

    it("has an ETag that follows the file", async () => {
      await expectEtagToFollowFile(
        "http://localhost/api/v1/my%20photo.png",
        "my photo.png",
        options,
      );
    });
  });
});

describe("resolvePrivateCacheControl", () => {
  const safeDefault = "private, no-cache";

  it.each([
    ["is not set", undefined],
    ["is empty", ""],
    ["is public", "public, max-age=60"],
    ["does not say who may store the image", "max-age=60"],
    ["allows storing after a check", "no-cache"],
    // With a field name, `private` covers that header only, and a shared cache
    // may store the rest.
    ["is private for one header only", 'private="x"'],
    ["is private for one header, without quotes", "private=x"],
    ["has the word inside a quoted list", 'no-cache="a, private"'],
    ["has it after an escaped quote", 'ext="a\\", private, b"'],
    ["has it in quotes that are never closed", 'ext="a, private, b'],
    ["has a directive that starts with the word", "private-ish, no-storeroom"],
    // A cache takes only spaces and tabs for blanks around a directive.
    ["has the word after a no-break space", "max-age=60,\u00a0private"],
    // A cache that knows `must-understand` ignores `no-store` beside it.
    ["cancels its no-store", "must-understand, no-store, max-age=60"],
  ])("is the safe default when cacheControl %s", (_case, cacheControl) => {
    expect(resolvePrivateCacheControl(undefined, cacheControl)).toBe(
      safeDefault,
    );
  });

  it.each([
    "private, max-age=60",
    "No-Store",
    "max-age=60 , PRIVATE",
    'no-cache="a, b", private',
    'ext="a\\"b", no-store',
    "max-age=60,\tprivate\t",
    "must-understand, private",
  ])(
    "is cacheControl, unchanged, when that keeps shared caches out: %s",
    (cacheControl) => {
      expect(resolvePrivateCacheControl(undefined, cacheControl)).toBe(
        cacheControl,
      );
    },
  );

  it.each(["private, max-age=600", "public, max-age=600"])(
    "is privateCacheControl, unchanged, whatever cacheControl says: %s",
    (privateCacheControl) => {
      for (const cacheControl of [
        undefined,
        "public, max-age=60",
        "no-store",
      ]) {
        expect(
          resolvePrivateCacheControl(privateCacheControl, cacheControl),
        ).toBe(privateCacheControl);
      }
    },
  );
});

describe("validators on every kind of response", () => {
  // Differs from the policy of a placeholder and from the default, so the
  // Cache-Control of a response tells which kind it is.
  const imagePolicy = "public, max-age=120";
  const placeholderPolicy = "public, max-age=60";

  const image = { src: "noimage.jpg", format: "webp" };
  const external = { src: "https://allowed.test/photo.png", format: "webp" };
  const missing = { src: "missing.jpg", format: "webp" };
  const invalid = { src: "noimage.jpg", width: "5000" };

  // The width survives the re-encoding, so it tells which image was served.
  const putOnExternalHost = async (width: number): Promise<void> => {
    const data = await sharp({
      create: { width, height: 10, channels: 3, background: "#336699" },
    })
      .png()
      .toBuffer();
    vi.mocked(axios.get).mockResolvedValue({
      data,
      headers: { "content-type": mimeTypes.png },
      status: 200,
      statusText: "OK",
      config: {},
    });
  };

  beforeEach(async () => {
    await putOnExternalHost(40);
  });

  const send = async (
    query: Record<string, string>,
    {
      vary,
      ifNoneMatch,
      method = "get",
      options = {},
      serverOptions = {},
    }: {
      vary?: string;
      ifNoneMatch?: string;
      method?: "get" | "head" | "post" | "put";
      options?: Partial<PixelServeOptions>;
      serverOptions?: ServerOptions;
    } = {},
  ): Promise<{
    response: Response;
    encoded: boolean;
    done: unknown[];
    failedPhases: string[];
  }> => {
    const done: unknown[] = [];
    const failedPhases: string[] = [];
    const app = express();
    app.use((_req, res, next) => {
      if (vary) res.setHeader("Vary", vary);
      next();
    });
    app.all(
      "/api/v1/pixel/serve",
      registerServe({
        baseDir: assetDir,
        allowedNetworkList: ["allowed.test"],
        cacheControl: imagePolicy,
        onComplete: (context) => {
          done.push(context);
        },
        onError: (_error, { phase }) => {
          failedPhases.push(phase);
        },
        ...options,
      }),
    );
    const pending = request(createServer(serverOptions, app))
      [method]("/api/v1/pixel/serve")
      .query(query);
    if (ifNoneMatch) pending.set("If-None-Match", ifNoneMatch);
    const encode = vi.spyOn(sharp.prototype, "toBuffer");
    try {
      const response = await pending.parse(bufferParser);
      return {
        response,
        encoded: encode.mock.calls.length > 0,
        done,
        failedPhases,
      };
    } finally {
      encode.mockRestore();
    }
  };

  const etagOf = async (query: Record<string, string>): Promise<string> =>
    (await send(query)).response.headers.etag as string;

  describe.each([
    {
      kind: "an image",
      query: image,
      revalidate: false,
      expected: { status: 200, policy: imagePolicy, encoded: true },
    },
    {
      kind: "a 304 sent before Sharp runs",
      query: image,
      revalidate: true,
      expected: { status: 304, policy: imagePolicy, encoded: false },
    },
    {
      kind: "a 304 sent after Sharp has run",
      query: missing,
      revalidate: true,
      expected: { status: 304, policy: placeholderPolicy, encoded: true },
    },
    {
      kind: "a placeholder encoded by Sharp",
      query: missing,
      revalidate: false,
      expected: { status: 200, policy: placeholderPolicy, encoded: true },
    },
    {
      kind: "a placeholder sent as it is",
      query: invalid,
      revalidate: false,
      expected: { status: 200, policy: placeholderPolicy, encoded: false },
    },
  ])("$kind", ({ query, revalidate, expected }) => {
    it.each([
      ["Origin", "Origin, Accept-Encoding"],
      ["accept-encoding, Origin", "accept-encoding, Origin"],
    ])(
      "keeps the Vary: %s of an earlier middleware and names Accept-Encoding once",
      async (vary, merged) => {
        const ifNoneMatch = revalidate ? await etagOf(query) : undefined;

        const { response, encoded } = await send(query, { vary, ifNoneMatch });

        expect({
          status: response.status,
          policy: response.headers["cache-control"],
          encoded,
        }).toEqual(expected);
        expect(response.headers.vary).toBe(merged);
      },
    );
  });

  const completion = (
    query: { src?: string; format: string },
    fields: { outputBytes: number; cached: boolean; fallback: boolean },
  ): unknown => ({
    ...query,
    userId: undefined,
    durationMs: expect.any(Number),
    ...fields,
  });

  // A 304 looks the same to the client whether or not Sharp ran and whatever the
  // hook was told, so both are checked as well.
  describe.each([
    {
      when: "before Sharp runs",
      query: image,
      policy: imagePolicy,
      encodesFor304: false,
      fallback: false,
    },
    {
      when: "after Sharp has run",
      query: missing,
      policy: placeholderPolicy,
      encodesFor304: true,
      fallback: true,
    },
    {
      when: "after an external fetch",
      query: external,
      policy: imagePolicy,
      encodesFor304: true,
      fallback: false,
    },
  ])(
    "If-None-Match compared $when",
    ({ query, policy, encodesFor304, fallback }) => {
      it.each<[string, (etag: string) => string]>([
        ["the ETag", (etag): string => etag],
        ["its weak form", (etag): string => `W/${etag}`],
        ["a list that has it", (etag): string => `"a", ${etag}, "b"`],
        ["a list that has its weak form", (etag): string => `"a",W/${etag}`],
        ["*", (): string => "*"],
      ])("answers 304 to %s", async (_form, header) => {
        const etag = await etagOf(query);

        const { response, encoded, done } = await send(query, {
          ifNoneMatch: header(etag),
        });

        expect(response.status).toBe(304);
        expect(response.body).toHaveLength(0);
        expect(response.headers).toMatchObject({
          etag,
          "cache-control": policy,
          vary: "Accept-Encoding",
        });
        expect(encoded).toBe(encodesFor304);
        expect(done).toEqual([
          completion(query, { outputBytes: 0, cached: true, fallback: false }),
        ]);
      });

      it.each<[string, (etag: string) => string]>([
        [
          "an ETag that differs in its last digit",
          (etag): string =>
            etag.replace(/.(?="$)/, (c): string => (c === "0" ? "1" : "0")),
        ],
        [
          "the ETag with a suffix",
          (etag): string => etag.replace(/"$/, '-gzip"'),
        ],
        ["the ETag without its quotes", (etag): string => etag.slice(1, -1)],
        ["the ETag after a lower-case w/", (etag): string => `w/${etag}`],
        ["a quoted asterisk", (): string => '"*"'],
      ])("sends the body to %s", async (_form, header) => {
        const first = await send(query);
        const etag = first.response.headers.etag as string;
        const body = first.response.body as Buffer;
        expect(header(etag)).not.toBe(etag);

        const { response, done } = await send(query, {
          ifNoneMatch: header(etag),
        });

        expect(response.status).toBe(200);
        expect(body.equals(response.body as Buffer)).toBe(true);
        expect(response.headers.etag).toBe(etag);
        expect(done).toEqual([
          completion(query, {
            outputBytes: body.length,
            cached: false,
            fallback,
          }),
        ]);
      });
    },
  );

  // The image behind an external URL can change without the URL changing, so
  // only its bytes can tell whether the copy of a client is still good.
  describe("an external image that a client already has", () => {
    const widthOf = async (response: Response): Promise<number | undefined> =>
      (await sharp(response.body as Buffer).metadata()).width;

    const etagOfBody = (response: Response): string =>
      `"${createHash("sha256")
        .update(response.body as Buffer)
        .digest("hex")}"`;

    // What the ETag would be if it were made from the URL. Clients can hold one
    // from an earlier version.
    const etagOfUrl = buildDeterministicEtag(
      {
        ...external,
        width: undefined,
        height: undefined,
        quality: 80,
        type: "normal",
        folder: "public",
        parsedUserId: undefined,
      },
      `url:${external.src}`,
    );

    it("is fetched again, once, and confirmed with a 304 while its bytes are the same", async () => {
      const ifNoneMatch = await etagOf(external);
      vi.mocked(axios.get).mockClear();

      const { response, failedPhases } = await send(external, { ifNoneMatch });

      expect(response.status).toBe(304);
      expect(axios.get).toHaveBeenCalledTimes(1);
      expect(failedPhases).toEqual([]);
    });

    it("is sent again, with another ETag, when its bytes have changed", async () => {
      const ifNoneMatch = await etagOf(external);
      await putOnExternalHost(41);

      const { response, done } = await send(external, { ifNoneMatch });

      expect(response.status).toBe(200);
      expect(await widthOf(response)).toBe(41);
      expect(response.headers["cache-control"]).toBe(imagePolicy);
      expect(response.headers.etag).toBe(etagOfBody(response));
      expect(response.headers.etag).not.toBe(ifNoneMatch);
      expect(done).toEqual([
        completion(external, {
          outputBytes: (response.body as Buffer).length,
          cached: false,
          fallback: false,
        }),
      ]);
    });

    it("is sent again when the client has an ETag made from the URL", async () => {
      const { response } = await send(external, { ifNoneMatch: etagOfUrl });

      expect(response.status).toBe(200);
      expect(await widthOf(response)).toBe(40);
      expect(response.headers["cache-control"]).toBe(imagePolicy);
      expect(response.headers.etag).toBe(etagOfBody(response));
    });

    describe.each<[string, number, () => Partial<PixelServeOptions>]>([
      [
        "has left the allowlist",
        0,
        (): Partial<PixelServeOptions> => ({ allowedNetworkList: [] }),
      ],
      [
        "cannot be reached",
        1,
        (): Partial<PixelServeOptions> => {
          vi.mocked(axios.get).mockRejectedValue(new Error("unreachable"));
          return {};
        },
      ],
    ])("from a host that %s", (_reason, fetches, loseHost) => {
      it.each<[string, () => Promise<string>]>([
        [
          "the ETag it was served with",
          (): Promise<string> => etagOf(external),
        ],
        [
          "an ETag made from the URL",
          (): Promise<string> => Promise.resolve(etagOfUrl),
        ],
      ])(
        "is replaced by the placeholder, not confirmed, for %s",
        async (_form, heldEtag) => {
          const ifNoneMatch = await heldEtag();
          vi.mocked(axios.get).mockClear();
          const options = loseHost();

          const { response, done, failedPhases } = await send(external, {
            options,
            ifNoneMatch,
          });

          const placeholder = await sharp(
            await FALLBACKIMAGES.normal(),
          ).metadata();
          expect(response.status).toBe(200);
          expect(await widthOf(response)).toBe(placeholder.width);
          expect(response.headers["cache-control"]).toBe(placeholderPolicy);
          expect(response.headers.etag).toBe(etagOfBody(response));
          expect(axios.get).toHaveBeenCalledTimes(fetches);
          expect(failedPhases).toEqual(["fetch"]);
          expect(done).toEqual([
            completion(external, {
              outputBytes: (response.body as Buffer).length,
              cached: false,
              fallback: true,
            }),
          ]);
        },
      );
    });
  });

  // RFC 9110 section 13.1.2 allows a 304 for GET and HEAD only.
  describe.each([
    { kind: "an image", query: image, fallback: false },
    { kind: "a placeholder encoded by Sharp", query: missing, fallback: true },
  ])("$kind asked for with another method", ({ query, fallback }) => {
    it.each<["post" | "put", string, (etag: string) => string]>([
      ["post", "its ETag", (etag): string => etag],
      ["post", "the weak form", (etag): string => `W/${etag}`],
      ["post", "*", (): string => "*"],
      ["put", "*", (): string => "*"],
    ])(
      "is sent whole to a %s with If-None-Match: %s",
      async (method, _form, header) => {
        const get = await send(query);
        const etag = get.response.headers.etag as string;
        const body = get.response.body as Buffer;

        const { response, done } = await send(query, {
          method,
          ifNoneMatch: header(etag),
        });

        expect(response.status).toBe(200);
        expect(body.length).toBeGreaterThan(0);
        expect(body.equals(response.body as Buffer)).toBe(true);
        expect({ ...response.headers, date: undefined }).toEqual({
          ...get.response.headers,
          date: undefined,
        });
        expect(done).toEqual([
          completion(query, {
            outputBytes: body.length,
            cached: false,
            fallback,
          }),
        ]);
      },
    );
  });

  describe.each([
    {
      kind: "an image when etag is false",
      query: image,
      options: { etag: false },
      policy: imagePolicy,
      completed: image,
      fallback: false,
    },
    {
      kind: "a placeholder encoded by Sharp when etag is false",
      query: missing,
      options: { etag: false },
      policy: placeholderPolicy,
      completed: missing,
      fallback: true,
    },
    {
      kind: "a placeholder sent as it is",
      query: invalid,
      options: {},
      policy: placeholderPolicy,
      completed: { src: undefined, format: "jpeg" },
      fallback: true,
    },
  ])("$kind", ({ query, options, policy, completed, fallback }) => {
    it.each<[string, (body: Buffer) => string | undefined]>([
      ["no If-None-Match", (): undefined => undefined],
      ["If-None-Match: *", (): string => "*"],
      [
        "the ETag Express makes for such a body",
        (body): string => express().get("etag fn")(body) as string,
      ],
    ])("is sent whole and without an ETag to %s", async (_case, header) => {
      const body = (await send(query, { options })).response.body as Buffer;

      const { response, done } = await send(query, {
        options,
        ifNoneMatch: header(body),
      });

      expect(response.status).toBe(200);
      expect(response.headers).not.toHaveProperty("etag");
      expect(response.headers["cache-control"]).toBe(policy);
      expect(body.length).toBeGreaterThan(0);
      expect(body.equals(response.body as Buffer)).toBe(true);
      expect(done).toEqual([
        completion(completed, {
          outputBytes: body.length,
          cached: false,
          fallback,
        }),
      ]);
    });
  });

  it("has no ETag on the placeholder for a file that Sharp refuses, although one was made for the file", async () => {
    const options = { maxInputPixels: 1 };
    const ifNoneMatch = await etagOf(image);

    const { response, done, failedPhases } = await send(image, { options });

    expect(failedPhases).toEqual(["sharp"]);
    expect(response.status).toBe(200);
    expect(response.headers["cache-control"]).toBe(placeholderPolicy);
    expect(response.headers).not.toHaveProperty("etag");
    expect(done).toEqual([
      completion(
        { src: image.src, format: "jpeg" },
        {
          outputBytes: (response.body as Buffer).length,
          cached: false,
          fallback: true,
        },
      ),
    ]);
    // Without the limit, the same request has the ETag that must not leak here.
    expect((await send(image, { ifNoneMatch })).response.status).toBe(304);
  });

  // Node.js drops a body written to a HEAD response, or throws if the server
  // was created with this option. Only the second shows that none was written.
  describe.each([
    ["by default", {}],
    [
      "on a server that rejects a body there",
      { rejectNonStandardBodyWrites: true },
    ],
  ])("a HEAD request %s", (_server, serverOptions) => {
    it.each([
      ["an image", image],
      ["a placeholder encoded by Sharp", missing],
      ["a placeholder sent as it is", invalid],
    ])("gets the headers of %s", async (_kind, query) => {
      const get = await send(query);

      const head = await send(query, { method: "head", serverOptions });

      expect(head.response.status).toBe(200);
      expect(head.response.headers["content-length"]).toBe(
        String((get.response.body as Buffer).length),
      );
      expect({ ...head.response.headers, date: undefined }).toEqual({
        ...get.response.headers,
        date: undefined,
      });
      expect(head.failedPhases).toEqual(get.failedPhases);
      expect(head.done).toEqual([
        { ...(get.done[0] as object), durationMs: expect.any(Number) },
      ]);
    });

    it.each([
      ["before Sharp runs", image, imagePolicy, false],
      ["after Sharp has run", missing, placeholderPolicy, true],
    ])("gets a 304 %s", async (_when, query, policy, encodesFor304) => {
      const etag = await etagOf(query);

      const { response, encoded, done } = await send(query, {
        method: "head",
        serverOptions,
        ifNoneMatch: etag,
      });

      expect(response.status).toBe(304);
      expect(response.headers).toMatchObject({ etag, "cache-control": policy });
      expect(encoded).toBe(encodesFor304);
      expect(done).toEqual([
        completion(query, { outputBytes: 0, cached: true, fallback: false }),
      ]);
    });
  });

  // A request is private when it asks for `folder=private` and `getUserFolder`
  // is there to answer it.
  describe("whether a shared cache may store it", () => {
    const inFolder: Partial<PixelServeOptions> = {
      getUserFolder: () => assetDir,
    };
    const privatePlaceholder = "private, max-age=60";

    const policies = [
      {
        request: "a private request",
        folder: "private",
        options: inFolder,
        policy: "private, no-cache",
        fallbackPolicy: privatePlaceholder,
      },
      {
        request: "a private request without cacheControl",
        folder: "private",
        options: { ...inFolder, cacheControl: undefined },
        policy: "private, no-cache",
        fallbackPolicy: privatePlaceholder,
      },
      {
        request: "a private request when cacheControl is private already",
        folder: "private",
        options: { ...inFolder, cacheControl: "private, max-age=600" },
        policy: "private, max-age=600",
        fallbackPolicy: privatePlaceholder,
      },
      {
        request: "a private request with privateCacheControl",
        folder: "private",
        options: { ...inFolder, privateCacheControl: "public, max-age=300" },
        policy: "public, max-age=300",
        fallbackPolicy: privatePlaceholder,
      },
      {
        request: "a public request to a server with private folders",
        folder: "public",
        options: { ...inFolder, privateCacheControl: "private, max-age=300" },
        policy: imagePolicy,
        fallbackPolicy: placeholderPolicy,
      },
      {
        request: "a request without folder to a server with private folders",
        folder: undefined,
        options: { ...inFolder, privateCacheControl: "private, max-age=300" },
        policy: imagePolicy,
        fallbackPolicy: placeholderPolicy,
      },
      {
        request: "folder=private on a server without getUserFolder",
        folder: "private",
        options: { privateCacheControl: "private, max-age=300" },
        policy: imagePolicy,
        fallbackPolicy: placeholderPolicy,
      },
    ];

    describe.each(policies)(
      "$request",
      ({ folder, options, policy, fallbackPolicy }) => {
        it.each([
          { kind: "an image", query: image, status: 200, encoded: true },
          {
            kind: "a 304 sent before Sharp runs",
            query: image,
            status: 304,
            encoded: false,
          },
          {
            kind: "a 304 for an external image",
            query: external,
            status: 304,
            encoded: true,
          },
        ])("gets the policy of images on $kind", async (expected) => {
          const query = { ...expected.query, ...(folder && { folder }) };
          const ifNoneMatch =
            expected.status === 304
              ? ((await send(query, { options })).response.headers
                  .etag as string)
              : undefined;

          const { response, encoded, failedPhases } = await send(query, {
            options,
            ifNoneMatch,
          });

          expect(response.headers["cache-control"]).toBe(policy);
          expect(response.status).toBe(expected.status);
          expect(encoded).toBe(expected.encoded);
          expect(failedPhases).toEqual([]);
        });

        it.each([
          {
            kind: "a placeholder encoded by Sharp",
            query: missing,
            status: 200,
            failedPhase: "fs",
          },
          {
            kind: "a 304 for that placeholder",
            query: missing,
            status: 304,
            failedPhase: "fs",
          },
          {
            kind: "a placeholder sent because the query is invalid",
            query: invalid,
            status: 200,
            failedPhase: "validation",
          },
          {
            kind: "a placeholder sent because Sharp refuses the file",
            query: image,
            limits: { maxInputPixels: 1 },
            status: 200,
            failedPhase: "sharp",
          },
        ])("gets the policy of placeholders on $kind", async (expected) => {
          const query = { ...expected.query, ...(folder && { folder }) };
          const sent = { options: { ...options, ...expected.limits } };
          const ifNoneMatch =
            expected.status === 304
              ? ((await send(query, sent)).response.headers.etag as string)
              : undefined;

          const { response, failedPhases } = await send(query, {
            ...sent,
            ifNoneMatch,
          });

          expect(response.headers["cache-control"]).toBe(fallbackPolicy);
          expect(response.status).toBe(expected.status);
          expect(failedPhases).toEqual([expected.failedPhase]);
        });
      },
    );

    it("is decided for each request, also when a public one overtakes a private one", async () => {
      let arrive = (): void => {};
      const arrived = new Promise<void>((resolve) => (arrive = resolve));
      let answer = (): void => {};
      const answered = new Promise<void>((resolve) => (answer = resolve));
      const app = express();
      app.get(
        "/image",
        registerServe({
          baseDir: assetDir,
          cacheControl: imagePolicy,
          getUserFolder: async (): Promise<string> => {
            arrive();
            await answered;
            return assetDir;
          },
        }),
      );
      const get = async (folder: string): Promise<unknown> =>
        (
          await request(app)
            .get("/image")
            .query({ ...image, folder })
        ).headers["cache-control"];

      const privateRequest = get("private");
      await arrived;
      const overtaking = await get("public");
      answer();

      expect(overtaking).toBe(imagePolicy);
      expect(await privateRequest).toBe("private, no-cache");
    });

    // The public file with the same name is served then, but the answer still
    // depends on who asks.
    describe.each<[string, Partial<PixelServeOptions>, string[]]>([
      [
        "throws",
        {
          getUserFolder: (): string => {
            throw new Error("no session");
          },
        },
        ["getUserFolder"],
      ],
      ["returns an empty string", { getUserFolder: (): string => "" }, []],
      [
        "returns a folder outside getUserFolderRootDir",
        {
          getUserFolder: (): string => tmpdir(),
          getUserFolderRootDir: assetDir,
        },
        ["getUserFolder"],
      ],
    ])("a private request when getUserFolder %s", (_case, options, phases) => {
      const query = { ...image, folder: "private" };

      it("is private although the public image is sent", async () => {
        const { response, done, failedPhases } = await send(query, { options });

        expect(response.status).toBe(200);
        expect(response.headers["cache-control"]).toBe("private, no-cache");
        expect(done).toEqual([expect.objectContaining({ fallback: false })]);
        expect(failedPhases).toEqual(phases);
      });

      it("is private on the 304 for it", async () => {
        const first = await send(query, { options });

        const { response, encoded } = await send(query, {
          options,
          ifNoneMatch: first.response.headers.etag as string,
        });

        expect(response.status).toBe(304);
        expect(response.headers["cache-control"]).toBe("private, no-cache");
        expect(encoded).toBe(false);
      });

      it("is private on the placeholder for a missing file", async () => {
        const { response } = await send(
          { ...missing, folder: "private" },
          { options },
        );

        expect(response.status).toBe(200);
        expect(response.headers["cache-control"]).toBe(privatePlaceholder);
      });
    });
  });
});

// `getUserFolder` can tell users apart by a session, so two of them can ask for
// the same URL and mean different files.
describe("the ETag of a private image", () => {
  let parent: string;
  let folderOf: Record<string, string>;
  const fields = {
    src: "photo.png",
    width: undefined,
    height: undefined,
    format: "png",
    quality: 80,
    type: "normal",
    folder: "private",
    parsedUserId: undefined,
  } as const;

  beforeEach(async () => {
    parent = await fsp.mkdtemp(path.join(tmpdir(), "pixel-serve-two-users-"));
    folderOf = {};
    // Uncompressed, so the size of the file does not depend on the colour.
    for (const [name, background] of [
      ["public", "#00ff00"],
      ["ann", "#ff0000"],
      ["bob", "#0000ff"],
    ] as const) {
      const folder = path.join(parent, name);
      const file = path.join(folder, "photo.png");
      await fsp.mkdir(folder);
      await sharp({
        create: { width: 40, height: 10, channels: 3, background },
      })
        .png({ compressionLevel: 0 })
        .toFile(file);
      await fsp.utimes(file, 1_700_000_000, 1_700_000_000);
      folderOf[name] = folder;
    }
  });

  afterEach(async () => {
    await fsp.rm(parent, { recursive: true, force: true });
  });

  const get = async (
    user: string,
    {
      ifNoneMatch,
      folder = "private",
      options = {},
    }: {
      ifNoneMatch?: string;
      folder?: "public" | "private";
      options?: Partial<PixelServeOptions>;
    } = {},
  ): Promise<Response> => {
    const app = express();
    app.get(
      "/image",
      registerServe({
        baseDir: folderOf.public as string,
        getUserFolder: (req) => folderOf[req.get("X-Session") ?? ""] ?? "",
        ...options,
      }),
    );
    const pending = request(app)
      .get("/image")
      .query({ src: fields.src, format: fields.format, folder })
      .set("X-Session", user);
    if (ifNoneMatch) pending.set("If-None-Match", ifNoneMatch);
    return pending.parse(bufferParser);
  };

  const identifierIn = (folder: string): Promise<string | null> =>
    buildSourceIdentifier(fields.src, folder);

  const colourOf = async (response: Response): Promise<number[]> => {
    const pixels = await sharp(response.body as Buffer)
      .removeAlpha()
      .raw()
      .toBuffer();
    return [...pixels.subarray(0, 3)];
  };

  it.each([
    { asks: "another user", session: "bob", sent: "bob", colour: [0, 0, 255] },
    {
      asks: "someone whom getUserFolder refuses",
      session: "nobody",
      sent: "public",
      colour: [0, 255, 0],
    },
  ])(
    "does not confirm the copy of a user to $asks, whose file has the same name, size and time",
    async ({ session, sent, colour }) => {
      const identifier = await identifierIn(folderOf.ann as string);
      expect(identifier).toMatch(/^file:/);
      expect(await identifierIn(folderOf[sent] as string)).toBe(identifier);
      const copy = await get("ann");
      expect(await colourOf(copy)).toEqual([255, 0, 0]);

      const response = await get(session, {
        ifNoneMatch: copy.headers.etag as string,
      });

      expect(response.status).toBe(200);
      expect(await colourOf(response)).toEqual(colour);
      expect(response.headers.etag).not.toBe(copy.headers.etag);
    },
  );

  it("still confirms the copy of the same user, before Sharp runs", async () => {
    const first = await get("ann");
    const encode = vi.spyOn(sharp.prototype, "toBuffer");

    const second = await get("ann", {
      ifNoneMatch: first.headers.etag as string,
    });

    expect(second.status).toBe(304);
    expect(second.headers.etag).toBe(first.headers.etag);
    expect(encode).not.toHaveBeenCalled();
  });

  it("is the same when the folder is written another way", async () => {
    const { etag } = (await get("ann")).headers;
    folderOf.ann = `${path.join(parent, "bob")}/../ann/`;

    expect((await get("ann", { ifNoneMatch: etag as string })).status).toBe(
      304,
    );
  });

  it("can be computed with the exported helpers, from the resolved folder", async () => {
    const identifier = await identifierIn(folderOf.bob as string);

    expect((await get("bob")).headers.etag).toBe(
      buildDeterministicEtag(
        fields,
        `${identifier}|${path.resolve(folderOf.bob as string)}`,
      ),
    );
  });

  // The three folders hold a file with the same identifier, so only the folder
  // in the key tells their ETags apart.
  it.each([
    ["returns an empty string", (): string => "", undefined],
    ["returns a folder outside getUserFolderRootDir", undefined, "ann"],
    [
      "throws",
      (): string => {
        throw new Error("no session");
      },
      undefined,
    ],
  ])(
    "can be computed with the exported helpers, from baseDir, when getUserFolder %s",
    async (_case, getUserFolder, root) => {
      const baseDir = folderOf.public as string;
      const identifier = await identifierIn(baseDir);

      const response = await get("bob", {
        options: {
          ...(getUserFolder && { getUserFolder }),
          ...(root && { getUserFolderRootDir: folderOf[root] as string }),
        },
      });

      expect(await colourOf(response)).toEqual([0, 255, 0]);
      expect(response.headers.etag).toBe(
        buildDeterministicEtag(
          fields,
          `${identifier}|${path.resolve(baseDir)}`,
        ),
      );
    },
  );

  it.each([
    { request: "a public request", folder: "public", options: {} },
    {
      request: "folder=private without getUserFolder",
      folder: "private",
      options: { getUserFolder: undefined },
    },
  ] as const)(
    "does not depend on the folder for $request",
    async ({ folder, options }) => {
      const identifier = await identifierIn(folderOf.public as string);

      expect((await get("bob", { folder, options })).headers.etag).toBe(
        buildDeterministicEtag({ ...fields, folder }, identifier as string),
      );
    },
  );
});

describe("an external image that cannot be fetched", () => {
  const src = "https://allowed.test/slow.jpg";

  const get = async (
    options: Partial<PixelServeOptions>,
  ): Promise<{
    response: Response;
    onError: ReturnType<typeof vi.fn>;
    onComplete: ReturnType<typeof vi.fn>;
  }> => {
    const onError = vi.fn();
    const onComplete = vi.fn();
    const app = express();
    app.get(
      "/api/v1/pixel/serve",
      registerServe({
        baseDir: assetDir,
        allowedNetworkList: ["allowed.test"],
        onError,
        onComplete,
        ...options,
      }),
    );
    const response = await request(app)
      .get("/api/v1/pixel/serve")
      .query({ src, format: "jpeg" })
      .parse(bufferParser);
    return { response, onError, onComplete };
  };

  it("is a short-lived placeholder once requestTimeoutMs has passed, reported once with the timeout", async () => {
    const controller = new AbortController();
    const timedOut = new DOMException("timed out", "TimeoutError");
    const timeout = vi
      .spyOn(AbortSignal, "timeout")
      .mockReturnValue(controller.signal);
    vi.mocked(axios.get).mockImplementationOnce(async () => {
      controller.abort(timedOut);
      throw new Error("canceled");
    });

    const { response, onError, onComplete } = await get({
      requestTimeoutMs: 1234,
    });

    expect(timeout.mock.calls).toEqual([[1234]]);
    expect(response.status).toBe(200);
    expect(response.headers["cache-control"]).toBe("public, max-age=60");
    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(onComplete.mock.calls[0]?.[0]).toMatchObject({
      src,
      cached: false,
      fallback: true,
    });
    expect(onError.mock.calls).toEqual([
      [expect.any(Error), { phase: "fetch", src }],
    ]);
    expect((onError.mock.calls[0]?.[0] as Error).cause).toBe(timedOut);
  });

  it("is reported once, and an unreadable placeholder once more as a failure of its own", async () => {
    const unreadable = new Error("placeholder unreadable");
    vi.mocked(axios.get).mockRejectedValueOnce(new Error("network down"));
    vi.spyOn(FALLBACKIMAGES, "normal").mockRejectedValue(unreadable);

    const { response, onError, onComplete } = await get({});

    expect(response.status).toBe(500);
    expect(onComplete).not.toHaveBeenCalled();
    expect(
      onError.mock.calls.map(([err, ctx]) => [
        (err as Error).message,
        (ctx as { phase: string }).phase,
      ]),
    ).toEqual([
      ["network request returned no response", "fetch"],
      ["placeholder unreadable", "fs"],
    ]);
  });
});

describe("a callback timeout longer than a Node timer can hold", () => {
  // Node turns such a delay into 1 ms. Both callbacks answer after a timer that
  // is due later than that, and timers of one process fire in the order they
  // are due.
  const answerLater = <T>(value: T): Promise<T> =>
    new Promise((resolve) => setTimeout(() => resolve(value), 20));

  it("waits for getUserFolder and idHandler instead of serving the public file", async () => {
    const privateDir = await fsp.mkdtemp(path.join(tmpdir(), "pixel-late-"));
    try {
      await sharp({
        create: { width: 60, height: 40, channels: 3, background: "#336699" },
      })
        .png()
        .toFile(path.join(privateDir, "noimage.jpg"));
      const getUserFolder = vi.fn(() => answerLater(privateDir));
      const onError = vi.fn();
      const app = express();
      app.get(
        "/api/v1/pixel/serve",
        registerServe({
          baseDir: assetDir,
          idHandler: (id) => answerLater(`user-${id}`),
          getUserFolder,
          idHandlerTimeoutMs: 2 ** 31,
          requestTimeoutMs: 2 ** 31,
          onError,
        }),
      );

      const response = await request(app)
        .get("/api/v1/pixel/serve")
        .query({
          src: "noimage.jpg",
          folder: "private",
          userId: "7",
          format: "png",
        })
        .parse(bufferParser);

      expect(onError).not.toHaveBeenCalled();
      expect(getUserFolder).toHaveBeenCalledWith(expect.anything(), "user-7");
      expect(await sharp(response.body as Buffer).metadata()).toMatchObject({
        width: 60,
        height: 40,
      });
    } finally {
      await fsp.rm(privateDir, { recursive: true, force: true });
    }
  });
});

// These tests look at the bytes that arrive, not at how Sharp is called.
describe("the pixels of the image that is sent", () => {
  const imagePolicy = "public, max-age=120";
  let baseDir: string;

  beforeEach(async () => {
    baseDir = await fsp.mkdtemp(path.join(tmpdir(), "pixel-serve-pixels-"));
  });

  afterEach(async () => {
    await fsp.rm(baseDir, { recursive: true, force: true });
  });

  const get = async (
    query: Record<string, string>,
    options: Partial<PixelServeOptions> = {},
  ): Promise<{ response: Response; body: Buffer }> => {
    const onError = vi.fn();
    const app = express();
    app.get(
      "/image",
      registerServe({
        baseDir,
        cacheControl: imagePolicy,
        onError,
        ...options,
      }),
    );
    const response = await request(app)
      .get("/image")
      .query(query)
      .parse(bufferParser);
    expect(onError.mock.calls).toEqual([]);
    expect(response.status).toBe(200);
    // A placeholder has a policy of its own, so this is the requested image.
    expect(response.headers["cache-control"]).toBe(imagePolicy);
    return { response, body: response.body as Buffer };
  };

  // 4,096 colours, each used once. A palette holds 256 at most.
  const size = 64;
  const pixels = Buffer.from(
    Array.from({ length: size * size }, (_, index) => {
      const x = index % size;
      const y = Math.floor(index / size);
      return [x * 4, y * 4, (x * y) % 256];
    }).flat(),
  );

  describe("a PNG", () => {
    const coloursOf = async (body: Buffer): Promise<number> => {
      const raw = await sharp(body).removeAlpha().raw().toBuffer();
      const colours = new Set<number>();
      for (let i = 0; i < raw.length; i += 3) colours.add(raw.readUIntBE(i, 3));
      return colours.size;
    };

    beforeEach(async () => {
      await sharp(pixels, { raw: { width: size, height: size, channels: 3 } })
        .png()
        .toFile(path.join(baseDir, "photo.png"));
    });

    it.each([undefined, 1, 100])(
      "keeps every pixel when the request sends no quality (defaultQuality: %s)",
      async (defaultQuality) => {
        const { response, body } = await get(
          { src: "photo.png", format: "png" },
          { defaultQuality },
        );

        expect(response.headers["content-type"]).toBe(mimeTypes.png);
        expect((await sharp(body).metadata()).isPalette).toBe(false);
        expect((await sharp(body).raw().toBuffer()).equals(pixels)).toBe(true);
      },
    );

    it("keeps more colours than a palette holds after resizing", async () => {
      const { body } = await get({
        src: "photo.png",
        format: "png",
        width: "50",
      });

      const { width, isPalette } = await sharp(body).metadata();
      expect({ width, isPalette }).toEqual({ width: 50, isPalette: false });
      expect(await coloursOf(body)).toBeGreaterThan(256);
    });

    // 80 is the default as well: what counts is that the request sent it.
    it.each(["1", "80", "100"])(
      "is reduced to a palette when the request sends quality=%s",
      async (quality) => {
        const { response, body } = await get({
          src: "photo.png",
          format: "png",
          quality,
        });

        expect(response.headers["content-type"]).toBe(mimeTypes.png);
        expect((await sharp(body).metadata()).isPalette).toBe(true);
        expect(await coloursOf(body)).toBeLessThanOrEqual(256);
      },
    );

    it.each(["jpeg", "jpg", "webp", "avif", "tiff"])(
      "does not change the other formats: %s is encoded with defaultQuality",
      async (format) => {
        const image = { src: "photo.png", format };

        const byDefault = await get(image, { defaultQuality: 20 });
        const requested = await get({ ...image, quality: "20" });
        const better = await get({ ...image, quality: "90" });

        expect(byDefault.response.headers["content-type"]).toBe(
          mimeTypes[format],
        );
        expect(byDefault.body.equals(requested.body)).toBe(true);
        expect(byDefault.body.equals(better.body)).toBe(false);
      },
    );
  });

  describe("a transparent image", () => {
    // Three stripes of one colour: transparent, half transparent and opaque. The
    // colour is there under the transparent one too, and must not appear.
    const stripe = 32;
    const height = 48;
    const stripes = (channels: 2 | 4, colour: number[]): Sharp => {
      const width = 3 * stripe;
      const data = Buffer.from(
        Array.from({ length: width * height }, (_, index) => {
          const alpha = [0, 128, 255][Math.floor((index % width) / stripe)];
          return [...colour, alpha as number];
        }).flat(),
      );
      return sharp(data, { raw: { width, height, channels } });
    };
    const red = [200, 0, 0];

    // The colour in the middle of each stripe, where a lossy encoder is exact to
    // a few levels, and the number of channels.
    const middles = async (
      body: Buffer,
    ): Promise<{ channels: number; colours: number[][] }> => {
      const { data, info } = await sharp(body)
        .raw()
        .toBuffer({ resolveWithObject: true });
      const row = Math.floor(info.height / 2) * info.width;
      const colours = [1, 3, 5].map((sixth) => {
        const start =
          (row + Math.floor((sixth * info.width) / 6)) * info.channels;
        return [...data.subarray(start, start + info.channels)];
      });
      return { channels: info.channels, colours };
    };

    const expectColours = (actual: number[][], expected: number[][]): void => {
      const furthest = Math.max(
        ...expected.flatMap((colour, i) =>
          colour.map((level, j) =>
            Math.abs(level - (actual[i]?.[j] ?? Infinity)),
          ),
        ),
      );
      expect(
        furthest,
        `got ${JSON.stringify(actual)}, expected about ${JSON.stringify(expected)}`,
      ).toBeLessThanOrEqual(4);
    };

    const onWhite = [
      [255, 255, 255],
      [227, 127, 127],
      [200, 0, 0],
    ];

    const greyOnWhite = [
      [255, 255, 255],
      [177, 177, 177],
      [100, 100, 100],
    ];

    // One more channel behind alpha, such as a selection that was saved with the
    // image. It says nothing about transparency, and it is 0 where alpha is 255.
    const withMask = (image: Sharp): Sharp => {
      const width = 3 * stripe;
      const mask = Buffer.from(
        Array.from({ length: width * height }, (_, index) => {
          const level = [77, 255, 0][Math.floor((index % width) / stripe)];
          return level as number;
        }),
      );
      return image.joinChannel(mask, { raw: { width, height, channels: 1 } });
    };

    beforeEach(async () => {
      await stripes(4, red).png().toFile(path.join(baseDir, "logo.png"));
    });

    it.each<{ asked: string; query: Record<string, string>; type?: string }>([
      { asked: "jpeg", query: { format: "jpeg" }, type: mimeTypes.jpeg },
      { asked: "jpg", query: { format: "jpg" }, type: mimeTypes.jpeg },
      { asked: "no format", query: {}, type: mimeTypes.jpeg },
      { asked: "tiff", query: { format: "tiff" }, type: mimeTypes.tiff },
    ])(
      "is put on white in a format that is sent without transparency: $asked",
      async ({ query, type }) => {
        const { response, body } = await get({
          src: "logo.png",
          quality: "100",
          ...query,
        });

        expect(response.headers["content-type"]).toBe(type);
        expectColours((await middles(body)).colours, onWhite);
      },
    );

    it.each(["png", "webp", "avif"])(
      "stays transparent in %s",
      async (format) => {
        const { body } = await get({ src: "logo.png", format });

        const { channels, colours } = await middles(body);
        expect(channels).toBe(4);
        expectColours(
          colours.map((colour) => colour.slice(3)),
          [[0], [128], [255]],
        );
      },
    );

    it("stays transparent in gif, which has no half transparency", async () => {
      const { body } = await get({ src: "logo.png", format: "gif" });

      const { colours } = await middles(body);
      expect([colours[0]?.[3], colours[2]?.[3]]).toEqual([0, 255]);
    });

    it("is put on white when it is resized too", async () => {
      const { body } = await get({ src: "logo.png", width: "60" });

      const { width, height: newHeight } = await sharp(body).metadata();
      expect({ width, newHeight }).toEqual({ width: 60, newHeight: 30 });
      expectColours((await middles(body)).colours, onWhite);
    });

    // Sharp does not treat them all alike: a mask behind alpha makes it fail, in
    // Lab it takes white for another colour, and it blends 16-bit colours that
    // have a profile in Display P3 and not in sRGB.
    it.each([
      {
        kind: "RGB with a mask after the alpha channel",
        make: (): Sharp => withMask(stripes(4, red)).toColourspace("srgb"),
        is: { space: "srgb", channels: 5 },
        expected: onWhite,
      },
      {
        kind: "greyscale with a mask after the alpha channel",
        make: (): Sharp => withMask(stripes(2, [100])).toColourspace("b-w"),
        is: { space: "b-w", channels: 3 },
        expected: greyOnWhite,
      },
      {
        kind: "16-bit RGB",
        make: (): Sharp => stripes(4, red).toColourspace("rgb16"),
        is: { space: "rgb16", channels: 4 },
        expected: onWhite,
      },
      {
        kind: "16-bit RGB with a colour profile",
        make: (): Sharp =>
          stripes(4, red).toColourspace("rgb16").withIccProfile("p3"),
        is: { space: "rgb16", channels: 4, hasProfile: true },
        expected: [
          [255, 255, 255],
          [227, 129, 128],
          [199, 4, 0],
        ],
      },
      {
        kind: "16-bit greyscale",
        make: (): Sharp => stripes(2, [100]).toColourspace("grey16"),
        is: { space: "grey16", channels: 2 },
        expected: greyOnWhite,
      },
      {
        kind: "floating-point Lab",
        make: (): Sharp => stripes(4, red).toColourspace("lab"),
        is: { space: "lab", channels: 4 },
        expected: onWhite,
      },
      {
        kind: "16-bit Lab",
        make: (): Sharp => stripes(4, red).toColourspace("labs"),
        is: { space: "labs", channels: 4 },
        expected: onWhite,
      },
      {
        kind: "CMYK",
        make: (): Sharp => stripes(4, red).toColourspace("cmyk"),
        is: { space: "cmyk", channels: 5 },
        // The red that CMYK can show.
        expected: [
          [255, 255, 255],
          [233, 134, 137],
          [212, 15, 24],
        ],
      },
    ])("is put on white when it is $kind", async ({ make, is, expected }) => {
      const file = path.join(baseDir, "layers.tif");
      await make().tiff({ compression: "lzw" }).toFile(file);
      expect(await sharp(file).metadata()).toMatchObject(is);

      const { body } = await get({
        src: "layers.tif",
        format: "jpeg",
        width: "60",
        quality: "100",
      });

      expect(await sharp(body).metadata()).toMatchObject({
        format: "jpeg",
        width: 60,
        height: 30,
      });
      expectColours((await middles(body)).colours, expected);
    });

    it("is turned upright once when it has a mask", async () => {
      await withMask(stripes(4, red))
        .toColourspace("srgb")
        .withMetadata({ orientation: 3 })
        .tiff({ compression: "lzw" })
        .toFile(path.join(baseDir, "layers.tif"));

      const { body } = await get({ src: "layers.tif", format: "jpeg" });

      expectColours((await middles(body)).colours, [...onWhite].reverse());
    });

    it.each(["png", "webp"])(
      "keeps its opaque parts in %s when it is resized, whatever a mask says",
      async (format) => {
        await withMask(stripes(4, red))
          .toColourspace("srgb")
          .tiff({ compression: "lzw" })
          .toFile(path.join(baseDir, "layers.tif"));

        const { body } = await get({ src: "layers.tif", format, width: "60" });

        const { colours } = await middles(body);
        expect(colours.map((colour) => colour[3])).toEqual([0, 128, 255]);
        expectColours(colours.slice(2), [[200, 0, 0, 255]]);
      },
    );

    it("is put on white when it is greyscale", async () => {
      await stripes(2, [100])
        .toColourspace("b-w")
        .png()
        .toFile(path.join(baseDir, "grey.png"));
      const source = await sharp(path.join(baseDir, "grey.png")).metadata();
      expect(source).toMatchObject({ space: "b-w", channels: 2 });
      const onComplete = vi.fn();

      const { body } = await get(
        { src: "grey.png", format: "jpeg" },
        { onComplete },
      );

      expectColours((await middles(body)).colours, greyOnWhite);
      expect(onComplete.mock.calls).toEqual([
        [expect.objectContaining({ format: "jpeg", fallback: false })],
      ]);
    });

    it("is put on white when it is an SVG", async () => {
      await fsp.writeFile(
        path.join(baseDir, "logo.svg"),
        `<svg xmlns="http://www.w3.org/2000/svg" width="96" height="48">
          <rect x="32" width="32" height="48" fill="rgb(200,0,0)" fill-opacity="0.5"/>
          <rect x="64" width="32" height="48" fill="rgb(200,0,0)"/>
        </svg>`,
      );

      const { body } = await get(
        { src: "logo.svg", format: "jpeg" },
        { allowSvgInput: true },
      );

      expectColours((await middles(body)).colours, onWhite);
    });

    it.each(["jpeg", "tiff"] as const)(
      "leaves an image without transparent parts as it was in %s, with an alpha channel or without",
      async (format) => {
        const photo = sharp(pixels, {
          raw: { width: size, height: size, channels: 3 },
        });
        const rgb = path.join(baseDir, "rgb.png");
        await photo.clone().png().toFile(rgb);
        await photo
          .clone()
          .ensureAlpha()
          .png()
          .toFile(path.join(baseDir, "rgba.png"));

        const withoutAlpha = await get({ src: "rgb.png", format });
        const withAlpha = await get({ src: "rgba.png", format });

        const plain = await sharp(rgb)
          .toFormat(format, { quality: 80 })
          .toBuffer();
        expect(withoutAlpha.body.equals(plain)).toBe(true);
        expect(withAlpha.body.equals(plain)).toBe(true);
      },
    );
  });
});

describe("the avatar placeholder as a JPEG", () => {
  it("has a white background where the bundled PNG is transparent", async () => {
    const bundled = await sharp(await FALLBACKIMAGES.avatar())
      .ensureAlpha()
      .raw()
      .toBuffer();
    expect(bundled[3]).toBe(0);
    const onComplete = vi.fn();
    const app = express();
    app.get("/image", registerServe({ baseDir: assetDir, onComplete }));

    const response = await request(app)
      .get("/image")
      .query({ src: "missing.jpg", type: "avatar" })
      .parse(bufferParser);

    expect(response.headers["content-type"]).toBe(mimeTypes.jpeg);
    const pixels = await sharp(response.body as Buffer)
      .raw()
      .toBuffer();
    expect([...pixels.subarray(0, 3)]).toEqual([255, 255, 255]);
    expect(onComplete.mock.calls).toEqual([
      [expect.objectContaining({ format: "jpeg", fallback: true })],
    ]);
  });
});

// A release can send other bytes for the same file and the same request. A client
// that holds the old image has to get the new one then, not a 304.
describe("the ETag of a local image that an older release sent", () => {
  const fields = {
    src: "photo.png",
    width: 200,
    height: 100,
    format: "png",
    quality: 80,
    type: "normal",
    folder: "public",
    parsedUserId: "7",
  } as const;
  const identifier = "file:1700000000000:1234";

  const sha256 = (text: string): string =>
    `"${createHash("sha256").update(text).digest("hex")}"`;

  it("differs from the one that is built now", () => {
    // Recorded from release 2.12.0.
    const old =
      '"aaa65faed9ae24cd79a77e10ae3d079fe73a96be3d77a8a338969fd8a92e67fc"';
    const key =
      '"src":"photo.png","w":200,"h":100,"f":"png","q":80,"t":"normal","fo":"public","u":"7","sid":"file:1700000000000:1234"}';
    expect(sha256(`{${key}`)).toBe(old);

    const etag = buildDeterministicEtag(fields, identifier);

    expect(etag).not.toBe(old);
    // Spelled out, so it cannot depend on the process or the time.
    expect(etag).toBe(sha256(`{"v":2,${key}`));
    expect(buildDeterministicEtag({ ...fields }, identifier)).toBe(etag);
  });

  it("is answered with the new image once, and the new ETag with a 304", async () => {
    const baseDir = await fsp.mkdtemp(path.join(tmpdir(), "pixel-serve-old-"));
    try {
      await sharp({
        create: { width: 40, height: 10, channels: 3, background: "#336699" },
      })
        .png()
        .toFile(path.join(baseDir, "photo.png"));
      const { mtimeMs, size } = await fsp.stat(path.join(baseDir, "photo.png"));
      const old = sha256(
        `{"src":"photo.png","w":"","h":"","f":"png","q":80,"t":"normal","fo":"public","u":"","sid":"file:${mtimeMs}:${size}"}`,
      );
      const onComplete = vi.fn();
      const app = express();
      app.get("/image", registerServe({ baseDir, onComplete }));
      const get = (ifNoneMatch: string): Promise<Response> =>
        request(app)
          .get("/image")
          .query({ src: "photo.png", format: "png" })
          .set("If-None-Match", ifNoneMatch)
          .parse(bufferParser);

      const encode = vi.spyOn(sharp.prototype, "toBuffer");

      const upgraded = await get(old);

      expect(upgraded.status).toBe(200);
      expect(encode).toHaveBeenCalledTimes(1);
      expect(upgraded.headers.etag).not.toBe(old);
      expect((await sharp(upgraded.body as Buffer).metadata()).width).toBe(40);

      encode.mockClear();
      const confirmed = await get(upgraded.headers.etag as string);

      expect(confirmed.status).toBe(304);
      expect(encode).not.toHaveBeenCalled();
      expect(
        onComplete.mock.calls.map(
          ([context]) => (context as { cached: boolean }).cached,
        ),
      ).toEqual([false, true]);
    } finally {
      await fsp.rm(baseDir, { recursive: true, force: true });
    }
  });
});
