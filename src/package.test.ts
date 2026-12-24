import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

type Version = [major: number, minor: number, patch: number];

const packageRoot = path.resolve(__dirname, "..");

const readNodeRange = (manifestPath: string): string | undefined => {
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
    engines?: { node?: string };
  };
  return manifest.engines?.node;
};

/**
 * Lowest version admitted by a plain `>=X[.Y[.Z]]` range. Any other shape
 * throws, so a range this comparison cannot judge is reviewed by a person
 * instead of passing by accident.
 */
const parseFloor = (range: string | undefined): Version => {
  const match = /^>=\s*(\d+)(?:\.(\d+))?(?:\.(\d+))?$/.exec(range ?? "");
  if (!match) {
    throw new Error(`Unsupported engines.node range: ${String(range)}`);
  }
  return [Number(match[1]), Number(match[2] ?? 0), Number(match[3] ?? 0)];
};

const compareVersions = (a: Version, b: Version): number =>
  a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

describe("package manifest", () => {
  const ownRange = readNodeRange(path.join(packageRoot, "package.json"));

  it("does not admit a Node.js version that the installed Sharp rejects", () => {
    // Read by path: Sharp's `exports` map does not expose its package.json.
    const sharpRange = readNodeRange(
      path.join(packageRoot, "node_modules", "sharp", "package.json"),
    );

    expect(
      compareVersions(parseFloor(ownRange), parseFloor(sharpRange)),
      `engines.node is ${String(ownRange)}, but Sharp needs ${String(sharpRange)}`,
    ).toBeGreaterThanOrEqual(0);
  });

  it("does not admit a Node.js version that cannot load the ES module build", () => {
    // Sharp 0.35's ES module entry uses import attributes
    // (`with { type: "json" }`), a syntax error on Node.js 20.0 to 20.9. Sharp's
    // own declared range does not say so, so the test above cannot catch it.
    const esModuleFloor: Version = [20, 10, 0];

    expect(
      compareVersions(parseFloor(ownRange), esModuleFloor),
      `engines.node is ${String(ownRange)}, but the ES module build needs >=${esModuleFloor.join(".")}`,
    ).toBeGreaterThanOrEqual(0);
  });
});
