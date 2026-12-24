import { describe, expect, it, vi } from "vitest";
import { optionsSchema, userDataSchema } from "./schema";

describe("userDataSchema", () => {
  it("validates minimal input with defaults", () => {
    const result = userDataSchema.parse({});
    // src is intentionally truly optional with no default — pixel.ts handles
    // empty/missing src via the `if (!userData.src)` branch (Task 13).
    expect(result.src).toBeUndefined();
    expect(result.folder).toBe("public");
    expect(result.type).toBe("normal");
    // Phase 5: quality is no longer defaulted at the schema layer — the raw
    // schema now yields `undefined`, and `renderUserData`'s
    // `parsed.quality ?? bounds.defaultQuality` is the sole place a default
    // (80 by default) is applied. See renders.test.ts for that contract.
    expect(result.quality).toBeUndefined();
  });

  it("validates complete input", () => {
    const result = userDataSchema.parse({
      src: "/image.jpg",
      format: "png",
      width: 800,
      height: 600,
      quality: 90,
      folder: "private",
      type: "avatar",
      userId: "user123",
    });

    expect(result.src).toBe("/image.jpg");
    expect(result.format).toBe("png");
    expect(result.width).toBe(800);
    expect(result.height).toBe(600);
    expect(result.quality).toBe(90);
    expect(result.folder).toBe("private");
    expect(result.type).toBe("avatar");
    expect(result.userId).toBe("user123");
  });

  it("transforms string dimensions to numbers", () => {
    const result = userDataSchema.parse({
      width: "500",
      height: "400",
      quality: "85",
    });

    expect(result.width).toBe(500);
    expect(result.height).toBe(400);
    expect(result.quality).toBe(85);
  });

  it("transforms format to lowercase", () => {
    const result = userDataSchema.parse({ format: "WEBP" });
    expect(result.format).toBe("webp");
  });

  it("returns undefined for invalid format", () => {
    const result = userDataSchema.parse({ format: "invalid" });
    expect(result.format).toBeUndefined();
  });

  it("trims and validates userId", () => {
    const result = userDataSchema.parse({ userId: "  test  " });
    expect(result.userId).toBe("test");
  });

  it("converts numeric userId to string", () => {
    const result = userDataSchema.parse({ userId: 12345 });
    expect(result.userId).toBe("12345");
  });

  it("rejects width below the framework floor of 1", () => {
    // The framework hard window is [1, 4000]. 0 and negatives are rejected;
    // small positive sizes (see below) are now accepted so 32px/48px avatars
    // and icons are servable — the floor was lowered from 50 to 1.
    expect(() => userDataSchema.parse({ width: 0 })).toThrow("width too small");
    expect(() => userDataSchema.parse({ width: -5 })).toThrow(
      "width too small",
    );
  });

  it("accepts small in-window widths (32, 48) that were previously rejected", () => {
    expect(userDataSchema.parse({ width: 32 }).width).toBe(32);
    expect(userDataSchema.parse({ width: 48 }).width).toBe(48);
    expect(userDataSchema.parse({ width: 1 }).width).toBe(1);
  });

  it("rejects width above maximum", () => {
    expect(() => userDataSchema.parse({ width: 5000 })).toThrow(
      "width too large",
    );
  });

  it("rejects height below the framework floor of 1", () => {
    expect(() => userDataSchema.parse({ height: 0 })).toThrow(
      "height too small",
    );
    expect(() => userDataSchema.parse({ height: -5 })).toThrow(
      "height too small",
    );
  });

  it("accepts small in-window heights (32, 48) that were previously rejected", () => {
    expect(userDataSchema.parse({ height: 32 }).height).toBe(32);
    expect(userDataSchema.parse({ height: 48 }).height).toBe(48);
  });

  it("rejects height above maximum", () => {
    expect(() => userDataSchema.parse({ height: 5000 })).toThrow(
      "height too large",
    );
  });

  it("rejects quality below minimum", () => {
    expect(() => userDataSchema.parse({ quality: 0 })).toThrow();
  });

  it("rejects quality above maximum", () => {
    expect(() => userDataSchema.parse({ quality: 101 })).toThrow();
  });

  it.each(["width", "height", "quality"] as const)(
    "rejects a %s inside the range that is not a whole number",
    (field) => {
      const result = userDataSchema.safeParse({ [field]: "80.5" });

      expect(result.success).toBe(false);
      expect(result.error?.issues).toEqual([
        expect.objectContaining({ path: [field], expected: "int" }),
      ]);
      expect(userDataSchema.parse({ [field]: "80" })[field]).toBe(80);
    },
  );

  it("rejects userId that is too long", () => {
    const longUserId = "a".repeat(129);
    expect(() => userDataSchema.parse({ userId: longUserId })).toThrow(
      "userId too long",
    );
  });

  it("rejects empty userId after trim", () => {
    expect(() => userDataSchema.parse({ userId: "   " })).toThrow(
      "userId cannot be empty",
    );
  });

  it("handles undefined values for optional fields", () => {
    const result = userDataSchema.parse({
      width: undefined,
      height: undefined,
      quality: undefined,
      userId: undefined,
    });

    expect(result.width).toBeUndefined();
    expect(result.height).toBeUndefined();
    // Phase 5: an explicit `undefined` quality is no longer coerced to 80 at
    // the schema layer (see the "validates minimal input with defaults" case
    // above for the same contract on a totally-omitted key).
    expect(result.quality).toBeUndefined();
    expect(result.userId).toBeUndefined();
  });

  it("rejects null values for height (strict typing)", () => {
    expect(() => userDataSchema.parse({ height: null })).toThrow();
  });

  it("rejects unknown fields in strict mode", () => {
    expect(() => userDataSchema.parse({ unknownField: "value" })).toThrow();
  });
});

describe("optionsSchema", () => {
  it("validates minimal options with defaults", () => {
    const result = optionsSchema.parse({ baseDir: "/images" });
    expect(result.baseDir).toBe("/images");
    expect(result.minWidth).toBe(50);
    expect(result.maxWidth).toBe(4000);
    expect(result.minHeight).toBe(50);
    expect(result.maxHeight).toBe(4000);
    expect(result.defaultQuality).toBe(80);
    expect(result.requestTimeoutMs).toBe(5000);
    expect(result.maxDownloadBytes).toBe(5_000_000);
    expect(result.etag).toBe(true);
    expect(result.allowedNetworkList).toEqual([]);
  });

  it("validates complete options", () => {
    const idHandler = (id: string): string => `user-${id}`;
    const getUserFolder = async (): Promise<string> => "/private";

    const result = optionsSchema.parse({
      baseDir: "/custom",
      idHandler,
      getUserFolder,
      websiteURL: "example.com",
      apiRegex: /^\/api\//,
      allowedNetworkList: ["cdn.example.com", "images.example.com"],
      cacheControl: "private, max-age=3600",
      etag: false,
      minWidth: 100,
      maxWidth: 2000,
      minHeight: 100,
      maxHeight: 2000,
      defaultQuality: 90,
      requestTimeoutMs: 10000,
      maxDownloadBytes: 10_000_000,
    });

    expect(result.baseDir).toBe("/custom");
    expect(result.idHandler).toBe(idHandler);
    expect(result.getUserFolder).toBe(getUserFolder);
    expect(result.websiteURL).toBe("example.com");
    expect(result.apiRegex.source).toBe("^\\/api\\/");
    expect(result.allowedNetworkList).toEqual([
      "cdn.example.com",
      "images.example.com",
    ]);
    expect(result.cacheControl).toBe("private, max-age=3600");
    expect(result.etag).toBe(false);
  });

  it("rejects empty baseDir", () => {
    expect(() => optionsSchema.parse({ baseDir: "" })).toThrow(
      "baseDir is required",
    );
  });

  it("rejects missing baseDir", () => {
    expect(() => optionsSchema.parse({})).toThrow();
  });

  it("rejects non-function idHandler", () => {
    expect(() =>
      optionsSchema.parse({ baseDir: "/images", idHandler: "not a function" }),
    ).toThrow("idHandler must be a function");
  });

  it("rejects non-function getUserFolder", () => {
    expect(() =>
      optionsSchema.parse({
        baseDir: "/images",
        getUserFolder: "not a function",
      }),
    ).toThrow("getUserFolder must be a function");
  });

  it("accepts URL format for websiteURL", () => {
    const result = optionsSchema.parse({
      baseDir: "/images",
      websiteURL: "https://example.com/path",
    });
    expect(result.websiteURL).toBe("https://example.com/path");
  });

  it("accepts domain-only format for websiteURL", () => {
    const result = optionsSchema.parse({
      baseDir: "/images",
      websiteURL: "example.com",
    });
    expect(result.websiteURL).toBe("example.com");
  });

  it("accepts domain with subdomain for websiteURL", () => {
    const result = optionsSchema.parse({
      baseDir: "/images",
      websiteURL: "www.example.com",
    });
    expect(result.websiteURL).toBe("www.example.com");
  });

  it("uses default API regex when not provided", () => {
    const result = optionsSchema.parse({ baseDir: "/images" });
    expect(result.apiRegex.source).toBe("^\\/api\\/v1\\/");
  });

  it("rejects unknown fields in strict mode", () => {
    expect(() =>
      optionsSchema.parse({ baseDir: "/images", unknownField: "value" }),
    ).toThrow();
  });

  it("validates numeric constraints", () => {
    expect(() =>
      optionsSchema.parse({ baseDir: "/images", minWidth: 0 }),
    ).toThrow();

    expect(() =>
      optionsSchema.parse({ baseDir: "/images", minWidth: -1 }),
    ).toThrow();

    expect(() =>
      optionsSchema.parse({ baseDir: "/images", requestTimeoutMs: 0 }),
    ).toThrow();

    expect(() =>
      optionsSchema.parse({ baseDir: "/images", maxDownloadBytes: 0 }),
    ).toThrow();
  });

  it("validates quality range", () => {
    expect(() =>
      optionsSchema.parse({ baseDir: "/images", defaultQuality: 0 }),
    ).toThrow();

    expect(() =>
      optionsSchema.parse({ baseDir: "/images", defaultQuality: 101 }),
    ).toThrow();
  });

  it("rejects minWidth greater than maxWidth", () => {
    expect(() =>
      optionsSchema.parse({
        baseDir: "/images",
        minWidth: 5000,
        maxWidth: 100,
      }),
    ).toThrow("minWidth must be less than or equal to maxWidth");
  });

  it("rejects minHeight greater than maxHeight", () => {
    expect(() =>
      optionsSchema.parse({
        baseDir: "/images",
        minHeight: 5000,
        maxHeight: 100,
      }),
    ).toThrow("minHeight must be less than or equal to maxHeight");
  });

  it("accepts minWidth equal to maxWidth", () => {
    const result = optionsSchema.parse({
      baseDir: "/images",
      minWidth: 500,
      maxWidth: 500,
    });
    expect(result.minWidth).toBe(500);
    expect(result.maxWidth).toBe(500);
  });

  it("rejects maxWidth above the framework's 4000 ceiling", () => {
    expect(() =>
      optionsSchema.parse({ baseDir: "/images", maxWidth: 6000 }),
    ).toThrow(
      /maxWidth must lie within the framework's hard \[1, 4000\] dimension window/,
    );
  });

  it("accepts minWidth below the old 50 floor (now permitted down to 1)", () => {
    // The framework floor was lowered from 50 to 1, so an operator may now
    // configure a small minWidth to serve true small images (32px avatars,
    // 16px favicons). Values below 1 are still rejected by `.positive()`.
    expect(
      optionsSchema.parse({ baseDir: "/images", minWidth: 10 }).minWidth,
    ).toBe(10);
    expect(
      optionsSchema.parse({ baseDir: "/images", minWidth: 1 }).minWidth,
    ).toBe(1);
    expect(() =>
      optionsSchema.parse({ baseDir: "/images", minWidth: 0 }),
    ).toThrow();
    expect(() =>
      optionsSchema.parse({ baseDir: "/images", minWidth: -5 }),
    ).toThrow();
  });

  it("rejects maxHeight above the framework's 4000 ceiling", () => {
    expect(() =>
      optionsSchema.parse({ baseDir: "/images", maxHeight: 5000 }),
    ).toThrow(
      /maxHeight must lie within the framework's hard \[1, 4000\] dimension window/,
    );
  });

  it("accepts minHeight below the old 50 floor (now permitted down to 1)", () => {
    expect(
      optionsSchema.parse({ baseDir: "/images", minHeight: 10 }).minHeight,
    ).toBe(10);
    expect(() =>
      optionsSchema.parse({ baseDir: "/images", minHeight: 0 }),
    ).toThrow();
  });

  it("accepts operator bounds at the exact [50, 4000] window edges", () => {
    const result = optionsSchema.parse({
      baseDir: "/images",
      minWidth: 50,
      maxWidth: 4000,
      minHeight: 50,
      maxHeight: 4000,
    });
    expect(result.minWidth).toBe(50);
    expect(result.maxWidth).toBe(4000);
    expect(result.minHeight).toBe(50);
    expect(result.maxHeight).toBe(4000);
  });

  it("provides defaults for SSRF/decompression-bomb options", () => {
    const result = optionsSchema.parse({ baseDir: "/images" });
    expect(result.maxRedirects).toBe(3);
    expect(result.maxInputPixels).toBe(16_000 * 16_000);
    expect(result.allowSvgInput).toBe(false);
  });

  it("accepts overrides for SSRF/decompression-bomb options", () => {
    const result = optionsSchema.parse({
      baseDir: "/images",
      maxRedirects: 0,
      maxInputPixels: 1000,
      allowSvgInput: true,
    });
    expect(result.maxRedirects).toBe(0);
    expect(result.maxInputPixels).toBe(1000);
    expect(result.allowSvgInput).toBe(true);
  });

  it("rejects negative maxRedirects", () => {
    expect(() =>
      optionsSchema.parse({ baseDir: "/images", maxRedirects: -1 }),
    ).toThrow();
  });

  it("rejects maxRedirects above the hard cap", () => {
    expect(() =>
      optionsSchema.parse({ baseDir: "/images", maxRedirects: 50 }),
    ).toThrow();
  });

  it("rejects non-positive maxInputPixels", () => {
    expect(() =>
      optionsSchema.parse({ baseDir: "/images", maxInputPixels: 0 }),
    ).toThrow();
  });
});

describe("allowedNetworkList entry validation (Task 9)", () => {
  it("rejects an empty-string entry", () => {
    expect(() =>
      optionsSchema.parse({ baseDir: "/images", allowedNetworkList: [""] }),
    ).toThrow(/allowedNetworkList entries cannot be empty/);
  });

  it("rejects a whitespace-only entry", () => {
    // The inner schema trims first, so `"  "` collapses to `""` and is
    // caught by `.min(1)` — the operator gets the "cannot be empty"
    // message which is the more actionable surface for this failure mode.
    expect(() =>
      optionsSchema.parse({ baseDir: "/images", allowedNetworkList: ["  "] }),
    ).toThrow(/allowedNetworkList entries cannot be empty/);
  });

  it("rejects a mixed array containing empty and whitespace entries", () => {
    expect(() =>
      optionsSchema.parse({
        baseDir: "/images",
        allowedNetworkList: ["", "  "],
      }),
    ).toThrow();
  });

  it("rejects an entry containing internal whitespace", () => {
    expect(() =>
      optionsSchema.parse({
        baseDir: "/images",
        allowedNetworkList: ["cdn .example.com"],
      }),
    ).toThrow(/allowedNetworkList entry is not a valid hostname/);
  });

  it("rejects an entry containing protocol or path characters", () => {
    expect(() =>
      optionsSchema.parse({
        baseDir: "/images",
        allowedNetworkList: ["https://cdn.example.com"],
      }),
    ).toThrow(/allowedNetworkList entry is not a valid hostname/);
  });

  it("keeps the Task 2 lowercase + trim normalisation intact after validation", () => {
    // Validation runs BEFORE the transform, so a mixed-case hostname still
    // emerges lowercased on the parsed result.
    const result = optionsSchema.parse({
      baseDir: "/images",
      allowedNetworkList: ["CDN.Example.com", "Images.Test"],
    });
    expect(result.allowedNetworkList).toEqual([
      "cdn.example.com",
      "images.test",
    ]);
  });

  it("accepts a well-formed wildcard entry and normalises it", () => {
    const result = optionsSchema.parse({
      baseDir: "/images",
      allowedNetworkList: [" *.Picsum.Photos ", "images.unsplash.com"],
    });
    expect(result.allowedNetworkList).toEqual([
      "*.picsum.photos",
      "images.unsplash.com",
    ]);
  });

  it("rejects a dangerously broad single-label wildcard (*.com)", () => {
    expect(() =>
      optionsSchema.parse({
        baseDir: "/images",
        allowedNetworkList: ["*.com"],
      }),
    ).toThrow(/at least two labels after '\*\.'/);
  });

  it("rejects a too-broad wildcard smuggled past the label count by an empty label", () => {
    // A trailing root dot would otherwise split to ["com", ""] (length 2) and
    // sneak past a naive count, then match every `*.com.` FQDN — the WHATWG
    // URL parser preserves a trailing dot in `hostname`. Consecutive dots are
    // the same trick from the other side.
    expect(() =>
      optionsSchema.parse({
        baseDir: "/images",
        allowedNetworkList: ["*.com."],
      }),
    ).toThrow(/at least two labels after '\*\.'/);
    expect(() =>
      optionsSchema.parse({
        baseDir: "/images",
        allowedNetworkList: ["*..com"],
      }),
    ).toThrow(/at least two labels after '\*\.'/);
    // A genuine two-label base is still accepted with or without a root dot.
    expect(
      optionsSchema.parse({
        baseDir: "/images",
        allowedNetworkList: ["*.picsum.photos"],
      }).allowedNetworkList,
    ).toEqual(["*.picsum.photos"]);
  });

  it("rejects a bare '*' and a '*.' wildcard with no base", () => {
    // "*" fails the hostname regex outright; "*." has an empty base and also
    // fails the two-label refinement — either way it must not parse.
    expect(() =>
      optionsSchema.parse({ baseDir: "/images", allowedNetworkList: ["*"] }),
    ).toThrow();
    expect(() =>
      optionsSchema.parse({ baseDir: "/images", allowedNetworkList: ["*."] }),
    ).toThrow();
  });

  it("rejects a mid-string or trailing wildcard (only a leading '*.' is allowed)", () => {
    expect(() =>
      optionsSchema.parse({
        baseDir: "/images",
        allowedNetworkList: ["cdn.*.example.com"],
      }),
    ).toThrow(/allowedNetworkList entry is not a valid hostname/);
    expect(() =>
      optionsSchema.parse({
        baseDir: "/images",
        allowedNetworkList: ["example.*"],
      }),
    ).toThrow(/allowedNetworkList entry is not a valid hostname/);
  });
});

describe("svg output rejection", () => {
  it("does not accept svg as a userData format", () => {
    const result = userDataSchema.parse({ format: "svg" });
    // unknown formats normalize to undefined; the renderer then defaults to jpeg
    expect(result.format).toBeUndefined();
  });
});

describe("getUserFolderRootDir option (Task 18)", () => {
  it("is undefined by default and backward compatible", () => {
    const result = optionsSchema.parse({ baseDir: "/images" });
    expect(result.getUserFolderRootDir).toBeUndefined();
  });

  it("accepts an absolute path string", () => {
    const result = optionsSchema.parse({
      baseDir: "/images",
      getUserFolderRootDir: "/srv/users",
    });
    expect(result.getUserFolderRootDir).toBe("/srv/users");
  });

  it("rejects an empty getUserFolderRootDir", () => {
    expect(() =>
      optionsSchema.parse({ baseDir: "/images", getUserFolderRootDir: "" }),
    ).toThrow();
  });

  it("rejects a non-string getUserFolderRootDir", () => {
    expect(() =>
      optionsSchema.parse({
        baseDir: "/images",
        getUserFolderRootDir: 123 as unknown as string,
      }),
    ).toThrow();
  });
});

describe("Cache-Control options", () => {
  const issuesOf = (options: Record<string, unknown>): unknown[] =>
    (
      optionsSchema.safeParse({ baseDir: "/images", ...options }).error
        ?.issues ?? []
    ).map(({ path, message }) => [path.join("."), message]);

  it("are both optional and have no default", () => {
    const result = optionsSchema.parse({ baseDir: "/images" });
    expect(result.cacheControl).toBeUndefined();
    expect(result.privateCacheControl).toBeUndefined();
  });

  describe.each(["cacheControl", "privateCacheControl"] as const)(
    "%s",
    (option) => {
      it.each([
        "private, no-cache",
        'max-age=60,\tprivate="x"',
        " no-store ",
        "ext=caf\u00e9",
      ])("is kept as it is written: %j", (value) => {
        const result = optionsSchema.parse({
          baseDir: "/images",
          [option]: value,
        });
        expect(result[option]).toBe(value);
      });

      // Node.js throws for these when the header is set, and then every image
      // would be replaced by the placeholder.
      it.each(["private\n", "private\r\nX-Other: 1", "\u4e2d", "a\u0000"])(
        "is refused when it cannot be sent as a header: %j",
        (value) => {
          expect(issuesOf({ [option]: value })).toEqual([
            [option, "not a valid HTTP header value"],
          ]);
        },
      );

      it("is refused when it is not a string", () => {
        expect(issuesOf({ [option]: 60 })).toEqual([
          [option, expect.stringContaining("expected string")],
        ]);
      });
    },
  );

  // Without a directive, a shared cache may decide to store a private image.
  it.each(["", " ", "\t"])(
    "privateCacheControl cannot be blank: %j",
    (value) => {
      expect(issuesOf({ privateCacheControl: value })).toEqual([
        ["privateCacheControl", "privateCacheControl cannot be empty"],
      ]);
    },
  );

  it("cacheControl can be empty", () => {
    expect(
      optionsSchema.parse({ baseDir: "/images", cacheControl: "" })
        .cacheControl,
    ).toBe("");
  });
});

describe("src array rejection (Task 25)", () => {
  it("rejects src arriving as an array with a clear message", () => {
    expect(() => userDataSchema.parse({ src: ["a", "b"] })).toThrow(
      /src must be a string \(received array\)/,
    );
  });

  it("rejects src arriving as an object with a clear message", () => {
    expect(() => userDataSchema.parse({ src: { evil: "value" } })).toThrow(
      /src must be a string \(received object\)/,
    );
  });

  it("rejects src arriving as a number with a clear message", () => {
    expect(() => userDataSchema.parse({ src: 42 })).toThrow(
      /src must be a string \(received number\)/,
    );
  });

  it("accepts a valid string src unchanged (regression)", () => {
    const result = userDataSchema.parse({ src: "image.jpg" });
    expect(result.src).toBe("image.jpg");
  });

  it("leaves src undefined when not provided (Task 13)", () => {
    // Task 13: schema no longer applies a default — pixel.ts handles the
    // fallback via the `if (!userData.src)` branch, which keeps the empty /
    // missing src semantics in one place.
    const result = userDataSchema.parse({});
    expect(result.src).toBeUndefined();
  });

  it("passes through null on the preprocess fast path", () => {
    // The preprocess returns the value unchanged for null/undefined so the
    // downstream `.optional()` chain handles it. Null falls through to the
    // string check which rejects.
    expect(() => userDataSchema.parse({ src: null })).toThrow();
  });

  it("rejects src arriving as a boolean", () => {
    expect(() => userDataSchema.parse({ src: true })).toThrow(
      /src must be a string \(received boolean\)/,
    );
  });
});

describe("apiPrefix option (Task 15)", () => {
  it("is undefined by default and backward compatible", () => {
    const result = optionsSchema.parse({ baseDir: "/images" });
    expect(result.apiPrefix).toBeUndefined();
    // apiRegex still gets its default — apiPrefix is purely additive.
    expect(result.apiRegex.source).toBe("^\\/api\\/v1\\/");
  });

  it("accepts a literal string prefix", () => {
    const result = optionsSchema.parse({
      baseDir: "/images",
      apiPrefix: "/api/v2/",
    });
    expect(result.apiPrefix).toBe("/api/v2/");
  });

  it("rejects an empty apiPrefix", () => {
    expect(() =>
      optionsSchema.parse({ baseDir: "/images", apiPrefix: "" }),
    ).toThrow();
  });

  it("rejects a non-string apiPrefix", () => {
    expect(() =>
      optionsSchema.parse({
        baseDir: "/images",
        apiPrefix: 123 as unknown as string,
      }),
    ).toThrow();
  });

  it("accepts apiPrefix alongside a custom apiRegex", () => {
    const result = optionsSchema.parse({
      baseDir: "/images",
      apiPrefix: "/v3/",
      apiRegex: /^\/legacy\//,
    });
    expect(result.apiPrefix).toBe("/v3/");
    expect(result.apiRegex.source).toBe("^\\/legacy\\/");
  });
});

describe("apiRegex performance (Task 14)", () => {
  it("accepts a user-supplied apiRegex without invoking it during parse", () => {
    // The schema only stores apiRegex; it does NOT execute it. A user can
    // supply a regex that would be catastrophic if run against the wrong
    // input, but `optionsSchema.parse` only validates the instanceof check.
    // `test`, `match`, `search` and `replace` all call `exec`, so the spy sees
    // them too.
    //
    // CodeQL flags the pathological literal below with `js/redos`. The
    // matching alerts are dismissed in the repo settings with reason
    // "used in tests" — the literal IS the fixture the test exercises, and
    // dressing it up via `new RegExp("…")` does not fool the dataflow
    // analysis (it still tracks the string into the constructor).
    const pathological = /^(a+)+\/$/;
    const exec = vi.spyOn(pathological, "exec");
    const result = optionsSchema.parse({
      baseDir: "/images",
      apiRegex: pathological,
    });
    expect(exec).not.toHaveBeenCalled();
    expect(result.apiRegex).toBe(pathological);
  });

  it("never executes the user-supplied apiRegex against a giant input during parse", () => {
    // `baseDir` and `apiPrefix` are the giant input, as a refactor might run the
    // regex against one of them. The spy answers in place of the regex, which
    // would never finish on 50k chars. The literal is intentional (see comment
    // on the test above for why a `new RegExp("…")` wrapper does not help).
    const evilRegex = /^(a+)+b$/;
    const giantPath = "a".repeat(50_000);
    const exec = vi.spyOn(evilRegex, "exec").mockReturnValue(null);
    const result = optionsSchema.parse({
      baseDir: giantPath,
      apiPrefix: giantPath,
      apiRegex: evilRegex,
    });
    expect(exec).not.toHaveBeenCalled();
    expect(result.baseDir).toBe(giantPath);
    expect(result.apiPrefix).toBe(giantPath);
  });
});

describe("websiteURL ReDoS hardening (Task 6)", () => {
  it("accepts every previously-valid hostname form", () => {
    const valids = [
      "example.com",
      "localhost",
      "sub.example.com",
      "www.example.com",
      "a.b.c.example.com",
      "https://example.com/path",
      "https://example.com",
    ];
    for (const v of valids) {
      const result = optionsSchema.parse({ baseDir: "/images", websiteURL: v });
      expect(result.websiteURL).toBe(v);
    }
  });

  it("rejects hostnames with leading hyphen on any label", () => {
    expect(() =>
      optionsSchema.parse({
        baseDir: "/images",
        websiteURL: "-bad.example.com",
      }),
    ).toThrow();
    expect(() =>
      optionsSchema.parse({
        baseDir: "/images",
        websiteURL: "good.-bad.example.com",
      }),
    ).toThrow();
  });

  it("rejects empty labels (leading / trailing / doubled dots)", () => {
    expect(() =>
      optionsSchema.parse({ baseDir: "/images", websiteURL: ".example.com" }),
    ).toThrow();
    expect(() =>
      optionsSchema.parse({ baseDir: "/images", websiteURL: "example..com" }),
    ).toThrow();
    expect(() =>
      optionsSchema.parse({ baseDir: "/images", websiteURL: "example.com." }),
    ).toThrow();
  });

  it("rejects an input on which the old pattern backtracked without end", () => {
    // The old regex `/^(?![-.])([\w]+[-.]?)*[\w]+$/` exhibited catastrophic
    // backtracking on `"a".repeat(N) + "!"` — at N=31 it hung for >5s on a
    // typical laptop. The replacement regex is anchored with no nested
    // quantifiers, so it rejects the same input in linear time. With the old
    // pattern this test never ends, so no time limit is asserted.
    const pathological = "a".repeat(50) + "!";
    expect(() =>
      optionsSchema.parse({ baseDir: "/images", websiteURL: pathological }),
    ).toThrow();
  });

  it("rejects labels longer than 63 characters", () => {
    const tooLongLabel = "a".repeat(64);
    expect(() =>
      optionsSchema.parse({ baseDir: "/images", websiteURL: tooLongLabel }),
    ).toThrow();
  });
});

describe("src optionality (Task 13)", () => {
  it('accepts src = "" without throwing', () => {
    // Empty string is a valid input at the schema layer. The downstream
    // pipeline (`pixel.ts`) handles the empty/missing case via its own
    // `if (!userData.src)` branch — putting both checks in the schema
    // would duplicate state and make the fallback path harder to reason
    // about.
    expect(() => userDataSchema.parse({ src: "" })).not.toThrow();
    const result = userDataSchema.parse({ src: "" });
    expect(result.src).toBe("");
  });

  it("accepts src = undefined without throwing", () => {
    expect(() => userDataSchema.parse({ src: undefined })).not.toThrow();
    const result = userDataSchema.parse({ src: undefined });
    expect(result.src).toBeUndefined();
  });

  it("accepts a totally absent src key without throwing", () => {
    expect(() => userDataSchema.parse({})).not.toThrow();
    const result = userDataSchema.parse({});
    expect(result.src).toBeUndefined();
  });
});
