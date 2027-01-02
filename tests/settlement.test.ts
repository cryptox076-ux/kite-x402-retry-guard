import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { encodePaymentRequired } from "../src/challenge.ts";
import { KITE_NETWORKS } from "../src/networks.ts";
import { decideRetryWithEvidence, matchSettlementEvidence } from "../src/settlement.ts";

const testnet = KITE_NETWORKS.find((n) => n.id === "testnet")!;
const mainnet = KITE_NETWORKS.find((n) => n.id === "mainnet")!;
const payer = "0x" + "34".repeat(20);
const payee = "0x" + "ab".repeat(20);
const other = "0x" + "cd".repeat(20);
const nonce = "0x" + "11".repeat(32);
const nonce2 = "0x" + "22".repeat(32);
const fresh = "0x" + "ee".repeat(32);
const tx = "0x" + "aa".repeat(32);
const tx2 = "0x" + "bb".repeat(32);
const j = (value: unknown) => JSON.stringify(value);

function attempt(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    challenge: encodePaymentRequired({
      x402Version: 2,
      accepts: [{
        scheme: "exact", network: testnet.network, asset: testnet.asset,
        amount: "1000", payTo: payee, maxTimeoutSeconds: 60,
      }],
    }),
    payer, nonce, outcome: "settled", transaction: tx,
    ...extra,
  };
}
function unsignedHash(outcome: string, extra: Record<string, unknown> = {}) {
  const a = attempt({ outcome, ...extra });
  delete a.transaction;
  return a;
}
function evidence(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    source: "live", transaction: tx, status: "success",
    network: testnet.network, asset: testnet.asset, amount: "1000", payTo: payee,
    ...extra,
  };
}
const match = (a: unknown[], e: unknown[]) => matchSettlementEvidence(j(a), j(e));

test("matches live evidence without claiming on-chain verification", () => {
  const r = match([attempt()], [evidence({ payer, nonce })]);
  assert.equal(r.ok, true);
  assert.equal(r.code, "live_evidence_matched");
  assert.equal(r.independentlyVerified, false);
  assert.equal(r.classification, "live");
  assert.equal(r.live.matchedSuccess, 1);
  assert.deepEqual(r.simulated.findings, []);
  assert.deepEqual(r.settledWithoutLiveEvidence, []);
});

test("normalizes hex case and equivalent network identifiers", () => {
  const r = match([attempt()], [evidence({
    transaction: "0x" + "AA".repeat(32), asset: testnet.asset.toLowerCase(),
    payTo: "0x" + "AB".repeat(20), network: "testnet",
  })]);
  assert.equal(r.ok, true);
});

const changes: Array<[Record<string, unknown>, string[]]> = [
  [{ network: mainnet.network }, ["network"]],
  [{ network: "eip155:1" }, ["network"]],
  [{ asset: mainnet.asset }, ["asset"]],
  [{ amount: "999" }, ["amount"]],
  [{ amount: "1001" }, ["amount"]],
  [{ payTo: other }, ["payTo"]],
  [{ payer: other }, ["payer"]],
  [{ nonce: nonce2 }, ["nonce"]],
  [{ amount: "2", payTo: other }, ["amount", "payTo"]],
  [{ status: "failed" }, ["outcome"]],
];
for (const [change, fields] of changes) {
  test("reports mismatched settlement evidence: " + j(change), () => {
    const r = match([attempt()], [evidence(change)]);
    assert.equal(r.ok, false);
    assert.equal(r.code, "evidence_conflict");
    assert.deepEqual(r.live.findings[0]!.mismatches, fields);
  });
}

test("keeps simulated and live evidence in separate groups", () => {
  const simulated = match([attempt()], [evidence({ source: "simulated" })]);
  assert.equal(simulated.ok, false);
  assert.equal(simulated.code, "simulated_evidence_matched");
  assert.equal(simulated.simulated.matchedSuccess, 1);
  assert.equal(simulated.live.matchedSuccess, 0);
  assert.deepEqual(simulated.settledWithoutLiveEvidence, [0]);

  const mixed = match([attempt()], [evidence(), evidence({ source: "simulated" })]);
  assert.equal(mixed.ok, true);
  assert.equal(mixed.classification, "mixed");
  assert.equal(mixed.simulated.findings[0]!.evidenceIndex, 1);

  const conflict = match([attempt()], [evidence(), evidence({ source: "simulated", amount: "1" })]);
  assert.equal(conflict.ok, false);
  assert.equal(conflict.live.conflicts, 0);
  assert.equal(conflict.simulated.conflicts, 1);
});

test("links attempts without a transaction hash through payer and nonce", () => {
  const a = unsignedHash("unknown");
  assert.equal(match([a], [evidence({ payer, nonce })]).ok, true);
  assert.equal(match([a], [evidence()]).live.findings[0]!.result, "unmatched");
  assert.deepEqual(
    match([a], [evidence({ attemptIndex: 0 })]).live.findings[0]!.mismatches,
    ["transaction"],
  );
});

test("rejects ambiguous, unrelated and incorrect explicit links", () => {
  const a = unsignedHash("unknown");
  assert.equal(match([a, a], [evidence({ payer, nonce })]).live.findings[0]!.result, "ambiguous");
  assert.equal(match([attempt()], [evidence({ transaction: tx2 })]).live.findings[0]!.result, "unmatched");
  assert.equal(match([attempt()], [evidence({ attemptIndex: 9 })]).live.findings[0]!.result, "unmatched");
  assert.deepEqual(
    match([attempt()], [evidence({ attemptIndex: 0, transaction: tx2 })]).live.findings[0]!.mismatches,
    ["transaction"],
  );
  const otherAttempt = unsignedHash("unknown", { nonce: nonce2 });
  assert.deepEqual(
    match([attempt(), otherAttempt], [evidence({ payer, nonce: nonce2, attemptIndex: 1 })])
      .live.findings[0]!.mismatches,
    ["transaction"],
  );
});

test("rejects duplicate evidence within the same source", () => {
  const r = match([attempt()], [evidence(), evidence()]);
  assert.equal(r.code, "evidence_conflict");
  assert.equal(r.live.findings[1]!.result, "duplicate");

  const a = unsignedHash("unknown");
  const sameAttempt = match(
    [a],
    [evidence({ payer, nonce }), evidence({ transaction: tx2, payer, nonce })],
  );
  assert.equal(sameAttempt.live.findings[1]!.result, "duplicate");

  const b = unsignedHash("unknown", { nonce: nonce2 });
  const sameTransaction = match(
    [a, b],
    [evidence({ payer, nonce }), evidence({ payer, nonce: nonce2 })],
  );
  assert.equal(sameTransaction.live.findings[1]!.result, "duplicate");
});

test("checks settlement time against the recorded challenge receipt", () => {
  const a = attempt({ receivedAt: "2027-01-02T00:00:00Z" });
  assert.equal(match([a], [evidence({ settledAt: "2027-01-02T08:00:00+08:00" })]).ok, true);
  assert.deepEqual(
    match([a], [evidence({ settledAt: "2027-01-01T23:59:59Z" })]).live.findings[0]!.mismatches,
    ["settledAt"],
  );
});

test("rejects malformed evidence and evidence without a source", () => {
  const unlabeled = evidence();
  delete unlabeled.source;
  const invalid: unknown[] = [
    null, [], "text", unlabeled, evidence({ extra: true }),
    evidence({ source: "other" }), evidence({ transaction: "0x" + "00".repeat(32) }),
    evidence({ transaction: 1 }), evidence({ status: "pending" }),
    evidence({ amount: 1000 }), evidence({ amount: "01000" }),
    evidence({ amount: (1n << 256n).toString() }),
    evidence({ payTo: "0x" + "00".repeat(20) }),
    evidence({ payer: null }), evidence({ nonce: "bad" }),
    evidence({ attemptIndex: -1 }), evidence({ settledAt: "2027-01-02" }),
  ];
  for (const item of invalid) {
    const r = match([attempt()], [item]);
    assert.equal(r.code, "invalid_settlement_evidence");
    assert.equal(r.ok, false);
  }
  assert.equal(matchSettlementEvidence(j([attempt()]), "{").code, "invalid_settlement_evidence");
  assert.equal(
    matchSettlementEvidence(j([attempt()]), "x".repeat(4 * 1024 * 1024 + 1)).code,
    "invalid_settlement_evidence",
  );
  assert.equal(match([], []).code, "invalid_settlement_history");
  assert.equal(match([{}], [evidence()]).code, "invalid_settlement_history");
});

test("reports missing and incomplete evidence", () => {
  assert.equal(match([attempt()], []).code, "evidence_missing");
  const second = attempt({ transaction: tx2, nonce: nonce2 });
  const r = match([attempt(), second], [evidence()]);
  assert.equal(r.code, "evidence_incomplete");
  assert.deepEqual(r.settledWithoutLiveEvidence, [1]);
});

test("live successful evidence denies an otherwise allowed retry", () => {
  const r = decideRetryWithEvidence(j([unsignedHash("failed")]), fresh, j([evidence({ payer, nonce })]));
  assert.equal(r.decision, "deny");
  assert.equal(r.code, "already_settled");
  assert.equal(r.retry, undefined);
  assert.equal(r.settlement.live.findings[0]!.outcomeConflict, true);
});

test("missing, invalid or mismatched evidence fails closed in retry decisions", () => {
  for (const e of [
    "[]", "not json",
    j([evidence({ payer, nonce, payTo: other })]),
    j([evidence({ transaction: tx2 })]),
  ]) {
    const r = decideRetryWithEvidence(j([unsignedHash("failed")]), fresh, e);
    assert.equal(r.decision, "deny");
    assert.equal(r.code, "settlement_evidence_conflict");
    assert.equal(r.retry, undefined);
  }
});

test("simulated evidence does not change the retry decision", () => {
  const r = decideRetryWithEvidence(
    j([unsignedHash("failed")]), fresh, j([evidence({ source: "simulated", payer, nonce })]),
  );
  assert.equal(r.decision, "allow");
  assert.equal(r.settlement.classification, "simulated");
  assert.match(r.detail, /simulated evidence/);
});

test("failed evidence never overrides an existing denial", () => {
  const e = j([evidence({ status: "failed", payer, nonce })]);
  assert.equal(decideRetryWithEvidence(j([unsignedHash("failed")]), fresh, e).decision, "allow");
  const unknown = decideRetryWithEvidence(j([unsignedHash("unknown")]), fresh, e);
  assert.equal(unknown.decision, "deny");
  assert.equal(unknown.code, "unknown_outcome");
  assert.equal(decideRetryWithEvidence(j([unsignedHash("failed")]), nonce, e).code, "nonce_reuse");
});

test("CLI supports standalone settlement checks and optional decision evidence", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "kite-settlement-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const hp = join(dir, "history.json");
  const ep = join(dir, "evidence.json");
  const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
  const run = (...args: string[]) =>
    spawnSync(process.execPath, ["--experimental-strip-types", cli, ...args], { encoding: "utf8" });

  writeFileSync(hp, j(attempt()));
  writeFileSync(ep, j([evidence()]));
  assert.equal(run("settlement", "--file", hp, "--evidence", ep).status, 0);
  writeFileSync(ep, j([evidence({ source: "simulated" })]));
  const simulated = run("settlement", "--file", hp, "--evidence", ep);
  assert.equal(simulated.status, 2);
  assert.equal(JSON.parse(simulated.stdout).code, "simulated_evidence_matched");

  writeFileSync(hp, j([unsignedHash("failed")]));
  assert.equal(run("decide", "--file", hp, "--nonce", fresh).status, 0);
  writeFileSync(ep, j([evidence({ payer, nonce })]));
  const denied = run("decide", "--file", hp, "--nonce", fresh, "--evidence", ep);
  assert.equal(denied.status, 2);
  assert.equal(JSON.parse(denied.stdout).code, "already_settled");

  assert.equal(run("settlement", "--file", hp).status, 1);
  assert.equal(run("settlement", "--file", hp, "--evidence", ep, "--evidence", ep).status, 1);
  assert.equal(run("settlement", "--file", hp, "--evidence", join(dir, "missing")).status, 1);
  assert.equal(run("decide", "--file", hp, "--nonce", fresh, "--evidence", join(dir, "missing")).status, 1);
});

test("bundled settlement example is simulated and matches its attempt", () => {
  const a = JSON.parse(readFileSync(new URL("../examples/attempt-settled.json", import.meta.url), "utf8"));
  const e = readFileSync(new URL("../examples/settlement-evidence.json", import.meta.url), "utf8");
  assert.equal(matchSettlementEvidence(j([a]), e).code, "simulated_evidence_matched");
});
