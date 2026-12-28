import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { encodePaymentRequired } from "../src/challenge.ts";
import { parseAttemptRecord } from "../src/attempt.ts";

const payer = "0xABCDEFabcdefABCDEFabcdefABCDEFabcdefABCD";
const nonce = "0x" + "AB".repeat(32);
const tx = "0x" + "CD".repeat(32);

const testnetAccept = {
  scheme: "exact",
  network: "eip155:2368",
  asset: "0x38129cf4CE5E183eFF248F42A7D345Bb1B47621A",
  amount: "1000000000000000",
  payTo: "0x1234567890123456789012345678901234567890",
  maxTimeoutSeconds: 60,
};
const foreignAccept = { ...testnetAccept, network: "eip155:8453" };
const challenge = encodePaymentRequired({ x402Version: 2, accepts: [testnetAccept] });
const mixed = encodePaymentRequired({ x402Version: 2, accepts: [foreignAccept, testnetAccept] });

function record(extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ challenge, payer, nonce, outcome: "settled", ...extra });
}

test("parses a settled attempt and normalizes hex case", () => {
  const result = parseAttemptRecord(record({ id: "call-0001", transaction: tx }));
  assert.equal(result.ok, true);
  assert.equal(result.scope, "offline-attempt-only");
  assert.deepEqual(result.attempt, {
    id: "call-0001",
    challenge: {
      code: "ok",
      kite: "testnet",
      network: "eip155:2368",
      asset: testnetAccept.asset,
      amount: "1000000000000000",
      payTo: testnetAccept.payTo,
      maxTimeoutSeconds: 60,
    },
    payer: payer.toLowerCase(),
    nonce: nonce.toLowerCase(),
    outcome: "settled",
    transaction: tx.toLowerCase(),
  });
});

test("accepts a challenged attempt without payer or nonce", () => {
  const result = parseAttemptRecord(JSON.stringify({ challenge, outcome: "challenged" }));
  assert.equal(result.ok, true);
  assert.equal(result.attempt?.payer, undefined);
  assert.equal(result.attempt?.nonce, undefined);
});

test("accepts an unknown outcome and keeps a recorded nonce", () => {
  const result = parseAttemptRecord(JSON.stringify({ challenge, nonce, outcome: "unknown" }));
  assert.equal(result.ok, true);
  assert.equal(result.attempt?.nonce, nonce.toLowerCase());
});

test("selects the accepts entry named by acceptIndex", () => {
  const result = parseAttemptRecord(
    JSON.stringify({ challenge: mixed, acceptIndex: 1, payer, nonce, outcome: "submitted" }),
  );
  assert.equal(result.ok, true);
  assert.equal(result.attempt?.challenge.kite, "testnet");
  const first = parseAttemptRecord(JSON.stringify({ challenge: mixed, outcome: "challenged" }));
  assert.equal(first.ok, true);
  assert.equal(first.attempt?.challenge.code, "network_mismatch");
});

test("rejects a signed attempt whose selected entry is not a Kite payment", () => {
  const result = parseAttemptRecord(
    JSON.stringify({ challenge: mixed, acceptIndex: 0, payer, nonce, outcome: "submitted" }),
  );
  assert.equal(result.ok, false);
  assert.equal(result.code, "invalid_challenge");
});

test("rejects signed, settled and failed attempts missing payer or nonce", () => {
  for (const outcome of ["submitted", "settled", "failed"]) {
    const noPayer = parseAttemptRecord(JSON.stringify({ challenge, nonce, outcome }));
    assert.equal(noPayer.code, "invalid_payer", outcome);
    const noNonce = parseAttemptRecord(JSON.stringify({ challenge, payer, outcome }));
    assert.equal(noNonce.code, "invalid_nonce", outcome);
  }
});

test("rejects malformed payer, nonce and outcome values", () => {
  assert.equal(parseAttemptRecord(record({ payer: "0x1234" })).code, "invalid_payer");
  assert.equal(parseAttemptRecord(record({ payer: "0x" + "0".repeat(40) })).code, "invalid_payer");
  assert.equal(parseAttemptRecord(record({ payer: 42 })).code, "invalid_payer");
  assert.equal(parseAttemptRecord(record({ nonce: "0x" + "ab".repeat(31) })).code, "invalid_nonce");
  assert.equal(parseAttemptRecord(record({ nonce: "AB".repeat(32) })).code, "invalid_nonce");
  assert.equal(parseAttemptRecord(record({ outcome: "paid" })).code, "invalid_outcome");
  assert.equal(parseAttemptRecord(record({ outcome: "SETTLED" })).code, "invalid_outcome");
  assert.equal(parseAttemptRecord(JSON.stringify({ challenge })).code, "invalid_outcome");
});

test("rejects malformed records, unknown fields and bad challenges", () => {
  assert.equal(parseAttemptRecord("{not json").code, "invalid_json");
  assert.equal(parseAttemptRecord("[]").code, "invalid_record");
  assert.equal(parseAttemptRecord(record({ retryOf: "call-0000" })).code, "invalid_record");
  assert.equal(parseAttemptRecord(record({ id: "bad id" })).code, "invalid_record");
  assert.equal(parseAttemptRecord(JSON.stringify({ outcome: "challenged" })).code, "invalid_challenge");
  assert.equal(
    parseAttemptRecord(JSON.stringify({ challenge: "!!!", outcome: "challenged" })).code,
    "invalid_challenge",
  );
  assert.equal(parseAttemptRecord(record({ acceptIndex: 5 })).code, "invalid_challenge");
  assert.equal(parseAttemptRecord(record({ acceptIndex: -1 })).code, "invalid_challenge");
  assert.equal(parseAttemptRecord(record({ acceptIndex: "0" })).code, "invalid_challenge");
});

test("allows a transaction hash only on settled attempts", () => {
  assert.equal(parseAttemptRecord(record({ outcome: "failed", transaction: tx })).code, "invalid_transaction");
  assert.equal(parseAttemptRecord(record({ transaction: "0x1234" })).code, "invalid_transaction");
});

test("does not echo rejected values in the failure detail", () => {
  const result = parseAttemptRecord(record({ nonce: "0xSECRET" }));
  assert.equal(result.ok, false);
  assert.equal(JSON.stringify(result).includes("SECRET"), false);
});

test("accepts a BOM-prefixed record", () => {
  assert.equal(parseAttemptRecord("\uFEFF" + record()).ok, true);
});

function run(args: string[]) {
  return spawnSync(process.execPath, ["--experimental-strip-types", "src/cli.ts", ...args], {
    encoding: "utf8",
  });
}

test("CLI attempt validates the example settled record", () => {
  const result = run(["attempt", "--file", "examples/attempt-settled.json"]);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.ok, true);
  assert.equal(report.attempt.outcome, "settled");
  assert.equal(report.attempt.payer, "0xabcdefabcdefabcdefabcdefabcdefabcdefabcd");
});

test("CLI attempt exits 2 for a malformed record and 1 for a missing file", () => {
  const dir = mkdtempSync(join(tmpdir(), "kite-attempt-"));
  const file = join(dir, "bad.json");
  writeFileSync(file, record({ outcome: "paid" }));
  const bad = run(["attempt", "--file", file]);
  assert.equal(bad.status, 2, bad.stderr);
  assert.equal(JSON.parse(bad.stdout).code, "invalid_outcome");
  const missing = run(["attempt", "--file", join(dir, "missing.json")]);
  assert.equal(missing.status, 1);
  assert.match(readFileSync("examples/attempt-settled.json", "utf8"), /settled/);
});
