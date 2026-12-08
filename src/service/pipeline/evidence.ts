import { randomBytes } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { availableParallelism } from "node:os";
import path from "node:path";
import type { Shot } from "@/domain/review";
import { extractFrame, extractFrames, frameGrid, frameStrip } from "@/media/ffmpeg";
import { mapLimit } from "@/service/pipeline/limit";
import { windows } from "@/service/pipeline/shots";

export interface Frame {
  time: number;
  file: string;
}

export interface ShotEvidence {
  shot: Shot;
  keyframes: Frame[];
  /** The start, middle and end frames side by side, for looking at many shots in one call. */
  strip: string;
}

export interface FrameGrid {
  start: number;
  end: number;
  file: string;
  times: number[];
}

/** Keeps frames clear of the cut itself, where a frame may be a blend of both shots. */
const EDGE = 0.12;

export async function extractEvidence(proxy: string, shots: Shot[], duration: number, dir: string): Promise<ShotEvidence[]> {
  await mkdir(dir, { recursive: true });
  const times = shots.map((shot) => {
    const inset = Math.min(EDGE, (shot.end - shot.start) / 4);
    return [shot.start + inset, (shot.start + shot.end) / 2, shot.end - inset];
  });
  const frames = await extractFrames(proxy, times.flat(), duration, dir, "key");
  return mapLimit(shots, availableParallelism(), async (shot, i) => {
    const keyframes = frames.slice(i * 3, i * 3 + 3);
    const strip = path.join(dir, `shot-${String(shot.index).padStart(3, "0")}-strip.jpg`);
    await frameStrip(keyframes.map((k) => k.file), strip);
    return { shot, keyframes, strip };
  });
}

/** Only the verifier looks at grids, and only for the few shots with a finding, so they are made on demand. */
export async function shotGrids(proxy: string, shot: Shot, dir: string): Promise<FrameGrid[]> {
  const id = String(shot.index).padStart(3, "0");
  return Promise.all(
    windows(shot).map(async (window, i) => {
      const file = path.join(dir, `shot-${id}-grid-${i}.jpg`);
      return { ...window, file, times: await frameGrid(proxy, window.start, window.end, file) };
    }),
  );
}

export async function frameAt(proxy: string, time: number, dir: string): Promise<Frame> {
  // Unique per call: parallel verify groups may ask for the same moment.
  const file = path.join(dir, `t-${Math.round(time * 1000)}-${randomBytes(4).toString("hex")}.jpg`);
  await extractFrame(proxy, time, file);
  return { time, file };
}
