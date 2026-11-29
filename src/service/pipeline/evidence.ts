import { randomBytes } from "node:crypto";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import type { Shot } from "@/domain/review";
import { extractFrame, frameGrid } from "@/media/ffmpeg";
import { mapLimit } from "@/service/pipeline/limit";
import { windows } from "@/service/pipeline/shots";

export interface Frame {
  time: number;
  file: string;
}

export interface ShotEvidence {
  shot: Shot;
  /** First, middle and last frame, high resolution, from the original upload. */
  keyframes: Frame[];
  /** One grid per window of at most 5 s, from the proxy: motion within the shot. */
  grids: { start: number; end: number; file: string; times: number[] }[];
}

/** Keeps frames clear of the cut itself, where a frame may be a blend of both shots. */
const EDGE = 0.12;

export async function extractEvidence(original: string, proxy: string, shots: Shot[], dir: string): Promise<ShotEvidence[]> {
  await mkdir(dir, { recursive: true });
  return mapLimit(shots, 3, async (shot) => {
    const id = String(shot.index).padStart(3, "0");
    const inset = Math.min(EDGE, (shot.end - shot.start) / 4);
    const times = [shot.start + inset, (shot.start + shot.end) / 2, shot.end - inset];
    const keyframes: Frame[] = [];
    for (const [i, time] of times.entries()) {
      const file = path.join(dir, `shot-${id}-${i}.jpg`);
      await extractFrame(original, time, file);
      keyframes.push({ time, file });
    }
    const grids = [];
    for (const [i, window] of windows(shot).entries()) {
      const file = path.join(dir, `shot-${id}-grid-${i}.jpg`);
      const gridTimes = await frameGrid(proxy, window.start, window.end, file);
      grids.push({ ...window, file, times: gridTimes });
    }
    return { shot, keyframes, grids };
  });
}

/** A frame at an arbitrary time (for verifying candidates the whole-episode pass raised). */
export async function frameAt(original: string, time: number, dir: string): Promise<Frame> {
  // Unique per call: parallel verify groups may ask for the same moment.
  const file = path.join(dir, `t-${Math.round(time * 1000)}-${randomBytes(4).toString("hex")}.jpg`);
  await extractFrame(original, time, file);
  return { time, file };
}
