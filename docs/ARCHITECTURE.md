# Architecture

`kite-x402-retry-guard` is an offline TypeScript CLI.

## Modules

- `src/networks.ts` — Kite mainnet and testnet identifiers, settlement assets, symbols, and decimals.
- `src/challenge.ts` — strict base64 decoding of an x402 v2 `PAYMENT-REQUIRED` header and per-entry classification.
- `src/attempt.ts` — validates one recorded payment attempt and summarizes the selected challenge entry.
- `src/ledger.ts` — validates a history of attempts and detects repeated payer nonces within the same network and token asset.
- `src/decide.ts` — allows or denies a retry for one paid call.
- `src/consistency.ts` — compares payment terms with the first recorded challenge and applies that check to retry decisions.
- `src/settlement.ts` — matches caller-supplied settlement evidence and separates live evidence from simulated evidence.
- `src/cli.ts` — `inspect` command (`--header` or `--file`), `attempt` command (`--file`) and `ledger` command (`--file`, optional `--candidate`). It also runs `decide --file <path> --nonce <nonce>`. All print JSON.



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

## Retry decision

1. Validate every record in the complete history of one paid call. Invalid input denies the retry.
2. Deny if any attempt is `settled`, then if any is `unknown`, then if any is `submitted`. The report lists all such blocking attempts.
3. Require at least one `failed` attempt.
4. Require a valid proposed nonce that has not appeared anywhere in that history. Comparing across all payers and networks in the same call is deliberately conservative.
5. An allowed decision returns the payer, network and asset of the latest failed attempt and the normalized new nonce.

## Challenge expiry

1. An attempt may record `receivedAt`, normalized to UTC after strict ISO 8601 validation.
2. The interval starts at receipt and ends exclusively at receipt plus the selected entry's `maxTimeoutSeconds`.
3. `decideFreshRetry` first applies the existing history and nonce rules, preserving their denial reasons.
4. It then checks the last history record, or a separately supplied unsigned `challenged` record, against the caller's `asOf`.
5. Missing receipt times, future receipt times, expired challenges, unrepresentable deadlines and network or asset mismatches deny the retry.

## Payment terms consistency

1. `comparePaymentTerms` validates the whole history and any separate unsigned retry challenge.
2. Every later challenge is compared with the first recorded challenge.
3. `decideConsistentRetry` runs the existing decision first and preserves any earlier denial.
4. The default policy requires exact terms. An optional policy permits lower amounts on the same network and asset.
5. The CLI `decide` command always applies this combined decision. `compare` only reports term differences.

## Settlement evidence

1. Validate the history and every supplied evidence entry. Each entry declares `live` or `simulated`.
2. Link evidence by transaction hash, or by payer and nonce when no transaction hash was recorded.
3. Compare payment terms and optional identifiers, and report duplicate, ambiguous and mismatched entries.
4. `decideRetryWithEvidence` can add a denial. It never overrides an existing denial, and simulated evidence does not change a live decision.
5. No RPC is called; the source label is not independently verified.

