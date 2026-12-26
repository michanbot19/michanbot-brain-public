# Contributing to MiChanBot Brain

Source code in the public release is licensed under the [MIT License](LICENSE).
The MIT License applies to the published source code only and does not grant
access to any private production repository, Cloudflare account, or runtime data.
Please follow the [Code of Conduct](CODE_OF_CONDUCT.md) in all interactions.

## Contribution policy

- **Feature requests:** Welcome! Please open an issue using the **Feature request** template.
- **Pull requests:** Not accepted. This repository is maintained privately and synced to GitHub as a public release.
- **Bug reports:** Not accepted. If you need a fix or customization for your own deployment, you are welcome to fork the repository under the MIT License.

## Security reports

Do not open a public issue containing secrets, exploit details, or raw
secret-scan reports. Follow [SECURITY.md](SECURITY.md) to report security
vulnerabilities privately.

## Local verification (for forks)

If you fork this repository for your own deployment, use Node.js **24** and run
checks without live production credentials:

```sh
npm ci
npm audit --audit-level=high
npm run typecheck
npm test
npx wrangler deploy --dry-run --config wrangler.example.jsonc
node examples/local-harness.mjs
```
