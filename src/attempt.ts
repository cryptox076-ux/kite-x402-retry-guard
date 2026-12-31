import { inspectPaymentRequired, type ChallengeCode } from "./challenge.ts";
import type { KiteNetwork } from "./networks.ts";
import { parseTimestamp } from "./time.ts";

export const ATTEMPT_OUTCOMES = [
  "challenged",
  "submitted",
  "settled",
  "failed",
  "unknown",
] as const;

export type AttemptOutcome = (typeof ATTEMPT_OUTCOMES)[number];

export type AttemptCode =
  | "ok"
  | "invalid_json"
  | "invalid_record"
  | "invalid_challenge"
  | "invalid_payer"
  | "invalid_nonce"
  | "invalid_outcome"
  | "invalid_transaction"
  | "invalid_timestamp";

export interface AttemptChallengeSummary {
  code: ChallengeCode;
  kite?: KiteNetwork["id"];
  network?: string;
  asset?: string;
  amount?: string;
  payTo?: string;
  maxTimeoutSeconds?: number;
}

export interface AttemptRecord {
  id?: string;
  challenge: AttemptChallengeSummary;
  payer?: string;
  nonce?: string;
  outcome: AttemptOutcome;
  transaction?: string;
  receivedAt?: string;
}

export interface AttemptInspection {
  ok: boolean;
  scope: "offline-attempt-only";
  code: AttemptCode;
  /** Field or rule that caused a rejection. Never includes the rejected value. */
  detail?: string;
  attempt?: AttemptRecord;
}

const ADDRESS = /^0x[\da-fA-F]{40}$/;
const ZERO_ADDRESS = /^0x0{40}$/i;
const NONCE = /^0x[\da-fA-F]{64}$/;
const TX_HASH = /^0x[\da-fA-F]{64}$/;
const ID = /^[A-Za-z0-9._:-]{1,128}$/;
const ALLOWED_FIELDS = new Set([
  "id",
  "challenge",
  "acceptIndex",
  "payer",
  "nonce",
  "outcome",
  "transaction",
  "receivedAt",
]);
const MAX_RECORD_BYTES = 128 * 1024;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function reject(code: AttemptCode, detail: string): AttemptInspection {
  return { ok: false, scope: "offline-attempt-only", code, detail };
}

/**
 * Parse one recorded payment attempt.
 *
 * Required: `challenge` (the base64 PAYMENT-REQUIRED header the agent saw) and
 * `outcome`. Optional: `id`, `acceptIndex` (which accepts entry was chosen,
 * default 0), `payer`, `nonce`, `transaction`, and `receivedAt`.
 *
 * A submitted, settled, or failed attempt must name the payer and nonce that
 * were signed, because later nonce-reuse checks depend on them. A settled
 * attempt may carry the settlement transaction hash. Addresses and nonces are
 * normalized to lowercase so later comparisons ignore hex case.
 */
export function parseAttemptRecord(text: string): AttemptInspection {
  if (typeof text !== "string" || Buffer.byteLength(text, "utf8") > MAX_RECORD_BYTES) {
    return reject("invalid_json", "record too large");
  }
  let body: unknown;
  try {
    body = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch {
    return reject("invalid_json", "not JSON");
  }
  if (!isObject(body)) return reject("invalid_record", "record must be an object");

  for (const key of Object.keys(body)) {
    if (!ALLOWED_FIELDS.has(key)) return reject("invalid_record", "unknown field");
  }

  if (body.id !== undefined && (typeof body.id !== "string" || !ID.test(body.id))) {
    return reject("invalid_record", "id must be 1-128 safe characters");
  }

  if (typeof body.outcome !== "string" || !(ATTEMPT_OUTCOMES as readonly string[]).includes(body.outcome)) {
    return reject("invalid_outcome", "outcome must be challenged, submitted, settled, failed or unknown");
  }
  const outcome = body.outcome as AttemptOutcome;

  if (typeof body.challenge !== "string") {
    return reject("invalid_challenge", "challenge must be a base64 PAYMENT-REQUIRED header");
  }
  const inspection = inspectPaymentRequired(body.challenge);
  const index = body.acceptIndex ?? 0;
  if (!Number.isSafeInteger(index) || (index as number) < 0) {
    return reject("invalid_challenge", "acceptIndex must be a non-negative integer");
  }
  const entry = inspection.alternatives[index as number];
  if (!entry) {
    return reject(
      "invalid_challenge",
      inspection.code === "ok" || inspection.alternatives.length > 0
        ? "acceptIndex is out of range"
        : `challenge rejected: ${inspection.code}`,
    );
  }
  // An attempt that was signed or settled must refer to a valid Kite option.
  const signed = outcome === "submitted" || outcome === "settled" || outcome === "failed";
  if (signed && entry.code !== "ok") {
    return reject("invalid_challenge", `selected accepts entry is ${entry.code}`);
  }

  let payer: string | undefined;
  if (body.payer !== undefined) {
    if (typeof body.payer !== "string" || !ADDRESS.test(body.payer) || ZERO_ADDRESS.test(body.payer)) {
      return reject("invalid_payer", "payer must be a non-zero 20-byte hex address");
    }
    payer = body.payer.toLowerCase();
  }

  let nonce: string | undefined;
  if (body.nonce !== undefined) {
    if (typeof body.nonce !== "string" || !NONCE.test(body.nonce)) {
      return reject("invalid_nonce", "nonce must be 0x followed by 64 hex characters");
    }
    nonce = body.nonce.toLowerCase();
  }
  if (signed && (payer === undefined || nonce === undefined)) {
    return reject(
      payer === undefined ? "invalid_payer" : "invalid_nonce",
      `${outcome} attempts must record both payer and nonce`,
    );
  }

  let transaction: string | undefined;
  if (body.transaction !== undefined) {
    if (outcome !== "settled") {
      return reject("invalid_transaction", "transaction is only allowed on settled attempts");
    }
    if (typeof body.transaction !== "string" || !TX_HASH.test(body.transaction)) {
      return reject("invalid_transaction", "transaction must be 0x followed by 64 hex characters");
    }
    transaction = body.transaction.toLowerCase();
  }

  let receivedAt: string | undefined;
  if ("receivedAt" in body) {
    const received = parseTimestamp(body.receivedAt);
    if (received === undefined) {
      return reject(
        "invalid_timestamp",
        "receivedAt must be an ISO 8601 timestamp with Z or an explicit UTC offset",
      );
    }
    receivedAt = new Date(received).toISOString();
  }

  const challenge: AttemptChallengeSummary = {
    code: entry.code,
    ...(entry.kite ? { kite: entry.kite } : {}),
    ...(entry.network ? { network: entry.network } : {}),
    ...(entry.asset ? { asset: entry.asset } : {}),
    ...(entry.amount ? { amount: entry.amount } : {}),
    ...(entry.payTo ? { payTo: entry.payTo.toLowerCase() } : {}),
    ...(entry.maxTimeoutSeconds !== undefined
      ? { maxTimeoutSeconds: entry.maxTimeoutSeconds }
      : {}),
  };

  return {
    ok: true,
    scope: "offline-attempt-only",
    code: "ok",
    attempt: {
      ...(body.id !== undefined ? { id: body.id as string } : {}),
      challenge,
      ...(payer ? { payer } : {}),
      ...(nonce ? { nonce } : {}),
      outcome,
      ...(transaction ? { transaction } : {}),
      ...(receivedAt !== undefined ? { receivedAt } : {}),
    },
  };
}
