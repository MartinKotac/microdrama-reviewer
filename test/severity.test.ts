import assert from "node:assert/strict";
import { test } from "node:test";
import { severityLevels } from "@/domain/review";
import type { LineRead } from "@/ai/agents/listen-agent";
import { applyGroups, judgementSeverity, lineIssues, subjectiveSeverity, verifiedSeverity } from "@/service/pipeline/run-review";

test("a model's critical stands only when it is sure", () => {
  assert.equal(judgementSeverity("critical", 0.85), "critical");
  assert.equal(judgementSeverity("critical", 0.7), "needs_human");
  assert.equal(judgementSeverity("skippable", 0.3), "skippable");
});

test("judgement calls just under the keep cutoff go to a person", () => {
  assert.equal(subjectiveSeverity("skippable", 0.55), "needs_human");
  assert.equal(subjectiveSeverity("skippable", 0.65), "skippable");
  assert.equal(subjectiveSeverity("critical", 0.9), "critical");
});

test("a confirmed defect is critical or skippable; a weak confirmation goes to a person", () => {
  assert.equal(verifiedSeverity("needs_human", "critical", 0.9), "critical");
  assert.equal(verifiedSeverity("needs_human", "skippable", 0.9), "skippable");
  assert.equal(verifiedSeverity("critical", "skippable", 0.9), "critical");
  assert.equal(verifiedSeverity("critical", "critical", 0.7), "needs_human");
  assert.equal(verifiedSeverity("skippable", "critical", 0.7), "skippable");
});

test("a merged note takes the most urgent severity of its members", () => {
  const note = (id: string, severity: "critical" | "needs_human" | "skippable") => ({ id, time: 10, category: "performance" as const, severity, description: id, confidence: 0.7, source: id });
  const [merged] = applyGroups([note("a", "skippable"), note("b", "needs_human")], [{ ids: ["a", "b"], description: "m" }]);
  assert.equal(merged.severity, "needs_human");
});

test("a line the listener labelled but left unwritten gets the severity of its label", () => {
  const lines = [{ start: 1, end: 3, speaker: "Ana", line: "Stay here." }];
  const read: LineRead = { line: 1, moment: "fear", heard: "calm", delivery: 2, emotion: "wrong", voice: "natural", accent: "consistent", timing: "ok", audible: "clear" };
  const severity = (changes: Partial<LineRead>) => lineIssues(lines, [{ ...read, ...changes }], [], 10)[0].severity;
  assert.equal(severity({}), "needs_human");
  assert.equal(severity({ delivery: 1 }), "critical");
  assert.equal(severity({ audible: "hard_to_hear" }), "critical");
  assert.equal(severity({ voice: "robotic" }), "critical");
  assert.equal(severity({ emotion: "fits", delivery: 4, timing: "rushed" }), "needs_human");
});

test("old reviews keep the levels they were made with", () => {
  assert.deepEqual(severityLevels(["critical", "minor", "minor"]), ["critical", "minor"]);
  assert.deepEqual(severityLevels(["critical"]), ["critical", "needs_human", "skippable"]);
  assert.deepEqual(severityLevels(["skippable", "needs_human"]), ["critical", "needs_human", "skippable"]);
});
