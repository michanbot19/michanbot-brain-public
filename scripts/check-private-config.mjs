#!/usr/bin/env node
/**
 * Prevent the project's npm deployment/dev scripts from guessing Worker
 * configuration or deploying an unmodified public example.
 *
 * Direct npx wrangler deploy is outside this script's control. Always use
 * npm run deploy to get the preflight guard.
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Strip JSONC comments while preserving quoted string literals (such as https:// URLs). */
export function stripJsoncComments(input) {
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    const next = input[i + 1];
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < input.length && input[i] !== "\n") i += 1;
      if (i < input.length) out += "\n";
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < input.length && !(input[i] === "*" && input[i + 1] === "/")) i += 1;
      i += 1;
      continue;
    }
    out += ch;
  }
  return out;
}

export function checkPrivateConfig(directory = process.cwd(), configPath = null) {
  const filename = configPath ? resolve(configPath) : resolve(directory, "wrangler.jsonc");
  if (!existsSync(filename)) {
    return {
      ok: false,
      reason: "Missing local wrangler.jsonc. Run 'npm run setup' (or copy wrangler.example.jsonc to wrangler.jsonc), replace all example resource IDs/targets, and set explicit BOT_LOGIN and Gemini model vars. See docs/SETUP_GUIDE.md."
    };
  }

  const config = stripJsoncComments(readFileSync(filename, "utf8"));
  if (
    /replace-with-|YOUR_|CHANGE_ME|REPLACE_ME|00000000-0000-0000-0000-000000000000|00000000000000000000000000000000/i.test(config)
  ) {
    return {
      ok: false,
      reason: "Local wrangler.jsonc contains example placeholders. Replace every placeholder (including name, database_name, database_id, KV id, queue, service, BOT_LOGIN, and Gemini models) with resources belonging to your Cloudflare account. Do not deploy the public example. See docs/SETUP_GUIDE.md."
    };
  }

  // Structural/schema checks are owned by Wrangler. Runtime checks reject
  // missing Worker variables/secrets and incomplete KV personality.
  return { ok: true };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = checkPrivateConfig();
  if (!result.ok) {
    console.error("[MiChanBot Brain deployment config] " + result.reason);
    process.exitCode = 1;
  }
}
