import assert from "node:assert/strict";
import { test } from "node:test";
import { formatTime } from "@/domain/review";
import { mapSettled } from "@/service/pipeline/limit";

class Fatal extends Error {}

test("a fatal error stops new work and waits for in-flight items", async () => {
  const started: number[] = [];
  let inFlight = 0;
  let maxAfterFailure = 0;
  let failed = false;
  await assert.rejects(
    mapSettled(
      Array.from({ length: 20 }, (_, i) => i),
      3,
      async (i) => {
        started.push(i);
        inFlight++;
        await new Promise((r) => setTimeout(r, 10));
        inFlight--;
        if (failed) maxAfterFailure = Math.max(maxAfterFailure, inFlight);
        if (i === 1) {
          failed = true;
          throw new Fatal("out of credit");
        }
        return i;
      },
      (e) => e instanceof Fatal,
    ),
    Fatal,
  );
  assert.ok(started.length < 20, `started ${started.length} of 20 after a fatal error`);
  assert.equal(inFlight, 0, "nothing still running when the error surfaces");
});

test("ordinary errors are collected and the rest still runs", async () => {
  const { results, errors } = await mapSettled([1, 2, 3, 4], 2, async (i) => {
    if (i === 2) throw new Error("bad");
    return i * 10;
  }, () => false);
  assert.deepEqual(results, [10, null, 30, 40]);
  assert.deepEqual(errors, ["bad"]);
});

test("formatTime carries rounding into the minutes", () => {
  assert.equal(formatTime(59.97), "1:00.0");
  assert.equal(formatTime(119.96), "2:00.0");
  assert.equal(formatTime(12.34), "0:12.3");
});
