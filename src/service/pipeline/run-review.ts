import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { judgeAudioFinding } from "@/ai/agents/audio-agent";
import { baselineReview } from "@/ai/agents/baseline-agent";
import { checkCut } from "@/ai/agents/continuity-agent";
import { scanShotForDefects } from "@/ai/agents/defect-agent";
import { groupDuplicates } from "@/ai/agents/merge-agent";
import { clamp01, normalizeBox, type ModelCandidate } from "@/ai/agents/shared";
import { verifyWithClip, verifyWithImages, type EvidenceImage, type Verdict } from "@/ai/agents/verify-agent";
import { judgeStory } from "@/ai/agents/story-agent";
import { watchEpisode, type WatchResult } from "@/ai/agents/watch-agent";
import { MODELS } from "@/ai/models";
import { OutOfCreditError } from "@/ai/openrouter";
import { Usage } from "@/ai/usage";
import type { Candidate, Issue, Shot, StageKey, StageState, VideoInfo } from "@/domain/review";
import { cropRegion, extractClip, extractWav, imageSize, makeProxy, makeWatchCopy, probe, sceneScores } from "@/media/ffmpeg";
import { numberOr } from "@/service/config";
import { measureAudio } from "@/service/pipeline/audio";
import { describePacing, measurePacing } from "@/service/pipeline/pacing";
import { cached } from "@/service/pipeline/cache";
import { checkCharacters } from "@/service/pipeline/characters";
import { extractEvidence, frameAt, type ShotEvidence } from "@/service/pipeline/evidence";
import { mapSettled } from "@/service/pipeline/limit";
import { detectShots, shotAt, DEFAULT_SHOT_OPTIONS } from "@/service/pipeline/shots";

export const THRESHOLDS = {
  preVerify: numberOr(process.env.PRE_VERIFY_MIN, 0.3),
  keep: numberOr(process.env.KEEP_MIN, 0.6),
  sure: numberOr(process.env.VERIFY_SURE, 0.8),
  story: numberOr(process.env.STORY_MIN, 0.7),
  maxStoryNotes: 4,
  maxNotes: numberOr(process.env.MAX_NOTES, 40),
};

const VISUAL = new Set(["character_consistency", "continuity", "visual_defect", "other"]);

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
}

export async function runReview(options: RunOptions): Promise<RunOutput> {
  const { original, workDir } = options;
  const usage = new Usage();
  const incomplete: string[] = [];
  const set = (stage: StageKey, state: StageState, message?: string) => options.onStage?.(stage, state, message);
  const cacheDir = options.cache ? path.join(workDir, "cache") : null;
  const frames = path.join(workDir, "frames");
  await mkdir(frames, { recursive: true });

  set("prepare", "running");
  const video = await probe(original);
  const fileKey = await sha1(original);
  const proxy = path.join(workDir, "proxy.mp4");
  const watchCopy = path.join(workDir, "watch.mp4");
  const source = path.join(workDir, "source.sha1");
  const reusable = options.cache && (await readText(source)) === fileKey && (await exists(proxy)) && (await exists(watchCopy));
  if (!reusable) {
    await makeProxy(original, proxy, video.hasAudio);
    await makeWatchCopy(proxy, watchCopy, video.hasAudio);
    await writeFile(source, fileKey);
  }
  set("prepare", "done");

  set("shots", "running");
  const shots = detectShots(await sceneScores(proxy), video.duration, DEFAULT_SHOT_OPTIONS);
  set("shots", "done", `${shots.length} shots`);
  const shotKey = [fileKey, shots.map((s) => [s.start, s.end])];

  if (options.mode === "baseline") {
    set("watch", "running");
    const found = await cached(cacheDir, "baseline", [shotKey, MODELS.watch], usage, (u) => baselineReview(watchCopy, u));
    set("watch", "done");
    const issues = found
      .map((c, i): Issue => ({ id: `n${i + 1}`, time: clampTime(c.time, video.duration), category: c.category, severity: c.severity, description: c.description, confidence: clamp01(c.confidence), source: "baseline" }))
      .sort((a, b) => a.time - b.time);
    return { video, shots, issues, usage, incomplete, proxy, trace: [], cast: [] };
  }

  set("evidence", "running");
  const evidence = await extractEvidence(original, proxy, shots, frames);
  set("evidence", "done");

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
  const stop = new AbortController();
  const signal = stop.signal;
  const fatal = (e: unknown) => {
    if (e instanceof OutOfCreditError) {
      stop.abort(e);
      return true;
    }
    return false;
  };
  const noteErrors = (key: StageKey, errors: string[], total: number) => {
    if (!errors.length) return;
    // Every call failing means the stage did not run, not that it found nothing.
    if (errors.length === total) throw new Error(errors[0]);
    incomplete.push(`${key}: ${errors.length} of ${total} calls failed`);
  };

  let cast: string[] = [];
  const watching = stage<WatchResult | null>("watch", null, () =>
    cached(cacheDir, "watch", [shotKey, MODELS.watch], usage, (u) => watchEpisode(watchCopy, shots, u)),
  );
  const scans = await Promise.allSettled([
    watching,
    stage<Candidate[]>("characters", [], async () => {
      const result = await cached(cacheDir, "characters", [shotKey, MODELS.census, MODELS.scan], usage, (u) =>
        checkCharacters(evidence, path.join(frames, "people"), u, signal),
      );
      for (const message of result.errors) incomplete.push(`characters: ${message}`);
      cast = result.cast ?? [];
      return result.candidates;
    }),
    stage<Candidate[]>("continuity", [], async () => {
      const cuts = evidence.slice(1).map((after, i) => [evidence[i], after] as const);
      const { results, errors } = await mapSettled(cuts, 6, ([before, after]) =>
        cached(cacheDir, "continuity", [shotKey, MODELS.scan, after.shot.index], usage, (u) => checkCut(before, after, u)),
      fatal, signal);
      noteErrors("continuity", errors, cuts.length);
      return results.flatMap((found, i) =>
        (found ?? []).map((c) => toCandidate(c, "continuity", cuts[i][1].shot.index, cuts[i][0].shot.index, video.duration)),
      );
    }),
    stage<Candidate[]>("defects", [], async () => {
      const { results, errors } = await mapSettled(evidence, 6, (ev) =>
        cached(cacheDir, "defects", [shotKey, MODELS.scan, ev.shot.index], usage, (u) => scanShotForDefects(ev, shots.length, u)),
      fatal, signal);
      noteErrors("defects", errors, evidence.length);
      return results.flatMap((found, i) => (found ?? []).map((c) => toCandidate(c, "defects", evidence[i].shot.index, null, video.duration)));
    }),
    stage<Issue[]>("audio", [], async () => {
      if (!video.hasAudio) {
        return [{ id: "", time: 0, category: "audio", severity: "critical", description: "The episode has no audio track at all.", confidence: 1, source: "audio:measured" } satisfies Issue];
      }
      const findings = await measureAudio(proxy, shots, video.duration);
      const { results, errors } = await mapSettled(findings, 4, async (finding, index): Promise<Issue | null> => {
        const start = Math.max(0, finding.time - 3);
        // Two findings can share a time (a jump and a cut-off at the same cut): one file each.
        const clip = path.join(frames, `audio-${index}-${finding.kind}.wav`);
        await extractWav(proxy, clip, { start, duration: 6 });
        const judged = await cached(cacheDir, "audio", [fileKey, MODELS.watch, finding], usage, (u) => judgeAudioFinding(clip, start, finding, u));
        if (!judged.isProblem || judged.confidence < THRESHOLDS.keep) return null;
        return { id: "", time: finding.time, category: "audio", severity: judged.severity, description: judged.description, confidence: clamp01(judged.confidence), source: `audio:${finding.kind}` } satisfies Issue;
      }, fatal, signal);
      noteErrors("audio", errors, findings.length);
      return results.filter((r): r is Issue => r !== null);
    }),
    stage<Issue[]>("story", [], async () => {
      const watched = await watching;
      if (!watched) throw new Error("needs the watch stage");
      const measured = describePacing(measurePacing(watched.transcript, shots, video.duration), video.duration);
      const result = await cached(cacheDir, "story", [shotKey, MODELS.story, measured], usage, (u) => judgeStory(watchCopy, watched.summary, watched.transcript, measured, u));
      const missing = result.subtitles ? [] : result.issues.filter((i) => i.aspect === "subtitles").slice(0, 1);
      return [...missing, ...result.issues.filter((i) => i.aspect !== "subtitles")]
        .filter((i) => i.confidence >= THRESHOLDS.story)
        .sort((a, b) => b.confidence - a.confidence)
        .slice(0, THRESHOLDS.maxStoryNotes)
        .map((i): Issue => ({ id: "", time: clampTime(i.time, video.duration), category: i.aspect === "subtitles" ? "other" : "story", severity: i.severity, description: i.description, confidence: clamp01(i.confidence), source: `story:${i.aspect}` }));
    }),
  ]);
  // Wait for every stage to settle before failing, so nothing still runs when the review is released.
  const scanFailure = scans.find((s): s is PromiseRejectedResult => s.status === "rejected");
  if (scanFailure) throw scanFailure.reason;
  const settledValue = <T,>(s: PromiseSettledResult<T>) => (s as PromiseFulfilledResult<T>).value;
  const watch = settledValue(scans[0]);
  const characters = settledValue(scans[1]);
  const continuity = settledValue(scans[2]);
  const defects = settledValue(scans[3]);
  const audio = settledValue(scans[4]);
  const story = settledValue(scans[5]);

  if (["watch", "characters", "continuity", "defects"].every((k) => incomplete.includes(k))) {
    throw new Error("Every visual check failed; see the stage errors above.");
  }

  // Clamp before looking up the shot: an out-of-range time would otherwise land in the last shot.
  const watchCandidates = (watch?.issues ?? []).map((c) => {
    const before = c.before != null && Number.isFinite(c.before) ? clampTime(c.before, video.duration) : null;
    const beforeShot = before != null ? shotAt(shots, before).index : null;
    return {
      ...toCandidate(c, "watch", shotAt(shots, clampTime(c.time, video.duration)).index, beforeShot, video.duration),
      before,
    };
  });
  const all = [...characters, ...continuity, ...defects, ...watchCandidates]
    .filter((c) => c.confidence >= THRESHOLDS.preVerify)
    .map((c, i) => ({ ...c, id: `c${i + 1}` }));
  const soundCandidates = all.filter((c) => c.category === "audio");
  const visualCandidates = all.filter((c) => VISUAL.has(c.category));

  const verdicts = await stage<Map<string, Verdict>>("verify", new Map(), async () => {
    const map = new Map<string, Verdict>();
    const groups = [
      ...visualGroups(visualCandidates, evidence, original, frames),
      ...clipGroups(soundCandidates),
    ];
    const { results, errors } = await mapSettled(groups, 5, async (group, index) => {
      if (group.kind === "clip") {
        const clip = path.join(frames, `clip-${index}.mp4`);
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
    noteErrors("verify", errors, groups.length);
    for (const list of results) for (const v of list ?? []) map.set(v.id, v);
    return map;
  });

  // Unverified candidates are not shown: without the verifier half of them would be wrong.
  if (incomplete.includes("verify")) throw new Error("Verification failed, so no finding can be trusted.");

  const trace = all.map((candidate) => ({ candidate, verdict: verdicts.get(candidate.id) ?? null }));
  const kept: Issue[] = [];
  for (const { candidate, verdict } of trace) {
    if (candidate.category === "story") continue;
    if (!verdict || verdict.verdict !== "real" || verdict.confidence < THRESHOLDS.keep) continue;
    const shot = shots[candidate.shot];
    // The verifier may refine the time, but only within the shot the evidence came from.
    const time = Number.isFinite(verdict.time) && shot && verdict.time >= shot.start - 0.5 && verdict.time <= shot.end + 0.5 ? verdict.time : candidate.time;
    kept.push({ id: candidate.id, time: clampTime(time, video.duration), category: candidate.category, severity: verdict.severity, description: verdict.description, confidence: clamp01(verdict.confidence), source: candidate.source });
  }
  kept.push(...story.map((s, i) => ({ ...s, id: `s${i + 1}` })));
  kept.push(...audio.map((a, i) => ({ ...a, id: `a${i + 1}` })));

  const merged = await stage<Issue[]>("merge", kept, async () => {
    if (kept.length < 2) return kept;
    const groups = await cached(cacheDir, "merge", [MODELS.merge, kept.map((k) => [k.id, k.time, k.description])], usage, (u) => groupDuplicates(kept, u));
    return applyGroups(kept, groups);
  });

  const issues = merged
    .sort((a, b) => b.confidence - a.confidence)
    .slice(0, THRESHOLDS.maxNotes)
    .sort((a, b) => a.time - b.time)
    .map((issue, i) => ({ ...issue, id: `n${i + 1}` }));

  return { video, shots, issues, usage, incomplete, proxy, trace, cast };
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

type VerifyGroup =
  | { kind: "images"; candidates: Candidate[]; context: string; images: () => Promise<EvidenceImage[]> }
  | { kind: "clip"; candidates: Candidate[]; start: number; duration: number };

function visualGroups(candidates: Candidate[], evidence: ShotEvidence[], original: string, framesDir: string): VerifyGroup[] {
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
          if (chunk.some((c) => c.source === "continuity") && ev.shot.index > 0) {
            const before = evidence[ev.shot.index - 1];
            const last = before.keyframes[before.keyframes.length - 1];
            images.push({ caption: `Last frame BEFORE the cut (shot ${before.shot.index + 1}) at ${last.time.toFixed(2)}s:`, file: last.file });
          }
          for (const frame of ev.keyframes) images.push({ caption: `Frame at ${frame.time.toFixed(2)}s:`, file: frame.file });
          for (const grid of ev.grids) images.push({ caption: `Frame grid (left to right, top to bottom) at ${grid.times.map((t) => t.toFixed(2)).join(", ")}s:`, file: grid.file });
          for (const c of chunk) {
            if (c.before != null) {
              const earlier = await frameAt(original, c.before, framesDir);
              images.push({ caption: `Frame at ${earlier.time.toFixed(2)}s: the EARLIER moment candidate ${c.id} compares against:`, file: earlier.file });
            }
            const nearest = ev.keyframes.reduce((a, b) => (Math.abs(b.time - c.time) < Math.abs(a.time - c.time) ? b : a));
            const frame = Math.abs(nearest.time - c.time) <= 0.3 ? nearest : await frameAt(original, c.time, framesDir);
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

function applyGroups(issues: Issue[], groups: { ids: string[]; description: string }[]): Issue[] {
  const byId = new Map(issues.map((i) => [i.id, i]));
  const used = new Set<string>();
  const result: Issue[] = [];
  for (const group of groups) {
    const members = group.ids.map((id) => byId.get(id)).filter((i): i is Issue => Boolean(i) && !used.has(i!.id));
    if (members.length < 2) continue;
    members.forEach((m) => used.add(m.id));
    const first = members.reduce((a, b) => (b.time < a.time ? b : a));
    result.push({
      ...first,
      description: group.description,
      severity: members.some((m) => m.severity === "critical") ? "critical" : "minor",
      confidence: Math.max(...members.map((m) => m.confidence)),
      source: [...new Set(members.map((m) => m.source))].join("+"),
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
