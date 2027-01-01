import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { encodePaymentRequired } from "../src/challenge.ts";
import { comparePaymentTerms, decideConsistentRetry } from "../src/consistency.ts";
import { KITE_NETWORKS } from "../src/networks.ts";

const testnet = KITE_NETWORKS.find((n) => n.id === "testnet")!;
const mainnet = KITE_NETWORKS.find((n) => n.id === "mainnet")!;
const payee = "0x" + "ab".repeat(20);
const otherPayee = "0x" + "cd".repeat(20);
const oldNonce = "0x" + "11".repeat(32);
const freshNonce = "0x" + "22".repeat(32);
const asOf = "2027-01-01T00:00:30Z";

function option(extra: Record<string, unknown> = {}) {
  return {
    scheme: "exact",
    network: testnet.network,
    asset: testnet.asset,
    amount: "1000",
    payTo: payee,
    maxTimeoutSeconds: 60,
    ...extra,
  };
}

function challenge(extra: Record<string, unknown> = {}) {
  return encodePaymentRequired({ x402Version: 2, accepts: [option(extra)] });
}

function failed(extra: Record<string, unknown> = {}, terms: Record<string, unknown> = {}) {
  return {
    challenge: challenge(terms),
    payer: "0x" + "34".repeat(20),
    nonce: oldNonce,
    outcome: "failed",
    receivedAt: "2027-01-01T00:00:00Z",
    ...extra,
  };
}

function renewed(terms: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) {
  return {
    challenge: challenge(terms),
    outcome: "challenged",
    receivedAt: "2027-01-01T00:00:20Z",
    ...extra,
  };
}

const j = (value: unknown) => JSON.stringify(value);

test("allows a retry with identical payment terms", () => {
  const result = decideConsistentRetry(j([failed()]), freshNonce, { asOf, retryChallenge: j(renewed()) });
  assert.equal(result.decision, "allow");
  assert.equal(result.terms?.code, "terms_consistent");
  assert.deepEqual(result.terms?.differences, []);
  assert.equal(result.retry?.nonce, freshNonce);
  assert.equal(result.terms?.original?.payTo, payee);
});

test("ignores hexadecimal case and equivalent network identifiers", () => {
  const upper = "0x" + "AB".repeat(20);
  const report = comparePaymentTerms(j([failed()]), j(renewed({ payTo: upper, network: "testnet" })));
  assert.equal(report.ok, true);
});

test("denies a changed payee and removes retry instructions", () => {
  const result = decideConsistentRetry(j([failed()]), freshNonce, {
    asOf,
    retryChallenge: j(renewed({ payTo: otherPayee })),
    allowLowerAmount: true,
  });
  assert.equal(result.code, "payee_changed");
  assert.equal(result.decision, "deny");
  assert.equal(result.retry, undefined);
  assert.deepEqual(result.terms?.differences[0]?.changes, ["payee_changed"]);
  assert.equal(result.terms?.differences[0]?.source, "retry_challenge");
  assert.equal(result.terms?.differences[0]?.index, null);
});

for (const [amount, code, delta] of [
  ["1001", "amount_changed", "1"],
  ["999", "terms_consistent", "-1"],
  ["1000", "terms_consistent", "0"],
] as const) {
  test("lower-price policy at amount " + amount, () => {
    const strict = comparePaymentTerms(j([failed()]), j(renewed({ amount })));
    assert.equal(strict.ok, amount === "1000");
    const flexible = decideConsistentRetry(j([failed()]), freshNonce, {
      asOf,
      retryChallenge: j(renewed({ amount })),
      allowLowerAmount: true,
    });
    assert.equal(flexible.terms?.code, code);
    assert.equal(flexible.ok, code === "terms_consistent");
    if (amount !== "1000") assert.equal(flexible.terms?.differences[0]?.amountDelta, delta);
  });
}

test("detects a price increase in the strict retry decision", () => {
  const result = decideConsistentRetry(j([failed()]), freshNonce, {
    asOf,
    retryChallenge: j(renewed({ amount: "2000" })),
  });
  assert.equal(result.code, "amount_changed");
  assert.equal(result.retry, undefined);
});

test("compares atomic amounts beyond Number precision exactly", () => {
  const original = "9007199254740993";
  const next = "9007199254740994";
  const report = comparePaymentTerms(j([failed({}, { amount: original })]), j(renewed({ amount: next })));
  assert.equal(report.code, "amount_changed");
  assert.equal(report.differences[0]?.amountDelta, "1");
});

test("uses the first recorded challenge as the baseline", () => {
  const history = [
    { challenge: challenge(), outcome: "challenged" },
    failed({}, { amount: "1200" }),
    renewed({ amount: "1200" }),
  ];
  const report = comparePaymentTerms(j(history));
  assert.equal(report.code, "amount_changed");
  assert.equal(report.original?.amount, "1000");
  assert.deepEqual(report.differences.map((d) => d.index), [1, 2]);

  const restored = comparePaymentTerms(j([failed(), renewed({ payTo: otherPayee }), renewed()]));
  assert.equal(restored.code, "payee_changed");
});

test("denies retries when an appended challenge changed the payee", () => {
  const result = decideConsistentRetry(j([failed(), renewed({ payTo: otherPayee })]), freshNonce, { asOf });
  assert.equal(result.code, "payee_changed");
});

test("reports network and asset changes without comparing different units", () => {
  const report = comparePaymentTerms(j([failed()]), j(renewed({
    network: mainnet.network, asset: mainnet.asset, amount: "500",
  })), { allowLowerAmount: true });
  assert.equal(report.code, "challenge_network_mismatch");
  assert.deepEqual(report.differences[0]?.changes, ["network_changed", "asset_changed"]);
  assert.equal(report.differences[0]?.amountDelta, undefined);
});

test("gives payee changes priority while reporting every difference", () => {
  const report = comparePaymentTerms(j([failed()]), j(renewed({ payTo: otherPayee, amount: "1100" })));
  assert.equal(report.code, "payee_changed");
  assert.deepEqual(report.differences[0]?.changes, ["payee_changed", "amount_increased"]);
});

test("compares the selected accepts entry rather than its position", () => {
  const multi = encodePaymentRequired({
    x402Version: 2,
    accepts: [option({ amount: "3000", payTo: otherPayee }), option({ maxTimeoutSeconds: 120 })],
  });
  const selected = comparePaymentTerms(j([failed()]), j(renewed({}, { challenge: multi, acceptIndex: 1 })));
  assert.equal(selected.ok, true);
  const first = comparePaymentTerms(j([failed()]), j(renewed({}, { challenge: multi, acceptIndex: 0 })));
  assert.equal(first.ok, false);
});

test("fails closed on empty, malformed or invalid payment history", () => {
  const invalid = renewed({ payTo: "0x" + "00".repeat(20) });
  for (const input of ["", "{", "{}", "null", "[]", "[null]", j([{ outcome: "failed" }]), j([invalid])]) {
    const report = comparePaymentTerms(input);
    assert.equal(report.ok, false, input);
    assert.equal(report.code, "invalid_terms_history", input);
  }
  assert.equal(comparePaymentTerms(" ".repeat(4 * 1024 * 1024 + 1)).ok, false);
  assert.equal(comparePaymentTerms(j(Array.from({ length: 5001 }, () => renewed()))).ok, false);
  assert.equal(comparePaymentTerms("\uFEFF" + j([failed()])).ok, true);
});

test("rejects invalid separate challenges and policies", () => {
  for (const candidate of ["{", j(failed()), j(renewed({ amount: "0" })), "null"]) {
    assert.equal(comparePaymentTerms(j([failed()]), candidate).code, "invalid_terms_challenge");
  }
  assert.equal(
    comparePaymentTerms(j([failed()]), undefined, { allowLowerAmount: "yes" as unknown as boolean }).code,
    "invalid_terms_policy",
  );
});

test("preserves earlier payment, nonce and expiry denials", () => {
  const changed = j(renewed({ amount: "2000" }));
  const cases: Array<[unknown[], string, string, string]> = [
    [[failed({ outcome: "settled" })], freshNonce, asOf, "already_settled"],
    [[failed({ outcome: "unknown" })], freshNonce, asOf, "unknown_outcome"],
    [[failed()], oldNonce, asOf, "nonce_reuse"],
    [[failed()], freshNonce, "2027-01-01T00:10:00Z", "challenge_expired"],
  ];
  for (const [history, nonce, time, code] of cases) {
    const result = decideConsistentRetry(j(history), nonce, { asOf: time, retryChallenge: changed });
    assert.equal(result.code, code);
    assert.equal(result.decision, "deny");
    assert.equal(result.retry, undefined);
    assert.equal(result.terms?.code, "amount_changed");
  }
});

test("requires an evaluation time for a separate retry challenge", () => {
  const result = decideConsistentRetry(j([failed()]), freshNonce, { retryChallenge: j(renewed()) });
  assert.equal(result.code, "as_of_required");
  assert.equal(result.retry, undefined);
});

test("CLI compares terms and applies the same policy to decisions", () => {
  const dir = mkdtempSync(join(tmpdir(), "kite-terms-"));
  const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
  const run = (...args: string[]) =>
    spawnSync(process.execPath, ["--experimental-strip-types", cli, ...args], { encoding: "utf8" });
  try {
    const history = join(dir, "history.json");
    const lower = join(dir, "lower.json");
    const higher = join(dir, "higher.json");
    writeFileSync(history, j([failed()]));
    writeFileSync(lower, j(renewed({ amount: "900" })));
    writeFileSync(higher, j(renewed({ amount: "1100" })));

    assert.equal(run("compare", "--file", history).status, 0);
    assert.equal(run("compare", "--file", history, "--retry-challenge", lower).status, 2);
    const permitted = run("compare", "--allow-lower-amount", "--file", history, "--retry-challenge", lower);
    assert.equal(permitted.status, 0);
    assert.equal(JSON.parse(permitted.stdout).differences[0].amountDelta, "-100");
    assert.equal(run("compare", "--file", join(dir, "missing.json")).status, 1);

    const decide = ["decide", "--file", history, "--nonce", freshNonce, "--as-of", asOf, "--retry-challenge", lower];
    const denied = run(...decide);
    assert.equal(denied.status, 2);
    assert.equal(JSON.parse(denied.stdout).code, "amount_changed");
    assert.equal(run(...decide, "--allow-lower-amount").status, 0);

    const increased = run(
      "decide", "--allow-lower-amount", "--file", history,
      "--nonce", freshNonce, "--as-of", asOf, "--retry-challenge", higher,
    );
    assert.equal(increased.status, 2);

    assert.equal(run("decide", "--file", history, "--nonce", freshNonce, "--allow-lower-amount").status, 2);
    assert.equal(run("compare", "--file", history, "--file", history).status, 1);
    assert.equal(run("compare", "--file", history, "--unknown").status, 1);
    assert.equal(run("compare", "--file", history, "--allow-lower-amount", "--allow-lower-amount").status, 1);
    const noTime = run("decide", "--file", history, "--nonce", freshNonce);
    assert.equal(noTime.status, 2);
    assert.equal(JSON.parse(noTime.stdout).code, "as_of_required");

    const legacy = join(dir, "legacy.json");
    const { receivedAt: _removed, ...legacyAttempt } = failed();
    writeFileSync(legacy, j([legacyAttempt, { challenge: challenge({ payTo: otherPayee }), outcome: "challenged" }]));
    const legacyResult = run("decide", "--file", legacy, "--nonce", freshNonce);
    assert.equal(legacyResult.status, 2);
    assert.equal(JSON.parse(legacyResult.stdout).code, "payee_changed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
