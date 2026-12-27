import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkPrivateConfig } from "../scripts/check-private-config.mjs";
import { copyConfigTemplate } from "../scripts/setup.mjs";
import {
  buildBootstrapConfig,
  checkWorkerExistsOnCloudflare,
  isWorkerNotFoundOutput,
  rebaseRelativePath,
  runBootstrapDeploy,
  writeBootstrapConfigFile
} from "../scripts/bootstrap-deploy.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function createSyntheticWranglerConfig(exampleRaw) {
  return exampleRaw
    .replaceAll("replace-with-your-brain-worker", "synthetic-bootstrap-brain")
    .replaceAll("replace-with-your-reply-queue", "synthetic-bootstrap-queue")
    .replaceAll("replace-with-your-chat-memory-db", "synthetic-bootstrap-db")
    .replaceAll("00000000-0000-0000-0000-000000000000", "11111111-2222-4333-8444-555555555555")
    .replaceAll("00000000000000000000000000000000", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")
    .replaceAll("replace-with-your-twitch-worker", "synthetic-bootstrap-twitch")
    .replaceAll("replace-with-your-bot-login", "example_bot")
    .replaceAll("replace-with-your-primary-model", "gemini-2.5-flash-lite")
    .replaceAll("replace-with-your-fallback-model", "gemini-2.5-flash");
}

function offlineWranglerEnv() {
  const env = { ...process.env, WRANGLER_SEND_METRICS: "false" };
  for (const key of Object.keys(env)) {
    if (
      key.startsWith("CLOUDFLARE_") ||
      key === "CF_API_TOKEN" ||
      key === "CF_API_KEY" ||
      key === "CF_EMAIL"
    ) {
      delete env[key];
    }
  }
  return env;
}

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

test("setup script copies template without overwriting existing config and bootstrap strips reciprocal bindings and rebases relative paths", () => {
  const dir = mkdtempSync(join(tmpdir(), "brain-setup-bootstrap-"));
  const templatePath = new URL("../wrangler.example.jsonc", import.meta.url);
  const dest = join(dir, "wrangler.jsonc");
  try {
    copyConfigTemplate(templatePath, dest);
    assert.equal(existsSync(dest), true);
    assert.throws(() => copyConfigTemplate(templatePath, dest), /Refusing to overwrite/);

    const exampleRaw = readFileSync(templatePath, "utf8");
    const bootstrapSameDir = buildBootstrapConfig(exampleRaw);
    assert.equal(bootstrapSameDir.name, "replace-with-your-brain-worker");
    assert.equal(bootstrapSameDir.main, "src/worker.ts");
    assert.equal("services" in bootstrapSameDir, false);
    assert.equal("queues" in bootstrapSameDir, false);
    assert.equal("triggers" in bootstrapSameDir, false);
    assert.ok(Array.isArray(bootstrapSameDir.d1_databases));
    assert.ok(Array.isArray(bootstrapSameDir.kv_namespaces));

    const bootstrapSubdir = buildBootstrapConfig(exampleRaw, {
      sourceDir: REPO_ROOT,
      targetDir: join(REPO_ROOT, ".wrangler")
    });
    assert.equal(bootstrapSubdir.main, "../src/worker.ts");
    assert.equal(bootstrapSubdir.$schema, "../node_modules/wrangler/config-schema.json");
    assert.equal(bootstrapSubdir.d1_databases[0].migrations_dir, "../migrations");
    assert.equal(existsSync(resolve(join(REPO_ROOT, ".wrangler"), bootstrapSubdir.main)), true);
    assert.equal(existsSync(resolve(join(REPO_ROOT, ".wrangler"), bootstrapSubdir.d1_databases[0].migrations_dir)), true);

    // URLs and absolute paths must not be rewritten.
    assert.equal(
      rebaseRelativePath("https://example.com/schema.json", REPO_ROOT, join(REPO_ROOT, ".wrangler")),
      "https://example.com/schema.json"
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bootstrap deploy prevents accidental overwrites of tracked configs or existing Cloudflare Workers", () => {
  const dir = mkdtempSync(join(tmpdir(), "brain-bootstrap-guard-"));
  const sourceConfigPath = join(dir, "wrangler.jsonc");
  const targetConfigPath = join(dir, ".wrangler", "bootstrap.jsonc");
  const exampleRaw = readFileSync(new URL("../wrangler.example.jsonc", import.meta.url), "utf8");
  writeFileSync(sourceConfigPath, createSyntheticWranglerConfig(exampleRaw));

  try {
    // 1. Tracked wrangler.jsonc (like an existing private production repo) is refused by default.
    let wranglerCalled = false;
    const trackedBlocked = runBootstrapDeploy({
      repoRoot: dir,
      sourceConfigPath,
      targetConfigPath,
      checkTracked: () => true,
      runWrangler: () => {
        wranglerCalled = true;
        return { status: 0, stdout: "", stderr: "" };
      }
    });
    assert.equal(trackedBlocked.ok, false);
    assert.match(trackedBlocked.reason, /tracked in Git/);
    assert.equal(wranglerCalled, false);

    // 2. Existing Cloudflare Worker (deployments list exits 0) is refused unconditionally.
    const deployedCalls = [];
    const existingBlocked = runBootstrapDeploy({
      repoRoot: dir,
      sourceConfigPath,
      targetConfigPath,
      checkTracked: () => false,
      runWrangler: (_cwd, args) => {
        deployedCalls.push(args);
        if (args[0] === "deployments") {
          return { status: 0, stdout: "[]", stderr: "" };
        }
        return { status: 0, stdout: "", stderr: "" };
      }
    });
    assert.equal(existingBlocked.ok, false);
    assert.match(existingBlocked.reason, /already exists on Cloudflare/);
    assert.equal(deployedCalls.length, 1, "Must stop after existence check and never run wrangler deploy");
    assert.equal(existsSync(targetConfigPath), false, "Temporary bootstrap config must be cleaned up");

    // 3. Unverifiable Cloudflare error (for example auth/network failure) fails closed.
    const unknownBlocked = runBootstrapDeploy({
      repoRoot: dir,
      sourceConfigPath,
      targetConfigPath,
      checkTracked: () => false,
      runWrangler: (_cwd, args) => {
        if (args[0] === "deployments") {
          return { status: 1, stdout: "", stderr: "Authentication error: not logged in" };
        }
        throw new Error("wrangler deploy must not be called when existence check is unknown");
      }
    });
    assert.equal(unknownBlocked.ok, false);
    assert.match(unknownBlocked.reason, /could not verify whether Worker/);
    assert.equal(existsSync(targetConfigPath), false);

    // 4. Brand-new Worker (Cloudflare 10007 script_not_found) proceeds to deploy and cleans up temp file.
    const notFoundCalls = [];
    const allowed = runBootstrapDeploy({
      repoRoot: dir,
      sourceConfigPath,
      targetConfigPath,
      checkTracked: () => false,
      runWrangler: (_cwd, args) => {
        notFoundCalls.push(args);
        if (args[0] === "deployments") {
          return {
            status: 1,
            stdout: "",
            stderr: "A request to the Cloudflare API failed. workers.api.error.script_not_found [code: 10007]"
          };
        }
        assert.equal(args[0], "deploy");
        assert.equal(args[1], "--config");
        assert.equal(args[2], targetConfigPath);
        assert.equal(existsSync(targetConfigPath), true);
        return { status: 0, stdout: "", stderr: "" };
      }
    });
    assert.equal(allowed.ok, true);
    assert.equal(notFoundCalls.length, 2);
    assert.equal(existsSync(targetConfigPath), false);

    assert.equal(isWorkerNotFoundOutput("API error [code: 10007]"), true);
    assert.equal(isWorkerNotFoundOutput("API error [code: 10090]"), true);
    assert.equal(isWorkerNotFoundOutput("Authentication error [code: 10000]"), false);

    const parsedCheck = checkWorkerExistsOnCloudflare(dir, targetConfigPath, {
      runWrangler: () => ({ status: 1, stdout: "", stderr: "script_not_found [code: 10007]" })
    });
    assert.equal(parsedCheck.state, "not_found");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("generated bootstrap configuration passes an actual offline Wrangler dry-run", t => {
  const localWrangler = join(
    REPO_ROOT,
    "node_modules",
    ".bin",
    process.platform === "win32" ? "wrangler.cmd" : "wrangler"
  );
  if (!existsSync(localWrangler)) {
    t.skip("Local Wrangler binary is not installed yet (run npm ci first).");
    return;
  }

  const exampleRaw = readFileSync(new URL("../wrangler.example.jsonc", import.meta.url), "utf8");
  const syntheticSource = join(REPO_ROOT, `wrangler.local.bootstrap-test-${process.pid}.jsonc`);
  const generatedBootstrap = join(REPO_ROOT, ".wrangler", `bootstrap-test-${process.pid}.jsonc`);

  try {
    writeFileSync(syntheticSource, createSyntheticWranglerConfig(exampleRaw));
    const { configPath, config } = writeBootstrapConfigFile(REPO_ROOT, {
      sourceConfigPath: syntheticSource,
      targetConfigPath: generatedBootstrap
    });

    assert.equal(config.main, "../src/worker.ts");
    assert.equal(config.d1_databases[0].migrations_dir, "../migrations");
    assert.equal("services" in config, false);
    assert.equal("queues" in config, false);
    assert.equal("triggers" in config, false);

    const dryRun = spawnSync(localWrangler, ["deploy", "--dry-run", "--config", configPath], {
      cwd: REPO_ROOT,
      env: offlineWranglerEnv(),
      encoding: "utf8",
      timeout: 60_000
    });
    assert.ifError(dryRun.error);
    assert.equal(
      dryRun.status,
      0,
      `Wrangler dry-run failed on generated bootstrap config:\n${dryRun.stdout}\n${dryRun.stderr}`
    );
    const combinedOutput = `${dryRun.stdout}\n${dryRun.stderr}`;
    assert.match(combinedOutput, /env\.BRAIN_CONFIG/);
    assert.match(combinedOutput, /env\.CHAT_MEMORY_DB/);
    assert.doesNotMatch(combinedOutput, /env\.TWITCH_SERVICE/);

    // Also verify the runBootstrapDeploy orchestrator in --dry-run mode and temp cleanup.
    rmSync(generatedBootstrap, { force: true });
    const dryRunOrchestrator = runBootstrapDeploy({
      repoRoot: REPO_ROOT,
      sourceConfigPath: syntheticSource,
      targetConfigPath: generatedBootstrap,
      dryRun: true,
      env: offlineWranglerEnv()
    });
    assert.equal(dryRunOrchestrator.ok, true, dryRunOrchestrator.reason);
    assert.equal(existsSync(generatedBootstrap), false, "Bootstrap dry-run must remove temporary config file");
  } finally {
    rmSync(syntheticSource, { force: true });
    rmSync(generatedBootstrap, { force: true });
  }
});

test("package scripts expose standard setup, typecheck, deploy:check, deploy:bootstrap, and guarded deploy", () => {
  const packageJson = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(packageJson.scripts.setup, "node scripts/setup.mjs");
  assert.equal(packageJson.scripts["deploy:bootstrap"], "node scripts/bootstrap-deploy.mjs");
  assert.match(packageJson.scripts["deploy:check"], /check-private-config\.mjs/);
  assert.match(packageJson.scripts.deploy, /check-private-config\.mjs/);
  assert.match(packageJson.scripts.deploy, /--config wrangler\.jsonc/);
  assert.match(packageJson.scripts.typecheck, /--config wrangler\.example\.jsonc/);
});
