# kite-x402-retry-guard

Offline guard for AI agents that are about to retry a paid [Kite](https://gokite.ai) x402 call.

An unpaid Kite service answers with HTTP 402 and a `PAYMENT-REQUIRED` header. Before the agent signs or retries, this tool decodes that header and checks whether any advertised payment option is actually a Kite payment:

- Kite mainnet `eip155:2366`, bridged USDC.e, 6 decimals
- Kite testnet `eip155:2368`, pieUSD, 18 decimals
- scheme `exact`
- non-zero payee and a positive atomic amount

The check is local. It does not call an RPC, a facilitator, or a wallet, and it does not move funds.

## Why this exists

A retry is unsafe when the challenge is not a Kite challenge, when the advertised asset does not belong to that Kite network, or when the header is malformed. The tool records individual attempts and detects nonce reuse across them. It allows a retry only after a recorded failure, and only with a nonce that does not appear in that call's history. It also rejects expired challenges when the caller supplies an evaluation time. It can also compare supplied settlement evidence with recorded attempts.

## Requirements

- Node.js 22 or later

No runtime dependencies.

## Install and run

```sh
git clone https://github.com/cryptox076-ux/kite-x402-retry-guard.git
cd kite-x402-retry-guard
node --experimental-strip-types src/cli.ts --help
```

Inspect a base64 `PAYMENT-REQUIRED` header:

```sh
node --experimental-strip-types src/cli.ts inspect --header "<base64>"
node --experimental-strip-types src/cli.ts inspect --file ./challenge.txt
```

Validate one recorded payment attempt:

```sh
node --experimental-strip-types src/cli.ts attempt --file ./examples/attempt-settled.json
```

An attempt record is a JSON object:

| Field | Required | Meaning |
| --- | --- | --- |
| `challenge` | yes | The base64 `PAYMENT-REQUIRED` header the agent received |
| `outcome` | yes | `challenged`, `submitted`, `settled`, `failed` or `unknown` |
| `acceptIndex` | no | Which `accepts` entry was chosen (default `0`) |
| `payer` | for `submitted`, `settled`, `failed` | Non-zero 20-byte address that signed |
| `nonce` | for `submitted`, `settled`, `failed` | EIP-3009 nonce, `0x` plus 64 hex characters |
| `transaction` | no, `settled` only | Settlement transaction hash |
| `receivedAt` | for time-aware checks | When the agent received the challenge, as an ISO 8601 timestamp with timezone |
| `id` | no | Local label, 1-128 characters from `A-Z a-z 0-9 . _ : -` |

Unknown fields are rejected. Hex values are normalized to lowercase. `attempt` exits `0` for a valid record, `2` for a rejected record, and `1` for a usage or file error.

Exit codes:

- `0` at least one `accepts` entry is a valid Kite exact payment
- `2` the header was decoded but no Kite payment option passed
- `1` usage error

Audit a JSON array of recorded attempts for nonce reuse:

```sh
node --experimental-strip-types src/cli.ts ledger --file ./examples/ledger-reuse.json
node --experimental-strip-types src/cli.ts ledger --file ./history.json --candidate ./next-attempt.json
```

The ledger groups attempts by Kite network, token asset, payer and nonce, ignoring
hexadecimal case. Different payers, or the same payer on different networks, may
use the same nonce without a conflict. Reuse is reported for every outcome,
including `failed`, because a local failure record does not prove that a signed
authorization can no longer be used.

`ledger` exits `0` when no reuse is found in a complete, valid ledger, `2` when
reuse is found or the ledger is invalid or incomplete, and `1` for a usage or file
error. A record with neither payer nor nonce is counted in `withoutNonce`.
A history record with only one of them makes the audit incomplete. A candidate
must contain both. The ledger accepts up to 5000 attempts and 4 MiB. A clean
ledger means only that no nonce reuse was found; it is not a retry decision.

Decide whether one paid call may be retried:

```sh
node --experimental-strip-types src/cli.ts decide --file ./examples/decide-failed.json --nonce 0xEFEFEFEFEFEFEFEFEFEFEFEFEFEFEFEFEFEFEFEFEFEFEFEFEFEFEFEFEFEFEFEF
```

Pass a JSON array containing **every** recorded attempt for one paid call, in
recording order, and the nonce proposed for the retry. A retry is allowed only
when at least one attempt is recorded as `failed` and none is `settled`,
`unknown` or `submitted`. A later failure does not override an earlier blocking
outcome. `submitted` is blocked because that payment may still settle.
Unsigned `challenged` records do not block a retry, but they never permit one by
themselves.

The proposed nonce must be `0x` followed by 64 hex characters and must differ
from every nonce recorded in the history, ignoring hexadecimal case. An allowed
decision names the payer, network and asset of the latest failed attempt.
Invalid or malformed history is denied.

`decide` exits `0` for `allow`, `2` for `deny`, and `1` for a usage or file error.
Record the retry as `submitted` before sending it. The CLI does not reserve a
nonce or send a payment.

## Challenge expiry

An x402 challenge advertises `maxTimeoutSeconds`, but it does not say when the agent
received it. Store that local receipt time in the attempt record's optional
`receivedAt` field. Always pass an explicit evaluation time when checking freshness:

```sh
node --experimental-strip-types src/cli.ts decide --file ./examples/decide-expiry.json --nonce 0xEFEFEFEFEFEFEFEFEFEFEFEFEFEFEFEFEFEFEFEFEFEFEFEFEFEFEFEFEFEFEFEF --as-of 2026-12-31T00:00:30Z
node --experimental-strip-types src/cli.ts expiry --file ./attempt.json --as-of 2026-12-31T00:00:30Z
node --experimental-strip-types src/cli.ts decide --file ./history.json --nonce <nonce> --as-of 2026-12-31T00:02:00Z --retry-challenge ./new-challenge-attempt.json
```

A challenge for the selected `acceptIndex` is active from `receivedAt` (inclusive)
until `receivedAt + maxTimeoutSeconds` (exclusive). At the exact expiry instant it
is expired. A time before `receivedAt` is also rejected. Both `receivedAt` and `asOf`
must be ISO 8601 timestamps with `Z` or a UTC offset, for example
`2026-12-31T08:00:00+08:00`. Fractional seconds may have up to three digits.
Reports normalize timestamps to UTC. The tool never substitutes the system clock.

By default, `decide --as-of` checks the **last** attempt in the supplied history.
If that challenge expired, obtain a new challenge and either append its unsigned
`challenged` record to the history or pass a file containing that one record with
`--retry-challenge`. The new challenge must use the same network and asset as the
latest failed attempt. A fresh challenge does not override settled, submitted or
unknown payments, or permit a reused nonce. A time-aware decision denies when
`receivedAt` is missing or a timestamp is invalid.

`expiry` checks one attempt record and exits `0` when its challenge is active, `2` when
it is not active or the input is invalid, and `1` for a usage or file error.
Library callers use `decideFreshRetry(history, nonce, asOf, retryChallenge?)` or
`checkChallengeExpiry(attempt, asOf)` from `src/expiry.ts`.

For compatibility, the CLI still accepts `decide` without `--as-of` for legacy
histories that contain no `receivedAt` fields. **That legacy decision does not check
expiry.** If any record contains `receivedAt`, an otherwise allowed CLI decision
requires `--as-of`. The library function `decideRetry` remains a history-and-nonce
check only.

## Payment terms consistency

`decide` also compares every recorded challenge, and any separate
`--retry-challenge`, with the **first** record in the history. The network,
asset, amount and payee must remain the same. The first record stays the baseline
even if later records changed, so a gradual change cannot replace the original
terms. A changed timeout is allowed; expiry is checked separately.
Payee addresses are compared without regard to hexadecimal case.

```sh
node --experimental-strip-types src/cli.ts compare --file ./examples/decide-expiry.json --retry-challenge ./examples/retry-price-change.json
node --experimental-strip-types src/cli.ts decide --file ./examples/decide-expiry.json --nonce 0xEFEFEFEFEFEFEFEFEFEFEFEFEFEFEFEFEFEFEFEFEFEFEFEFEFEFEFEFEFEFEFEF --as-of 2026-12-31T00:02:30Z --retry-challenge ./examples/retry-price-change.json
```

Both example commands exit with code `2`: the new challenge doubles the price.
Add `--allow-lower-amount` to either command to permit a price decrease. It still
reports the decrease and never permits a higher price or a different payee.
Amount differences are exact integer strings in atomic token units.

The decision includes a `terms` report. Existing denials for settled or uncertain
payments, nonce reuse and expiry keep their original codes. Otherwise, a changed
payee returns `payee_changed`, a changed network or asset returns
`challenge_network_mismatch`, and a changed amount returns `amount_changed`.
Invalid or non-Kite terms also deny the retry.
`compare` exits `0` for consistent terms, `2` for differences or invalid input,
and `1` for a usage or file error.

Library callers use `decideConsistentRetry(history, nonce, options)` or
`comparePaymentTerms(history, retryChallenge?, policy?)` from
`src/consistency.ts`. The earlier `decideRetry` and `decideFreshRetry` functions
retain their previous, narrower checks.

## Optional settlement evidence

Compare previously collected settlement evidence with a recorded attempt or a
history array, without calling an RPC:

```sh
node --experimental-strip-types src/cli.ts settlement --file ./examples/attempt-settled.json --evidence ./examples/settlement-evidence.json
node --experimental-strip-types src/cli.ts decide --file ./history.json --nonce <nonce> --evidence ./evidence.json
```

Evidence is a JSON array. Each entry requires `source` (`live` or `simulated`),
`transaction`, `status` (`success` or `failed`), `network`, `asset`, `amount`
(atomic token units) and `payTo`. Optional fields are `payer`, `nonce`,
`attemptIndex` and `settledAt`. Unknown fields are rejected.

An entry is linked by the transaction hash recorded on a settled attempt.
When the attempt has no transaction hash, the entry must include both the payer
and nonce to link to it. An explicit zero-based `attemptIndex` selects an attempt,
but does not bypass these linking requirements. Linked entries must agree on the
network, asset, exact amount and payee. Duplicate entries and ambiguous links are
reported as conflicts.

Every report separates `live` and `simulated` evidence. Both labels come from
the caller, and `independentlyVerified` is always false. The bundled example is
simulated. `settlement` exits `0` only when live evidence matches and every
settled attempt has matching live evidence. Simulated-only, missing, incomplete
or conflicting evidence exits `2`; usage and file errors exit `1`.

With `decide --evidence`, a successful live payment or conflicting live evidence
denies the retry. Invalid evidence also denies it. Valid simulated evidence is
reported but does not change the live decision. Evidence never turns an existing
denial into permission to retry. Without `--evidence`, `decide` behaves as before.

Library callers use `matchSettlementEvidence(history, evidence)`, which takes two
JSON arrays, or `decideRetryWithEvidence(history, nonce, evidence)` from
`src/settlement.ts`.

## Tests

```sh
npm test
```

## Kite association

The network IDs and asset addresses are the Kite x402 constants used by [gokite-ai/kite-x402-services](https://github.com/gokite-ai/kite-x402-services) and community templates such as [BrKDDD/kite-x402-hono](https://github.com/BrKDDD/kite-x402-hono). See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Limits

- It inspects x402 v2 `PAYMENT-REQUIRED` headers, single attempt records and nonce ledgers, and decides offline whether a retry is allowed.
- It does not verify signatures or query settlement. Nonce checks and retry decisions see only the records supplied to them.
- Expiry relies on the receipt time and evaluation time supplied by the caller. Expiration is not evidence that a previous payment failed.
- A passing report means the challenge advertises a Kite payment option. It does not mean a payment settled.

## License

MIT
