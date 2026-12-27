# kite-x402-retry-guard

Offline guard for AI agents that are about to retry a paid [Kite](https://gokite.ai) x402 call.

An unpaid Kite service answers with HTTP 402 and a `PAYMENT-REQUIRED` header. Before the agent signs or retries, this tool decodes that header and checks whether any advertised payment option is actually a Kite payment:

- Kite mainnet `eip155:2366`, bridged USDC.e, 6 decimals
- Kite testnet `eip155:2368`, pieUSD, 18 decimals
- scheme `exact`
- non-zero payee and a positive atomic amount

The check is local. It does not call an RPC, a facilitator, or a wallet, and it does not move funds.

## Why this exists

A retry is unsafe when the challenge is not a Kite challenge, when the advertised asset does not belong to that Kite network, or when the header is malformed. Later milestones add attempt history, nonce reuse, and settlement evidence so a retry does not pay twice. Day 1 implements the challenge inspection those later checks depend on.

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

- Day 1 inspects x402 v2 `PAYMENT-REQUIRED` headers only.
- It does not verify signatures, query settlement, or decide a retry from prior attempts yet.
- A passing report means the challenge advertises a Kite payment option. It does not mean a payment settled.

## License

MIT
