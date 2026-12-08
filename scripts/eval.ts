import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { judgeReview, type Judgement, type Note } from "@/ai/agents/judge-agent";
import { MODELS } from "@/ai/models";
import { remainingCredit } from "@/ai/openrouter";
import { Usage } from "@/ai/usage";
import { SEVERITIES, STAGES, formatTime, type Severity, type Shot } from "@/domain/review";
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

/**
 * The eval set lives in examples/eval-set.json (local only: the episodes are internal material).
 * Each entry points at one cut of an episode: <dir>/v<version>.mp4 and the notes the strategists
 * left on that cut in <dir>/notes.json. Tags are ours, one per note in the same order: the category
 * we would file it under, or "x" for creative direction no reviewer can find in the video alone.
 */
interface EvalEntry {
  name: string;
  dir: string;
  version: number;
  split: "tune" | "holdout";
  tags: string[];
  /** Our hand label per note: c critical, h needs a human, s skippable. */
  severity?: string[];
}

interface StrategistFile {
  versions: { version: number; video: string; notes: { time: number; text: string }[] }[];
}

const TAGS: Record<string, string> = {
  vs: "visual_storytelling",
  pf: "performance",
  st: "story",
  vd: "visual_defect",
  cc: "character_consistency",
  co: "continuity",
  au: "audio",
  x: "creative",
};

const SEVERITY_TAGS: Record<string, Severity> = { c: "critical", h: "needs_human", s: "skippable" };

const split = flag("--split") ?? "tune";

interface Score {
  episode: string;
  mode: string;
  strategist: number;
  detectable: number;
  detectableFound: number;
  review: number;
  matched: number;
  validExtra: number;
  falsePositive: number;
  timed: number;
  timecodeOk: number;
  costUsd: number;
  seconds: number;
  byCategory: Record<string, { total: number; found: number }>;
  missed: Note[];
  falsePositives: { note: Note; reasoning: string }[];
  extras: { note: Note; reasoning: string }[];
  severityPairs: { ours: Severity; theirs: Severity }[];
  /** Our notes by severity: how many, how many matched a strategist note, how many the judge called false positives. */
  bySeverity: Record<Severity, { notes: number; matched: number; falsePositive: number }>;
  timings: RunOutput["timings"];
  modelSeconds: Record<string, { calls: number; seconds: number }>;
}

async function loadEpisodes() {
  const set = JSON.parse(await readFile(path.join(EXAMPLES, "eval-set.json"), "utf8")) as { episodes: EvalEntry[] };
  const episodes = [];
  for (const entry of set.episodes) {
    if (only ? !only.includes(entry.name) : split !== "all" && entry.split !== split) continue;
    const dir = path.join(EXAMPLES, entry.dir);
    const file = JSON.parse(await readFile(path.join(dir, "notes.json"), "utf8")) as StrategistFile;
    const version = file.versions.find((v) => v.version === entry.version);
    if (!version) throw new Error(`${entry.name}: no version ${entry.version} in notes.json`);
    if (version.notes.length !== entry.tags.length) throw new Error(`${entry.name}: ${version.notes.length} notes but ${entry.tags.length} tags`);
    if (entry.severity && entry.severity.length !== entry.tags.length) throw new Error(`${entry.name}: ${entry.severity.length} severity labels but ${entry.tags.length} notes`);
    const notes: Note[] = version.notes.map((n, i) => ({
      id: `s${i + 1}`,
      time: n.time,
      category: TAGS[entry.tags[i]] ?? "unknown",
      description: n.text.replace(/\s+/g, " ").trim(),
    }));
    const severity = new Map(notes.flatMap((n, i) => (entry.severity?.[i] && SEVERITY_TAGS[entry.severity[i]] ? [[n.id, SEVERITY_TAGS[entry.severity[i]]] as const] : [])));
    episodes.push({ name: entry.name, video: path.join(dir, version.video), notes, severity });
  }
  return episodes;
}

function score(episode: string, mode: string, strategist: Note[], labels: Map<string, Severity>, output: RunOutput, judgement: Judgement, seconds: number): Score {
  const review: Note[] = output.issues.map((i) => ({ id: i.id, time: i.time, category: i.category, description: i.description }));
  const strategistById = new Map(strategist.map((n) => [n.id, n]));
  const reviewById = new Map(review.map((n) => [n.id, n]));
  const shotOf = (t: number) => output.shots.findIndex((s: Shot) => t >= s.start && t < s.end);

  const matchedStrategist = new Set<string>();
  const matchedReview = new Set<string>();
  const severityPairs: Score["severityPairs"] = [];
  const severityOf = new Map(output.issues.map((i) => [i.id, i.severity]));
  let timed = 0;
  let timecodeOk = 0;
  for (const m of judgement.matches) {
    const s = strategistById.get(m.strategistId);
    const r = reviewById.get(m.reviewId);
    if (!s || !r || matchedStrategist.has(s.id)) continue;
    matchedStrategist.add(s.id);
    matchedReview.add(r.id);
    const theirs = labels.get(s.id);
    const ours = severityOf.get(r.id);
    if (theirs && ours) severityPairs.push({ ours, theirs });
    if (s.time == null || r.time == null) continue;
    timed++;
    const sameShot = shotOf(s.time) >= 0 && shotOf(s.time) === shotOf(r.time);
    if (Math.abs(s.time - r.time) <= 2 || sameShot) timecodeOk++;
  }

  const verdicts = new Map(judgement.unmatchedReview.map((u) => [u.reviewId, u]));
  const falsePositives: Score["falsePositives"] = [];
  const extras: Score["extras"] = [];
  const bySeverity = Object.fromEntries(SEVERITIES.map((sv) => [sv, { notes: 0, matched: 0, falsePositive: 0 }])) as Score["bySeverity"];
  for (const note of review) {
    const tier = bySeverity[severityOf.get(note.id)!];
    tier.notes++;
    if (matchedReview.has(note.id)) {
      tier.matched++;
      continue;
    }
    const label = verdicts.get(note.id);
    // A note the judge forgot to label counts against us.
    if (label?.label === "valid_extra") extras.push({ note, reasoning: label.reasoning });
    else {
      falsePositives.push({ note, reasoning: label?.reasoning ?? "not labelled by the judge" });
      tier.falsePositive++;
    }
  }

  const byCategory: Score["byCategory"] = {};
  for (const n of strategist) {
    const entry = (byCategory[n.category] ??= { total: 0, found: 0 });
    entry.total++;
    if (matchedStrategist.has(n.id)) entry.found++;
  }

  const detectable = strategist.filter((n) => n.category !== "creative");
  return {
    episode,
    mode,
    strategist: strategist.length,
    detectable: detectable.length,
    detectableFound: detectable.filter((n) => matchedStrategist.has(n.id)).length,
    review: review.length,
    matched: matchedStrategist.size,
    validExtra: extras.length,
    falsePositive: falsePositives.length,
    timed,
    timecodeOk,
    costUsd: output.usage.totalUsd,
    seconds,
    byCategory,
    missed: strategist.filter((n) => !matchedStrategist.has(n.id)),
    falsePositives,
    extras,
    severityPairs,
    bySeverity,
    timings: output.timings,
    modelSeconds: Object.fromEntries([...output.usage.stages].map(([k, v]) => [k, { calls: v.calls, seconds: v.seconds }])),
  };
}

const when = (time: number | null) => (time == null ? "whole" : formatTime(time));
const pct = (a: number, b: number) => (b ? `${Math.round((a / b) * 100)}%` : "–");

function report(scores: Score[], judgeCost: number): string {
  const lines: string[] = [];
  lines.push(`# Evaluation ${new Date().toISOString()}`, "");
  lines.push(`Models: ${Object.entries(MODELS).map(([k, v]) => `${k}=${v}`).join(", ")}`, "");
  lines.push("| Episode | Mode | Found (detectable) | Found (all) | False positives | Valid extras | Timecodes | Cost | Time |", "|---|---|---|---|---|---|---|---|---|");
  for (const s of scores) {
    lines.push(`| ${s.episode} | ${s.mode} | ${s.detectableFound}/${s.detectable} (${pct(s.detectableFound, s.detectable)}) | ${s.matched}/${s.strategist} (${pct(s.matched, s.strategist)}) | ${s.falsePositive}/${s.review} (${pct(s.falsePositive, s.review)}) | ${s.validExtra} | ${pct(s.timecodeOk, s.timed)} | $${s.costUsd.toFixed(3)} | ${s.seconds.toFixed(0)} s |`);
  }
  for (const mode of modes) {
    const own = scores.filter((s) => s.mode === mode);
    if (!own.length) continue;
    const sum = (key: keyof Score) => own.reduce((t, s) => t + (s[key] as number), 0);
    lines.push(`| **all** | **${mode}** | **${sum("detectableFound")}/${sum("detectable")} (${pct(sum("detectableFound"), sum("detectable"))})** | ${sum("matched")}/${sum("strategist")} (${pct(sum("matched"), sum("strategist"))}) | **${sum("falsePositive")}/${sum("review")} (${pct(sum("falsePositive"), sum("review"))})** | ${sum("validExtra")} | ${pct(sum("timecodeOk"), sum("timed"))} | $${(sum("costUsd") / own.length).toFixed(3)} avg | ${(sum("seconds") / own.length).toFixed(0)} s avg |`);
  }
  lines.push("", `Judge cost: $${judgeCost.toFixed(3)}`, "");

  const piped = scores.filter((s) => s.mode === "pipeline");
  if (piped.length) lines.push(...severityReport(piped), ...timingReport(piped));

  for (const s of scores) {
    lines.push(`## ${s.episode} — ${s.mode}`, "");
    lines.push("Recall by category: " + Object.entries(s.byCategory).map(([c, v]) => `${c} ${v.found}/${v.total}`).join(", "), "");
    lines.push("**Missed**", ...s.missed.map((n) => `- ${when(n.time)} [${n.category}] ${n.description}`), "");
    lines.push("**False positives**", ...s.falsePositives.map((f) => `- ${when(f.note.time)} [${f.note.category}] ${f.note.description} — _${f.reasoning}_`), "");
    lines.push("**Valid extras (check by hand)**", ...s.extras.map((f) => `- ${when(f.note.time)} [${f.note.category}] ${f.note.description} — _${f.reasoning}_`), "");
  }
  return lines.join("\n");
}

const SHORT: Record<Severity, string> = { critical: "C", needs_human: "H", skippable: "S" };

function severityReport(scores: Score[]): string[] {
  const pairs = scores.flatMap((s) => s.severityPairs);
  const agree = pairs.filter((p) => p.ours === p.theirs).length;
  const lines = ["## Severity", ""];
  lines.push("Our notes by severity: how many matched a strategist note, and how many the judge called false positives.", "");
  lines.push("| Severity | Notes | Matched | False positives |", "|---|---|---|---|");
  for (const sv of SEVERITIES) {
    const sum = (k: "notes" | "matched" | "falsePositive") => scores.reduce((t, s) => t + s.bySeverity[sv][k], 0);
    lines.push(`| ${sv} | ${sum("notes")} | ${sum("matched")} | ${sum("falsePositive")} (${pct(sum("falsePositive"), sum("notes"))}) |`);
  }
  lines.push("", `Matched notes with a hand label: ${pairs.length}. Our severity equals the label on ${agree} (${pct(agree, pairs.length)}). Rows are ours, columns the label:`, "");
  lines.push("| ours | C | H | S |", "|---|---|---|---|");
  for (const ours of SEVERITIES) {
    lines.push(`| ${SHORT[ours]} | ${SEVERITIES.map((theirs) => pairs.filter((p) => p.ours === ours && p.theirs === theirs).length).join(" | ")} |`);
  }
  const ourCritical = pairs.filter((p) => p.ours === "critical");
  const theirCritical = pairs.filter((p) => p.theirs === "critical");
  const hit = (list: typeof pairs) => list.filter((p) => p.ours === "critical" && p.theirs === "critical").length;
  lines.push("", `Critical precision (our critical notes labelled critical): ${hit(ourCritical)}/${ourCritical.length} (${pct(hit(ourCritical), ourCritical.length)}). Critical recall (labelled-critical notes we called critical): ${hit(theirCritical)}/${theirCritical.length} (${pct(hit(theirCritical), theirCritical.length)}).`, "");
  return lines;
}

function timingReport(scores: Score[]): string[] {
  const keys = STAGES.map((s) => s.key).filter((k) => scores.some((s) => s.timings[k]));
  const lines = ["## Time", "", "When each stage finished, in seconds from the start of the review (stages overlap).", ""];
  lines.push(`| Episode | ${keys.join(" | ")} |`, `|---|${keys.map(() => "---").join("|")}|`);
  for (const s of scores) lines.push(`| ${s.episode} | ${keys.map((k) => s.timings[k]?.end.toFixed(0) ?? "–").join(" | ")} |`);
  const stages = [...new Set(scores.flatMap((s) => Object.keys(s.modelSeconds)))];
  lines.push("", "Waiting on models per stage: calls / seconds summed over calls (parallel calls overlap, so the sum is more than the wall time).", "");
  lines.push(`| Episode | ${stages.join(" | ")} |`, `|---|${stages.map(() => "---").join("|")}|`);
  for (const s of scores) lines.push(`| ${s.episode} | ${stages.map((k) => (s.modelSeconds[k] ? `${s.modelSeconds[k].calls} / ${s.modelSeconds[k].seconds.toFixed(0)} s` : "–")).join(" | ")} |`);
  lines.push("");
  return lines;
}

const episodes = existsSync(EXAMPLES) ? await loadEpisodes() : [];
if (!episodes.length) {
  console.error("No episodes selected. Check examples/eval-set.json, --split (tune, holdout, all) and --only.");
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
    const s = score(episode.name, mode, episode.notes, episode.severity, output, judgement, seconds);
    scores.push(s);
    await writeFile(path.join(workDir, "last-run.json"), JSON.stringify({ issues: output.issues, trace: output.trace, cast: output.cast, judgement, usage: output.usage.toJSON(), timings: output.timings, incomplete: output.incomplete }, null, 2));
    console.log(`found ${s.detectableFound}/${s.detectable} detectable (${s.matched}/${s.strategist} all), false positives ${s.falsePositive}/${s.review}, $${s.costUsd.toFixed(3)}${output.incomplete.length ? `, incomplete: ${output.incomplete.join("; ")}` : ""}`);
  }
}

const markdown = report(scores, judgeUsage.totalUsd);
const file = path.join(RUNS, `report-${new Date().toISOString().replace(/[:.]/g, "-")}.md`);
await writeFile(file, markdown);
console.log(`\n${markdown.split("\n## ")[0]}`);
const after = await remainingCredit();
if (before !== null && after !== null) console.log(`Spent this run: $${(before - after).toFixed(3)} · credit left: $${after.toFixed(2)}`);
console.log(`Report: ${file}`);
