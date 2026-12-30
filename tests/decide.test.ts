import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { encodePaymentRequired } from "../src/challenge.ts";
import { decideRetry } from "../src/decide.ts";
import { KITE_NETWORKS } from "../src/networks.ts";

const chain = KITE_NETWORKS.find((item) => item.id === "testnet")!;
const challenge = encodePaymentRequired({
  x402Version: 2,
  accepts: [{
    scheme: "exact",
    network: chain.network,
    asset: chain.asset,
    amount: "1000",
    payTo: "0x" + "33".repeat(20),
    maxTimeoutSeconds: 60,
  }],
});
const payer = "0x" + "AB".repeat(20);
const oldNonce = "0x" + "CD".repeat(32);
const freshNonce = "0x" + "EF".repeat(32);
const thirdNonce = "0x" + "12".repeat(32);

function attempt(outcome = "failed", extra: Record<string, unknown> = {}) {
  return { challenge, payer, nonce: oldNonce, outcome, ...extra };
}
const decide = (history: unknown[], nonce: unknown = freshNonce) =>
  decideRetry(JSON.stringify(history), nonce);

function denied(result: ReturnType<typeof decideRetry>, code: string) {
  assert.equal(result.ok, false);
  assert.equal(result.decision, "deny");
  assert.equal(result.code, code);
  assert.equal(result.retry, undefined);
}

test("allows a retry after a recorded failure with a fresh nonce", () => {
  const result = decide([attempt()]);
  assert.equal(result.ok, true);
  assert.equal(result.decision, "allow");
  assert.equal(result.code, "retry_allowed");
  assert.equal(result.scope, "offline-retry-decision");
  assert.equal(result.totalAttempts, 1);
  assert.deepEqual(result.blockers, []);
  assert.deepEqual(result.retry, {
    payer: payer.toLowerCase(),
    nonce: freshNonce.toLowerCase(),
    network: chain.network,
    asset: chain.asset.toLowerCase(),
  });
});

test("allows several failed attempts when the next nonce is new", () => {
  const result = decide([attempt(), attempt("failed", { nonce: thirdNonce })]);
  assert.equal(result.code, "retry_allowed");
  denied(decide([attempt(), attempt("failed", { nonce: thirdNonce })], thirdNonce), "nonce_reuse");
});

for (const [outcome, code] of [
  ["settled", "already_settled"],
  ["unknown", "unknown_outcome"],
  ["submitted", "payment_submitted"],
] as const) {
  test("denies a retry when an attempt is " + outcome + ", wherever it appears", () => {
    const blocker = attempt(outcome, { id: "blocker", nonce: thirdNonce });
    for (const [history, index] of [
      [[blocker, attempt()], 0],
      [[attempt(), blocker], 1],
      [[blocker], 0],
    ] as const) {
      const result = decide([...history]);
      denied(result, code);
      assert.deepEqual(result.blockers, [{ index, id: "blocker", outcome }]);
    }
  });
}

test("denies unknown outcomes even without payer or nonce", () => {
  denied(decide([attempt(), { challenge, outcome: "unknown" }]), "unknown_outcome");
});

test("reports settled first and keeps every blocking attempt", () => {
  const result = decide([
    attempt("unknown", { nonce: thirdNonce }),
    attempt("settled"),
    attempt("failed", { nonce: freshNonce }),
  ], "0x" + "56".repeat(32));
  denied(result, "already_settled");
  assert.deepEqual(result.blockers.map((item) => item.outcome), ["unknown", "settled"]);
});

test("requires a recorded failure", () => {
  denied(decide([]), "no_recorded_failure");
  denied(decide([{ challenge, outcome: "challenged" }]), "no_recorded_failure");
  denied(decide([attempt("challenged")]), "no_recorded_failure");
});

test("allows an unsigned challenge alongside a recorded failure", () => {
  assert.equal(decide([{ challenge, outcome: "challenged" }, attempt()]).code, "retry_allowed");
  denied(decide([attempt("challenged", { nonce: freshNonce }), attempt()]), "nonce_reuse");
});

test("rejects reuse of a recorded nonce regardless of hex case", () => {
  const result = decide([attempt()], oldNonce.toLowerCase());
  denied(result, "nonce_reuse");
  assert.deepEqual(result.blockers, [{ index: 0, outcome: "failed" }]);
  denied(decide([attempt("failed", { nonce: freshNonce.toLowerCase() })]), "nonce_reuse");
});

test("rejects a nonce recorded for another payer or network in the same history", () => {
  const mainnet = KITE_NETWORKS.find((item) => item.id === "mainnet")!;
  const otherChallenge = encodePaymentRequired({
    x402Version: 2,
    accepts: [{
      scheme: "exact",
      network: mainnet.network,
      asset: mainnet.asset,
      amount: "1000",
      payTo: "0x" + "33".repeat(20),
      maxTimeoutSeconds: 60,
    }],
  });
  denied(decide([
    attempt("failed", { nonce: freshNonce, payer: "0x" + "22".repeat(20) }),
    attempt(),
  ]), "nonce_reuse");
  denied(decide([attempt("failed", { nonce: freshNonce, challenge: otherChallenge }), attempt()]), "nonce_reuse");
});

test("rejects missing or malformed retry nonces without echoing them", () => {
  denied(decideRetry(JSON.stringify([attempt()]), undefined), "invalid_nonce");
  for (const nonce of ["", "0x1234", "CD".repeat(32), freshNonce + "\n", 1, null]) {
    denied(decide([attempt()], nonce), "invalid_nonce");
  }
  const result = decide([attempt()], "private-invalid-value");
  assert.equal(JSON.stringify(result).includes("private-invalid-value"), false);
});

test("fails closed on malformed history", () => {
  denied(decideRetry("{", freshNonce), "invalid_json");
  denied(decideRetry("{}", freshNonce), "invalid_history");
  denied(decideRetry("null", freshNonce), "invalid_history");
  for (const bad of [null, [], { challenge }, attempt("pending"), attempt("failed", { extra: true })]) {
    const result = decide([attempt(), bad]);
    denied(result, "invalid_attempt");
    assert.equal(result.errors[0]!.index, 1);
  }
  const settled = decide([attempt("settled"), null]);
  denied(settled, "invalid_attempt");
  assert.equal(settled.blockers.length, 1);
});

test("accepts a BOM and enforces history limits", () => {
  assert.equal(decideRetry("\uFEFF" + JSON.stringify([attempt()]), freshNonce).code, "retry_allowed");
  denied(decide(Array.from({ length: 5001 }, () => attempt())), "invalid_history");
  denied(decideRetry(" ".repeat(4 * 1024 * 1024 + 1), freshNonce), "invalid_json");
});

test("decide CLI prints decisions and uses the existing exit codes", () => {
  const dir = mkdtempSync(join(tmpdir(), "retry-decide-"));
  const cli = new URL("../src/cli.ts", import.meta.url).pathname;
  const run = (...args: string[]) =>
    spawnSync(process.execPath, ["--experimental-strip-types", cli, "decide", ...args], { encoding: "utf8" });
  try {
    const file = join(dir, "history.json");
    writeFileSync(file, JSON.stringify([attempt()]));
    const allowed = run("--file", file, "--nonce", freshNonce);
    assert.equal(allowed.status, 0);
    assert.equal(JSON.parse(allowed.stdout).decision, "allow");

    const reversed = run("--nonce", freshNonce, "--file", file);
    assert.equal(reversed.status, 0);

    const reused = run("--file", file, "--nonce", oldNonce);
    assert.equal(reused.status, 2);
    assert.equal(JSON.parse(reused.stdout).code, "nonce_reuse");

    writeFileSync(file, JSON.stringify([attempt(), attempt("settled", { nonce: thirdNonce })]));
    const settled = run("--file", file, "--nonce", freshNonce);
    assert.equal(settled.status, 2);
    assert.equal(JSON.parse(settled.stdout).code, "already_settled");

    for (const args of [
      ["--file", file],
      ["--nonce", freshNonce],
      ["--file", file, "--file", file],
      ["--file", file, "--nonce", freshNonce, "--extra", "x"],
      ["--file", file, "--nonce"],
      ["--file", file, "--nonce", freshNonce, "extra"],
    ]) {
      assert.equal(run(...args).status, 1);
    }
    assert.equal(run("--file", join(dir, "missing.json"), "--nonce", freshNonce).status, 1);

    truncateSync(file, 0);
    writeFileSync(file, " ".repeat(4 * 1024 * 1024 + 1));
    assert.equal(run("--file", file, "--nonce", freshNonce).status, 2);

    const example = new URL("../examples/decide-failed.json", import.meta.url).pathname;
    assert.ok(Array.isArray(JSON.parse(readFileSync(example, "utf8"))));
    assert.equal(run("--file", example, "--nonce", freshNonce).status, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
