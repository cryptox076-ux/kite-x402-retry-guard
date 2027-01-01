import { parseAttemptRecord, type AttemptRecord } from "./attempt.ts";
import { decideRetry, type RetryCode, type RetryDecision } from "./decide.ts";
import { decideFreshRetry } from "./expiry.ts";

export interface TermsPolicy {
  /** Permit a lower price than the original challenge. Payee changes remain forbidden. */
  allowLowerAmount?: boolean;
}

export interface PaymentTerms {
  network: string;
  asset: string;
  amount: string;
  payTo: string;
}

export type TermChange =
  | "network_changed"
  | "asset_changed"
  | "amount_increased"
  | "amount_decreased"
  | "payee_changed";

export interface TermsDifference {
  /** Index in the history, or null for a separately supplied retry challenge. */
  index: number | null;
  source: "history" | "retry_challenge";
  terms: PaymentTerms;
  changes: TermChange[];
  amountDelta?: string;
  blocked: boolean;
}

export type TermsCode =
  | "terms_consistent"
  | "invalid_terms_history"
  | "invalid_terms_challenge"
  | "invalid_terms_policy"
  | "payee_changed"
  | "challenge_network_mismatch"
  | "amount_changed";

export interface TermsReport {
  ok: boolean;
  scope: "offline-payment-terms";
  code: TermsCode;
  detail: string;
  original?: PaymentTerms;
  differences: TermsDifference[];
}

function termsOf(record: AttemptRecord): PaymentTerms | undefined {
  const c = record.challenge;
  if (c.code !== "ok" || !c.network || !c.asset || !c.amount || !c.payTo) return undefined;
  return {
    network: c.network,
    asset: c.asset.toLowerCase(),
    amount: c.amount,
    payTo: c.payTo.toLowerCase(),
  };
}

/**
 * Compare every recorded attempt, and an optional new challenge, with the first
 * recorded challenge for this paid call. Comparing with the first one prevents
 * a sequence of changes from becoming the new baseline.
 */
export function comparePaymentTerms(
  text: string,
  retryChallenge?: string,
  policy: TermsPolicy = {},
): TermsReport {
  const report: TermsReport = {
    ok: false,
    scope: "offline-payment-terms",
    code: "invalid_terms_history",
    detail: "",
    differences: [],
  };
  const reject = (code: TermsCode, detail: string): TermsReport => {
    report.code = code;
    report.detail = detail;
    return report;
  };

  if (
    policy === null ||
    typeof policy !== "object" ||
    Array.isArray(policy) ||
    Object.keys(policy).some((key) => key !== "allowLowerAmount") ||
    (policy.allowLowerAmount !== undefined && typeof policy.allowLowerAmount !== "boolean")
  ) {
    return reject("invalid_terms_policy", "only a boolean allowLowerAmount policy is supported");
  }
  if (typeof text !== "string" || Buffer.byteLength(text, "utf8") > 4 * 1024 * 1024) {
    return reject("invalid_terms_history", "history too large or not text");
  }
  let body: unknown;
  try {
    body = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  } catch {
    return reject("invalid_terms_history", "history is not JSON");
  }
  if (!Array.isArray(body) || body.length === 0 || body.length > 5000) {
    return reject("invalid_terms_history", "history must contain between 1 and 5000 attempts");
  }

  const history: PaymentTerms[] = [];
  for (let i = 0; i < body.length; i++) {
    const parsed = parseAttemptRecord(JSON.stringify(body[i]));
    const terms = parsed.ok && parsed.attempt ? termsOf(parsed.attempt) : undefined;
    if (!terms) {
      return reject("invalid_terms_history", "attempt " + i + " does not contain valid Kite payment terms");
    }
    history.push(terms);
  }
  const original = history[0]!;
  report.original = original;

  const selected: Array<{ index: number | null; source: TermsDifference["source"]; terms: PaymentTerms }> =
    history.slice(1).map((terms, i) => ({ index: i + 1, source: "history", terms }));

  if (retryChallenge !== undefined) {
    const parsed = parseAttemptRecord(retryChallenge);
    const terms = parsed.ok && parsed.attempt ? termsOf(parsed.attempt) : undefined;
    if (!terms || parsed.attempt!.outcome !== "challenged") {
      return reject("invalid_terms_challenge", "a separate retry challenge must be a valid unsigned challenged record");
    }
    selected.push({ index: null, source: "retry_challenge", terms });
  }

  let payeeChanged = false;
  let networkChanged = false;
  let amountChanged = false;
  for (const item of selected) {
    const changes: TermChange[] = [];
    const next = item.terms;
    if (next.network !== original.network) changes.push("network_changed");
    if (next.asset !== original.asset) changes.push("asset_changed");
    if (next.payTo !== original.payTo) {
      changes.push("payee_changed");
      payeeChanged = true;
    }
    const sameUnit = next.network === original.network && next.asset === original.asset;
    if (!sameUnit) networkChanged = true;

    let difference: TermsDifference;
    let blocked = changes.length > 0;
    if (sameUnit) {
      const delta = BigInt(next.amount) - BigInt(original.amount);
      if (delta > 0n) {
        changes.push("amount_increased");
        amountChanged = true;
        blocked = true;
      } else if (delta < 0n) {
        changes.push("amount_decreased");
        if (policy.allowLowerAmount !== true) {
          amountChanged = true;
          blocked = true;
        }
      }
      difference = { ...item, changes, amountDelta: delta.toString(), blocked };
    } else {
      // Atomic amounts on different networks or assets are not comparable.
      difference = { ...item, changes, blocked };
    }
    if (changes.length > 0) report.differences.push(difference);
  }

  if (payeeChanged) return reject("payee_changed", "a challenge uses a different payee from the original challenge");
  if (networkChanged) {
    return reject("challenge_network_mismatch", "a challenge uses a different network or asset from the original challenge");
  }
  if (amountChanged) return reject("amount_changed", "a challenge uses an amount that differs from the original challenge");

  report.ok = true;
  report.code = "terms_consistent";
  report.detail = report.differences.length > 0
    ? "only permitted price decreases differ from the original challenge"
    : "all challenges preserve the original payment terms";
  return report;
}

export interface ConsistentRetryOptions extends TermsPolicy {
  asOf?: string;
  retryChallenge?: string;
}

/** Apply payment-term consistency without overriding an existing retry denial. */
export function decideConsistentRetry(
  text: string,
  proposedNonce: unknown,
  options: ConsistentRetryOptions = {},
): RetryDecision {
  const decision = options.asOf !== undefined
    ? decideFreshRetry(text, proposedNonce, options.asOf, options.retryChallenge)
    : decideRetry(text, proposedNonce);

  const policy: TermsPolicy = options.allowLowerAmount !== undefined
    ? { allowLowerAmount: options.allowLowerAmount }
    : {};
  const terms = comparePaymentTerms(text, options.retryChallenge, policy);
  decision.terms = terms;
  if (!decision.ok) return decision;

  let code: RetryCode | undefined;
  let detail = "";
  if (options.retryChallenge !== undefined && options.asOf === undefined) {
    code = "as_of_required";
    detail = "a separate retry challenge requires asOf";
  } else if (!terms.ok && terms.code !== "terms_consistent") {
    code = terms.code;
    detail = terms.detail;
  } else if (decision.retry && terms.original && (
    decision.retry.network !== terms.original.network ||
    decision.retry.asset.toLowerCase() !== terms.original.asset
  )) {
    code = "challenge_network_mismatch";
    detail = "the retry network or asset differs from the original challenge";
  }

  if (code !== undefined) {
    decision.ok = false;
    decision.decision = "deny";
    decision.code = code;
    decision.detail = detail;
    delete decision.retry;
    return decision;
  }
  decision.detail += "; " + terms.detail;
  return decision;
}
