# Changelog

## 0.7.0 - 2027-01-02

- Match optional offline settlement evidence against recorded transaction hashes, networks, assets, amounts and payees.
- Report live and simulated evidence separately without claiming on-chain verification.
- Add `settlement --file --evidence` and optional `decide --evidence`; successful live settlement evidence blocks retries.
- Add a simulated evidence example, unit tests and CLI tests.

## 0.6.0 - 2027-01-01

- Compare amount, payee, network and asset against the first recorded challenge for a paid call.
- CLI `decide` now denies retries when payment terms changed. Existing outcome, nonce and expiry denials retain priority.
- Add `--allow-lower-amount` to permit only price decreases, and add the standalone `compare` command.
- Add a price-change example, tests and documentation.

## 0.5.0 - 2026-12-31

- Record an optional `receivedAt` timestamp on payment attempts and reject invalid or timezone-less timestamps.
- Add time-aware retry decisions using the selected challenge's `maxTimeoutSeconds` and an explicit `asOf`; challenges expire at the exact deadline.
- Support a separately received unsigned retry challenge while preserving all payment-outcome and nonce-reuse rules.
- Add `decide --as-of [--retry-challenge ...]` and `expiry --file --as-of`; require `--as-of` in the CLI for otherwise allowed histories with receipt times.
- Add expiry examples, boundary tests and documentation.

## 0.4.0 - 2026-12-30

- Allow a retry only after a recorded failure and with a nonce absent from that call's history.
- Deny retries for settled, unknown or submitted attempts and for invalid history.
- Add `decide --file --nonce`, an example and tests.

## 0.3.0 - 2026-12-29

- Detect reuse of the same payer nonce across recorded attempts, scoped to network and token asset and independent of hexadecimal case.
- Fail closed on invalid attempts and incomplete payer/nonce pairs.
- Add `ledger --file` with an optional `--candidate` attempt, an example and unit tests.

## 0.2.0 - 2026-12-28

- Parse recorded payment attempts: challenge summary, payer, nonce, outcome (`challenged`, `submitted`, `settled`, `failed`, `unknown`) and an optional settlement transaction hash.
- Reject malformed attempt records, unknown fields, invalid payer or nonce, and signed attempts that omit the payer or nonce.
- Normalize payer, nonce, payee and transaction hex to lowercase for later nonce-reuse checks.
- Add the `attempt --file` CLI command and unit tests for valid and malformed records.

## 0.1.0 - 2026-12-27

- Decode x402 v2 `PAYMENT-REQUIRED` headers offline.
- Classify each `accepts` entry against Kite mainnet and Kite testnet.
- Add the `inspect` CLI and unit tests for valid, foreign, malformed, and mismatched challenges.
