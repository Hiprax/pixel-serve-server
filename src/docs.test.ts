import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import * as publicApi from "./index";
import { renderUserData } from "./renders";
import { optionsSchema, userDataSchema } from "./schema";

const packageRoot = path.resolve(__dirname, "..");
/** With `\n` line ends, whatever the checkout has. */
const readDocument = (name: string): string =>
  readFileSync(path.join(packageRoot, name), "utf8").replaceAll("\r\n", "\n");

/** The text below `heading`, up to the next heading of its level or above. */
const sectionOf = (document: string, heading: string): string => {
  const lines = document.split("\n");
  const start = lines.indexOf(heading);
  if (start === -1) throw new Error(`No heading "${heading}"`);
  const level = heading.indexOf(" ");
  const length = lines
    .slice(start + 1)
    .findIndex((line) => new RegExp(`^#{1,${level}} `).test(line));
  return lines
    .slice(start + 1, length === -1 ? undefined : start + 1 + length)
    .join("\n");
};

/** What a table cell such as `5_000_000` or `16_000 * 16_000` stands for. */
const valueOf = (cell: string): unknown => {
  const text = cell.replace(/^`(.*)`$/, "$1");
  if (text === "undefined") return undefined;
  if (text === "true" || text === "false") return text === "true";
  if (text === "[]") return [];
  if (/^[\d_]+(?: \* [\d_]+)*$/.test(text)) {
    return text
      .replaceAll("_", "")
      .split(" * ")
      .reduce((product, factor) => product * Number(factor), 1);
  }
  const pattern = /^\/(.+)\/$/.exec(text)?.[1];
  return pattern === undefined ? text : new RegExp(pattern);
};

/** Name and default of every row of a `Name | Type | Default | …` table. */
const defaultsIn = (section: string): [name: string, value: unknown][] =>
  section
    .split("\n")
    .filter((line) => line.startsWith("| `"))
    .map((line) => {
      // A `|` inside a cell is written `\|`.
      const cells = line.split(/(?<!\\)\|/).map((cell) => cell.trim());
      return [cells[1]!.replaceAll("`", ""), valueOf(cells[3]!)];
    });

const byName = (a: [string, unknown], b: [string, unknown]): number =>
  a[0].localeCompare(b[0]);

describe("README.md", () => {
  const readme = readDocument("README.md");
  const exportsSection = sectionOf(readme, "## Exports");

  it("lists every option with the default that registerServe applies", () => {
    const applied: Record<string, unknown> = {
      // No default in the schema: the table says in words what applies. One that
      // the schema gets later wins over these words.
      privateCacheControl: "see description",
      idHandlerTimeoutMs: "requestTimeoutMs",
      ...optionsSchema.parse({ baseDir: "/images" }),
      baseDir: "**required**",
    };
    const expected = Object.keys(optionsSchema.shape).map(
      (name): [string, unknown] => [name, applied[name]],
    );

    expect(
      defaultsIn(sectionOf(readme, "## Configuration Options")).sort(byName),
    ).toStrictEqual(expected.sort(byName));
  });

  it("sets every option in the example with all options, and no other", () => {
    const example = sectionOf(readme, "### Advanced Setup with All Options");
    const names = [...example.matchAll(/^ {2}(\w+):/gm)].map(
      (match) => match[1],
    );

    expect(names.sort()).toEqual(Object.keys(optionsSchema.shape).sort());
  });

  it("lists every query parameter with the default a request gets", () => {
    const applied: Record<string, unknown> = {
      ...renderUserData(
        {},
        {
          minWidth: 1,
          maxWidth: 4000,
          minHeight: 1,
          maxHeight: 4000,
          defaultQuality: 80,
        },
      ),
      src: "_required_",
      quality: "defaultQuality",
    };
    const expected = Object.keys(userDataSchema.shape).map(
      (name): [string, unknown] => [name, applied[name]],
    );

    expect(
      // The first table: the section has others in its subsections.
      defaultsIn(
        sectionOf(readme, "## Query Parameters").split("\n### ")[0]!,
      ).sort(byName),
    ).toStrictEqual(expected.sort(byName));
  });

  it("shows how to import every runtime export, and no other", () => {
    const imports = exportsSection.matchAll(
      /^import \{([^}]+)\} from "pixel-serve-server";/gm,
    );
    const names = [...imports].flatMap((match) =>
      match[1]!.split(",").map((name) => name.trim()),
    );

    expect(names.filter(Boolean).sort()).toEqual(Object.keys(publicApi).sort());
  });

  it("describes every exported helper", () => {
    const described = [...exportsSection.matchAll(/^- `(\w+)\(/gm)].map(
      (match) => match[1],
    );
    // Not helpers: these four have sections of their own.
    const others = [
      "registerServe",
      "optionsSchema",
      "userDataSchema",
      "isValidPath",
    ];

    expect([...described, ...others].sort()).toEqual(
      Object.keys(publicApi).sort(),
    );
  });
});

describe("SECURITY.md", () => {
  it("names every export as in scope", () => {
    const scope = sectionOf(readDocument("SECURITY.md"), "### In scope");

    expect(
      Object.keys(publicApi).filter((name) => !scope.includes(`\`${name}\``)),
    ).toEqual([]);
  });
});
