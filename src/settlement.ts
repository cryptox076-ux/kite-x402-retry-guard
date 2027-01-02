import { parseAttemptRecord, type AttemptRecord } from "./attempt.ts";
import { decideConsistentRetry, type ConsistentRetryOptions } from "./consistency.ts";
import type { RetryDecision } from "./decide.ts";
import { resolveKiteNetwork } from "./networks.ts";
import { parseTimestamp } from "./time.ts";

export type EvidenceSource = "live" | "simulated";

export interface SettlementEvidence {
  source: EvidenceSource;
  transaction: string;
  status: "success" | "failed";
  network: string;
  asset: string;
  amount: string;
  payTo: string;
  payer?: string;
  nonce?: string;
  attemptIndex?: number;
  settledAt?: string;
}

export type SettlementMismatch =
  | "transaction"
  | "network"
  | "asset"
  | "amount"
  | "payTo"
  | "payer"
  | "nonce"
  | "settledAt"
  | "outcome";

export interface SettlementFinding {
  evidenceIndex: number;
  source: EvidenceSource;
  transaction: string;
  status: "success" | "failed";
  result: "matched" | "mismatch" | "unmatched" | "ambiguous" | "duplicate";
  attemptIndex?: number;
  mismatches: SettlementMismatch[];
  /** True when the local attempt outcome disagrees with this evidence. */
  outcomeConflict: boolean;
}

export interface EvidenceGroup {
  source: EvidenceSource;
  findings: SettlementFinding[];
  matchedSuccess: number;
  matchedFailed: number;
  conflicts: number;
}

export type SettlementCode =
  | "live_evidence_matched"
  | "simulated_evidence_matched"
  | "evidence_missing"
  | "evidence_incomplete"
  | "evidence_conflict"
  | "invalid_settlement_history"
  | "invalid_settlement_evidence";

export interface SettlementReport {
  ok: boolean;
  scope: "offline-settlement-evidence";
  /** The caller labels the source. This tool never queries or proves a chain state. */
  independentlyVerified: false;
  code: SettlementCode;
  detail: string;
  classification: "none" | "live" | "simulated" | "mixed";
  live: EvidenceGroup;
  simulated: EvidenceGroup;
  settledWithoutLiveEvidence: number[];
}

const ADDRESS = /^0x[\da-fA-F]{40}$/;
const HASH = /^0x[\da-fA-F]{64}$/;
const AMOUNT = /^[1-9]\d{0,77}$/;
const MAX_BYTES = 4 * 1024 * 1024;
const MAX_ITEMS = 5000;
const REQUIRED = ["source", "transaction", "status", "network", "asset", "amount", "payTo"];
const FIELDS = new Set([...REQUIRED, "payer", "nonce", "attemptIndex", "settledAt"]);

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function isHash(value: unknown): value is string {
  return typeof value === "string" && HASH.test(value) && !/^0x0{64}$/.test(value);
}
function isAddress(value: unknown): value is string {
  return typeof value === "string" && ADDRESS.test(value) && !/^0x0{40}$/.test(value);
}
function parseArray(text: string): unknown[] | undefined {
  if (typeof text !== "string" || Buffer.byteLength(text, "utf8") > MAX_BYTES) return undefined;
  try {
    const body: unknown = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
    return Array.isArray(body) && body.length <= MAX_ITEMS ? body : undefined;
  } catch {
    return undefined;
  }
}

function parseEvidence(raw: unknown): SettlementEvidence | string {
  if (!isObject(raw)) return "evidence must be an object";
  if (Object.keys(raw).some((key) => !FIELDS.has(key))) return "unknown field";
  for (const key of REQUIRED) {
    if (!(key in raw)) return "missing " + key;
  }
  if (raw.source !== "live" && raw.source !== "simulated") return "source must be live or simulated";
  if (!isHash(raw.transaction)) return "invalid transaction";
  if (raw.status !== "success" && raw.status !== "failed") return "status must be success or failed";
  if (typeof raw.network !== "string" || !/^[A-Za-z0-9:_-]{1,64}$/.test(raw.network)) return "invalid network";
  if (!isAddress(raw.asset)) return "invalid asset";
  if (typeof raw.amount !== "string" || !AMOUNT.test(raw.amount) || BigInt(raw.amount) >= 1n << 256n) {
    return "invalid amount";
  }
  if (!isAddress(raw.payTo)) return "invalid payTo";
  if ("payer" in raw && !isAddress(raw.payer)) return "invalid payer";
  if ("nonce" in raw && (typeof raw.nonce !== "string" || !HASH.test(raw.nonce))) return "invalid nonce";
  if ("attemptIndex" in raw && (!Number.isSafeInteger(raw.attemptIndex) || (raw.attemptIndex as number) < 0)) {
    return "invalid attemptIndex";
  }
  const evidence: SettlementEvidence = {
    source: raw.source,
    transaction: raw.transaction.toLowerCase(),
    status: raw.status,
    network: resolveKiteNetwork(raw.network)?.network ?? raw.network,
    asset: raw.asset.toLowerCase(),
    amount: raw.amount,
    payTo: raw.payTo.toLowerCase(),
  };
  if (typeof raw.payer === "string") evidence.payer = raw.payer.toLowerCase();
  if (typeof raw.nonce === "string") evidence.nonce = raw.nonce.toLowerCase();
  if (typeof raw.attemptIndex === "number") evidence.attemptIndex = raw.attemptIndex;
  if ("settledAt" in raw) {
    const time = parseTimestamp(raw.settledAt);
    if (time === undefined) return "invalid settledAt";
    evidence.settledAt = new Date(time).toISOString();
  }
  return evidence;
}

function group(source: EvidenceSource): EvidenceGroup {
  return { source, findings: [], matchedSuccess: 0, matchedFailed: 0, conflicts: 0 };
}

function nonceMatches(attempt: AttemptRecord, evidence: SettlementEvidence): boolean {
  return evidence.payer !== undefined &&
    evidence.nonce !== undefined &&
    attempt.payer === evidence.payer &&
    attempt.nonce === evidence.nonce;
}

/**
 * Compare caller-supplied settlement evidence with the history of one paid call.
 * The source label is supplied by the caller; no RPC request is made.
 */
export function matchSettlementEvidence(historyText: string, evidenceText: string): SettlementReport {
  const report: SettlementReport = {
    ok: false,
    scope: "offline-settlement-evidence",
    independentlyVerified: false,
    code: "invalid_settlement_history",
    detail: "",
    classification: "none",
    live: group("live"),
    simulated: group("simulated"),
    settledWithoutLiveEvidence: [],
  };
  const finish = (code: SettlementCode, detail: string): SettlementReport => {
    report.code = code;
    report.detail = detail;
    report.ok = code === "live_evidence_matched";
    return report;
  };

  const rawHistory = parseArray(historyText);
  if (!rawHistory || rawHistory.length === 0) {
    return finish("invalid_settlement_history", "history must contain between 1 and 5000 attempts");
  }
  const history: AttemptRecord[] = [];
  for (let i = 0; i < rawHistory.length; i++) {
    const parsed = parseAttemptRecord(JSON.stringify(rawHistory[i]));
    if (!parsed.ok || !parsed.attempt) {
      return finish("invalid_settlement_history", "attempt " + i + " is invalid");
    }
    history.push(parsed.attempt);
  }

  const rawEvidence = parseArray(evidenceText);
  if (!rawEvidence) {
    return finish("invalid_settlement_evidence", "evidence must be a JSON array of at most 5000 entries");
  }
  const evidenceList: SettlementEvidence[] = [];
  for (let i = 0; i < rawEvidence.length; i++) {
    const parsed = parseEvidence(rawEvidence[i]);
    if (typeof parsed === "string") {
      return finish("invalid_settlement_evidence", "evidence " + i + ": " + parsed);
    }
    evidenceList.push(parsed);
  }

  const byTransaction = new Map<string, number[]>();
  const byNonce = new Map<string, number[]>();
  const add = (map: Map<string, number[]>, key: string, index: number): void => {
    const list = map.get(key);
    if (list) list.push(index);
    else map.set(key, [index]);
  };
  history.forEach((attempt, index) => {
    if (attempt.transaction) byTransaction.set(attempt.transaction, [...(byTransaction.get(attempt.transaction) ?? []), index]);
    if (attempt.payer && attempt.nonce) add(byNonce, attempt.payer + ":" + attempt.nonce, index);
  });

  const usedTransactions = { live: new Set<string>(), simulated: new Set<string>() };
  const usedAttempts = { live: new Set<number>(), simulated: new Set<number>() };

  evidenceList.forEach((evidence, evidenceIndex) => {
    const target = report[evidence.source];
    const finding: SettlementFinding = {
      evidenceIndex,
      source: evidence.source,
      transaction: evidence.transaction,
      status: evidence.status,
      result: "unmatched",
      mismatches: [],
      outcomeConflict: false,
    };
    let candidates: number[];
    if (evidence.attemptIndex !== undefined) {
      candidates = evidence.attemptIndex < history.length ? [evidence.attemptIndex] : [];
    } else {
      const selected = new Set<number>(byTransaction.get(evidence.transaction) ?? []);
      if (evidence.payer !== undefined && evidence.nonce !== undefined) {
        for (const index of byNonce.get(evidence.payer + ":" + evidence.nonce) ?? []) {
          if (history[index]!.transaction === undefined) selected.add(index);
        }
      }
      candidates = [...selected];
    }

    if (candidates.length > 1) {
      finding.result = "ambiguous";
    } else if (candidates.length === 1) {
      const index = candidates[0]!;
      const attempt = history[index]!;
      const c = attempt.challenge;
      finding.attemptIndex = index;

      if (attempt.transaction !== undefined) {
        if (attempt.transaction !== evidence.transaction) finding.mismatches.push("transaction");
      } else if (!nonceMatches(attempt, evidence)) {
        finding.mismatches.push("transaction");
      }
      const transactionOwners = byTransaction.get(evidence.transaction) ?? [];
      if (transactionOwners.some((owner) => owner !== index) && !finding.mismatches.includes("transaction")) {
        finding.mismatches.push("transaction");
      }

      if (c.code !== "ok" || c.network !== evidence.network) finding.mismatches.push("network");
      if (c.asset?.toLowerCase() !== evidence.asset) finding.mismatches.push("asset");
      if (c.amount !== evidence.amount) finding.mismatches.push("amount");
      if (c.payTo?.toLowerCase() !== evidence.payTo) finding.mismatches.push("payTo");
      if (evidence.payer !== undefined && attempt.payer !== evidence.payer) finding.mismatches.push("payer");
      if (evidence.nonce !== undefined && attempt.nonce !== evidence.nonce) finding.mismatches.push("nonce");
      if (
        evidence.settledAt !== undefined &&
        attempt.receivedAt !== undefined &&
        Date.parse(evidence.settledAt) < Date.parse(attempt.receivedAt)
      ) {
        finding.mismatches.push("settledAt");
      }
      finding.outcomeConflict =
        attempt.outcome === "challenged" ||
        (attempt.outcome === "settled" && evidence.status === "failed") ||
        (attempt.outcome === "failed" && evidence.status === "success");
      if (finding.outcomeConflict) finding.mismatches.push("outcome");

      const duplicate =
        usedTransactions[evidence.source].has(evidence.transaction) ||
        usedAttempts[evidence.source].has(index);
      usedTransactions[evidence.source].add(evidence.transaction);
      usedAttempts[evidence.source].add(index);

      finding.result = duplicate ? "duplicate" : finding.mismatches.length > 0 ? "mismatch" : "matched";
    }
    target.findings.push(finding);
    if (finding.result === "matched") {
      if (finding.status === "success") target.matchedSuccess++;
      else target.matchedFailed++;
    } else {
      target.conflicts++;
    }
  });

  // Surface settled attempts for which the caller supplied no matching live evidence.
  const liveCovered = new Set(
    report.live.findings
      .filter((f) => f.result === "matched" && f.status === "success")
      .map((f) => f.attemptIndex!),
  );
  history.forEach((attempt, index) => {
    if (attempt.outcome === "settled" && !liveCovered.has(index)) {
      report.settledWithoutLiveEvidence.push(index);
    }
  });

  const hasLive = report.live.findings.length > 0;
  const hasSimulated = report.simulated.findings.length > 0;
  report.classification = hasLive && hasSimulated ? "mixed" : hasLive ? "live" : hasSimulated ? "simulated" : "none";

  if (evidenceList.length === 0) return finish("evidence_missing", "no settlement evidence was supplied");
  if (report.live.conflicts > 0 || report.simulated.conflicts > 0) {
    return finish("evidence_conflict", "one or more evidence entries do not match the recorded attempts");
  }
  if (!hasLive) {
    return finish("simulated_evidence_matched", "simulated evidence matches; it does not establish a live settlement");
  }
  if (report.settledWithoutLiveEvidence.length > 0) {
    return finish("evidence_incomplete", "one or more settled attempts have no matching live evidence");
  }
  return finish("live_evidence_matched", "caller-supplied live evidence matches the recorded attempts; no RPC verification was performed");
}

export interface EvidenceRetryDecision extends Omit<RetryDecision, "code"> {
  code: RetryDecision["code"] | "settlement_evidence_conflict";
  settlement: SettlementReport;
}

/** Count a successful payment even when the local attempt was recorded as failed. */
function liveSuccess(f: SettlementFinding): boolean {
  if (f.status !== "success") return false;
  if (f.result === "matched") return true;
  return f.result === "mismatch" && f.mismatches.length === 1 && f.mismatches[0] === "outcome";
}

export function decideRetryWithEvidence(
  historyText: string,
  proposedNonce: unknown,
  evidenceText: string,
  baseDecision?: RetryDecision,
  options: ConsistentRetryOptions = {},
): EvidenceRetryDecision {
  const decision: EvidenceRetryDecision = {
    ...(baseDecision ?? decideConsistentRetry(historyText, proposedNonce, options)),
    settlement: matchSettlementEvidence(historyText, evidenceText),
  };
  const settlement = decision.settlement;
  let code: EvidenceRetryDecision["code"] | undefined;
  let detail = "";

  if (
    settlement.code === "invalid_settlement_history" ||
    settlement.code === "invalid_settlement_evidence" ||
    settlement.code === "evidence_missing" ||
    settlement.live.findings.some((f) => f.result !== "matched" && !liveSuccess(f))
  ) {
    code = "settlement_evidence_conflict";
    detail = "supplied settlement evidence is invalid, missing or conflicts with the recorded attempt";
  } else if (settlement.live.findings.some(liveSuccess)) {
    code = "already_settled";
    detail = "caller-supplied live evidence indicates a successful payment; do not pay again";
  } else if (settlement.live.findings.length > 0 && settlement.settledWithoutLiveEvidence.length > 0) {
    code = "settlement_evidence_conflict";
    detail = "live settlement evidence is incomplete";
  }

  if (code !== undefined && decision.decision === "allow") {
    decision.ok = false;
    decision.decision = "deny";
    decision.code = code;
    decision.detail = detail;
    delete decision.retry;
  } else if (code !== undefined) {
    decision.detail += "; " + detail;
  } else if (settlement.classification === "simulated") {
    decision.detail += "; simulated evidence does not change the live retry decision";
  } else {
    decision.detail += "; supplied live evidence did not establish a successful settlement";
  }
  return decision;
}
