import type { Shot } from "@/domain/review";
import { loudness, silences } from "@/media/ffmpeg";

export interface AudioFinding {
  time: number;
  kind: "dropout" | "volume_jump" | "cut_off" | "spike";
  measured: string;
  /** How far past the threshold, for ranking. */
  magnitude: number;
}

const median = (values: number[]) => {
  if (!values.length) return -120;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
};

/**
 * Measures what a meter measures better than a model: silences, loudness jumps at cuts, sound that
 * stops dead at a cut, sudden spikes. These are only candidates; a listening model decides whether
 * each one is a problem or a dramatic pause.
 */
export async function measureAudio(proxy: string, shots: Shot[], duration: number): Promise<AudioFinding[]> {
  const [points, quiet] = await Promise.all([loudness(proxy), silences(proxy)]);
  const level = (from: number, to: number) => median(points.filter((p) => p.time >= from && p.time <= to).map((p) => p.lufs));
  const findings: AudioFinding[] = [];

  for (const s of quiet) {
    const start = Math.max(s.start, 0);
    const end = Math.min(s.end, duration);
    const length = end - start;
    if (start < 0.5 || end > duration - 0.5 || length < 1.0) continue;
    findings.push({
      time: start,
      kind: "dropout",
      measured: `near-silence (below -45 dB) for ${length.toFixed(1)} s from ${start.toFixed(2)} s`,
      magnitude: length,
    });
  }

  for (const shot of shots.slice(1)) {
    const cut = shot.start;
    // ebur128's momentary window is 400 ms, so measure a little away from the cut on both sides.
    const before = level(cut - 1.2, cut - 0.1);
    const after = level(cut + 0.4, cut + 1.4);
    if (before > -40 && after > -40 && Math.abs(after - before) >= 9) {
      findings.push({
        time: cut,
        kind: "volume_jump",
        measured: `loudness goes from ${before.toFixed(1)} to ${after.toFixed(1)} LUFS across the cut at ${cut.toFixed(2)} s`,
        magnitude: Math.abs(after - before) - 9,
      });
    }
    const right = level(cut + 0.1, cut + 0.6);
    const startsSilence = quiet.some((q) => Math.abs(q.start - cut) < 0.25 && q.end - q.start >= 0.4);
    if (before > -30 && right < -50 && startsSilence) {
      findings.push({
        time: cut,
        kind: "cut_off",
        measured: `sound at ${before.toFixed(1)} LUFS stops dead at the cut at ${cut.toFixed(2)} s`,
        magnitude: before + 50,
      });
    }
  }

  for (let i = 3; i < points.length; i++) {
    const prev = points[i - 3];
    const now = points[i];
    if (prev.lufs > -35 && now.lufs > -14 && now.lufs - prev.lufs >= 12) {
      const last = findings[findings.length - 1];
      if (last?.kind === "spike" && now.time - last.time < 1) continue;
      findings.push({
        time: prev.time,
        kind: "spike",
        measured: `loudness jumps from ${prev.lufs.toFixed(1)} to ${now.lufs.toFixed(1)} LUFS within 0.3 s at ${prev.time.toFixed(2)} s`,
        magnitude: now.lufs - prev.lufs - 12,
      });
    }
  }

  return findings.sort((a, b) => b.magnitude - a.magnitude).slice(0, 8).sort((a, b) => a.time - b.time);
}
