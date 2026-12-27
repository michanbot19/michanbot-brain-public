import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkPrivateConfig } from "../scripts/check-private-config.mjs";
import { copyConfigTemplate } from "../scripts/setup.mjs";

test("tracked Wrangler example is standalone and does not contain production resource IDs or secret values", () => {
  const example = readFileSync(new URL("../wrangler.example.jsonc", import.meta.url), "utf8");
  assert.match(example, /replace-with-your-brain-worker/);
  assert.match(example, /00000000-0000-0000-0000-000000000000/);
  assert.match(example, /"BRAIN_CONFIG"/);
  assert.doesNotMatch(example, /"services"\s*:/);
  assert.doesNotMatch(example, /"queues"\s*:/);
  assert.doesNotMatch(example, /"BOT_LOGIN"\s*:/);
  assert.doesNotMatch(example, /"GEMINI_API_KEY"\s*:/);
  assert.doesNotMatch(example, /"ADMIN_API_TOKEN"\s*:/);
  assert.doesNotMatch(example, /"TEST_API_SECRET"\s*:/);
  assert.doesNotMatch(example, /"MEMORY_ADMIN_SCOPE"\s*:/);
});

test("Wrangler configuration validator rejects missing or placeholder configs and preserves JSONC comments", () => {
  const localConfigUrl = new URL("../wrangler.jsonc", import.meta.url);
  if (existsSync(localConfigUrl)) {
    const tracked = readFileSync(localConfigUrl, "utf8");
    assert.equal(checkPrivateConfig().ok, true);
    assert.doesNotMatch(tracked, /"GEMINI_API_KEY"\s*:/);
    assert.doesNotMatch(tracked, /"TEST_API_SECRET"\s*:/);
    assert.doesNotMatch(tracked, /"MEMORY_ADMIN_SCOPE"\s*:/);
  }
  const directory = mkdtempSync(join(tmpdir(), "brain-deploy-config-"));
  try {
    assert.match(checkPrivateConfig(directory).reason, /Missing local wrangler\.jsonc/);
    const example = readFileSync(new URL("../wrangler.example.jsonc", import.meta.url), "utf8");
    writeFileSync(join(directory, "wrangler.jsonc"), example);
    assert.match(checkPrivateConfig(directory).reason, /example placeholders/);
    writeFileSync(
      join(directory, "wrangler.jsonc"),
      '// Comment mentioning replace-with-foo or YOUR_VAL must not block deploy\n{"name":"my-brain-worker","kv_namespaces":[]}'
    );
    assert.equal(checkPrivateConfig(directory).ok, true, "JSONC comments must not trigger placeholder false positives");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test(".gitignore protects secrets, persona files, generated types, audit reports, and local DB exports", () => {
  const ignored = readFileSync(new URL("../.gitignore", import.meta.url), "utf8");
  assert.match(ignored, /^\.dev\.vars\*$/m);
  assert.match(ignored, /^\.env\*$/m);
  assert.match(ignored, /^\/worker-configuration\.d\.ts$/m);
  assert.match(ignored, /^\/wrangler\.local\*\.jsonc$/m);
  assert.match(ignored, /^\/wrangler\.fork\*\.jsonc$/m);
  assert.match(ignored, /^\/wrangler\.sandbox\*\.jsonc$/m);
  assert.match(ignored, /^core-persona\.txt$/m);
  assert.match(ignored, /^\*-instructions\.txt$/m);
  assert.match(ignored, /^!examples\/sample-persona\.txt$/m);
  assert.match(ignored, /^\*\.sqlite$/m);
  assert.match(ignored, /^\/gitleaks-report\.\*$/m);
  assert.match(ignored, /^\/\.private\/$/m);
  assert.match(ignored, /^\/\.identity-blocklist\.\*$/m);
  assert.doesNotMatch(ignored, /^\\\*\.tsbuildinfo$/m);
  if (!existsSync(new URL("../wrangler.jsonc", import.meta.url))) {
    assert.match(ignored, /^\/?wrangler\.jsonc$/m);
  }
});

test("setup script copies template without overwriting existing config", () => {
  const dir = mkdtempSync(join(tmpdir(), "brain-setup-"));
  const templatePath = new URL("../wrangler.example.jsonc", import.meta.url);
  const dest = join(dir, "wrangler.jsonc");
  try {
    copyConfigTemplate(templatePath, dest);
    assert.equal(existsSync(dest), true);
    assert.throws(() => copyConfigTemplate(templatePath, dest), /Refusing to overwrite/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("package scripts expose single-pass standalone setup, typecheck, deploy:check, and guarded deploy without legacy deploy:bootstrap", () => {
  const packageJson = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(packageJson.scripts.setup, "node scripts/setup.mjs");
  assert.equal("deploy:bootstrap" in packageJson.scripts, false);
  assert.equal(existsSync(new URL("../scripts/bootstrap-deploy.mjs", import.meta.url)), false);
  assert.match(packageJson.scripts["deploy:check"], /check-private-config\.mjs/);
  assert.match(packageJson.scripts.deploy, /check-private-config\.mjs/);
  assert.match(packageJson.scripts.deploy, /--config wrangler\.jsonc/);
  assert.match(packageJson.scripts.typecheck, /--config wrangler\.example\.jsonc/);
});
