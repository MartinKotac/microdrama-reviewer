import assert from "node:assert/strict";
import { test } from "node:test";
import { detectShots, windows } from "@/service/pipeline/shots";

const frames = (scores: Record<number, number>, duration = 6, fps = 25) =>
  Array.from({ length: Math.round(duration * fps) }, (_, i) => {
    const time = i / fps;
    return { time, score: scores[i] ?? 0.01 };
  });

test("a hard cut over the threshold splits the shot", () => {
  const shots = detectShots(frames({ 50: 0.6 }), 6);
  assert.deepEqual(shots.map((s) => [s.start, s.end]), [[0, 2], [2, 6]]);
});

test("a weak cut counts when it stands out from its neighbourhood", () => {
  const shots = detectShots(frames({ 75: 0.18 }), 6);
  assert.equal(shots.length, 2);
  assert.equal(shots[1].start, 3);
});

test("motion noise does not count as a cut", () => {
  const busy: Record<number, number> = {};
  for (let i = 60; i < 90; i++) busy[i] = 0.1 + (i % 3) * 0.02;
  assert.equal(detectShots(frames(busy), 6).length, 1);
});

test("cuts closer than the minimum shot length are merged", () => {
  const shots = detectShots(frames({ 50: 0.6, 55: 0.6 }), 6);
  assert.equal(shots.length, 2);
});

test("long shots are scanned in windows of at most 5 seconds", () => {
  const parts = windows({ index: 0, start: 0, end: 12 });
  assert.equal(parts.length, 3);
  assert.ok(parts.every((p) => p.end - p.start <= 5));
});
