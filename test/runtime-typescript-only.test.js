import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, extname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const sourceDir = join(root, "src");

function filesIn(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? filesIn(path) : [path];
  });
}

test("runtime source is TypeScript-only with no JavaScript shim imports", () => {
  const files = filesIn(sourceDir);
  assert.ok(files.length > 0);
  for (const path of files) {
    assert.equal(extname(path), ".ts", relative(root, path));
    const source = readFileSync(path, "utf8");
    assert.doesNotMatch(
      source,
      /(?:from\s*["']|import\s*\(\s*["'])[^"']+\.js["']/,
      relative(root, path)
    );
  }
});

test("Cloudflare deploy entrypoint points to TypeScript", () => {
  // CI uses the committed public example; the real wrangler.jsonc stays local.
  const wranglerExample = readFileSync(join(root, "wrangler.example.jsonc"), "utf8");
  assert.match(wranglerExample, /"main"\s*:\s*"src\/worker\.ts"/);
});
