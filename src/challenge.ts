import { resolveKiteNetwork, type KiteNetwork } from "./networks.ts";

export type ChallengeCode =
  | "ok"
  | "invalid_header"
  | "invalid_challenge"
  | "protocol_mismatch"
  | "network_mismatch"
  | "asset_mismatch";

export interface ChallengeAlternative {
  index: number;
  code: ChallengeCode;
  network?: string;
  asset?: string;
  amount?: string;
  payTo?: string;
  scheme?: string;
  maxTimeoutSeconds?: number;
  kite?: KiteNetwork["id"];
}

export interface ChallengeInspection {
  ok: boolean;
  scope: "offline-challenge-only";
  code: ChallengeCode;
  x402Version?: number;
  alternatives: ChallengeAlternative[];
  kiteAlternatives: number[];
}

const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const ADDRESS = /^0x[\da-fA-F]{40}$/;
const ZERO_ADDRESS = /^0x0{40}$/i;
const AMOUNT = /^[1-9]\d{0,77}$/;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isAddress(value: unknown): value is string {
  return typeof value === "string" && ADDRESS.test(value) && !ZERO_ADDRESS.test(value);
}

function isAmount(value: unknown): value is string {
  return typeof value === "string" && AMOUNT.test(value) && BigInt(value) < 1n << 256n;
}

function decodeHeader(header: string): unknown {
  const trimmed = header.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > 65536 ||
    trimmed.length % 4 !== 0 ||
    !BASE64.test(trimmed)
  ) {
    throw new Error("invalid_header");
  }
  const bytes = Buffer.from(trimmed, "base64");
  if (bytes.toString("base64") !== trimmed) throw new Error("invalid_header");
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  return JSON.parse(text);
}

function inspectEntry(entry: unknown, index: number): ChallengeAlternative {
  if (!isObject(entry)) return { index, code: "invalid_challenge" };
  const network = typeof entry.network === "string" ? entry.network : undefined;
  const asset = typeof entry.asset === "string" ? entry.asset : undefined;
  const amount = isAmount(entry.amount) ? entry.amount : undefined;
  const payTo = isAddress(entry.payTo) ? entry.payTo : undefined;
  const scheme = typeof entry.scheme === "string" ? entry.scheme : undefined;
  const timeout = entry.maxTimeoutSeconds;
  const timeoutOk = Number.isSafeInteger(timeout) && (timeout as number) > 0;

  if (
    amount === undefined ||
    payTo === undefined ||
    asset === undefined ||
    !ADDRESS.test(asset) ||
    network === undefined ||
    !timeoutOk
  ) {
    return { index, code: "invalid_challenge", network, asset, amount, payTo, scheme };
  }

  if (scheme !== "exact") {
    return {
      index,
      code: "protocol_mismatch",
      network,
      asset,
      amount,
      payTo,
      scheme,
      maxTimeoutSeconds: timeout as number,
    };
  }

  const chain = resolveKiteNetwork(network);
  if (!chain) {
    return {
      index,
      code: "network_mismatch",
      network,
      asset,
      amount,
      payTo,
      scheme,
      maxTimeoutSeconds: timeout as number,
    };
  }
  if (asset.toLowerCase() !== chain.asset.toLowerCase()) {
    return {
      index,
      code: "asset_mismatch",
      network,
      asset,
      amount,
      payTo,
      scheme,
      maxTimeoutSeconds: timeout as number,
      kite: chain.id,
    };
  }
  return {
    index,
    code: "ok",
    network: chain.network,
    asset: chain.asset,
    amount,
    payTo,
    scheme,
    maxTimeoutSeconds: timeout as number,
    kite: chain.id,
  };
}

/** Decode an x402 v2 PAYMENT-REQUIRED header and check each accepts entry against Kite. */
export function inspectPaymentRequired(header: string): ChallengeInspection {
  let body: unknown;
  try {
    body = decodeHeader(header);
  } catch {
    return {
      ok: false,
      scope: "offline-challenge-only",
      code: "invalid_header",
      alternatives: [],
      kiteAlternatives: [],
    };
  }

  if (!isObject(body)) {
    return {
      ok: false,
      scope: "offline-challenge-only",
      code: "invalid_challenge",
      alternatives: [],
      kiteAlternatives: [],
    };
  }

  const version = typeof body.x402Version === "number" ? body.x402Version : undefined;
  if (body.x402Version !== 2) {
    return {
      ok: false,
      scope: "offline-challenge-only",
      code: "protocol_mismatch",
      x402Version: version,
      alternatives: [],
      kiteAlternatives: [],
    };
  }

  if (!Array.isArray(body.accepts) || body.accepts.length === 0 || body.accepts.length > 100) {
    return {
      ok: false,
      scope: "offline-challenge-only",
      code: "invalid_challenge",
      x402Version: 2,
      alternatives: [],
      kiteAlternatives: [],
    };
  }

  const alternatives = body.accepts.map((entry, index) => inspectEntry(entry, index));
  const kiteAlternatives = alternatives
    .filter((entry) => entry.code === "ok")
    .map((entry) => entry.index);
  const ok = kiteAlternatives.length > 0;
  return {
    ok,
    scope: "offline-challenge-only",
    code: ok ? "ok" : alternatives[0]!.code,
    x402Version: 2,
    alternatives,
    kiteAlternatives,
  };
}

export function encodePaymentRequired(body: unknown): string {
  return Buffer.from(JSON.stringify(body), "utf8").toString("base64");
}
