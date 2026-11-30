import type { Shot } from "@/domain/review";

export interface Line {
  start: number;
  end: number;
  line: string;
}

export interface Pacing {
  firstLine: number | null;
  dialogueShare: number;
  wordsPerSecond: number | null;
  gaps: { start: number; end: number }[];
  medianShot: number;
  longShots: { start: number; end: number }[];
}

const GAP_MIN = 2.5;
const LONG_SHOT_MIN = 4;

export function measurePacing(transcript: Line[], shots: Shot[], duration: number): Pacing {
  const lines = transcript
    .filter((l) => Number.isFinite(l.start) && Number.isFinite(l.end) && l.end > l.start)
    .map((l) => ({ ...l, start: Math.max(0, l.start), end: Math.min(duration, l.end) }))
    .sort((a, b) => a.start - b.start);

  const spans: { start: number; end: number }[] = [];
  for (const l of lines) {
    const last = spans[spans.length - 1];
    if (last && l.start <= last.end) last.end = Math.max(last.end, l.end);
    else spans.push({ start: l.start, end: l.end });
  }
  const spoken = spans.reduce((total, s) => total + (s.end - s.start), 0);

  const edges = [0, ...spans.flatMap((s) => [s.start, s.end]), duration];
  const gaps: Pacing["gaps"] = [];
  for (let i = 0; i < edges.length; i += 2) {
    if (edges[i + 1] - edges[i] >= GAP_MIN) gaps.push({ start: edges[i], end: edges[i + 1] });
  }

  const words = lines.reduce((total, l) => total + l.line.split(/\s+/).filter(Boolean).length, 0);
  const lengths = shots.map((s) => s.end - s.start).sort((a, b) => a - b);

  return {
    firstLine: lines[0]?.start ?? null,
    dialogueShare: duration > 0 ? spoken / duration : 0,
    wordsPerSecond: spoken > 0 ? words / spoken : null,
    gaps: gaps.sort((a, b) => b.end - b.start - (a.end - a.start)).slice(0, 5).sort((a, b) => a.start - b.start),
    medianShot: lengths.length ? lengths[Math.floor(lengths.length / 2)] : duration,
    longShots: shots.filter((s) => s.end - s.start >= LONG_SHOT_MIN).map((s) => ({ start: s.start, end: s.end })),
  };
}

export function describePacing(p: Pacing, duration: number): string[] {
  const t = (s: number) => `${s.toFixed(1)}s`;
  return [
    `Episode length ${t(duration)}.`,
    p.firstLine == null ? "Nobody speaks in the whole episode." : `The first spoken line starts at ${t(p.firstLine)}.`,
    `Dialogue fills ${Math.round(p.dialogueShare * 100)}% of the runtime.`,
    ...(p.wordsPerSecond != null ? [`Speech rate ${p.wordsPerSecond.toFixed(1)} words per second while speaking (lively drama dialogue is about 2.5-3.5).`] : []),
    p.gaps.length ? `Stretches without dialogue: ${p.gaps.map((g) => `${t(g.start)}-${t(g.end)}`).join(", ")}.` : "No stretch without dialogue longer than 2.5 s.",
    `Median shot length ${t(p.medianShot)}.`,
    p.longShots.length ? `Shots of 4 s or longer: ${p.longShots.map((s) => `${t(s.start)}-${t(s.end)}`).join(", ")}.` : "No shot lasts 4 s or longer.",
  ];
}
