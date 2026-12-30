#!/usr/bin/env node
import { readFileSync, statSync } from "node:fs";
import { decideRetry } from "./decide.ts";
import { checkNonceLedger } from "./ledger.ts";
import { inspectPaymentRequired } from "./challenge.ts";
import { parseAttemptRecord } from "./attempt.ts";

const usage = `Usage:
  kite-x402-retry-guard inspect --header <base64>
  kite-x402-retry-guard inspect --file <path>
  kite-x402-retry-guard attempt --file <path>
  kite-x402-retry-guard ledger --file <path> [--candidate <path>]
  kite-x402-retry-guard decide --file <path> --nonce <nonce>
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

if (args[0] === "decide") {
  let historyPath: string | undefined;
  let proposedNonce: string | undefined;
  for (let i = 1; i < args.length; i += 2) {
    const flag = args[i];
    const value = args[i + 1];
    if (!value || value.startsWith("--")) fail(usage);
    if (flag === "--file" && historyPath === undefined) historyPath = value;
    else if (flag === "--nonce" && proposedNonce === undefined) proposedNonce = value;
    else fail(usage);
  }
  if (historyPath === undefined || proposedNonce === undefined) fail(usage);
  let history: string;
  try {
    if (statSync(historyPath).size > 4 * 1024 * 1024) fail("history file is too large.", 2);
    history = readFileSync(historyPath, "utf8");
  } catch {
    fail("Cannot read history file.");
  }
  const decision = decideRetry(history, proposedNonce);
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
