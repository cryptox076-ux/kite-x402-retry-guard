import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { encodePaymentRequired } from "../src/challenge.ts";
import { checkNonceLedger } from "../src/ledger.ts";
import { KITE_NETWORKS } from "../src/networks.ts";

const payer = "0xABCDEFabcdefABCDEFabcdefABCDEFabcdefABCD";
const otherPayer = "0x" + "22".repeat(20);
const nonce = "0x" + "AB".repeat(32);
const otherNonce = "0x" + "CD".repeat(32);

function header(which: "mainnet" | "testnet" = "testnet", override: Record<string, unknown> = {}) {
  const chain = KITE_NETWORKS.find((item) => item.id === which)!;
  return encodePaymentRequired({
    x402Version: 2,
    accepts: [{
      scheme: "exact",
      network: chain.network,
      asset: chain.asset,
      amount: "1000",
      payTo: "0x" + "33".repeat(20),
      maxTimeoutSeconds: 60,
      ...override,
    }],
  });
}
const challenge = header();

function attempt(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { challenge, payer, nonce, outcome: "submitted", ...extra };
}
const audit = (items: unknown[], candidate?: unknown) =>
  checkNonceLedger(JSON.stringify(items), candidate === undefined ? undefined : JSON.stringify(candidate));

test("accepts an empty ledger and unique payer nonces", () => {
  const empty = audit([]);
  assert.equal(empty.ok, true);
  assert.equal(empty.code, "ok");
  const result = audit([attempt(), attempt({ nonce: otherNonce })]);
  assert.equal(result.ok, true);
  assert.equal(result.scope, "offline-nonce-ledger");
  assert.equal(result.totalAttempts, 2);
  assert.equal(result.trackedAttempts, 2);
  assert.equal(result.uniqueNonces, 2);
  assert.deepEqual(result.reuses, []);
});

test("detects payer nonce reuse across hex case differences", () => {
  const result = audit([
    attempt({ id: "first", outcome: "settled" }),
    attempt({ nonce: otherNonce }),
    attempt({ id: "retry", payer: payer.toLowerCase(), nonce: nonce.toLowerCase(), outcome: "failed" }),
  ]);
  assert.equal(result.ok, false);
  assert.equal(result.code, "nonce_reuse");
  assert.equal(result.trackedAttempts, 3);
  assert.equal(result.uniqueNonces, 2);
  assert.deepEqual(result.reuses, [{
    network: "eip155:2368",
    asset: KITE_NETWORKS[1]!.asset.toLowerCase(),
    payer: payer.toLowerCase(),
    nonce: nonce.toLowerCase(),
    attempts: [
      { index: 0, id: "first", outcome: "settled" },
      { index: 2, id: "retry", outcome: "failed" },
    ],
  }]);
});

test("detects reuse regardless of recorded outcomes", () => {
  for (const outcome of ["challenged", "submitted", "settled", "failed", "unknown"]) {
    const result = audit([attempt({ outcome }), attempt()]);
    assert.equal(result.code, "nonce_reuse", outcome);
  }
});

test("allows different payers to use the same nonce", () => {
  assert.equal(audit([attempt(), attempt({ payer: otherPayer })]).ok, true);
});

test("separates nonces on different Kite networks", () => {
  const result = audit([attempt(), attempt({ challenge: header("mainnet") })]);
  assert.equal(result.ok, true);
  assert.equal(result.uniqueNonces, 2);
});

test("normalizes network aliases and asset case for recorded challenges", () => {
  const chain = KITE_NETWORKS[1]!;
  const alias = header("testnet", { network: "testnet", asset: chain.asset.toUpperCase().replace("0X", "0x") });
  const result = audit([attempt(), attempt({ challenge: alias })]);
  assert.equal(result.code, "nonce_reuse");
});

test("reports independent reuse groups in first-seen order", () => {
  const result = audit([
    attempt({ nonce: otherNonce }),
    attempt(),
    attempt(),
    attempt({ nonce: otherNonce }),
    attempt(),
  ]);
  assert.deepEqual(result.reuses.map((group) => group.attempts.map((item) => item.index)), [[0, 3], [1, 2, 4]]);
});

test("counts challenges without nonce information separately", () => {
  const result = audit([{ challenge, outcome: "challenged" }, attempt()]);
  assert.equal(result.ok, true);
  assert.equal(result.withoutNonce, 1);
  assert.equal(result.trackedAttempts, 1);
});

test("fails closed when a record has only a payer or only a nonce", () => {
  const result = audit([
    { challenge, outcome: "unknown", nonce },
    { challenge, outcome: "challenged", payer },
  ]);
  assert.equal(result.ok, false);
  assert.equal(result.code, "incomplete_records");
  assert.deepEqual(result.incomplete.map((item) => [item.index, item.missing]), [[0, "payer"], [1, "nonce"]]);
});

test("rejects invalid history entries without exposing their values", () => {
  const result = audit([attempt(), attempt({ nonce: "0xSECRET" }), null, [], attempt()]);
  assert.equal(result.ok, false);
  assert.equal(result.code, "invalid_attempt");
  assert.deepEqual(result.errors.map((error) => error.index), [1, 2, 3]);
  assert.equal(result.reuses.length, 1);
  assert.equal(JSON.stringify(result).includes("SECRET"), false);
});

test("rejects malformed and non-array ledgers and accepts a BOM", () => {
  assert.equal(checkNonceLedger("[").code, "invalid_json");
  for (const text of ["null", "{}", '"text"', "42"]) {
    assert.equal(checkNonceLedger(text).code, "invalid_ledger");
  }
  assert.equal(checkNonceLedger(String.fromCharCode(0xfeff) + "[]").ok, true);
});

test("enforces ledger size limits", () => {
  assert.equal(audit(Array.from({ length: 5001 }, () => ({ challenge, outcome: "challenged" }))).code, "invalid_ledger");
  assert.equal(checkNonceLedger(" ".repeat(4 * 1024 * 1024 + 1)).code, "invalid_json");
});

test("checks a candidate against history without adding it to history", () => {
  const reused = audit([attempt({ id: "original" })], attempt({ nonce: nonce.toLowerCase() }));
  assert.equal(reused.code, "nonce_reuse");
  assert.equal(reused.totalAttempts, 1);
  assert.deepEqual(reused.reuses, []);
  assert.equal(reused.candidate?.reused, true);
  assert.deepEqual(reused.candidate?.matches, [{ index: 0, id: "original", outcome: "submitted" }]);

  const fresh = audit([attempt()], attempt({ nonce: otherNonce }));
  assert.equal(fresh.ok, true);
  assert.equal(fresh.candidate?.reused, false);

  assert.equal(audit([attempt(), attempt()], attempt({ nonce: otherNonce })).code, "nonce_reuse");
  assert.equal(audit([], { challenge, outcome: "challenged" }).code, "incomplete_records");
  const invalid = checkNonceLedger("[]", "{");
  assert.equal(invalid.code, "invalid_attempt");
  assert.equal(invalid.errors[0]!.source, "candidate");
});

function run(args: string[]) {
  return spawnSync(process.execPath, ["--experimental-strip-types", "src/cli.ts", ...args], { encoding: "utf8" });
}

test("CLI ledger reports reuse, unique history and candidate conflicts", () => {
  const reuse = run(["ledger", "--file", "examples/ledger-reuse.json"]);
  assert.equal(reuse.status, 2, reuse.stderr);
  assert.equal(JSON.parse(reuse.stdout).code, "nonce_reuse");

  const dir = mkdtempSync(join(tmpdir(), "kite-ledger-"));
  try {
    const file = join(dir, "history.json");
    writeFileSync(file, JSON.stringify([attempt({ nonce: otherNonce })]));
    const clean = run(["ledger", "--file", file]);
    assert.equal(clean.status, 0, clean.stderr);
    assert.equal(JSON.parse(clean.stdout).code, "ok");

    const candidate = join(dir, "candidate.json");
    writeFileSync(candidate, JSON.stringify(attempt({ nonce: nonce.toLowerCase() })));
    assert.equal(run(["ledger", "--candidate", candidate, "--file", file]).status, 0);

    writeFileSync(file, JSON.stringify([attempt()]));
    const conflict = run(["ledger", "--file", file, "--candidate", candidate]);
    assert.equal(conflict.status, 2, conflict.stderr);
    assert.equal(JSON.parse(conflict.stdout).candidate.reused, true);

    assert.equal(run(["ledger", "--file", join(dir, "missing.json")]).status, 1);
    assert.equal(run(["ledger", "--file", file, "--candidate", join(dir, "missing.json")]).status, 1);
    for (const args of [
      ["ledger"],
      ["ledger", "--file"],
      ["ledger", "--file", file, "--file", file],
      ["ledger", "--file", file, "--unknown", "x"],
      ["ledger", "--candidate", candidate],
    ]) {
      assert.equal(run(args).status, 1, JSON.stringify(args));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
