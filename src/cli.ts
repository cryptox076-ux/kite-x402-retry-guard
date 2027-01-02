#!/usr/bin/env node
import { readFileSync, statSync } from "node:fs";
import type { RetryDecision } from "./decide.ts";
import { checkChallengeExpiry } from "./expiry.ts";
import { checkNonceLedger } from "./ledger.ts";
import { inspectPaymentRequired } from "./challenge.ts";
import { parseAttemptRecord } from "./attempt.ts";
import { comparePaymentTerms, decideConsistentRetry } from "./consistency.ts";
import { decideRetryWithEvidence, matchSettlementEvidence } from "./settlement.ts";

const usage = `Usage:
  kite-x402-retry-guard inspect --header <base64>
  kite-x402-retry-guard inspect --file <path>
  kite-x402-retry-guard attempt --file <path>
  kite-x402-retry-guard ledger --file <path> [--candidate <path>]
  kite-x402-retry-guard decide --file <path> --nonce <nonce> [--as-of <timestamp> [--retry-challenge <path>]] [--allow-lower-amount] [--evidence <path>]
  kite-x402-retry-guard compare --file <path> [--retry-challenge <path>] [--allow-lower-amount]
  kite-x402-retry-guard settlement --file <path> --evidence <path>
  kite-x402-retry-guard expiry --file <path> --as-of <timestamp>
  kite-x402-retry-guard --help

Inspects an x402 v2 PAYMENT-REQUIRED header offline and reports whether any
accepts entry is a Kite mainnet or Kite testnet exact payment. No network
request, wallet, or payment is made.

attempt validates one recorded payment attempt (JSON) and prints its
normalized challenge summary, payer, nonce and outcome.

ledger audits a JSON array of attempts for repeated payer nonces. With
--candidate it also checks one attempt against that history.`;

function fail(message: string, code = 1): never {
  console.error(message);
  process.exit(code);
}

const args = process.argv.slice(2);
if (args.length === 0 || args.includes("--help") || args.includes("-h")) {
  console.log(usage);
  process.exit(args.length === 0 ? 1 : 0);
}

if (args[0] === "attempt") {
  if (args.length !== 3 || args[1] !== "--file" || !args[2]) fail(usage);
  let text: string;
  try {
    text = readFileSync(args[2], "utf8");
  } catch {
    fail("Cannot read attempt file.");
  }
  const attempt = parseAttemptRecord(text);
  console.log(JSON.stringify(attempt, null, 2));
  process.exit(attempt.ok ? 0 : 2);
}

if (args[0] === "ledger") {
  let historyPath: string | undefined;
  let candidatePath: string | undefined;
  for (let i = 1; i < args.length; i += 2) {
    const flag = args[i];
    const value = args[i + 1];
    if (!value || value.startsWith("--")) fail(usage);
    if (flag === "--file" && historyPath === undefined) historyPath = value;
    else if (flag === "--candidate" && candidatePath === undefined) candidatePath = value;
    else fail(usage);
  }
  if (historyPath === undefined) fail(usage);
  const load = (path: string, limit: number, label: string): string => {
    try {
      if (statSync(path).size > limit) fail(label + " file is too large.", 2);
      return readFileSync(path, "utf8");
    } catch {
      return fail("Cannot read " + label + " file.");
    }
  };
  const history = load(historyPath, 4 * 1024 * 1024, "ledger");
  const candidate = candidatePath === undefined
    ? undefined
    : load(candidatePath, 128 * 1024, "candidate");
  const ledgerReport = checkNonceLedger(history, candidate);
  console.log(JSON.stringify(ledgerReport, null, 2));
  process.exit(ledgerReport.ok ? 0 : 2);
}

function loadExpiryFile(path: string): string {
  try {
    if (statSync(path).size > 128 * 1024) fail("challenge record file is too large.", 2);
    return readFileSync(path, "utf8");
  } catch {
    return fail("Cannot read challenge record file.");
  }
}

if (args[0] === "expiry") {
  let recordPath: string | undefined;
  let asOf: string | undefined;
  for (let i = 1; i < args.length; i += 2) {
    const flag = args[i];
    const value = args[i + 1];
    if (!value || value.startsWith("--")) fail(usage);
    if (flag === "--file" && recordPath === undefined) recordPath = value;
    else if (flag === "--as-of" && asOf === undefined) asOf = value;
    else fail(usage);
  }
  if (recordPath === undefined || asOf === undefined) fail(usage);
  const expiry = checkChallengeExpiry(loadExpiryFile(recordPath), asOf);
  console.log(JSON.stringify(expiry, null, 2));
  process.exit(expiry.ok ? 0 : 2);
}

if (args[0] === "compare") {
  let historyPath: string | undefined;
  let retryChallengePath: string | undefined;
  let allowLowerAmount = false;
  for (let i = 1; i < args.length; i++) {
    const flag = args[i];
    if (flag === "--allow-lower-amount" && !allowLowerAmount) {
      allowLowerAmount = true;
      continue;
    }
    const value = args[++i];
    if (!value || value.startsWith("--")) fail(usage);
    if (flag === "--file" && historyPath === undefined) historyPath = value;
    else if (flag === "--retry-challenge" && retryChallengePath === undefined) retryChallengePath = value;
    else fail(usage);
  }
  if (historyPath === undefined) fail(usage);
  let history: string;
  try {
    if (statSync(historyPath).size > 4 * 1024 * 1024) fail("history file is too large.", 2);
    history = readFileSync(historyPath, "utf8");
  } catch {
    fail("Cannot read history file.");
  }
  const candidate = retryChallengePath === undefined ? undefined : loadExpiryFile(retryChallengePath);
  const comparison = comparePaymentTerms(history, candidate, { allowLowerAmount });
  console.log(JSON.stringify(comparison, null, 2));
  process.exit(comparison.ok ? 0 : 2);
}

function loadEvidenceFile(path: string): string {
  try {
    if (statSync(path).size > 4 * 1024 * 1024) fail("evidence file is too large.", 2);
    return readFileSync(path, "utf8");
  } catch {
    return fail("Cannot read evidence file.");
  }
}

if (args[0] === "settlement") {
  let historyPath: string | undefined;
  let evidencePath: string | undefined;
  for (let i = 1; i < args.length; i += 2) {
    const flag = args[i];
    const value = args[i + 1];
    if (!value || value.startsWith("--")) fail(usage);
    if (flag === "--file" && historyPath === undefined) historyPath = value;
    else if (flag === "--evidence" && evidencePath === undefined) evidencePath = value;
    else fail(usage);
  }
  if (historyPath === undefined || evidencePath === undefined) fail(usage);
  let history: string;
  try {
    if (statSync(historyPath).size > 4 * 1024 * 1024) fail("history file is too large.", 2);
    history = readFileSync(historyPath, "utf8");
  } catch {
    fail("Cannot read history file.");
  }
  // Also accept a single attempt object, as used by the attempt command.
  try {
    const parsed: unknown = JSON.parse(history.charCodeAt(0) === 0xfeff ? history.slice(1) : history);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      // Preserve the original text when a top-level object is not a valid attempt.
      const check = parseAttemptRecord(history);
      if (check.ok) history = "[" + (history.charCodeAt(0) === 0xfeff ? history.slice(1) : history) + "]";
    }
  } catch {
    // The matcher reports invalid JSON.
  }
  const settlement = matchSettlementEvidence(history, loadEvidenceFile(evidencePath));
  console.log(JSON.stringify(settlement, null, 2));
  process.exit(settlement.ok ? 0 : 2);
}

if (args[0] === "decide") {
  let evidencePath: string | undefined;
  let historyPath: string | undefined;
  let proposedNonce: string | undefined;
  let asOf: string | undefined;
  let retryChallengePath: string | undefined;
  let allowLowerAmount = false;
  for (let i = 1; i < args.length; i++) {
    const flag = args[i];
    if (flag === "--allow-lower-amount" && !allowLowerAmount) {
      allowLowerAmount = true;
      continue;
    }
    const value = args[++i];
    if (!value || value.startsWith("--")) fail(usage);
    if (flag === "--file" && historyPath === undefined) historyPath = value;
    else if (flag === "--nonce" && proposedNonce === undefined) proposedNonce = value;
    else if (flag === "--as-of" && asOf === undefined) asOf = value;
    else if (flag === "--retry-challenge" && retryChallengePath === undefined) retryChallengePath = value;
    else if (flag === "--evidence" && evidencePath === undefined) evidencePath = value;
    else fail(usage);
  }
  if (historyPath === undefined || proposedNonce === undefined) fail(usage);
  if (retryChallengePath !== undefined && asOf === undefined) fail(usage);
  let history: string;
  try {
    if (statSync(historyPath).size > 4 * 1024 * 1024) fail("history file is too large.", 2);
    history = readFileSync(historyPath, "utf8");
  } catch {
    fail("Cannot read history file.");
  }
  let decision: RetryDecision;
  const retryChallenge = retryChallengePath === undefined ? undefined : loadExpiryFile(retryChallengePath);
  // The CLI enforces payment-term consistency on every retry decision.
  decision = decideConsistentRetry(history, proposedNonce, {
    allowLowerAmount,
    ...(asOf !== undefined ? { asOf } : {}),
    ...(retryChallenge !== undefined ? { retryChallenge } : {}),
  });
  if (asOf === undefined && decision.ok) {
    const records = JSON.parse(history.charCodeAt(0) === 0xfeff ? history.slice(1) : history) as Record<string, unknown>[];
    if (records.some((record) => Object.hasOwn(record, "receivedAt"))) {
      decision.ok = false;
      decision.decision = "deny";
      decision.code = "as_of_required";
      decision.detail = "this history records challenge receipt times; supply --as-of";
      delete decision.retry;
    }
  }
  if (evidencePath !== undefined) {
    const withEvidence = decideRetryWithEvidence(history, proposedNonce, loadEvidenceFile(evidencePath), decision);
    console.log(JSON.stringify(withEvidence, null, 2));
    process.exit(withEvidence.ok ? 0 : 2);
  }
  console.log(JSON.stringify(decision, null, 2));
  process.exit(decision.ok ? 0 : 2);
}

if (args[0] !== "inspect") fail(usage);

let header: string | undefined;
for (let i = 1; i < args.length; i++) {
  const arg = args[i];
  if (arg === "--header") {
    header = args[++i];
  } else if (arg === "--file") {
    const path = args[++i];
    if (!path) fail(usage);
    header = readFileSync(path, "utf8");
  } else if (arg === "--json") {
    // JSON is the only output format in this milestone.
  } else {
    fail(usage);
  }
}

if (header === undefined) fail(usage);
const report = inspectPaymentRequired(header);
console.log(JSON.stringify(report, null, 2));
process.exitCode = report.ok ? 0 : 2;
