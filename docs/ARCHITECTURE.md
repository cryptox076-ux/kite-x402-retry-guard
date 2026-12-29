# Architecture

`kite-x402-retry-guard` is an offline TypeScript CLI.

## Modules

- `src/networks.ts` — Kite mainnet and testnet identifiers, settlement assets, symbols, and decimals.
- `src/challenge.ts` — strict base64 decoding of an x402 v2 `PAYMENT-REQUIRED` header and per-entry classification.
- `src/attempt.ts` — validates one recorded payment attempt and summarizes the selected challenge entry.
- `src/ledger.ts` — validates a history of attempts and detects repeated payer nonces within the same network and token asset.
- `src/cli.ts` — `inspect` command (`--header` or `--file`), `attempt` command (`--file`) and `ledger` command (`--file`, optional `--candidate`). All print JSON.

## Challenge flow

1. Reject a header that is empty, longer than 64 KiB, not canonical base64, or not UTF-8 JSON.
2. Require `x402Version` 2 and a non-empty `accepts` array of at most 100 entries.
3. For each entry, require scheme `exact`, a CAIP-2 Kite network, the asset address for that network, a positive atomic amount, a non-zero payee, and a positive `maxTimeoutSeconds`.
4. The report passes when at least one entry is a Kite payment option. Other entries stay in `alternatives` with their own result.

## Attempt records

1. Parse JSON and reject unknown fields.
2. Require an outcome from `challenged`, `submitted`, `settled`, `failed`, `unknown`.
3. Decode `challenge` with the challenge inspector and select `acceptIndex` (default 0).
4. `submitted`, `settled` and `failed` require a valid payer and nonce, and the selected entry must be a valid Kite payment. `challenged` may record a non-Kite entry so the history shows why no payment was made.
5. A transaction hash is accepted only on `settled` attempts.
6. Payer, nonce, payee and transaction hex are lowercased.

## Nonce ledger

1. Read a JSON array and validate every entry with `parseAttemptRecord`.
2. Group complete payer/nonce pairs by normalized network, asset, payer and nonce. This follows the EIP-3009 scope of a nonce.
3. Report each group with more than one attempt, with zero-based history indexes and outcomes.
4. If a candidate is supplied, look it up in the same history.
5. Invalid attempts take precedence in the result code, followed by nonce reuse and incomplete records. All available findings remain in the report.

Expiry, retry decisions and settlement matching are later milestones.

