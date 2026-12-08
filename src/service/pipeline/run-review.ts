import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { judgeAudioFinding } from "@/ai/agents/audio-agent";
import { dialogueChunks, listenToLines, type LineRead, type SpokenLine } from "@/ai/agents/listen-agent";
import { baselineReview } from "@/ai/agents/baseline-agent";
import { groupDuplicates } from "@/ai/agents/merge-agent";
import { clamp01, normalizeBox, type ModelCandidate } from "@/ai/agents/shared";
import { verifyWithClip, verifyWithImages, type EvidenceImage, type Verdict } from "@/ai/agents/verify-agent";
import { PERFORMANCE_ASPECTS, judgeStory } from "@/ai/agents/story-agent";
import { watchEpisode, type WatchResult } from "@/ai/agents/watch-agent";
import { reviewWindow, type ShotRead, type WindowFinding } from "@/ai/agents/window-agent";
import { MODELS } from "@/ai/models";
import { OutOfCreditError } from "@/ai/openrouter";
import { Usage } from "@/ai/usage";
import { SEVERITY_RANK, type Candidate, type Category, type Issue, type Severity, type Shot, type StageKey, type StageState, type VideoInfo } from "@/domain/review";
import { cropRegion, extractClip, extractWav, imageSize, parseSceneScores, prepareCopies, probe } from "@/media/ffmpeg";
import { numberOr } from "@/service/config";
import { measureAudio } from "@/service/pipeline/audio";
import { describePacing, measurePacing } from "@/service/pipeline/pacing";
import { cached } from "@/service/pipeline/cache";
import { checkCharacters } from "@/service/pipeline/characters";
import { extractEvidence, frameAt, shotGrids, type FrameGrid, type ShotEvidence } from "@/service/pipeline/evidence";
import { mapSettled } from "@/service/pipeline/limit";
import { detectShots, shotAt, DEFAULT_SHOT_OPTIONS } from "@/service/pipeline/shots";

export const THRESHOLDS = {
  preVerify: numberOr(process.env.PRE_VERIFY_MIN, 0.3),
  keep: numberOr(process.env.KEEP_MIN, 0.6),
  sure: numberOr(process.env.VERIFY_SURE, 0.8),
  story: numberOr(process.env.STORY_MIN, 0.7),
  /** Judgement calls (storytelling, performance, pacing) are kept on the scanner's own confidence. */
  subjective: numberOr(process.env.SUBJECTIVE_MIN, 0.6),
  /** Judgement calls between this and `subjective` are kept, but only as notes for a person to decide. */
  needsHuman: numberOr(process.env.NEEDS_HUMAN_MIN, 0.5),
  /** A note is critical only with at least this confidence; below it, a person decides. */
  critical: numberOr(process.env.CRITICAL_MIN, 0.8),
  maxStoryNotes: 4,
  /** At most one note per this many seconds of runtime, the strongest first. */
  noteEvery: numberOr(process.env.NOTE_EVERY_S, 2),
  maxNotes: numberOr(process.env.MAX_NOTES, 40),
};

/** Shots per sequence call, and the overlap that lets every cut be seen from both sides once. */
const WINDOW = { size: 8, overlap: 1 };

/** Objective findings: verified against their evidence before they become notes. */
const VISUAL = new Set(["character_consistency", "continuity", "visual_defect", "other"]);
/** Judgement calls a second model cannot settle better than the first; their cutoff is tuned on the examples instead. */
const SUBJECTIVE = new Set(["visual_storytelling", "performance", "story"]);

export interface RunOptions {
  original: string;
  workDir: string;
  cache: boolean;
  mode?: "pipeline" | "baseline";
  onStage?: (stage: StageKey, state: StageState, message?: string) => void;
}

export interface RunOutput {
  video: VideoInfo;
  shots: Shot[];
  issues: Issue[];
  usage: Usage;
  incomplete: string[];
  proxy: string;
  trace: { candidate: Candidate; verdict: Verdict | null }[];
  cast: string[];
  /** Seconds from the start of the review when each stage started and finished. */
  timings: Partial<Record<StageKey, StageTiming>>;
}

export interface StageTiming {
  start: number;
  end: number;
}

export async function runReview(options: RunOptions): Promise<RunOutput> {
  const { original, workDir } = options;
  const usage = new Usage();
  const incomplete: string[] = [];
  const startedAt = performance.now();
  const timings: Partial<Record<StageKey, StageTiming>> = {};
  const now = () => (performance.now() - startedAt) / 1000;
  const set = (stage: StageKey, state: StageState, message?: string) => {
    if (state === "running" && !timings[stage]) timings[stage] = { start: now(), end: now() };
    if ((state === "done" || state === "failed") && timings[stage]) timings[stage].end = now();
    options.onStage?.(stage, state, message);
  };
  const cacheDir = options.cache ? path.join(workDir, "cache") : null;
  const frames = path.join(workDir, "frames");
  await mkdir(frames, { recursive: true });

  set("prepare", "running");
  const video = await probe(original);
  const fileKey = await sha1(original);
  const proxy = path.join(workDir, "proxy.mp4");
  const watchCopy = path.join(workDir, "watch.mp4");
  const scoresFile = path.join(workDir, "scenes.txt");
  const source = path.join(workDir, "source.sha1");
  let scores = options.cache && (await readText(source)) === fileKey && (await exists(proxy)) && (await exists(watchCopy)) ? await readText(scoresFile) : null;
  if (!scores) {
    scores = await prepareCopies(original, { proxy, watch: watchCopy }, video.hasAudio);
    await writeFile(scoresFile, scores);
    await writeFile(source, fileKey);
  }
  set("prepare", "done");

  set("shots", "running");
  const shots = detectShots(parseSceneScores(scores), video.duration, DEFAULT_SHOT_OPTIONS);
  set("shots", "done", `${shots.length} shots`);
  const shotKey = [fileKey, shots.map((s) => [s.start, s.end])];

  if (options.mode === "baseline") {
    set("watch", "running");
    const found = await cached(cacheDir, "baseline", [shotKey, MODELS.watch], usage, (u) => baselineReview(watchCopy, u));
    set("watch", "done");
    const issues = found
      .map((c, i): Issue => ({ id: `n${i + 1}`, time: clampTime(c.time, video.duration), category: c.category, severity: c.severity, description: c.description, confidence: clamp01(c.confidence), source: "baseline" }))
      .sort((a, b) => a.time - b.time);
    return { video, shots, issues, usage, incomplete, proxy, trace: [], cast: [], timings };
  }

  const stop = new AbortController();
  const signal = stop.signal;
  const fatal = (e: unknown) => {
    if (e instanceof OutOfCreditError) {
      stop.abort(e);
      return true;
    }
    return false;
  };
  const stage = async <T>(key: StageKey, fallback: T, fn: () => Promise<T>): Promise<T> => {
    set(key, "running");
    try {
      const value = await fn();
      set(key, "done");
      return value;
    } catch (error) {
      if (error instanceof OutOfCreditError) {
        // Tell the other stages to stop taking work; each call would only get another 402.
        stop.abort(error);
        throw error;
      }
      incomplete.push(key);
      set(key, "failed", (error as Error).message);
      return fallback;
    }
  };
  const noteErrors = (key: StageKey, errors: string[], total: number) => {
    if (!errors.length) return;
    // Every call failing means the stage did not run, not that it found nothing.
    if (errors.length === total) throw new Error(errors[0]);
    incomplete.push(`${key}: ${errors.length} of ${total} calls failed (${errors[0].slice(0, 160)})`);
  };

  // The whole-episode watch needs only the watch copy and the cuts, and three stages wait on it, so it starts first.
  const watching = stage<WatchResult | null>("watch", null, () =>
    cached(cacheDir, "watch", [shotKey, MODELS.watch], usage, (u) => watchEpisode(watchCopy, shots, u)).then((w) => repairClockTimes(w, video.duration)),
  );
  const evidenceReady = (async () => {
    set("evidence", "running");
    const extracted = await extractEvidence(proxy, shots, video.duration, frames);
    set("evidence", "done");
    return extracted;
  })();
  // Handled where it is awaited; this only keeps an early failure from being reported as unhandled.
  evidenceReady.catch(() => undefined);

  let cast: string[] = [];
  const characters = stage<Candidate[]>("characters", [], async () => {
    const evidence = await evidenceReady;
    const result = await cached(cacheDir, "characters", [shotKey, MODELS.census, MODELS.scan], usage, (u) =>
      checkCharacters(evidence, path.join(frames, "people"), u, signal),
    );
    for (const message of result.errors) incomplete.push(`characters: ${message}`);
    cast = result.cast ?? [];
    return result.candidates;
  });
  const sequences = stage<Candidate[]>("windows", [], async () => {
    const evidence = await evidenceReady;
    // The sequence review reads better with the story and the dialogue; without them it still runs.
    const watched = await watching.catch(() => null);
    const transcript = watched?.transcript ?? [];
    const groups = sequenceWindows(evidence);
    const { results, errors } = await mapSettled(groups, 12, (group) => {
      const from = group[0].shot.start - 1;
      const to = group[group.length - 1].shot.end + 1;
      const lines = transcript
        .filter((l) => l.end >= from && l.start <= to)
        .map((l) => `${l.start.toFixed(1)}-${l.end.toFixed(1)}s ${l.speaker}: ${l.line}`);
      const context = { totalShots: shots.length, duration: video.duration, summary: watched?.summary ?? "", lines };
      return cached(cacheDir, "windows", [shotKey, MODELS.scan, group[0].shot.index, group.length, context], usage, (u) => reviewWindow(group, context, u));
    }, fatal, signal);
    noteErrors("windows", errors, groups.length);
    const found = results.flatMap((r, i) => (r?.findings ?? []).map((f) => windowCandidate(f, groups[i], video.duration)));
    // Overlapping windows read the shared shot twice; the first reading counts.
    const reads = new Map<number, ShotRead>();
    for (const r of results) for (const read of r?.shots ?? []) if (!reads.has(read.shot - 1)) reads.set(read.shot - 1, read);
    return [...found, ...shotCraftCandidates(reads, evidence, found)];
  });
  const audio = stage<Issue[]>("audio", [], async () => {
    if (!video.hasAudio) {
      return [{ id: "", time: 0, category: "audio", severity: "critical", description: "The episode has no audio track at all.", confidence: 1, source: "audio:measured" } satisfies Issue];
    }
    const findings = await measureAudio(proxy, shots, video.duration);
    const { results, errors } = await mapSettled(findings, 8, async (finding, index): Promise<Issue | null> => {
      const start = Math.max(0, finding.time - 3);
      // Two findings can share a time (a jump and a cut-off at the same cut): one file each.
      const clip = path.join(frames, `audio-${index}-${finding.kind}.wav`);
      await extractWav(proxy, clip, { start, duration: 6 });
      const judged = await cached(cacheDir, "audio", [fileKey, MODELS.watch, finding], usage, (u) => judgeAudioFinding(clip, start, finding, u));
      if (!judged.isProblem || judged.confidence < THRESHOLDS.keep) return null;
      return { id: "", time: finding.time, category: "audio", severity: judgementSeverity(judged.severity, judged.confidence), description: judged.description, confidence: clamp01(judged.confidence), source: `audio:${finding.kind}` } satisfies Issue;
    }, fatal, signal);
    noteErrors("audio", errors, findings.length);
    return results.filter((r): r is Issue => r !== null);
  });
  const story = stage<Issue[]>("story", [], async () => {
    const watched = await watching;
    if (!watched) throw new Error("needs the watch stage");
    const measured = describePacing(measurePacing(watched.transcript, shots, video.duration), video.duration);
    const result = await cached(cacheDir, "story", [shotKey, MODELS.story, measured], usage, (u) => judgeStory(watchCopy, watched.summary, watched.transcript, measured, u));
    const fix = clockToSeconds(result.issues.map((i) => i.time), video.duration);
    if (fix) for (const issue of result.issues) issue.time = fix(issue.time);
    const performance = result.issues.filter((i) => PERFORMANCE_ASPECTS.includes(i.aspect) && i.confidence >= THRESHOLDS.needsHuman);
    const storyNotes = result.issues
      .filter((i) => !PERFORMANCE_ASPECTS.includes(i.aspect) && i.confidence >= THRESHOLDS.story)
      .sort((a, b) => b.confidence - a.confidence)
      .slice(0, THRESHOLDS.maxStoryNotes);
    const category = (aspect: string): Category => (PERFORMANCE_ASPECTS.includes(aspect) ? "performance" : "story");
    return [...storyNotes, ...performance].map((i): Issue => ({ id: "", time: clampTime(i.time, video.duration), category: category(i.aspect), severity: subjectiveSeverity(i.severity, i.confidence), description: i.description, confidence: clamp01(i.confidence), source: `story:${i.aspect}` }));
  });
  const listened = stage<Issue[]>("listen", [], async () => {
    const watched = await watching;
    if (!watched) throw new Error("needs the watch stage");
    if (!video.hasAudio || !watched.transcript.length) return [];
    const chunks = dialogueChunks(watched.transcript);
    const { results, errors } = await mapSettled(chunks, 8, async (lines, index) => {
      const start = Math.max(0, lines[0].start - 0.5);
      const end = Math.min(video.duration, lines[lines.length - 1].end + 1);
      const clip = path.join(frames, `lines-${index}.mp4`);
      await extractClip(watchCopy, start, end - start, clip);
      const result = await cached(cacheDir, "listen", [fileKey, MODELS.watch, start, lines], usage, (u) => listenToLines(clip, start, lines, watched.summary, u));
      return lineIssues(lines, result.lines, result.notes, video.duration);
    }, fatal, signal);
    noteErrors("listen", errors, chunks.length);
    return results.flatMap((r) => r ?? []);
  });

  const grids = new Map<number, ReturnType<typeof shotGrids>>();
  const gridsOf = (shot: Shot) => {
    if (!grids.has(shot.index)) grids.set(shot.index, shotGrids(proxy, shot, frames));
    return grids.get(shot.index)!;
  };
  const verifyBatch = async (candidates: Candidate[]) => {
    if (!candidates.length) return { verdicts: [] as Verdict[], errors: [] as string[], total: 0 };
    set("verify", "running");
    const evidence = await evidenceReady;
    const groups = [
      ...visualGroups(candidates.filter((c) => VISUAL.has(c.category)), evidence, proxy, frames, gridsOf),
      ...clipGroups(candidates.filter((c) => c.category === "audio")),
    ];
    const { results, errors } = await mapSettled(groups, 10, async (group, index) => {
      if (group.kind === "clip") {
        const clip = path.join(frames, `clip-${group.candidates[0].id}-${index}.mp4`);
        await extractClip(proxy, group.start, group.duration, clip);
        return cached(cacheDir, "verify-clip", [fileKey, MODELS.verifyStrong, group.start, group.candidates.map(key)], usage, (u) =>
          verifyWithClip(group.candidates, clip, group.start, u),
        );
      }
      const images = await group.images();
      const first = await cached(cacheDir, "verify", [shotKey, MODELS.verify, group.candidates.map(key)], usage, (u) =>
        verifyWithImages(group.candidates, images, group.context, u),
      );
      const settled = new Map(first.filter((v) => v.confidence >= THRESHOLDS.sure).map((v) => [v.id, v]));
      const unsure = group.candidates.filter((c) => !settled.has(c.id));
      if (!unsure.length) return first;
      const second = await cached(cacheDir, "verify-strong", [shotKey, MODELS.verifyStrong, unsure.map(key)], usage, (u) =>
        verifyWithImages(unsure, images, group.context, u, MODELS.verifyStrong),
      );
      return [...settled.values(), ...second];
    }, fatal, signal);
    return { verdicts: results.flatMap((r) => r ?? []), errors, total: groups.length };
  };
  const forVerification = (candidates: Candidate[], prefix: string) =>
    candidates.filter((c) => c.confidence >= THRESHOLDS.preVerify).map((c, i) => ({ ...c, id: `${prefix}${i + 1}` }));

  const characterChecks = characters.then((found) => {
    const candidates = forVerification(found, "k");
    return verifyBatch(candidates).then((checked) => ({ candidates, ...checked }));
  });
  const otherChecks = Promise.all([watching, sequences]).then(([watch, seq]) => {
    // Clamp before looking up the shot: an out-of-range time would otherwise land in the last shot.
    const watchCandidates = (watch?.issues ?? []).map((c) => {
      const before = c.before != null && Number.isFinite(c.before) ? clampTime(c.before, video.duration) : null;
      const beforeShot = before != null ? shotAt(shots, before).index : null;
      return { ...toCandidate(c, "watch", shotAt(shots, clampTime(c.time, video.duration)).index, beforeShot, video.duration), before };
    });
    const candidates = [...forVerification(seq, "q"), ...forVerification(watchCandidates, "w")];
    return verifyBatch(candidates).then((checked) => ({ candidates, ...checked }));
  });

  // Wait for everything to settle before failing, so nothing still runs when the review is released.
  const settled = await Promise.allSettled([watching, characters, sequences, audio, story, listened, characterChecks, otherChecks, evidenceReady]);
  const failure = settled.find((s): s is PromiseRejectedResult => s.status === "rejected");
  if (failure) throw failure.reason;
  const [checkedCharacters, checkedOthers] = [await characterChecks, await otherChecks];

  if (["watch", "characters", "windows"].every((k) => incomplete.includes(k))) {
    throw new Error("Every visual check failed; see the stage errors above.");
  }

  const all = [...checkedCharacters.candidates, ...checkedOthers.candidates];
  const verdicts = await stage<Map<string, Verdict>>("verify", new Map(), async () => {
    noteErrors("verify", [...checkedCharacters.errors, ...checkedOthers.errors], checkedCharacters.total + checkedOthers.total);
    return new Map([...checkedCharacters.verdicts, ...checkedOthers.verdicts].map((v) => [v.id, v]));
  });

  // Unverified candidates are not shown: without the verifier half of them would be wrong.
  if (incomplete.includes("verify")) throw new Error("Verification failed, so no finding can be trusted.");

  const trace = all.map((candidate) => ({ candidate, verdict: verdicts.get(candidate.id) ?? null }));
  const kept: Issue[] = [];
  for (const { candidate, verdict } of trace) {
    if (SUBJECTIVE.has(candidate.category)) {
      if (candidate.confidence < THRESHOLDS.needsHuman) continue;
      // A note code wrote from the shot readings has a fixed confidence, so its severity is set where it is written.
      const severity = candidate.source.startsWith("windows:") ? candidate.severity : subjectiveSeverity(candidate.severity, candidate.confidence);
      kept.push({ id: candidate.id, time: candidate.time, category: candidate.category, severity, description: candidate.description, confidence: candidate.confidence, source: candidate.source });
      continue;
    }
    if (!verdict || verdict.verdict !== "real" || verdict.confidence < THRESHOLDS.keep) continue;
    const shot = shots[candidate.shot];
    // The verifier may refine the time, but only within the shot the evidence came from.
    const time = Number.isFinite(verdict.time) && shot && verdict.time >= shot.start - 0.5 && verdict.time <= shot.end + 0.5 ? verdict.time : candidate.time;
    kept.push({ id: candidate.id, time: clampTime(time, video.duration), category: candidate.category, severity: verifiedSeverity(verdict.severity, candidate.severity, verdict.confidence), description: verdict.description, confidence: clamp01(verdict.confidence), source: candidate.source });
  }
  kept.push(...(await story).map((s, i) => ({ ...s, id: `s${i + 1}` })));
  kept.push(...(await audio).map((a, i) => ({ ...a, id: `a${i + 1}` })));
  kept.push(...(await listened).map((l, i) => ({ ...l, id: `l${i + 1}` })));

  const merged = await stage<Issue[]>("merge", kept, async () => {
    if (kept.length < 2) return kept;
    const groups = await cached(cacheDir, "merge", [MODELS.merge, kept.map((k) => [k.id, k.time, k.description])], usage, (u) => groupDuplicates(kept, u));
    return applyGroups(kept, groups);
  });

  const cap = Math.min(THRESHOLDS.maxNotes, Math.max(5, Math.ceil(video.duration / THRESHOLDS.noteEvery)));
  const issues = merged
    .sort((a, b) => rank(b) - rank(a))
    .slice(0, cap)
    .sort((a, b) => a.time - b.time)
    .map((issue, i) => ({ ...issue, id: `n${i + 1}` }));

  return { video, shots, issues, usage, incomplete, proxy, trace, cast, timings };
}

function toCandidate(c: ModelCandidate, source: string, shot: number, otherShot: number | null, duration: number): Candidate {
  return {
    id: "",
    time: clampTime(c.time, duration),
    category: c.category,
    severity: c.severity,
    description: c.description,
    confidence: clamp01(c.confidence),
    source,
    shot,
    otherShot,
    box: normalizeBox(c.box),
  };
}

const key = (c: Candidate) => [c.source, c.time, c.description];

/**
 * A video model sometimes writes 1:16.5 as 116.5 once past the first minute, which puts every later
 * line and note up to a minute too late. When times run past the end of the episode and all of them
 * read as minutes and seconds (no value from 60 to 99, the seconds part under 60), convert them back.
 */
export function clockToSeconds(times: number[], duration: number): ((t: number) => number) | null {
  const finite = times.filter((t) => Number.isFinite(t));
  if (!finite.length || Math.max(...finite) <= duration + 1) return null;
  const asClock = (t: number) => (t < 60 ? t : Math.floor(t / 100) * 60 + (t % 100));
  const readsAsClock = finite.every((t) => t < 60 || (t >= 100 && t % 100 < 60));
  if (!readsAsClock || Math.max(...finite.map(asClock)) > duration + 1) return null;
  return asClock;
}

function repairClockTimes(watch: WatchResult, duration: number): WatchResult {
  // The transcript and the issues are written separately and can slip independently.
  const lineFix = clockToSeconds(watch.transcript.flatMap((l) => [l.start, l.end]), duration);
  const issueFix = clockToSeconds(watch.issues.flatMap((i) => [i.time, ...(i.before != null ? [i.before] : [])]), duration);
  const transcript = lineFix ? watch.transcript.map((l) => ({ ...l, start: lineFix(l.start), end: lineFix(l.end) })) : watch.transcript;
  const issues = issueFix ? watch.issues.map((i) => ({ ...i, time: issueFix(i.time), before: i.before != null ? issueFix(i.before) : i.before })) : watch.issues;
  return { ...watch, transcript: transcript.filter((l) => l.start < duration), issues };
}

/**
 * Notes on spoken lines: the listener's own notes, plus a note code writes from a line's labels
 * when the listener flagged a problem but wrote nothing for it (confidence just above the cutoff).
 */
export function lineIssues(lines: SpokenLine[], reads: LineRead[], notes: { line: number; category: "performance" | "audio"; severity: Severity; description: string; confidence: number }[], duration: number): Issue[] {
  const out: Issue[] = [];
  const at = (n: number) => lines[n - 1];
  const noted = new Set<number>();
  for (const note of notes) {
    const line = at(note.line);
    if (!line || note.confidence < THRESHOLDS.needsHuman) continue;
    noted.add(note.line);
    out.push({ id: "", time: clampTime(line.start, duration), category: note.category, severity: subjectiveSeverity(note.severity, note.confidence), description: note.description, confidence: clamp01(note.confidence), source: "listen" });
  }
  for (const read of reads) {
    const line = at(read.line);
    if (!line || noted.has(read.line)) continue;
    const quote = `${line.speaker}'s "${line.line.length > 50 ? `${line.line.slice(0, 50)}…` : line.line}"`;
    const problem =
      read.audible === "hard_to_hear" ? { category: "audio" as const, severity: "critical" as const, text: `${quote} is hard to hear: bring the voice up over the music and effects.` }
      : read.voice === "robotic" ? { category: "performance" as const, severity: "critical" as const, text: `${quote} sounds robotic, like text-to-speech; it needs a natural read.` }
      : read.emotion !== "fits" || read.delivery <= 2 ? { category: "performance" as const, severity: read.emotion === "wrong" && read.delivery <= 1 ? ("critical" as const) : ("needs_human" as const), text: `${quote} sounds ${read.heard}, but the moment calls for ${read.moment}.` }
      : read.accent === "off" ? { category: "audio" as const, severity: "critical" as const, text: `${quote} is spoken in an accent that doesn't fit the character.` }
      : read.timing !== "ok" ? { category: "performance" as const, severity: "needs_human" as const, text: read.timing === "rushed" ? `${quote} is rushed with no pauses; give the line room to breathe.` : `${quote} gets no moment to land before the next line; add a beat after it.` }
      : null;
    if (problem) out.push({ id: "", time: clampTime(line.start, duration), category: problem.category, severity: problem.severity, description: problem.text, confidence: 0.62, source: "listen:label" });
  }
  return out;
}

/** When the cap cuts the list, critical notes outrank others of similar confidence and skippable ones go first. */
const SEVERITY_BONUS: Record<Severity, number> = { critical: 0.1, needs_human: 0, skippable: -0.05 };
const rank = (issue: Issue) => issue.confidence + SEVERITY_BONUS[issue.severity];

export function judgementSeverity(severity: Severity, confidence: number): Severity {
  return severity === "critical" && confidence < THRESHOLDS.critical ? "needs_human" : severity;
}

export function subjectiveSeverity(severity: Severity, confidence: number): Severity {
  return confidence < THRESHOLDS.subjective ? "needs_human" : judgementSeverity(severity, confidence);
}

/** Once the verifier is sure a defect is there, the only question left is whether it is worth an edit. */
export function verifiedSeverity(verdict: Severity, scanner: Severity, confidence: number): Severity {
  if (confidence < THRESHOLDS.sure) return verdict === "skippable" ? "skippable" : "needs_human";
  if (verdict !== "needs_human") return verdict;
  return scanner === "critical" ? "critical" : "skippable";
}

/** Consecutive shots in groups of WINDOW.size, each sharing its first shot with the previous group's last. */
export function sequenceWindows<T>(items: T[]): T[][] {
  const stride = WINDOW.size - WINDOW.overlap;
  const groups: T[][] = [];
  for (let start = 0; start < items.length; start += stride) {
    groups.push(items.slice(start, start + WINDOW.size));
    if (start + WINDOW.size >= items.length) break;
  }
  // A last group of one or two shots reads better folded into the one before it.
  const last = groups[groups.length - 1];
  if (groups.length > 1 && last.length <= 2) {
    groups.pop();
    const previous = groups[groups.length - 1];
    previous.push(...last.slice(WINDOW.overlap));
  }
  return groups;
}

/**
 * Notes code can write from the per-shot reading, the way a meter would: runs of wide or faceless
 * shots, and shots read as unframed or purposeless that no note covers yet. Their confidence sits
 * just above the cutoff, so they are the first to go when the cap or a stricter cutoff bites.
 */
export function shotCraftCandidates(reads: Map<number, ShotRead>, evidence: ShotEvidence[], found: Candidate[]): Candidate[] {
  const out: Candidate[] = [];
  const noted = new Set(found.map((c) => c.shot));
  const add = (index: number, description: string, source: string, confidence: number, severity: Severity) => {
    const ev = evidence[index];
    out.push({ id: "", time: ev.keyframes[1].time, category: "visual_storytelling", severity, description, confidence, source, shot: index, otherShot: null, box: null });
    noted.add(index);
  };
  const distant = (r: ShotRead | undefined) => Boolean(r && r.pointOfView === "film" && r.size !== "insert" && (r.size === "wide" || r.faces !== "visible"));
  for (let i = 0; i < evidence.length; ) {
    let j = i;
    while (j < evidence.length && distant(reads.get(j))) j++;
    if (j - i >= 2) {
      const kind = [...Array(j - i).keys()].every((k) => reads.get(i + k)!.faces === "from_behind") ? "shots from behind" : "wide or faceless shots";
      add(i + 1, `${j - i} ${kind} in a row (shots ${i + 1}–${j}): we never get close enough to see who this is or what they feel.`, "windows:run", 0.65, "skippable");
    }
    i = Math.max(j, i + 1);
  }
  for (const [index, read] of reads) {
    if (noted.has(index) || !evidence[index] || read.pointOfView !== "in_world_camera") continue;
    // Cutting into footage from a camera inside the story: the viewer has to know whose it is.
    const previous = reads.get(index - 1);
    if (previous && previous.pointOfView === "film") add(index, `Not clear whose camera this footage comes from: we cut from the scene to in-story camera footage without establishing the device or who is filming (${read.shows}).`, "windows:pov", 0.63, "critical");
  }
  for (const [index, read] of reads) {
    if (noted.has(index) || !evidence[index]) continue;
    if (read.readsAtLength === "too_short") add(index, `This shot is too short to land: it cuts away before the viewer can take it in (${read.shows}).`, "windows:short", 0.62, "skippable");
    else if (read.purpose === "unclear") add(index, `Not clear what this shot is for or what it shows (${read.shows}).`, "windows:purpose", 0.62, "skippable");
    else if (read.framing === "unclear") add(index, `Nothing holds the centre of this frame, so the eye has nowhere to land (${read.shows}).`, "windows:framing", 0.61, "skippable");
  }
  return out;
}

function windowCandidate(f: WindowFinding, group: ShotEvidence[], duration: number): Candidate {
  const ev = group.find((e) => e.shot.index === f.shot - 1)!;
  const { shot } = ev;
  // Keep the note inside the shot it is about, away from the cut.
  const inside = Number.isFinite(f.time) && f.time >= shot.start && f.time < shot.end ? f.time : ev.keyframes[1].time;
  const comparesAcrossCut = f.category === "continuity" || f.category === "character_consistency";
  const previous = group.find((e) => e.shot.index === shot.index - 1);
  return {
    ...toCandidate({ ...f, time: inside }, "windows", shot.index, comparesAcrossCut && previous ? previous.shot.index : null, duration),
    why: f.why,
  };
}

type VerifyGroup =
  | { kind: "images"; candidates: Candidate[]; context: string; images: () => Promise<EvidenceImage[]> }
  | { kind: "clip"; candidates: Candidate[]; start: number; duration: number };

function visualGroups(candidates: Candidate[], evidence: ShotEvidence[], proxy: string, framesDir: string, gridsOf: (shot: Shot) => Promise<FrameGrid[]>): VerifyGroup[] {
  const groups: VerifyGroup[] = [];
  const byShot = new Map<number, Candidate[]>();
  for (const c of candidates) {
    if (c.evidence?.length) {
      const ev = evidence[c.shot];
      const other = c.otherShot != null ? evidence[c.otherShot] : null;
      groups.push({
        kind: "images",
        candidates: [c],
        context: "Evidence: crops of the character from both appearances, then the full frames.",
        images: async () => [
          ...(c.evidence ?? []),
          ...(other ? [{ caption: `Full frame, shot ${other.shot.index + 1} at ${other.keyframes[1].time.toFixed(2)}s:`, file: other.keyframes[1].file }] : []),
          { caption: `Full frame, shot ${ev.shot.index + 1} at ${ev.keyframes[1].time.toFixed(2)}s:`, file: ev.keyframes[1].file },
        ],
      });
      continue;
    }
    byShot.set(c.shot, [...(byShot.get(c.shot) ?? []), c]);
  }

  for (const [shotIndex, list] of byShot) {
    const ev = evidence[shotIndex];
    for (let i = 0; i < list.length; i += 6) {
      const chunk = list.slice(i, i + 6);
      groups.push({
        kind: "images",
        candidates: chunk,
        context: `Evidence for shot ${ev.shot.index + 1} (${ev.shot.start.toFixed(2)}–${ev.shot.end.toFixed(2)}s).`,
        images: async () => {
          const images: EvidenceImage[] = [];
          // A change across a cut can only be confirmed with the shot it changed from.
          const across = chunk.find((c) => c.otherShot != null && (c.category === "continuity" || c.category === "character_consistency"));
          const beforeIndex = across?.otherShot ?? (chunk.some((c) => c.category === "continuity") && ev.shot.index > 0 ? ev.shot.index - 1 : null);
          if (beforeIndex != null) {
            const before = evidence[beforeIndex];
            const last = before.keyframes[before.keyframes.length - 1];
            images.push({ caption: `Last frame of the EARLIER shot ${before.shot.index + 1} at ${last.time.toFixed(2)}s, to compare against:`, file: last.file });
          }
          for (const frame of ev.keyframes) images.push({ caption: `Frame at ${frame.time.toFixed(2)}s:`, file: frame.file });
          for (const grid of await gridsOf(ev.shot)) images.push({ caption: `Frame grid (left to right, top to bottom) at ${grid.times.map((t) => t.toFixed(2)).join(", ")}s:`, file: grid.file });
          for (const c of chunk) {
            if (c.before != null) {
              const earlier = await frameAt(proxy, c.before, framesDir);
              images.push({ caption: `Frame at ${earlier.time.toFixed(2)}s: the EARLIER moment candidate ${c.id} compares against:`, file: earlier.file });
            }
            const nearest = ev.keyframes.reduce((a, b) => (Math.abs(b.time - c.time) < Math.abs(a.time - c.time) ? b : a));
            const frame = Math.abs(nearest.time - c.time) <= 0.3 ? nearest : await frameAt(proxy, c.time, framesDir);
            if (frame !== nearest) images.push({ caption: `Frame at ${frame.time.toFixed(2)}s (candidate ${c.id}):`, file: frame.file });
            if (c.box) {
              const crop = frame.file.replace(/\.jpg$/, `-${c.id}-zoom.jpg`);
              await cropRegion(frame.file, c.box, await imageSize(frame.file), crop, 0.4);
              images.push({ caption: `Zoomed region for candidate ${c.id} (from ${frame.time.toFixed(2)}s):`, file: crop });
            }
          }
          return images;
        },
      });
    }
  }
  return groups;
}

function clipGroups(candidates: Candidate[]): VerifyGroup[] {
  const sorted = [...candidates].sort((a, b) => a.time - b.time);
  const groups: VerifyGroup[] = [];
  for (const c of sorted) {
    const last = groups[groups.length - 1];
    if (last && last.kind === "clip" && c.time - last.start <= 6) {
      last.candidates.push(c);
      last.duration = Math.max(last.duration, c.time - last.start + 3);
    } else {
      groups.push({ kind: "clip", candidates: [c], start: Math.max(0, c.time - 3), duration: 6 });
    }
  }
  return groups;
}

const MERGE_WINDOW_S = 3;

export function applyGroups(issues: Issue[], groups: { ids: string[]; description: string }[]): Issue[] {
  const byId = new Map(issues.map((i) => [i.id, i]));
  const used = new Set<string>();
  const result: Issue[] = [];
  for (const group of groups) {
    const members = group.ids.map((id) => byId.get(id)).filter((i): i is Issue => Boolean(i) && !used.has(i!.id));
    // Only the same moment merges: a repeat later in the episode is its own note for the editor.
    const anchor = members.reduce((a, b) => (b.time < a.time ? b : a));
    const near = members.filter((m) => m.time - anchor.time <= MERGE_WINDOW_S);
    if (near.length < 2) continue;
    near.forEach((m) => used.add(m.id));
    const first = anchor;
    result.push({
      ...first,
      description: group.description,
      severity: near.reduce((a, b) => (SEVERITY_RANK[b.severity] > SEVERITY_RANK[a.severity] ? b : a)).severity,
      confidence: Math.max(...near.map((m) => m.confidence)),
      source: [...new Set(near.map((m) => m.source))].join("+"),
    });
  }
  for (const issue of issues) if (!used.has(issue.id)) result.push(issue);
  return result;
}

const clampTime = (t: number, duration: number) => Math.min(Math.max(0, Number.isFinite(t) ? t : 0), Math.max(0, duration - 0.05));

async function readText(file: string): Promise<string | null> {
  try {
    return (await readFile(file, "utf8")).trim();
  } catch {
    return null;
  }
}

async function exists(file: string) {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

function sha1(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha1");
    createReadStream(file)
      .on("data", (chunk) => hash.update(chunk))
      .on("end", () => resolve(hash.digest("hex")))
      .on("error", reject);
  });
}
