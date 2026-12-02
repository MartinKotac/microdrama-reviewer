import assert from "node:assert/strict";
import { test } from "node:test";
import { stripBoxToFrame } from "@/ai/agents/window-agent";
import type { ShotEvidence } from "@/service/pipeline/evidence";
import { sequenceWindows } from "@/service/pipeline/run-review";

const range = (n: number) => Array.from({ length: n }, (_, i) => i);

test("windows of 8 share one shot, so every cut is seen once from both sides", () => {
  const groups = sequenceWindows(range(22));
  assert.deepEqual(groups.map((g) => [g[0], g[g.length - 1]]), [[0, 7], [7, 14], [14, 21]]);
  const cuts = new Set<number>();
  for (const g of groups) for (let i = 1; i < g.length; i++) cuts.add(g[i]);
  assert.equal(cuts.size, 21);
});

test("a short tail is folded into the previous window", () => {
  const groups = sequenceWindows(range(16));
  assert.deepEqual(groups.map((g) => [g[0], g[g.length - 1]]), [[0, 7], [7, 15]]);
});

test("short episodes get one window", () => {
  assert.deepEqual(sequenceWindows(range(5)), [range(5)]);
  assert.deepEqual(sequenceWindows(range(8)), [range(8)]);
});

test("a box on the strip moves onto the frame it covers", () => {
  const ev = {
    shot: { index: 0, start: 0, end: 3 },
    keyframes: [{ time: 0.1, file: "" }, { time: 1.5, file: "" }, { time: 2.9, file: "" }],
    strip: "",
    grids: [],
  } satisfies ShotEvidence;
  // Right third of the strip: the end frame.
  const end = stripBoxToFrame([100, 700, 300, 900], ev)!;
  assert.equal(end.time, 2.9);
  assert.deepEqual(end.box.map(Math.round), [100, 100, 300, 700]);
  // Middle third.
  assert.equal(stripBoxToFrame([0, 400, 500, 600], ev)!.time, 1.5);
  assert.equal(stripBoxToFrame(null, ev), null);
});

test("merging joins notes at the same moment, never repeats later on", async () => {
  const { applyGroups } = await import("@/service/pipeline/run-review");
  const note = (id: string, time: number) => ({ id, time, category: "visual_storytelling" as const, severity: "minor" as const, description: id, confidence: 0.7, source: "windows" });
  const merged = applyGroups([note("a", 10), note("b", 11.5), note("c", 40)], [{ ids: ["a", "b", "c"], description: "wide shots" }]);
  assert.deepEqual(merged.map((m) => [m.time, m.description]).sort(), [[10, "wide shots"], [40, "c"]]);
});

test("dialogue is cut into clips of about 20 s without splitting a line", async () => {
  const { dialogueChunks } = await import("@/ai/agents/listen-agent");
  const line = (start: number, end: number) => ({ start, end });
  const chunks = dialogueChunks([line(30, 34), line(1, 3), line(4, 8), line(15, 19), line(19.5, 24), line(nan(), 2)]);
  assert.deepEqual(chunks.map((c) => c.map((l) => l.start)), [[1, 4, 15], [19.5, 30]]);
});

function nan() {
  return Number.NaN;
}

test("times written as minutes and seconds are converted back", async () => {
  const { clockToSeconds } = await import("@/service/pipeline/run-review");
  const fix = clockToSeconds([1.3, 50, 116.5, 205, 240.8], 165.8)!;
  assert.deepEqual([1.3, 50, 116.5, 205, 240.8].map((t) => Math.round(fix(t) * 10) / 10), [1.3, 50, 76.5, 125, 160.8]);
  assert.equal(clockToSeconds([10, 70, 150], 200), null, "times within the episode are left alone");
  assert.equal(clockToSeconds([10, 75, 250], 200), null, "a value from 60 to 99 means they were seconds after all");
});
