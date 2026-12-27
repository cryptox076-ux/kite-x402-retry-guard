import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { encodePaymentRequired } from "../src/challenge.ts";

const header = encodePaymentRequired({
  x402Version: 2,
  accepts: [
    {
      scheme: "exact",
      network: "eip155:2368",
      asset: "0x38129cf4CE5E183eFF248F42A7D345Bb1B47621A",
      amount: "1000000000000000",
      payTo: "0x1234567890123456789012345678901234567890",
      maxTimeoutSeconds: 60,
    },
  ],
});

function run(args: string[]) {
  return spawnSync(
    process.execPath,
    ["--experimental-strip-types", "src/cli.ts", ...args],
    { encoding: "utf8" },
  );
}

test("CLI inspect prints a passing Kite challenge report", () => {
  const result = run(["inspect", "--header", header]);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.ok, true);
  assert.equal(report.scope, "offline-challenge-only");
});

test("CLI inspect reads a header file and fails closed on a foreign network", () => {
  const dir = mkdtempSync(join(tmpdir(), "kite-retry-"));
  const file = join(dir, "challenge.txt");
  writeFileSync(
    file,
    encodePaymentRequired({
      x402Version: 2,
      accepts: [
        {
          scheme: "exact",
          network: "eip155:8453",
          asset: "0x38129cf4CE5E183eFF248F42A7D345Bb1B47621A",
          amount: "1000",
          payTo: "0x1234567890123456789012345678901234567890",
          maxTimeoutSeconds: 60,
        },
      ],
    }),
  );
  const result = run(["inspect", "--file", file]);
  assert.equal(result.status, 2, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.ok, false);
  assert.equal(report.code, "network_mismatch");
});

test("CLI help exits successfully", () => {
  const result = run(["--help"]);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /inspect --header/);
});
