# Twitch model-selection module

`MODULE_MODEL_SELECTION=gemini-quota` (`src/modules/model-selection.ts`) is the registered, required model-selection implementation. It composes the shared quota module (`src/quota.ts`) for `getModelCandidates(env)` and `getModelPause(env, model)`.

Unknown selections, omitted values, and `disabled` throw `ConfigurationError`: there is no silent runtime default.

Validation:

```sh
npm ci && npm run typecheck && npm test && npx wrangler deploy --dry-run --config wrangler.example.jsonc
```
