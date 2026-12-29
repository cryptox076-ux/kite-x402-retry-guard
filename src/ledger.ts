import { parseAttemptRecord, type AttemptCode, type AttemptOutcome } from "./attempt.ts";
import { resolveKiteNetwork } from "./networks.ts";

export interface LedgerRecord {
  /** Zero-based position in the history array. */
  index: number;
  id?: string;
  outcome: AttemptOutcome;
}

export interface LedgerEntry {
  network: string;
  asset: string;
  payer: string;
  nonce: string;
}

export interface NonceReuse extends LedgerEntry {
  attempts: LedgerRecord[];
}

export interface LedgerError {
  index: number;
  source: "history" | "candidate";
  code: AttemptCode;
  detail: string;
}

export interface CandidateCheck {
  /** True only when the candidate has a complete payer/nonce pair and no overlap was found. */
  reused: boolean;
  matches: LedgerRecord[];
  entry?: LedgerEntry;
}

export interface LedgerReport {
  ok: boolean;
  scope: "offline-nonce-ledger";
  code:
    | "ok"
    | "nonce_reuse"
    | "incomplete_records"
    | "invalid_json"
    | "invalid_ledger"
    | "invalid_attempt";
  detail?: string;
  totalAttempts: number;
  trackedAttempts: number;
  uniqueNonces: number;
  /** Records with neither payer nor nonce. They are not part of the nonce ledger. */
  withoutNonce: number;
  /** Records that have only one of payer or nonce, so reuse cannot be ruled out. */
  incomplete: Array<LedgerRecord & { source: "history" | "candidate"; missing: "payer" | "nonce" }>;
  reuses: NonceReuse[];
  errors: LedgerError[];
  candidate?: CandidateCheck;
}

const MAX_LEDGER_BYTES = 4 * 1024 * 1024;
const MAX_ATTEMPTS = 5000;

type Parsed = NonNullable<ReturnType<typeof parseAttemptRecord>["attempt"]>;

function entryFor(attempt: Parsed): { key: string; entry: LedgerEntry } | undefined {
  if (!attempt.payer || !attempt.nonce) return undefined;
  const rawNetwork = attempt.challenge.network;
  const network = rawNetwork === undefined
    ? "unknown"
    : resolveKiteNetwork(rawNetwork)?.network ?? rawNetwork.toLowerCase();
  const entry: LedgerEntry = {
    network,
    asset: attempt.challenge.asset?.toLowerCase() ?? "unknown",
    payer: attempt.payer.toLowerCase(),
    nonce: attempt.nonce.toLowerCase(),
  };
  const key = JSON.stringify([entry.network, entry.asset, entry.payer, entry.nonce]);
  return { key, entry };
}

function empty(code: LedgerReport["code"], detail?: string): LedgerReport {
  return {
    ok: code === "ok",
    scope: "offline-nonce-ledger",
    code,
    ...(detail ? { detail } : {}),
    totalAttempts: 0,
    trackedAttempts: 0,
    uniqueNonces: 0,
    withoutNonce: 0,
    incomplete: [],
    reuses: [],
    errors: [],
  };
}

/**
 * Audit a JSON array of recorded payment attempts for nonce reuse.
 *
 * EIP-3009 nonces are per payer and per token contract on a network. The same
 * payer and nonce used twice in that scope is reported regardless of outcome:
 * a recorded failure does not prove that the signed authorization is unusable.
 * Different payers may independently choose the same nonce.
 *
 * An optional candidate record is checked against the history without being
 * added to the history counts.
 */
export function checkNonceLedger(text: string, candidateText?: string): LedgerReport {
  if (typeof text !== "string" || Buffer.byteLength(text, "utf8") > MAX_LEDGER_BYTES) {
    return empty("invalid_json", "ledger too large or not text");
  }
  let body: unknown;
  try {
    body = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  } catch {
    return empty("invalid_json", "ledger is not JSON");
  }
  if (!Array.isArray(body)) return empty("invalid_ledger", "ledger must be a JSON array of attempts");
  if (body.length > MAX_ATTEMPTS) return empty("invalid_ledger", "ledger has more than 5000 attempts");

  const report = empty("ok");
  report.totalAttempts = body.length;
  const groups = new Map<string, NonceReuse>();

  const noteIncomplete = (attempt: Parsed, ref: LedgerRecord, source: "history" | "candidate") => {
    if (attempt.payer && !attempt.nonce) report.incomplete.push({ ...ref, source, missing: "nonce" });
    if (!attempt.payer && attempt.nonce) report.incomplete.push({ ...ref, source, missing: "payer" });
  };
  const reference = (attempt: Parsed, index: number): LedgerRecord => ({
    index,
    ...(attempt.id !== undefined ? { id: attempt.id } : {}),
    outcome: attempt.outcome,
  });

  body.forEach((raw, index) => {
    const parsed = parseAttemptRecord(JSON.stringify(raw));
    if (!parsed.ok || !parsed.attempt) {
      report.errors.push({
        index,
        source: "history",
        code: parsed.code,
        detail: parsed.detail ?? "invalid attempt",
      });
      return;
    }
    const attempt = parsed.attempt;
    const ref = reference(attempt, index);
    noteIncomplete(attempt, ref, "history");
    const found = entryFor(attempt);
    if (!found) {
      if (!attempt.payer && !attempt.nonce) report.withoutNonce++;
      return;
    }
    report.trackedAttempts++;
    const existing = groups.get(found.key);
    if (existing) existing.attempts.push(ref);
    else groups.set(found.key, { ...found.entry, attempts: [ref] });
  });
  report.uniqueNonces = groups.size;
  report.reuses = [...groups.values()].filter((group) => group.attempts.length > 1);

  if (candidateText !== undefined) {
    const parsed = parseAttemptRecord(candidateText);
    if (!parsed.ok || !parsed.attempt) {
      report.errors.push({
        index: 0,
        source: "candidate",
        code: parsed.code,
        detail: parsed.detail ?? "invalid attempt",
      });
    } else {
      const attempt = parsed.attempt;
      noteIncomplete(attempt, reference(attempt, 0), "candidate");
      const found = entryFor(attempt);
      if (found) {
        const matches = groups.get(found.key)?.attempts.map((item) => ({ ...item })) ?? [];
        report.candidate = { reused: matches.length > 0, matches, entry: found.entry };
      } else {
        report.candidate = { reused: false, matches: [] };
        // A candidate without a payer/nonce pair cannot be checked.
        if (!attempt.payer && !attempt.nonce) {
          report.incomplete.push({ ...reference(attempt, 0), source: "candidate", missing: "nonce" });
        }
      }
    }
  }

  if (report.errors.length > 0) {
    report.code = "invalid_attempt";
    report.detail = "one or more attempts are invalid; the audit is incomplete";
  } else if (report.reuses.length > 0 || report.candidate?.reused) {
    report.code = "nonce_reuse";
  } else if (report.incomplete.length > 0) {
    report.code = "incomplete_records";
    report.detail = "some records lack a payer or nonce; reuse cannot be ruled out";
  }
  report.ok = report.code === "ok";
  return report;
}
