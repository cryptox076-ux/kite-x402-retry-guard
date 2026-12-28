# kite-x402-retry-guard

Offline guard for AI agents that are about to retry a paid [Kite](https://gokite.ai) x402 call.

An unpaid Kite service answers with HTTP 402 and a `PAYMENT-REQUIRED` header. Before the agent signs or retries, this tool decodes that header and checks whether any advertised payment option is actually a Kite payment:

- Kite mainnet `eip155:2366`, bridged USDC.e, 6 decimals
- Kite testnet `eip155:2368`, pieUSD, 18 decimals
- scheme `exact`
- non-zero payee and a positive atomic amount

The check is local. It does not call an RPC, a facilitator, or a wallet, and it does not move funds.

## Why this exists

A retry is unsafe when the challenge is not a Kite challenge, when the advertised asset does not belong to that Kite network, or when the header is malformed. Day 2 records individual attempts. Later milestones add nonce reuse and settlement evidence so a retry does not pay twice. Day 1 implements the challenge inspection those later checks depend on.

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

## Tests

```sh
npm test
```

## Kite association

The network IDs and asset addresses are the Kite x402 constants used by [gokite-ai/kite-x402-services](https://github.com/gokite-ai/kite-x402-services) and community templates such as [BrKDDD/kite-x402-hono](https://github.com/BrKDDD/kite-x402-hono). See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Limits

- It inspects x402 v2 `PAYMENT-REQUIRED` headers and single attempt records only.
- It does not verify signatures, query settlement, detect nonce reuse, or decide a retry from prior attempts yet.
- A passing report means the challenge advertises a Kite payment option. It does not mean a payment settled.

## License

MIT
