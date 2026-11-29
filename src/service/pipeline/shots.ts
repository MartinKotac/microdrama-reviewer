import type { Shot } from "@/domain/review";

export interface ShotOptions {
  /** Scene score that always counts as a cut. */
  threshold: number;
  /** A weaker peak counts when it stands out this many times above its neighbourhood. */
  relative: number;
  /** Shots shorter than this are merged into the previous one (flashes, not cuts). */
  minShot: number;
}

export const DEFAULT_SHOT_OPTIONS: ShotOptions = {
  threshold: Number(process.env.SHOT_THRESHOLD) || 0.3,
  relative: 5,
  minShot: 0.4,
};

/**
 * Turns per-frame scene scores into shots. A hard threshold alone misses cuts between two similar
 * AI shots (same set, same palette), so a weaker score also counts when it is a clear spike over
 * the median of the surrounding second.
 */
export function detectShots(
  scores: { time: number; score: number }[],
  duration: number,
  options: ShotOptions = DEFAULT_SHOT_OPTIONS,
): Shot[] {
  const cuts: number[] = [];
  for (let i = 1; i < scores.length; i++) {
    const { time, score } = scores[i];
    if (score < 0.12) continue;
    const isPeak = score >= (scores[i - 1]?.score ?? 0) && score >= (scores[i + 1]?.score ?? 0);
    if (!isPeak) continue;
    const neighbours = scores
      .filter((s) => Math.abs(s.time - time) <= 0.5 && s !== scores[i])
      .map((s) => s.score)
      .sort((a, b) => a - b);
    const median = neighbours.length ? neighbours[Math.floor(neighbours.length / 2)] : 0;
    if (score >= options.threshold || score >= options.relative * Math.max(median, 0.01)) {
      cuts.push(time);
    }
  }

  const bounds = [0];
  for (const cut of cuts) {
    if (cut - bounds[bounds.length - 1] >= options.minShot && duration - cut >= options.minShot) bounds.push(cut);
  }
  bounds.push(duration);
  return bounds.slice(0, -1).map((start, index) => ({ index, start, end: bounds[index + 1] }));
}

export function shotAt(shots: Shot[], time: number): Shot {
  return shots.find((s) => time >= s.start && time < s.end) ?? shots[shots.length - 1];
}

/** Long shots are scanned in windows so a 12-frame grid still samples densely. */
export function windows(shot: Shot, maxLength = 5): { start: number; end: number }[] {
  const length = shot.end - shot.start;
  const count = Math.max(1, Math.ceil(length / maxLength));
  const step = length / count;
  return Array.from({ length: count }, (_, i) => ({ start: shot.start + i * step, end: shot.start + (i + 1) * step }));
}
