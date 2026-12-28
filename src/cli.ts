#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { inspectPaymentRequired } from "./challenge.ts";
import { parseAttemptRecord } from "./attempt.ts";

const usage = `Usage:
  kite-x402-retry-guard inspect --header <base64>
  kite-x402-retry-guard inspect --file <path>
  kite-x402-retry-guard attempt --file <path>
  kite-x402-retry-guard --help

Inspects an x402 v2 PAYMENT-REQUIRED header offline and reports whether any
accepts entry is a Kite mainnet or Kite testnet exact payment. No network
request, wallet, or payment is made.

attempt validates one recorded payment attempt (JSON) and prints its
normalized challenge summary, payer, nonce and outcome.`;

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
