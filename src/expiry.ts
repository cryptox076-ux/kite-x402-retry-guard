import { isRepresentable, parseTimestamp } from "./time.ts";
import { parseAttemptRecord } from "./attempt.ts";
import { decideRetry, type RetryCode, type RetryDecision } from "./decide.ts";

export type ExpiryCode =
  | "challenge_active"
  | "challenge_expired"
  | "challenge_not_yet_received"
  | "missing_received_at"
  | "invalid_as_of"
  | "invalid_expiry_challenge"
  | "invalid_expiry_range";

export interface ExpiryReport {
  ok: boolean;
  scope: "offline-challenge-expiry";
  code: ExpiryCode;
  detail: string;
  receivedAt?: string;
  asOf?: string;
  expiresAt?: string;
  maxTimeoutSeconds?: number;
  remainingMs?: number;
}

/**
 * A challenge is active during [receivedAt, receivedAt + maxTimeoutSeconds).
 * The caller supplies asOf; this function never reads the system clock.
 */
export function checkChallengeExpiry(text: string, asOf: unknown): ExpiryReport {
  const result = (
    code: ExpiryCode,
    detail: string,
    extra: Partial<ExpiryReport> = {},
  ): ExpiryReport => ({
    ok: code === "challenge_active",
    scope: "offline-challenge-expiry",
    code,
    detail,
    ...extra,
  });

  const now = parseTimestamp(asOf);
  if (now === undefined) {
    return result("invalid_as_of", "asOf must be an ISO 8601 timestamp with Z or an explicit UTC offset");
  }
  const parsed = parseAttemptRecord(text);
  if (!parsed.ok || !parsed.attempt) {
    return result("invalid_expiry_challenge", "cannot check expiry of an invalid attempt record");
  }
  const { challenge, receivedAt } = parsed.attempt;
  if (challenge.code !== "ok" || challenge.maxTimeoutSeconds === undefined) {
    return result("invalid_expiry_challenge", "the selected challenge is not a valid Kite payment option");
  }
  if (receivedAt === undefined) {
    return result("missing_received_at", "the attempt does not record when the challenge was received");
  }
  const start = parseTimestamp(receivedAt);
  if (start === undefined) {
    return result("invalid_expiry_challenge", "receivedAt is invalid");
  }
  const end = start + challenge.maxTimeoutSeconds * 1000;
  if (!isRepresentable(end)) {
    return result("invalid_expiry_range", "challenge expiry is outside the supported date range");
  }
  const details = {
    receivedAt: new Date(start).toISOString(),
    asOf: new Date(now).toISOString(),
    expiresAt: new Date(end).toISOString(),
    maxTimeoutSeconds: challenge.maxTimeoutSeconds,
    remainingMs: Math.max(0, Math.min(end - now, end - start)),
  };
  if (now < start) {
    return result("challenge_not_yet_received", "asOf is earlier than the recorded challenge receipt", {
      ...details,
      remainingMs: 0,
    });
  }
  if (now >= end) {
    return result("challenge_expired", "the challenge expired; obtain a new payment challenge", details);
  }
  return result("challenge_active", "the challenge is active at asOf", details);
}

/**
 * Combine the history and nonce decision with a freshness check.
 *
 * By default the last recorded attempt supplies the challenge. A separately
 * received unsigned challenge may be supplied without changing the history.
 */
export function decideFreshRetry(
  text: string,
  proposedNonce: unknown,
  asOf: unknown,
  retryChallenge?: string,
): RetryDecision {
  const decision = decideRetry(text, proposedNonce);
  if (!decision.ok || !decision.retry) return decision;

  const deny = (code: RetryCode, detail: string): RetryDecision => {
    decision.ok = false;
    decision.decision = "deny";
    decision.code = code;
    decision.detail = detail;
    delete decision.retry;
    return decision;
  };

  const history = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text) as unknown[];
  const selected = retryChallenge ?? JSON.stringify(history[history.length - 1]);
  const expiry = checkChallengeExpiry(selected, asOf);
  decision.expiry = expiry;
  decision.expirySource = retryChallenge === undefined ? "latest_attempt" : "retry_challenge";

  if (retryChallenge !== undefined) {
    const candidate = parseAttemptRecord(retryChallenge);
    if (candidate.ok && candidate.attempt && candidate.attempt.outcome !== "challenged") {
      return deny("invalid_expiry_challenge", "a separate retry challenge must be an unsigned challenged record");
    }
  }
  if (!expiry.ok) {
    return deny(expiry.code === "challenge_active" ? "invalid_expiry_challenge" : expiry.code, expiry.detail);
  }

  const chosen = parseAttemptRecord(selected).attempt!.challenge;
  if (
    chosen.network !== decision.retry.network ||
    chosen.asset!.toLowerCase() !== decision.retry.asset.toLowerCase()
  ) {
    return deny("challenge_network_mismatch", "the retry challenge uses a different network or asset from the latest failure");
  }

  decision.detail += "; the selected challenge is active at asOf";
  return decision;
}
