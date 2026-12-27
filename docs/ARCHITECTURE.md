# Architecture

`kite-x402-retry-guard` is an offline TypeScript CLI.

## Modules

- `src/networks.ts` — Kite mainnet and testnet identifiers, settlement assets, symbols, and decimals.
- `src/challenge.ts` — strict base64 decoding of an x402 v2 `PAYMENT-REQUIRED` header and per-entry classification.
- `src/cli.ts` — `inspect` command. Reads `--header` or `--file` and prints JSON.

## Challenge flow

1. Reject a header that is empty, longer than 64 KiB, not canonical base64, or not UTF-8 JSON.
2. Require `x402Version` 2 and a non-empty `accepts` array of at most 100 entries.
3. For each entry, require scheme `exact`, a CAIP-2 Kite network, the asset address for that network, a positive atomic amount, a non-zero payee, and a positive `maxTimeoutSeconds`.
4. The report passes when at least one entry is a Kite payment option. Other entries stay in `alternatives` with their own result.

## Later milestones

Attempt records, nonce reuse, expiry, and settlement matching will consume this inspection result. They are not part of this milestone.
