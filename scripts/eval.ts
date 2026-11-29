/**
 * Scores the reviewer against the strategist's notes.
 *
 *   npm run eval                       every episode in examples/, pipeline and baseline
 *   npm run eval -- --only ep1,ep2     some episodes
 *   npm run eval -- --mode pipeline    skip the baseline (or --mode baseline)
 *   npm run eval -- --no-cache         pay for every model call again
 *
 * examples/<episode>/ holds one video file and notes.json:
 *   [{ "time": "0:12.5" | 12.5, "category": "...", "severity": "critical" | "minor", "description": "..." }]
 *
 * Model results are cached per stage under runs/, so rerunning after changing one stage only pays
 * for that stage. Reports go to runs/report-<timestamp>.md.
 */
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { judgeReview, type Judgement, type Note } from "@/ai/agents/judge-agent";
import { MODELS } from "@/ai/models";
import { remainingCredit } from "@/ai/openrouter";
import { Usage } from "@/ai/usage";
import { formatTime, type Shot } from "@/domain/review";
import { VIDEO_EXTENSIONS } from "@/service/config";
import { runReview, type RunOutput } from "@/service/pipeline/run-review";

const args = process.argv.slice(2);
const flag = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const only = flag("--only")?.split(",");
const modeArg = flag("--mode");
const modes = (modeArg ? [modeArg] : ["pipeline", "baseline"]) as ("pipeline" | "baseline")[];
const useCache = !args.includes("--no-cache");

const EXAMPLES = path.resolve("examples");
const RUNS = path.resolve("runs");

interface StrategistNote {
  time: string | number;
  category?: string;
  severity?: string;
  description: string;
}

interface Score {
  episode: string;
  mode: string;
  strategist: number;
  review: number;
  matched: number;
  validExtra: number;
  falsePositive: number;
  timecodeOk: number;
  costUsd: number;
  seconds: number;
  byCategory: Record<string, { total: number; found: number }>;
  missed: Note[];
  falsePositives: { note: Note; reasoning: string }[];
  extras: { note: Note; reasoning: string }[];
}

function parseTime(value: string | number): number {
  if (typeof value === "number") return value;
  const parts = value.trim().split(":").map(Number);
  return parts.reduce((total, part) => total * 60 + part, 0);
}

async function loadEpisodes() {
  const names = (await readdir(EXAMPLES, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name);
  const episodes = [];
  for (const name of names.sort()) {
    if (only && !only.includes(name)) continue;
    const dir = path.join(EXAMPLES, name);
    const files = await readdir(dir);
    const videoFile = files.find((f) => VIDEO_EXTENSIONS.includes(path.extname(f).toLowerCase()));
    if (!videoFile || !files.includes("notes.json")) {
      console.warn(`skipping ${name}: needs a video file and notes.json`);
      continue;
    }
    const raw = JSON.parse(await readFile(path.join(dir, "notes.json"), "utf8")) as StrategistNote[];
    const notes: Note[] = raw.map((n, i) => ({ id: `s${i + 1}`, time: parseTime(n.time), category: n.category ?? "unknown", description: n.description }));
    episodes.push({ name, video: path.join(dir, videoFile), notes });
  }
  return episodes;
}

function score(episode: string, mode: string, strategist: Note[], output: RunOutput, judgement: Judgement, seconds: number): Score {
  const review: Note[] = output.issues.map((i) => ({ id: i.id, time: i.time, category: i.category, description: i.description }));
  const strategistById = new Map(strategist.map((n) => [n.id, n]));
  const reviewById = new Map(review.map((n) => [n.id, n]));
  const shotOf = (t: number) => output.shots.findIndex((s: Shot) => t >= s.start && t < s.end);

  const matchedStrategist = new Set<string>();
  const matchedReview = new Set<string>();
  let timecodeOk = 0;
  for (const m of judgement.matches) {
    const s = strategistById.get(m.strategistId);
    const r = reviewById.get(m.reviewId);
    if (!s || !r || matchedStrategist.has(s.id)) continue;
    matchedStrategist.add(s.id);
    matchedReview.add(r.id);
    const sameShot = shotOf(s.time) >= 0 && shotOf(s.time) === shotOf(r.time);
    if (Math.abs(s.time - r.time) <= 2 || sameShot) timecodeOk++;
  }

  const labels = new Map(judgement.unmatchedReview.map((u) => [u.reviewId, u]));
  const falsePositives: Score["falsePositives"] = [];
  const extras: Score["extras"] = [];
  for (const note of review) {
    if (matchedReview.has(note.id)) continue;
    const label = labels.get(note.id);
    // A note the judge forgot to label counts against us.
    if (label?.label === "valid_extra") extras.push({ note, reasoning: label.reasoning });
    else falsePositives.push({ note, reasoning: label?.reasoning ?? "not labelled by the judge" });
  }

  const byCategory: Score["byCategory"] = {};
  for (const n of strategist) {
    const entry = (byCategory[n.category] ??= { total: 0, found: 0 });
    entry.total++;
    if (matchedStrategist.has(n.id)) entry.found++;
  }

  return {
    episode,
    mode,
    strategist: strategist.length,
    review: review.length,
    matched: matchedStrategist.size,
    validExtra: extras.length,
    falsePositive: falsePositives.length,
    timecodeOk,
    costUsd: output.usage.totalUsd,
    seconds,
    byCategory,
    missed: strategist.filter((n) => !matchedStrategist.has(n.id)),
    falsePositives,
    extras,
  };
}

const pct = (a: number, b: number) => (b ? `${Math.round((a / b) * 100)}%` : "–");

function report(scores: Score[], judgeCost: number): string {
  const lines: string[] = [];
  lines.push(`# Evaluation ${new Date().toISOString()}`, "");
  lines.push(`Models: ${Object.entries(MODELS).map(([k, v]) => `${k}=${v}`).join(", ")}`, "");
  lines.push("| Episode | Mode | Found | False positives | Valid extras | Timecodes | Cost | Time |", "|---|---|---|---|---|---|---|---|");
  for (const s of scores) {
    lines.push(`| ${s.episode} | ${s.mode} | ${s.matched}/${s.strategist} (${pct(s.matched, s.strategist)}) | ${s.falsePositive}/${s.review} (${pct(s.falsePositive, s.review)}) | ${s.validExtra} | ${pct(s.timecodeOk, s.matched)} | $${s.costUsd.toFixed(3)} | ${s.seconds.toFixed(0)} s |`);
  }
  for (const mode of modes) {
    const own = scores.filter((s) => s.mode === mode);
    if (!own.length) continue;
    const sum = (key: keyof Score) => own.reduce((t, s) => t + (s[key] as number), 0);
    lines.push(`| **all** | **${mode}** | **${sum("matched")}/${sum("strategist")} (${pct(sum("matched"), sum("strategist"))})** | **${sum("falsePositive")}/${sum("review")} (${pct(sum("falsePositive"), sum("review"))})** | ${sum("validExtra")} | ${pct(sum("timecodeOk"), sum("matched"))} | $${(sum("costUsd") / own.length).toFixed(3)} avg | ${(sum("seconds") / own.length).toFixed(0)} s avg |`);
  }
  lines.push("", `Judge cost: $${judgeCost.toFixed(3)}`, "");

  for (const s of scores) {
    lines.push(`## ${s.episode} — ${s.mode}`, "");
    lines.push("Recall by category: " + Object.entries(s.byCategory).map(([c, v]) => `${c} ${v.found}/${v.total}`).join(", "), "");
    lines.push("**Missed**", ...s.missed.map((n) => `- ${formatTime(n.time)} [${n.category}] ${n.description}`), "");
    lines.push("**False positives**", ...s.falsePositives.map((f) => `- ${formatTime(f.note.time)} [${f.note.category}] ${f.note.description} — _${f.reasoning}_`), "");
    lines.push("**Valid extras (check by hand)**", ...s.extras.map((f) => `- ${formatTime(f.note.time)} [${f.note.category}] ${f.note.description} — _${f.reasoning}_`), "");
  }
  return lines.join("\n");
}

const episodes = existsSync(EXAMPLES) ? await loadEpisodes() : [];
if (!episodes.length) {
  console.error("No episodes in examples/. Each needs a video file and notes.json.");
  process.exit(1);
}

const before = await remainingCredit();
const judgeUsage = new Usage();
const scores: Score[] = [];
for (const episode of episodes) {
  for (const mode of modes) {
    const workDir = path.join(RUNS, episode.name, mode);
    await mkdir(workDir, { recursive: true });
    process.stdout.write(`${episode.name} / ${mode} … `);
    const started = Date.now();
    const output = await runReview({ original: episode.video, workDir, cache: useCache, mode });
    const seconds = (Date.now() - started) / 1000;
    const review = output.issues.map((i) => ({ id: i.id, time: i.time, category: i.category, description: i.description }));
    const judgement = await judgeReview(episode.notes, review, output.shots, judgeUsage);
    const s = score(episode.name, mode, episode.notes, output, judgement, seconds);
    scores.push(s);
    await writeFile(path.join(workDir, "last-run.json"), JSON.stringify({ issues: output.issues, trace: output.trace, judgement, usage: output.usage.toJSON(), incomplete: output.incomplete }, null, 2));
    console.log(`found ${s.matched}/${s.strategist}, false positives ${s.falsePositive}/${s.review}, $${s.costUsd.toFixed(3)}${output.incomplete.length ? `, incomplete: ${output.incomplete.join("; ")}` : ""}`);
  }
}

const markdown = report(scores, judgeUsage.totalUsd);
const file = path.join(RUNS, `report-${new Date().toISOString().replace(/[:.]/g, "-")}.md`);
await writeFile(file, markdown);
console.log(`\n${markdown.split("\n## ")[0]}`);
const after = await remainingCredit();
if (before !== null && after !== null) console.log(`Spent this run: $${(before - after).toFixed(3)} · credit left: $${after.toFixed(2)}`);
console.log(`Report: ${file}`);
