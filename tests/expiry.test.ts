import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseAttemptRecord } from "../src/attempt.ts";
import { encodePaymentRequired } from "../src/challenge.ts";
import { checkChallengeExpiry, decideFreshRetry } from "../src/expiry.ts";
import { KITE_NETWORKS } from "../src/networks.ts";
import { parseTimestamp } from "../src/time.ts";

const testnet = KITE_NETWORKS.find((item) => item.id === "testnet")!;
const mainnet = KITE_NETWORKS.find((item) => item.id === "mainnet")!;
const oldNonce = "0x" + "aa".repeat(32);
const freshNonce = "0x" + "ef".repeat(32);
const receivedAt = "2026-12-31T00:00:00.000Z";

function header(timeouts: number[] = [60], network: "testnet" | "mainnet" | "foreign" = "testnet") {
  const chain = network === "mainnet" ? mainnet : testnet;
  return encodePaymentRequired({
    x402Version: 2,
    accepts: timeouts.map((maxTimeoutSeconds) => ({
      scheme: "exact",
      network: network === "foreign" ? "eip155:1" : chain.network,
      asset: chain.asset,
      amount: "1000",
      payTo: "0x" + "33".repeat(20),
      maxTimeoutSeconds,
    })),
  });
}

function failed(extra: Record<string, unknown> = {}) {
  return {
    id: "failed-1",
    challenge: header(),
    payer: "0x" + "ab".repeat(20),
    nonce: oldNonce,
    outcome: "failed",
    receivedAt,
    ...extra,
  };
}

function renewed(extra: Record<string, unknown> = {}) {
  return { challenge: header(), outcome: "challenged", receivedAt: "2026-12-31T00:02:00Z", ...extra };
}

const expiry = (asOf: unknown, extra: Record<string, unknown> = {}) =>
  checkChallengeExpiry(JSON.stringify(failed(extra)), asOf);

function assertDenied(report: ReturnType<typeof decideFreshRetry>, code: string) {
  assert.equal(report.ok, false);
  assert.equal(report.decision, "deny");
  assert.equal(report.code, code);
  assert.equal(report.retry, undefined);
}

for (const [asOf, code, remaining] of [
  ["2026-12-30T23:59:59.999Z", "challenge_not_yet_received", 0],
  ["2026-12-31T00:00:00.000Z", "challenge_active", 60000],
  ["2026-12-31T00:00:00.001Z", "challenge_active", 59999],
  ["2026-12-31T00:00:59.999Z", "challenge_active", 1],
  ["2026-12-31T00:01:00.000Z", "challenge_expired", 0],
  ["2026-12-31T00:01:00.001Z", "challenge_expired", 0],
  ["2027-01-01T00:00:00.000Z", "challenge_expired", 0],
] as const) {
  test("expiry boundary at " + asOf, () => {
    const report = expiry(asOf);
    assert.equal(report.code, code);
    assert.equal(report.ok, code === "challenge_active");
    assert.equal(report.receivedAt, receivedAt);
    assert.equal(report.expiresAt, "2026-12-31T00:01:00.000Z");
    assert.equal(report.remainingMs, remaining);
    const decision = decideFreshRetry(JSON.stringify([failed()]), freshNonce, asOf);
    if (code === "challenge_active") {
      assert.equal(decision.decision, "allow");
      assert.deepEqual(decision.expiry, report);
      assert.equal(decision.expirySource, "latest_attempt");
    } else {
      assertDenied(decision, code);
    }
  });
}

test("compares equivalent timestamps across timezone offsets", () => {
  const extra = { receivedAt: "2026-12-31T08:00:00.25+08:00" };
  const parsed = parseAttemptRecord(JSON.stringify(failed(extra)));
  assert.equal(parsed.attempt?.receivedAt, "2026-12-31T00:00:00.250Z");
  assert.equal(expiry("2026-12-30T19:01:00.249-05:00", extra).code, "challenge_active");
  assert.equal(expiry("2026-12-30T19:01:00.250-05:00", extra).code, "challenge_expired");
  assert.equal(parseTimestamp("2026-12-31T00:00:00.2Z"), Date.parse("2026-12-31T00:00:00.200Z"));
  assert.equal(parseTimestamp("2026-12-31T00:00:00.25Z"), Date.parse("2026-12-31T00:00:00.250Z"));
});

test("uses the selected accepts entry timeout", () => {
  const challenge = header([60, 5]);
  const asOf = "2026-12-31T00:00:05Z";
  assert.equal(expiry(asOf, { challenge }).code, "challenge_active");
  assert.equal(expiry(asOf, { challenge, acceptIndex: 1 }).code, "challenge_expired");
});

test("calculates expiry across leap days and year boundaries", () => {
  assert.equal(
    expiry("2028-02-29T00:00:00Z", { receivedAt: "2028-02-28T23:59:59Z", challenge: header([1]) }).code,
    "challenge_expired",
  );
  assert.equal(
    expiry("2028-02-29T00:00:00Z", { receivedAt: "2028-02-28T23:59:59Z" }).expiresAt,
    "2028-02-29T00:00:59.000Z",
  );
  assert.equal(
    expiry("2027-01-01T00:00:00Z", { receivedAt: "2026-12-31T23:59:30Z" }).remainingMs,
    30000,
  );
  assert.notEqual(parseTimestamp("2000-02-29T00:00:00Z"), undefined);
  assert.equal(parseTimestamp("1900-02-29T00:00:00Z"), undefined);
  assert.equal(new Date(parseTimestamp("0099-01-01T00:00:00Z")!).toISOString(), "0099-01-01T00:00:00.000Z");
});

test("rejects ambiguous or invalid timestamps without echoing them", () => {
  const invalid: unknown[] = [
    undefined, null, 0, 1798675200000, false, [], {}, new Date(receivedAt),
    "", "2026-12-31", "2026-12-31T00:00:00", "2026-12-31 00:00:00Z",
    "2026-02-29T00:00:00Z", "2026-04-31T00:00:00Z", "2026-13-01T00:00:00Z",
    "2026-00-01T00:00:00Z", "2026-01-00T00:00:00Z", "2026-12-31T24:00:00Z",
    "2026-12-31T00:60:00Z", "2016-12-31T23:59:60Z", "2026-12-31T00:00:00+24:00",
    "2026-12-31T00:00:00+08:60", "2026-12-31T00:00:00+0800",
    "2026-12-31T00:00:00.1234Z", "2026-12-31T00:00:00Z\n",
    " 2026-12-31T00:00:00Z", "0000-01-01T00:00:00+01:00", "private-invalid-time",
  ];
  for (const value of invalid) {
    assert.equal(parseTimestamp(value), undefined, String(value));
    const decision = decideFreshRetry(JSON.stringify([failed()]), freshNonce, value);
    assertDenied(decision, "invalid_as_of");
  }
  for (const value of [null, "", 123, "private-invalid-time"]) {
    const parsed = parseAttemptRecord(JSON.stringify(failed({ receivedAt: value })));
    assert.equal(parsed.ok, false);
    assert.equal(parsed.code, "invalid_timestamp");
    assert.equal(JSON.stringify(parsed).includes("private-invalid-time"), false);
    assertDenied(decideFreshRetry(JSON.stringify([failed({ receivedAt: value })]), freshNonce, receivedAt), "invalid_attempt");
  }
});

test("fails closed when receipt time is missing or expiry overflows", () => {
  const legacy: Record<string, unknown> = failed();
  delete legacy.receivedAt;
  assertDenied(decideFreshRetry(JSON.stringify([legacy]), freshNonce, receivedAt), "missing_received_at");
  assertDenied(
    decideFreshRetry(JSON.stringify([failed({ challenge: header([Number.MAX_SAFE_INTEGER]) })]), freshNonce, receivedAt),
    "invalid_expiry_range",
  );
  const last = { receivedAt: "9999-12-31T23:59:58.999Z", challenge: header([1]) };
  assert.equal(expiry("9999-12-31T23:59:58.999Z", last).expiresAt, "9999-12-31T23:59:59.999Z");
  assert.equal(expiry(receivedAt, { ...last, receivedAt: "9999-12-31T23:59:59Z" }).code, "invalid_expiry_range");
});

test("allows a newly received challenge without changing expired history", () => {
  const history = JSON.stringify([failed()]);
  const now = "2026-12-31T00:02:00Z";
  assertDenied(decideFreshRetry(history, freshNonce, now), "challenge_expired");

  const separate = decideFreshRetry("\uFEFF" + history, freshNonce, now, JSON.stringify(renewed()));
  assert.equal(separate.code, "retry_allowed");
  assert.equal(separate.expirySource, "retry_challenge");
  assert.equal(separate.retry?.nonce, freshNonce);

  const appended = decideFreshRetry(JSON.stringify([failed(), renewed()]), freshNonce, now);
  assert.equal(appended.code, "retry_allowed");
  assert.equal(appended.expirySource, "latest_attempt");

  assertDenied(
    decideFreshRetry(history, freshNonce, "2026-12-31T00:03:00Z", JSON.stringify(renewed())),
    "challenge_expired",
  );
});

test("expiry never overrides settlement, unknown outcomes or nonce reuse", () => {
  const now = "2026-12-31T00:02:00Z";
  const replacement = JSON.stringify(renewed());
  for (const [outcome, code] of [
    ["settled", "already_settled"],
    ["unknown", "unknown_outcome"],
    ["submitted", "payment_submitted"],
  ]) {
    const history = JSON.stringify([failed(), { challenge: header(), payer: "0x" + "ab".repeat(20), nonce: "0x" + "bb".repeat(32), outcome }]);
    assertDenied(decideFreshRetry(history, freshNonce, now, replacement), code!);
    assertDenied(decideFreshRetry(history, freshNonce, "2027-01-01T00:00:00Z"), code!);
  }
  assertDenied(decideFreshRetry(JSON.stringify([failed()]), oldNonce, now, replacement), "nonce_reuse");
  assertDenied(decideFreshRetry("{", freshNonce, now, replacement), "invalid_json");
});

test("rejects invalid replacement challenges and network mismatches", () => {
  const history = JSON.stringify([failed()]);
  const now = "2026-12-31T00:02:00Z";
  assertDenied(decideFreshRetry(history, freshNonce, now, "{"), "invalid_expiry_challenge");
  assertDenied(
    decideFreshRetry(history, freshNonce, now, JSON.stringify(failed({ receivedAt: now }))),
    "invalid_expiry_challenge",
  );
  assertDenied(
    decideFreshRetry(history, freshNonce, now, JSON.stringify(renewed({ challenge: header([60], "foreign") }))),
    "invalid_expiry_challenge",
  );
  assertDenied(
    decideFreshRetry(history, freshNonce, now, JSON.stringify(renewed({ challenge: header([60], "mainnet") }))),
    "challenge_network_mismatch",
  );
  assertDenied(decideFreshRetry(history, freshNonce, now, JSON.stringify({ challenge: header(), outcome: "challenged" })), "missing_received_at");
});

test("expiry CLI and timed decide CLI enforce boundaries and arguments", () => {
  const dir = mkdtempSync(join(tmpdir(), "retry-expiry-"));
  const cli = new URL("../src/cli.ts", import.meta.url).pathname;
  const run = (...args: string[]) =>
    spawnSync(process.execPath, ["--experimental-strip-types", cli, ...args], { encoding: "utf8" });
  try {
    const file = join(dir, "history.json");
    const record = join(dir, "attempt.json");
    const replacement = join(dir, "replacement.json");
    writeFileSync(file, "\uFEFF" + JSON.stringify([failed()]));
    writeFileSync(record, JSON.stringify(failed()));
    writeFileSync(replacement, JSON.stringify(renewed()));

    const active = run("expiry", "--file", record, "--as-of", receivedAt);
    assert.equal(active.status, 0);
    assert.equal(JSON.parse(active.stdout).code, "challenge_active");
    const expired = run("expiry", "--as-of", "2026-12-31T00:01:00Z", "--file", record);
    assert.equal(expired.status, 2);
    assert.equal(JSON.parse(expired.stdout).code, "challenge_expired");

    const base = ["decide", "--file", file, "--nonce", freshNonce];
    assert.equal(run(...base, "--as-of", receivedAt).status, 0);
    const stale = run(...base, "--as-of", "2026-12-31T00:01:00Z");
    assert.equal(stale.status, 2);
    assert.equal(JSON.parse(stale.stdout).code, "challenge_expired");

    const missing = run(...base);
    assert.equal(missing.status, 2);
    assert.equal(JSON.parse(missing.stdout).code, "as_of_required");
    assert.equal(JSON.parse(missing.stdout).retry, undefined);

    assert.equal(run(...base, "--as-of", "2026-12-31T00:02:00Z", "--retry-challenge", replacement).status, 0);
    assert.equal(run(...base, "--as-of", "not-a-time").status, 2);

    for (const args of [
      ["expiry", "--file", record],
      ["expiry", "--as-of", receivedAt],
      ["expiry", "--file", record, "--as-of", receivedAt, "--as-of", receivedAt],
      ["expiry", "--file", join(dir, "missing"), "--as-of", receivedAt],
      [...base, "--retry-challenge", replacement],
      [...base, "--as-of"],
      [...base, "--as-of", receivedAt, "--as-of", receivedAt],
      [...base, "--as-of", receivedAt, "--retry-challenge", join(dir, "missing")],
    ]) {
      assert.equal(run(...args).status, 1);
    }

    writeFileSync(record, " ".repeat(128 * 1024 + 1));
    assert.equal(run("expiry", "--file", record, "--as-of", receivedAt).status, 2);

    const example = new URL("../examples/decide-expiry.json", import.meta.url).pathname;
    const sample = run("decide", "--file", example, "--nonce", freshNonce, "--as-of", receivedAt);
    assert.equal(sample.status, 0);
    const single = join(dir, "single.json");
    writeFileSync(single, JSON.stringify(JSON.parse(readFileSync(example, "utf8"))[0]));
    assert.equal(run("expiry", "--file", single, "--as-of", receivedAt).status, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
