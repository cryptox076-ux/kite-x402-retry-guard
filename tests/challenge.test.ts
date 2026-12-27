import assert from "node:assert/strict";
import test from "node:test";
import { encodePaymentRequired, inspectPaymentRequired } from "../src/challenge.ts";
import { resolveKiteNetwork } from "../src/networks.ts";

const payTo = "0x1234567890123456789012345678901234567890";

function challenge(accepts: unknown[], version = 2): string {
  return encodePaymentRequired({ x402Version: version, accepts });
}

const testnetAccept = {
  scheme: "exact",
  network: "eip155:2368",
  asset: "0x38129cf4CE5E183eFF248F42A7D345Bb1B47621A",
  amount: "1000000000000000",
  payTo,
  maxTimeoutSeconds: 60,
};

const mainnetAccept = {
  scheme: "exact",
  network: "eip155:2366",
  asset: "0x7aB6f3ed87C42eF0aDb67Ed95090f8bF5240149e",
  amount: "1000",
  payTo,
  maxTimeoutSeconds: 30,
};

test("resolves Kite network aliases", () => {
  assert.equal(resolveKiteNetwork("testnet")?.network, "eip155:2368");
  assert.equal(resolveKiteNetwork(2366)?.symbol, "USDC.e");
  assert.equal(resolveKiteNetwork("eip155:2368")?.decimals, 18);
  assert.equal(resolveKiteNetwork("eip155:1"), undefined);
});

test("accepts a Kite testnet pieUSD challenge", () => {
  const report = inspectPaymentRequired(challenge([testnetAccept]));
  assert.equal(report.ok, true);
  assert.equal(report.code, "ok");
  assert.deepEqual(report.kiteAlternatives, [0]);
  assert.equal(report.alternatives[0]?.kite, "testnet");
  assert.equal(report.alternatives[0]?.amount, "1000000000000000");
});

test("accepts a Kite mainnet USDC.e challenge", () => {
  const report = inspectPaymentRequired(challenge([mainnetAccept]));
  assert.equal(report.ok, true);
  assert.equal(report.alternatives[0]?.kite, "mainnet");
});

test("keeps a valid Kite alternative when another entry is not Kite", () => {
  const foreign = { ...testnetAccept, network: "eip155:8453" };
  const report = inspectPaymentRequired(challenge([foreign, testnetAccept]));
  assert.equal(report.ok, true);
  assert.deepEqual(report.kiteAlternatives, [1]);
  assert.equal(report.alternatives[0]?.code, "network_mismatch");
});

test("rejects a Kite network that advertises the wrong asset", () => {
  const wrongAsset = { ...testnetAccept, asset: mainnetAccept.asset };
  const report = inspectPaymentRequired(challenge([wrongAsset]));
  assert.equal(report.ok, false);
  assert.equal(report.code, "asset_mismatch");
});

test("rejects x402 v1 challenges", () => {
  const report = inspectPaymentRequired(challenge([testnetAccept], 1));
  assert.equal(report.ok, false);
  assert.equal(report.code, "protocol_mismatch");
});

test("rejects malformed base64 and non-canonical encodings", () => {
  assert.equal(inspectPaymentRequired("%%%").code, "invalid_header");
  assert.equal(inspectPaymentRequired("abc").code, "invalid_header");
  const canonical = challenge([testnetAccept]);
  assert.equal(inspectPaymentRequired(canonical + "\n").ok, true);
});

test("rejects zero payTo, zero amount, and unsupported schemes", () => {
  const zeroPayee = inspectPaymentRequired(
    challenge([{ ...testnetAccept, payTo: "0x0000000000000000000000000000000000000000" }]),
  );
  assert.equal(zeroPayee.code, "invalid_challenge");

  const zeroAmount = inspectPaymentRequired(challenge([{ ...testnetAccept, amount: "0" }]));
  assert.equal(zeroAmount.code, "invalid_challenge");

  const scheme = inspectPaymentRequired(challenge([{ ...testnetAccept, scheme: "upto" }]));
  assert.equal(scheme.code, "protocol_mismatch");
});

test("rejects an empty accepts list", () => {
  const report = inspectPaymentRequired(challenge([]));
  assert.equal(report.ok, false);
  assert.equal(report.code, "invalid_challenge");
});
