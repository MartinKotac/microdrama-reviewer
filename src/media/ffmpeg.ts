import { spawn } from "node:child_process";
import { access, rm } from "node:fs/promises";
import type { VideoInfo } from "@/domain/review";

interface RunResult {
  stdout: string;
  stderr: string;
}

/** Runs ffmpeg or ffprobe and fails with the tail of stderr, which is where ffmpeg explains itself. */
export function run(bin: "ffmpeg" | "ffprobe", args: string[], timeoutMs = 300_000): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, bin === "ffmpeg" ? ["-hide_banner", "-nostdin", "-y", ...args] : args, {
      stdio: ["ignore", "pipe", "pipe"],
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(new Error(`${bin} could not start: ${error.message}. Is ffmpeg installed and on the PATH?`));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      const stdout = Buffer.concat(out).toString("utf8");
      const stderr = Buffer.concat(err).toString("utf8");
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`${bin} exited with ${code}: ${stderr.trim().split("\n").slice(-4).join(" | ")}`));
    });
  });
}

export async function probe(file: string): Promise<VideoInfo> {
  const { stdout } = await run("ffprobe", ["-v", "error", "-print_format", "json", "-show_streams", "-show_format", file]);
  const data = JSON.parse(stdout);
  const video = data.streams?.find((s: { codec_type: string }) => s.codec_type === "video");
  if (!video) throw new Error("The file has no video stream.");
  const hasAudio = Boolean(data.streams?.some((s: { codec_type: string }) => s.codec_type === "audio"));
  const rate = (value: string | undefined) => {
    const [num, den] = (value ?? "0/1").split("/").map(Number);
    return den ? num / den : 0;
  };
  const rotation = Math.abs(Number(video.tags?.rotate ?? video.side_data_list?.[0]?.rotation ?? 0));
  const swap = rotation === 90 || rotation === 270;
  // The video stream's own duration: the container's can include audio that runs past the last
  // frame, and frames asked for there do not exist.
  const streamDuration = Number(video.duration);
  const containerDuration = Number(data.format?.duration);
  const duration =
    streamDuration > 0 && containerDuration > 0
      ? Math.min(streamDuration, containerDuration)
      : streamDuration > 0
        ? streamDuration
        : containerDuration;
  if (!(duration > 0)) throw new Error("Could not read the video's duration.");
  return {
    duration,
    width: swap ? video.height : video.width,
    height: swap ? video.width : video.height,
    fps: rate(video.avg_frame_rate) || rate(video.r_frame_rate) || 25,
    hasAudio,
  };
}

/** Short side scaled to `short`, long side even. Works for vertical and horizontal video. */
const scaleShort = (short: number) =>
  `scale='if(gt(iw,ih),-2,min(${short},iw))':'if(gt(iw,ih),min(${short},ih),-2)'`;

/**
 * The copy every stage and the player use: constant 25 fps, so a time in seconds means the same
 * frame in ffmpeg, in the model's evidence and in the browser. AI video often has a variable
 * frame rate, which would otherwise shift timecodes.
 */
export async function makeProxy(src: string, dst: string, hasAudio: boolean) {
  await run("ffmpeg", [
    "-i", src,
    "-vf", `${scaleShort(720)},fps=25`,
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "22", "-pix_fmt", "yuv420p",
    ...(hasAudio ? ["-c:a", "aac", "-b:a", "128k", "-ac", "2"] : ["-an"]),
    "-movflags", "+faststart",
    dst,
  ]);
}

/** A small copy for the whole-episode model call: it samples about one frame a second anyway. */
export async function makeWatchCopy(proxy: string, dst: string, hasAudio: boolean) {
  await run("ffmpeg", [
    "-i", proxy,
    "-vf", `${scaleShort(480)},fps=10`,
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "30", "-pix_fmt", "yuv420p",
    ...(hasAudio ? ["-c:a", "aac", "-b:a", "64k", "-ac", "1"] : ["-an"]),
    "-movflags", "+faststart",
    dst,
  ]);
}

/** Scene-change score for every frame (0 = identical to the previous frame, 1 = completely different). */
export async function sceneScores(proxy: string): Promise<{ time: number; score: number }[]> {
  const { stdout } = await run("ffmpeg", [
    "-i", proxy, "-an",
    "-vf", "scale=192:-2,select='gte(scene\\,0)',metadata=print:file=-",
    "-f", "null", "-",
  ]);
  const scores: { time: number; score: number }[] = [];
  let time = 0;
  for (const line of stdout.split(/\r?\n/)) {
    const pts = line.match(/pts_time:([\d.]+)/);
    if (pts) time = Number(pts[1]);
    const score = line.match(/lavfi\.scene_score=([\d.]+)/);
    if (score) scores.push({ time, score: Number(score[1]) });
  }
  return scores;
}

/** One frame at `time`, long side at most `maxSide`. */
export async function extractFrame(src: string, time: number, dst: string, maxSide = 1280) {
  await rm(dst, { force: true });
  await run("ffmpeg", [
    "-ss", time.toFixed(3), "-i", src,
    "-frames:v", "1",
    "-vf", `scale='if(gt(iw,ih),min(${maxSide},iw),-2)':'if(gt(iw,ih),-2,min(${maxSide},ih))'`,
    "-q:v", "3",
    dst,
  ]);
  // Past the last frame ffmpeg exits 0 and writes nothing.
  try {
    await access(dst);
  } catch {
    throw new Error(`No frame at ${time.toFixed(2)} s`);
  }
}

/**
 * Up to 12 frames from [start, end) tiled into one image, read left to right, top to bottom.
 * Morphing, flicker and hands that change shape happen *during* a shot; a single frame misses them.
 * Returns the time of every cell.
 */
export async function frameGrid(src: string, start: number, end: number, dst: string): Promise<number[]> {
  const duration = Math.max(0.2, end - start);
  const count = Math.max(2, Math.min(12, Math.round(duration * 4)));
  const step = duration / count;
  // The fps filter emits frames at start, start + step, ... (nearest source frame to each).
  const times = Array.from({ length: count }, (_, i) => start + step * i);
  const cols = count <= 4 ? count : 4;
  const rows = Math.ceil(count / cols);
  await run("ffmpeg", [
    "-ss", start.toFixed(3), "-t", duration.toFixed(3), "-i", src,
    "-vf", `fps=${(1 / step).toFixed(4)},scale=300:-2,tile=${cols}x${rows}:padding=4:color=white`,
    "-frames:v", "1", "-q:v", "4",
    dst,
  ]);
  return times;
}

/** Crops a region (0-1000 normalized [ymin, xmin, ymax, xmax]) out of an image, with some margin. */
export async function cropRegion(
  image: string,
  box: [number, number, number, number],
  size: { width: number; height: number },
  dst: string,
  margin = 0.15,
) {
  const [ymin, xmin, ymax, xmax] = box.map((v) => Math.min(1000, Math.max(0, v)) / 1000);
  const padY = (ymax - ymin) * margin;
  const padX = (xmax - xmin) * margin;
  const x0 = Math.max(0, Math.floor((xmin - padX) * size.width));
  const y0 = Math.max(0, Math.floor((ymin - padY) * size.height));
  const x1 = Math.min(size.width, Math.ceil((xmax + padX) * size.width));
  const y1 = Math.min(size.height, Math.ceil((ymax + padY) * size.height));
  const w = Math.max(16, x1 - x0);
  const h = Math.max(16, y1 - y0);
  await run("ffmpeg", [
    "-i", image,
    "-vf", `crop=${w}:${h}:${Math.min(x0, size.width - w)}:${Math.min(y0, size.height - h)},scale='if(gt(iw,ih),min(768,iw),-2)':'if(gt(iw,ih),-2,min(768,ih))'`,
    "-q:v", "3",
    dst,
  ]);
}

export async function imageSize(image: string): Promise<{ width: number; height: number }> {
  const { stdout } = await run("ffprobe", ["-v", "error", "-show_entries", "stream=width,height", "-of", "json", image]);
  const stream = JSON.parse(stdout).streams[0];
  return { width: stream.width, height: stream.height };
}

/** A short re-encoded clip (with sound) for verifying lip-sync and voice candidates. */
export async function extractClip(src: string, start: number, duration: number, dst: string) {
  await run("ffmpeg", [
    "-ss", Math.max(0, start).toFixed(3), "-t", duration.toFixed(3), "-i", src,
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "26", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-b:a", "96k",
    "-movflags", "+faststart",
    dst,
  ]);
}

/** Mono 16 kHz WAV, optionally a window of the episode. */
export async function extractWav(src: string, dst: string, window?: { start: number; duration: number }) {
  await run("ffmpeg", [
    ...(window ? ["-ss", Math.max(0, window.start).toFixed(3), "-t", window.duration.toFixed(3)] : []),
    "-i", src,
    "-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le",
    dst,
  ]);
}

/** Momentary loudness (LUFS, 400 ms window) every 100 ms. */
export async function loudness(src: string): Promise<{ time: number; lufs: number }[]> {
  const { stdout } = await run("ffmpeg", [
    "-i", src, "-vn",
    "-af", "ebur128=metadata=1,ametadata=print:key=lavfi.r128.M:file=-",
    "-f", "null", "-",
  ]);
  const points: { time: number; lufs: number }[] = [];
  let time = 0;
  for (const line of stdout.split(/\r?\n/)) {
    const pts = line.match(/pts_time:([\d.]+)/);
    if (pts) time = Number(pts[1]);
    const value = line.match(/lavfi\.r128\.M=(-?[\d.]+|-inf)/);
    if (value) points.push({ time, lufs: value[1] === "-inf" ? -120 : Number(value[1]) });
  }
  return points;
}

/** Stretches quieter than `noiseDb` lasting at least `minSeconds`. */
export async function silences(src: string, noiseDb = -45, minSeconds = 0.6): Promise<{ start: number; end: number }[]> {
  const { stderr } = await run("ffmpeg", ["-i", src, "-vn", "-af", `silencedetect=n=${noiseDb}dB:d=${minSeconds}`, "-f", "null", "-"]);
  const result: { start: number; end: number }[] = [];
  let start: number | null = null;
  for (const line of stderr.split(/\r?\n/)) {
    const s = line.match(/silence_start: (-?[\d.]+)/);
    if (s) start = Math.max(0, Number(s[1]));
    const e = line.match(/silence_end: ([\d.]+)/);
    if (e && start !== null) {
      result.push({ start, end: Number(e[1]) });
      start = null;
    }
  }
  if (start !== null) result.push({ start, end: Number.POSITIVE_INFINITY });
  return result;
}
