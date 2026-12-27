#!/usr/bin/env node
/**
 * Deterministic first-install bootstrap deploy for a brand-new Brain Worker.
 *
 * Cloudflare validates Service Bindings on deploy: Brain declares TWITCH_SERVICE
 * (legacy MICHANBOT_TWITCH) and Twitch declares MICHANBOT_BRAIN, so deploying either
 * with reciprocal bindings to a brand-new account fails if the target Worker does not yet exist.
 *
 * This script:
 * 1. Validates your local `wrangler.jsonc` (rejecting missing or placeholder configs).
 * 2. Protects existing production deployments from accidental bootstrap overwrites:
 *    - Refuses to deploy when `wrangler.jsonc` is tracked in Git (unless
 *      `--allow-tracked-config` is passed explicitly).
 *    - Queries Cloudflare (`wrangler deployments list --json`) before deploying and
 *      refuses unconditionally if the target Worker already exists (or if existence
 *      cannot be verified).
 * 3. Writes a temporary `.wrangler/bootstrap.jsonc` with `services`, `queues`, and
 *    `triggers` omitted and all relative paths (such as `main`, `migrations_dir`,
 *    and `$schema`) rebased relative to `.wrangler/`.
 * 4. Runs `wrangler deploy` (or `wrangler deploy --dry-run` when `--dry-run` is
 *    passed) and always removes the temporary file afterward.
 *
 * After deploying `michanbot-twitch`, run `npm run deploy` in `michanbot-brain`
 * to activate the full configuration with reciprocal bindings, Queue consumer,
 * and daily Cron cleanup.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkPrivateConfig, stripJsoncComments } from "./check-private-config.mjs";

export const DEFAULT_BOOTSTRAP_CONFIG_REL_PATH = ".wrangler/bootstrap.jsonc";

export function parseJsonc(raw) {
  const withoutComments = stripJsoncComments(raw);
  const withoutTrailingCommas = withoutComments.replace(/,\s*([}\]])/g, "$1");
  return JSON.parse(withoutTrailingCommas);
}

function toPosixPath(filePath) {
  return filePath.replace(/\\/g, "/");
}

/**
 * Rebase a config-relative file path from `sourceDir` so it resolves to the
 * exact same filesystem target when read from `targetDir`.
 */
export function rebaseRelativePath(value, sourceDir, targetDir) {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (!trimmed) return value;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) || isAbsolute(trimmed)) {
    return value;
  }
  const absSource = resolve(sourceDir);
  const absTarget = resolve(targetDir);
  if (absSource === absTarget) {
    return value;
  }
  const targetAbs = resolve(absSource, trimmed);
  const rel = toPosixPath(relative(absTarget, targetAbs));
  return rel || ".";
}

/**
 * Produce a temporary bootstrap Wrangler config that creates the Brain Worker
 * without reciprocal service bindings, queue consumers, or cron triggers.
 *
 * When `sourceDir` and `targetDir` differ (for example reading `wrangler.jsonc`
 * at repo root and writing `.wrangler/bootstrap.jsonc`), relative paths inside
 * the config are rebased so Wrangler resolves them to the same repository files.
 */
export function buildBootstrapConfig(rawJsonc, { sourceDir = null, targetDir = null } = {}) {
  const parsed = parseJsonc(rawJsonc);
  const bootstrap = structuredClone(parsed);
  delete bootstrap.services;
  delete bootstrap.queues;
  delete bootstrap.triggers;

  if (sourceDir && targetDir && resolve(sourceDir) !== resolve(targetDir)) {
    const rebase = value => rebaseRelativePath(value, sourceDir, targetDir);

    for (const key of ["$schema", "main", "tsconfig", "base_dir"]) {
      if (typeof bootstrap[key] === "string") {
        bootstrap[key] = rebase(bootstrap[key]);
      }
    }
    if (Array.isArray(bootstrap.d1_databases)) {
      for (const db of bootstrap.d1_databases) {
        if (db && typeof db === "object" && typeof db.migrations_dir === "string") {
          db.migrations_dir = rebase(db.migrations_dir);
        }
      }
    }
    if (bootstrap.assets && typeof bootstrap.assets === "object" && typeof bootstrap.assets.directory === "string") {
      bootstrap.assets.directory = rebase(bootstrap.assets.directory);
    }
    if (bootstrap.site && typeof bootstrap.site === "object" && typeof bootstrap.site.bucket === "string") {
      bootstrap.site.bucket = rebase(bootstrap.site.bucket);
    }
    if (bootstrap.build && typeof bootstrap.build === "object" && typeof bootstrap.build.cwd === "string") {
      bootstrap.build.cwd = rebase(bootstrap.build.cwd);
    }
  }

  return bootstrap;
}

/**
 * Build and write the temporary bootstrap Wrangler configuration file.
 */
export function writeBootstrapConfigFile(
  repoRoot,
  {
    sourceConfigPath = resolve(repoRoot, "wrangler.jsonc"),
    targetConfigPath = resolve(repoRoot, DEFAULT_BOOTSTRAP_CONFIG_REL_PATH)
  } = {}
) {
  const raw = readFileSync(sourceConfigPath, "utf8");
  const bootstrapConfig = buildBootstrapConfig(raw, {
    sourceDir: dirname(sourceConfigPath),
    targetDir: dirname(targetConfigPath)
  });
  mkdirSync(dirname(targetConfigPath), { recursive: true });
  writeFileSync(targetConfigPath, `${JSON.stringify(bootstrapConfig, null, 2)}\n`);
  return { configPath: targetConfigPath, config: bootstrapConfig };
}

/**
 * Determine whether a Wrangler command output indicates that the target Worker
 * does not exist yet on the Cloudflare account (Cloudflare API codes 10007 / 10090).
 */
export function isWorkerNotFoundOutput(output) {
  const text = String(output || "");
  return (
    /\[code:\s*(?:10007|10090)\]/i.test(text) ||
    /\b(?:10007|10090)\b/.test(text) && /script|worker|not found|does not exist/i.test(text) ||
    /workers\.api\.error\.script_not_found/i.test(text) ||
    /script not found|worker .* does not exist/i.test(text)
  );
}

/**
 * Check whether `configPath` is tracked by Git inside `repoRoot`.
 * Returns false if Git is unavailable or `repoRoot` is not a Git repository.
 */
export function isConfigTrackedInGit(repoRoot, configPath) {
  const rel = toPosixPath(relative(resolve(repoRoot), resolve(configPath)));
  if (!rel || rel.startsWith("../") || isAbsolute(rel)) {
    return false;
  }
  const result = spawnSync("git", ["ls-files", "--error-unmatch", "--", rel], {
    cwd: repoRoot,
    encoding: "utf8",
    stdio: "pipe"
  });
  return result.status === 0;
}

export function resolveWranglerInvocation(repoRoot) {
  const localBin = join(
    repoRoot,
    "node_modules",
    ".bin",
    process.platform === "win32" ? "wrangler.cmd" : "wrangler"
  );
  if (existsSync(localBin)) {
    return { command: localBin, prefixArgs: [] };
  }
  return { command: "npx", prefixArgs: ["wrangler"] };
}

/**
 * Read-only Cloudflare preflight: verify the target Worker does NOT already exist.
 * Fails closed on existing Workers or unverifiable errors.
 */
export function checkWorkerExistsOnCloudflare(
  repoRoot,
  configPath,
  { runWrangler = defaultRunWrangler } = {}
) {
  const result = runWrangler(
    repoRoot,
    ["deployments", "list", "--config", configPath, "--json"],
    { capture: true }
  );
  if (result.error) {
    return {
      state: "unknown",
      detail: result.error.message || "Unable to execute Wrangler."
    };
  }
  if (result.status === 0) {
    return { state: "exists", detail: "" };
  }
  const combined = `${result.stdout || ""}\n${result.stderr || ""}`;
  if (isWorkerNotFoundOutput(combined)) {
    return { state: "not_found", detail: "" };
  }
  return {
    state: "unknown",
    detail: combined.trim()
  };
}

function defaultRunWrangler(repoRoot, wranglerArgs, { capture = false, env = process.env } = {}) {
  const { command, prefixArgs } = resolveWranglerInvocation(repoRoot);
  return spawnSync(command, [...prefixArgs, ...wranglerArgs], {
    cwd: repoRoot,
    env,
    encoding: "utf8",
    stdio: capture ? "pipe" : "inherit"
  });
}

export function parseBootstrapArgs(argv) {
  let dryRun = false;
  let allowTrackedConfig = false;
  let configPath = null;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--dry-run") {
      dryRun = true;
    } else if (argv[i] === "--allow-tracked-config") {
      allowTrackedConfig = true;
    } else if ((argv[i] === "--config" || argv[i] === "-c") && argv[i + 1]) {
      configPath = argv[i + 1];
      i += 1;
    }
  }
  return { dryRun, allowTrackedConfig, configPath };
}

/**
 * Run guarded first-install bootstrap deployment (or offline `--dry-run` build verification).
 */
export function runBootstrapDeploy({
  repoRoot,
  sourceConfigPath = resolve(repoRoot, "wrangler.jsonc"),
  targetConfigPath = resolve(repoRoot, DEFAULT_BOOTSTRAP_CONFIG_REL_PATH),
  dryRun = false,
  allowTrackedConfig = false,
  validateConfig = checkPrivateConfig,
  checkTracked = isConfigTrackedInGit,
  checkExists = checkWorkerExistsOnCloudflare,
  runWrangler = defaultRunWrangler,
  env = process.env
} = {}) {
  const sourceDir = dirname(sourceConfigPath);
  const check = validateConfig(sourceDir, sourceConfigPath);
  if (!check.ok) {
    return { ok: false, reason: check.reason };
  }

  if (!dryRun && !allowTrackedConfig && checkTracked(repoRoot, sourceConfigPath)) {
    return {
      ok: false,
      reason:
        "Refusing to run first-install bootstrap deploy: wrangler.jsonc is tracked in Git " +
        "(this looks like an existing private or production deployment repository). " +
        "Bootstrap deploy omits services, queues, and triggers and is strictly for creating a brand-new Worker. " +
        "Use 'npm run deploy' to update an existing Worker, or pass '--allow-tracked-config' only when creating a brand-new Worker that does not yet exist on Cloudflare."
    };
  }

  try {
    const { configPath, config } = writeBootstrapConfigFile(repoRoot, {
      sourceConfigPath,
      targetConfigPath
    });
    const workerName = typeof config.name === "string" && config.name.trim() ? config.name.trim() : "(unnamed)";

    if (!dryRun) {
      const existence = checkExists(repoRoot, configPath, { runWrangler });
      if (existence.state === "exists") {
        return {
          ok: false,
          reason:
            `Refusing to run first-install bootstrap deploy: Worker "${workerName}" already exists on Cloudflare. ` +
            "Deploying a bootstrap config without services, queues, or triggers would break a live Worker. " +
            "Use 'npm run deploy' to update an existing Worker."
        };
      }
      if (existence.state !== "not_found") {
        return {
          ok: false,
          reason:
            `Aborting first-install bootstrap deploy: could not verify whether Worker "${workerName}" already exists on Cloudflare. ` +
            "Run 'npx wrangler whoami' (or 'npx wrangler login') and verify your Cloudflare account before retrying." +
            (existence.detail ? `\nWrangler check output:\n${existence.detail}` : "")
        };
      }
    }

    const deployArgs = dryRun
      ? ["deploy", "--dry-run", "--config", configPath]
      : ["deploy", "--config", configPath];

    const deployResult = runWrangler(repoRoot, deployArgs, { capture: false, env });
    if (deployResult.error) {
      return { ok: false, reason: deployResult.error.message || "Failed to execute Wrangler deploy." };
    }
    if (deployResult.status !== 0) {
      return {
        ok: false,
        reason: `Wrangler ${dryRun ? "dry-run" : "bootstrap deploy"} exited with status ${deployResult.status}.`
      };
    }

    return { ok: true, workerName, configPath, dryRun };
  } finally {
    rmSync(targetConfigPath, { force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const args = parseBootstrapArgs(process.argv.slice(2));
  const sourceConfigPath = args.configPath
    ? resolve(repoRoot, args.configPath)
    : resolve(repoRoot, "wrangler.jsonc");

  if (!args.dryRun) {
    console.log("[bootstrap] Validating config and verifying Worker does not yet exist on Cloudflare...");
  } else {
    console.log("[bootstrap] Running offline Wrangler dry-run with generated bootstrap configuration...");
  }

  const result = runBootstrapDeploy({
    repoRoot,
    sourceConfigPath,
    dryRun: args.dryRun,
    allowTrackedConfig: args.allowTrackedConfig
  });

  if (!result.ok) {
    console.error(`[bootstrap] ${result.reason}`);
    process.exitCode = 1;
  } else if (args.dryRun) {
    console.log(`[bootstrap] Dry-run succeeded for "${result.workerName}" (without services/queues/triggers).`);
  } else {
    console.log(
      `[bootstrap] Initial Brain Worker "${result.workerName}" created without reciprocal services/queues/crons. ` +
      "Next: deploy michanbot-twitch, then run 'npm run deploy' here to activate the full configuration."
    );
  }
}
