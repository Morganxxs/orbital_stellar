import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const dist = resolve(dirname(fileURLToPath(import.meta.url)), "../dist");

/** Specifiers in `import ... from "x"`, `export ... from "x"`, bare `import "x"` and `import("x")`. */
function specifiers(source: string): string[] {
  const found: string[] = [];
  const patterns = [
    /\bfrom\s*["']([^"']+)["']/g,
    /\bimport\s*["']([^"']+)["']/g,
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
  ];
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) found.push(match[1]!);
  }
  return found;
}

/** Every module specifier reachable from `entry`, following relative imports through dist/. */
function importGraph(entry: string): { files: string[]; external: string[] } {
  const files: string[] = [];
  const external = new Set<string>();
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (files.includes(file)) continue;
    files.push(file);
    for (const spec of specifiers(readFileSync(file, "utf8"))) {
      if (spec.startsWith(".")) queue.push(resolve(dirname(file), spec));
      else external.add(spec);
    }
  }
  return { files, external: [...external].sort() };
}

const NODE_ONLY = /^(node:|crypto$|dns$|dns\/|undici$|net$|http$|https$|fs$|stream$)/;

describe("the ./edge entry", () => {
  it("is built", () => {
    // `pnpm build` (or CI's build step) runs before the tests.
    expect(existsSync(resolve(dist, "edge.js")), "run pnpm build first").toBe(true);
  });

  it("loads no Node-only module anywhere in its import graph", () => {
    const { files, external } = importGraph(resolve(dist, "edge.js"));

    expect(
      files
        .map((f) =>
          f
            .slice(dist.length + 1)
            .split(sep)
            .join("/"),
        )
        .sort(),
    ).toEqual(["edge.js", "types.js"]);
    expect(external.filter((spec) => NODE_ONLY.test(spec))).toEqual([]);
  });

  it("would catch a Node-only import (the check itself works)", () => {
    const { external } = importGraph(resolve(dist, "index.js"));
    expect(external.filter((spec) => NODE_ONLY.test(spec)).length).toBeGreaterThan(0);
  });
});
