import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// Compiled to dist/assistant/test, so the sources are three levels up.
const root = resolve(fileURLToPath(import.meta.url), "../../../..");
const assistant = join(root, "assistant");

async function sources(dir: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...(await sources(path)));
    else if (/\.(ts|tsx|css|html)$/.test(entry.name)) found.push(path);
  }
  return found;
}

/** Module specifiers and stylesheet paths a file refers to. */
function references(text: string): string[] {
  const patterns = [
    /\bfrom\s+["']([^"']+)["']/g,
    /\bimport\s*\(\s*["']([^"']+)["']/g,
    /\bimport\s+["']([^"']+)["']/g,
    /@import\s+["']([^"']+)["']/g,
    /url\(\s*["']?([^"')]+)["']?\s*\)/g,
    /\b(?:src|href)=["']([^"']+)["']/g,
  ];
  return patterns.flatMap((pattern) =>
    [...text.matchAll(pattern)].map((match) => match[1] ?? ""),
  );
}

test("nothing under assistant/ imports a module outside it, other than Node builtins and npm packages", async () => {
  const files = await sources(assistant);
  assert.ok(files.some((file) => file.endsWith(join("server", "cli.ts"))));
  const outside: string[] = [];
  for (const file of files)
    for (const specifier of references(await readFile(file, "utf8"))) {
      if (!specifier.startsWith(".")) continue;
      const target = resolve(dirname(file), specifier);
      const inside =
        target.startsWith(assistant + sep) ||
        target.startsWith(join(root, "node_modules") + sep);
      if (!inside) outside.push(`${relative(root, file)}: ${specifier}`);
    }
  assert.deepEqual(outside, []);
});
