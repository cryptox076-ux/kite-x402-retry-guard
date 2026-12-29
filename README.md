# kite-x402-retry-guard

Offline guard for AI agents that are about to retry a paid [Kite](https://gokite.ai) x402 call.

An unpaid Kite service answers with HTTP 402 and a `PAYMENT-REQUIRED` header. Before the agent signs or retries, this tool decodes that header and checks whether any advertised payment option is actually a Kite payment:

- Kite mainnet `eip155:2366`, bridged USDC.e, 6 decimals
- Kite testnet `eip155:2368`, pieUSD, 18 decimals
- scheme `exact`
- non-zero payee and a positive atomic amount

The check is local. It does not call an RPC, a facilitator, or a wallet, and it does not move funds.

## Why this exists

A retry is unsafe when the challenge is not a Kite challenge, when the advertised asset does not belong to that Kite network, or when the header is malformed. Day 2 records individual attempts, and Day 3 detects nonce reuse across them. Later milestones add retry decisions and settlement evidence so a retry does not pay twice. Day 1 implements the challenge inspection those later checks depend on.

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

## Tests

```sh
npm test
```

## Kite association

The network IDs and asset addresses are the Kite x402 constants used by [gokite-ai/kite-x402-services](https://github.com/gokite-ai/kite-x402-services) and community templates such as [BrKDDD/kite-x402-hono](https://github.com/BrKDDD/kite-x402-hono). See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Limits

- It inspects x402 v2 `PAYMENT-REQUIRED` headers, single attempt records and nonce ledgers only.
- It does not verify signatures, query settlement, or decide a retry from prior attempts yet. The nonce ledger sees only the records supplied to it.
- A passing report means the challenge advertises a Kite payment option. It does not mean a payment settled.

## License

MIT
