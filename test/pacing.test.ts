import assert from "node:assert/strict";
import { test } from "node:test";
import { measurePacing } from "@/service/pipeline/pacing";

const shot = (index: number, start: number, end: number) => ({ index, start, end });

test("a silent opening shows as a late first line and a gap", () => {
  const p = measurePacing(
    [
      { start: 12, end: 14, line: "Where were you last night" },
      { start: 14.5, end: 16, line: "Out" },
    ],
    [shot(0, 0, 12), shot(1, 12, 20)],
    20,
  );
  assert.equal(p.firstLine, 12);
  assert.deepEqual(p.gaps, [{ start: 0, end: 12 }, { start: 16, end: 20 }]);
  assert.deepEqual(p.longShots, [{ start: 0, end: 12 }, { start: 12, end: 20 }]);
  assert.equal(p.dialogueShare, 3.5 / 20);
});

test("overlapping lines are counted once", () => {
  const p = measurePacing(
    [
      { start: 0, end: 3, line: "one two three" },
      { start: 2, end: 4, line: "four five" },
      { start: 4, end: 3, line: "broken" },
    ],
    [shot(0, 0, 2), shot(1, 2, 4), shot(2, 4, 5)],
    5,
  );
  assert.equal(p.dialogueShare, 4 / 5);
  assert.equal(p.wordsPerSecond, 5 / 4);
  assert.deepEqual(p.gaps, []);
});

test("no dialogue at all", () => {
  const p = measurePacing([], [shot(0, 0, 3)], 3);
  assert.equal(p.firstLine, null);
  assert.equal(p.wordsPerSecond, null);
  assert.deepEqual(p.gaps, [{ start: 0, end: 3 }]);
});
