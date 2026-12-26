# Shared typed module registry

All Brain module implementations resolve statically through `src/modules/registry.ts` instead of duplicating allowlist checks.

The resolver returns the statically bundled implementation for the explicitly configured `MODULE_*` value. Omitted values, unknown selections, and prototype-inherited names are rejected with `ConfigurationError`.

All runtime source under `src/**/*.ts` is strict TypeScript (typechecked via `npm run typecheck` using `tsconfig.json` and `wrangler.example.jsonc`).
