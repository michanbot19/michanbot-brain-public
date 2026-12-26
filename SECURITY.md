# Security policy

## Reporting a vulnerability

Do **not** include tokens, passwords, API keys, chat messages, prompts, raw secret-scanning reports, or private user information in a public GitHub issue or pull request.

Please report security vulnerabilities privately using **GitHub Security Advisories** (**Security → Advisories → Report a vulnerability** on this repository). Do not publish exploit details before maintainers have had an opportunity to assess and address the report.

## Credential exposure

If a real credential (such as `GEMINI_API_KEY`) was ever committed or exposed, treat it as compromised even if it has since been deleted from the current Git tree. Revoke and rotate it immediately, check dependent Cloudflare and Gemini resources, and inspect related adapter repositories.

## Data handling

This Worker processes chat messages from bound platform adapters, sends prompt context to the Gemini API, and stores short-lived chat memory (24h) and optional viewer language state (180d) in D1. Review [PRIVACY.md](PRIVACY.md) before deploying to a live community.
