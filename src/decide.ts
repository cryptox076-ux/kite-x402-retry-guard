import { parseAttemptRecord, type AttemptCode, type AttemptRecord, type AttemptOutcome } from "./attempt.ts";
import type { ExpiryCode, ExpiryReport } from "./expiry.ts";
import type { TermsCode, TermsReport } from "./consistency.ts";

export type RetryCode =
  | "retry_allowed"
  | "already_settled"
  | "unknown_outcome"
  | "payment_submitted"
  | "no_recorded_failure"
  | "nonce_reuse"
  | "invalid_nonce"
  | "invalid_json"
  | "invalid_history"
  | "invalid_attempt"
  | Exclude<ExpiryCode, "challenge_active">
  | "challenge_network_mismatch"
  | "as_of_required"
  | Exclude<TermsCode, "terms_consistent" | "challenge_network_mismatch">;

export interface DecisionReference {
  index: number;
  id?: string;
  outcome: AttemptOutcome;
}

export interface RetryDecision {
  ok: boolean;
  scope: "offline-retry-decision";
  decision: "allow" | "deny";
  code: RetryCode;
  detail: string;
  totalAttempts: number;
  blockers: DecisionReference[];
  errors: Array<{ index: number; code: AttemptCode; detail: string }>;
  expiry?: ExpiryReport;
  expirySource?: "latest_attempt" | "retry_challenge";
  terms?: TermsReport;
  retry?: { payer: string; nonce: string; network: string; asset: string };
}

const NONCE = /^0x[\da-fA-F]{64}$/;
const MAX_HISTORY_BYTES = 4 * 1024 * 1024;
const MAX_ATTEMPTS = 5000;

/**
 * Decide whether one paid call may be retried with a new nonce.
 *
 * The history must contain every recorded attempt for that same call.
 * This function is offline: it neither signs nor reserves a nonce.
 */
export function decideRetry(text: string, proposedNonce: unknown): RetryDecision {
  const report: RetryDecision = {
    ok: false,
    scope: "offline-retry-decision",
    decision: "deny",
    code: "invalid_history",
    detail: "",
    totalAttempts: 0,
    blockers: [],
    errors: [],
  };
  const deny = (code: RetryCode, detail: string): RetryDecision => {
    report.code = code;
    report.detail = detail;
    return report;
  };

  if (typeof text !== "string" || Buffer.byteLength(text, "utf8") > MAX_HISTORY_BYTES) {
    return deny("invalid_json", "history too large or not text");
  }
  let body: unknown;
  try {
    body = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  } catch {
    return deny("invalid_json", "history is not JSON");
  }
  if (!Array.isArray(body)) return deny("invalid_history", "history must be a JSON array of attempts");
  if (body.length > MAX_ATTEMPTS) return deny("invalid_history", "history has more than 5000 attempts");
  report.totalAttempts = body.length;

  const attempts: Array<{ index: number; record: AttemptRecord }> = [];
  body.forEach((raw, index) => {
    const parsed = parseAttemptRecord(JSON.stringify(raw));
    if (!parsed.ok || !parsed.attempt) {
      report.errors.push({ index, code: parsed.code, detail: parsed.detail ?? "invalid attempt" });
    } else {
      attempts.push({ index, record: parsed.attempt });
    }
  });

  const ref = (index: number, record: AttemptRecord): DecisionReference => ({
    index,
    ...(record.id !== undefined ? { id: record.id } : {}),
    outcome: record.outcome,
  });
  report.blockers = attempts
    .filter(({ record }) => record.outcome === "settled" || record.outcome === "unknown" || record.outcome === "submitted")
    .map(({ index, record }) => ref(index, record));

  if (report.errors.length > 0) {
    return deny("invalid_attempt", "one or more attempts are invalid; the history cannot be trusted");
  }
  if (attempts.some(({ record }) => record.outcome === "settled")) {
    return deny("already_settled", "a prior attempt settled; do not pay again");
  }
  if (attempts.some(({ record }) => record.outcome === "unknown")) {
    return deny("unknown_outcome", "a prior attempt has an unknown outcome; reconcile it before retrying");
  }
  if (attempts.some(({ record }) => record.outcome === "submitted")) {
    return deny("payment_submitted", "a prior attempt was submitted and may still settle");
  }

  const failed = attempts.filter(({ record }) => record.outcome === "failed");
  if (failed.length === 0) {
    return deny("no_recorded_failure", "no recorded failure permits a retry");
  }
  if (typeof proposedNonce !== "string" || !NONCE.test(proposedNonce)) {
    return deny("invalid_nonce", "retry nonce must be 0x followed by 64 hex characters");
  }
  const nonce = proposedNonce.toLowerCase();

  const reused = attempts.filter(({ record }) => record.nonce === nonce);
  if (reused.length > 0) {
    report.blockers = reused.map(({ index, record }) => ref(index, record));
    return deny("nonce_reuse", "retry nonce already appears in this history");
  }

  // The retry continues as the payer, network and asset of the latest failure.
  // The nonce itself must be absent from every attempt, even across payers.
  const latest = failed[failed.length - 1]!.record;
  report.ok = true;
  report.decision = "allow";
  report.code = "retry_allowed";
  report.detail = "a failure was recorded, no attempt blocks a retry, and the nonce is fresh";
  report.retry = {
    payer: latest.payer!,
    nonce,
    network: latest.challenge.network!,
    asset: latest.challenge.asset!.toLowerCase(),
  };
  return report;
}
