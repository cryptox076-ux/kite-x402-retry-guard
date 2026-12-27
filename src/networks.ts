export interface KiteNetwork {
  readonly id: "mainnet" | "testnet";
  readonly network: string;
  readonly chainId: number;
  readonly asset: string;
  readonly symbol: string;
  readonly decimals: number;
  readonly name: string;
}

/** Kite x402 settlement assets, matching gokite-ai/kite-x402-services. */
export const KITE_NETWORKS: readonly KiteNetwork[] = [
  {
    id: "mainnet",
    network: "eip155:2366",
    chainId: 2366,
    asset: "0x7aB6f3ed87C42eF0aDb67Ed95090f8bF5240149e",
    symbol: "USDC.e",
    decimals: 6,
    name: "Bridged USDC (Kite AI)",
  },
  {
    id: "testnet",
    network: "eip155:2368",
    chainId: 2368,
    asset: "0x38129cf4CE5E183eFF248F42A7D345Bb1B47621A",
    symbol: "pieUSD",
    decimals: 18,
    name: "pieUSD",
  },
];

export function resolveKiteNetwork(identifier: string | number): KiteNetwork | undefined {
  const norm = String(identifier).trim().toLowerCase();
  return KITE_NETWORKS.find(
    (chain) =>
      norm === chain.id ||
      norm === String(chain.chainId) ||
      norm === chain.network,
  );
}
