import { spawn } from "node:child_process";
import { access, readdir, rm } from "node:fs/promises";
import path from "node:path";
import type { VideoInfo } from "@/domain/review";

interface RunResult {
  stdout: string;
  stderr: string;
}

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

const scaleShort = (short: number) =>
  `scale='if(gt(iw,ih),-2,min(${short},iw))':'if(gt(iw,ih),min(${short},ih),-2)'`;

export const PROXY_FPS = 25;

/**
 * Decoding the upload is most of the work, so one pass writes the proxy, the watch copy and the scene
 * scores. The proxy is constant 25 fps: AI video often has a variable frame rate, which would make a
 * time mean different frames in ffmpeg, in the models' evidence and in the player.
 */
export async function prepareCopies(src: string, out: { proxy: string; watch: string }, hasAudio: boolean): Promise<string> {
  const { stdout } = await run("ffmpeg", [
    "-i", src,
    "-filter_complex",
    `[0:v]${scaleShort(720)},fps=${PROXY_FPS},split=3[proxy][watch][scenes];` +
      `[watch]${scaleShort(480)},fps=10[small];` +
      `[scenes]scale=192:-2,select='gte(scene\\,0)',metadata=print:file=-[scored]`,
    "-map", "[proxy]", ...(hasAudio ? ["-map", "0:a:0?"] : []),
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "22", "-pix_fmt", "yuv420p",
    ...(hasAudio ? ["-c:a", "aac", "-b:a", "128k", "-ac", "2"] : []),
    "-movflags", "+faststart",
    out.proxy,
    "-map", "[small]", ...(hasAudio ? ["-map", "0:a:0?"] : []),
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "30", "-pix_fmt", "yuv420p",
    ...(hasAudio ? ["-c:a", "aac", "-b:a", "64k", "-ac", "1"] : []),
    "-movflags", "+faststart",
    out.watch,
    "-map", "[scored]", "-f", "null", "-",
  ], 600_000);
  return stdout;
}

export function parseSceneScores(text: string): { time: number; score: number }[] {
  const scores: { time: number; score: number }[] = [];
  let time = 0;
  for (const line of text.split(/\r?\n/)) {
    const pts = line.match(/pts_time:([\d.]+)/);
    if (pts) time = Number(pts[1]);
    const score = line.match(/lavfi\.scene_score=([\d.]+)/);
    if (score) scores.push({ time, score: Number(score[1]) });
  }
  return scores;
}

/** One file per requested time, at the nearest proxy frame. */
export async function extractFrames(proxy: string, times: number[], duration: number, dir: string, prefix: string): Promise<{ time: number; file: string }[]> {
  const last = Math.max(0, Math.floor(duration * PROXY_FPS) - 1);
  const frameOf = (t: number) => Math.min(last, Math.max(0, Math.round(t * PROXY_FPS)));
  const numbers = [...new Set(times.map(frameOf))].sort((a, b) => a - b);
  const fileOf = (i: number) => path.join(dir, `${prefix}-${String(i + 1).padStart(4, "0")}.jpg`);
  // Files left from an earlier run in the same folder would pass the check below as frames of this one.
  await Promise.all((await readdir(dir)).filter((f) => f.startsWith(`${prefix}-`)).map((f) => rm(path.join(dir, f), { force: true })));
  const onePass = await run("ffmpeg", [
    "-i", proxy, "-an",
    "-vf", `select='${anyFrame(numbers)}'`,
    "-fps_mode", "passthrough", "-q:v", "3",
    path.join(dir, `${prefix}-%04d.jpg`),
  ], 600_000).then(() => true, () => false);
  const written = onePass ? await Promise.all(numbers.map((_, i) => access(fileOf(i)).then(() => true, () => false))) : [false];
  if (written.some((ok) => !ok)) {
    // The frames come out numbered in order, so a missing one would shift every later frame: fall back to one seek per frame.
    for (const [i, n] of numbers.entries()) await extractFrame(proxy, n / PROXY_FPS, fileOf(i));
  }
  const byNumber = new Map(numbers.map((n, i) => [n, fileOf(i)]));
  return times.map((t) => ({ time: frameOf(t) / PROXY_FPS, file: byNumber.get(frameOf(t))! }));
}

/** ffmpeg 8 rejects deeply nested expressions, and a flat sum nests one level per term, so the sum is built as a balanced tree. */
export function anyFrame(numbers: number[]): string {
  if (numbers.length <= 8) return numbers.map((n) => `eq(n\\,${n})`).join("+");
  const middle = Math.floor(numbers.length / 2);
  return `(${anyFrame(numbers.slice(0, middle))})+(${anyFrame(numbers.slice(middle))})`;
}

export async function extractFrame(src: string, time: number, dst: string, maxSide = 1280) {
  const scale = `scale='if(gt(iw,ih),min(${maxSide},iw),-2)':'if(gt(iw,ih),-2,min(${maxSide},ih))'`;
  const written = () => access(dst).then(() => true, () => false);
  await rm(dst, { force: true });
  // Past the last frame ffmpeg 8 exits 0 and writes nothing; ffmpeg 9 fails.
  const failure = await run("ffmpeg", ["-ss", time.toFixed(3), "-i", src, "-frames:v", "1", "-vf", scale, "-q:v", "3", dst]).then(() => null, (error: Error) => error);
  if (await written()) return;
  // A copy can end a few frames before the length the original declares: a time in that gap means its last frame.
  if (time <= (await probe(src)).duration + 1) {
    await run("ffmpeg", ["-sseof", "-1", "-i", src, "-vf", scale, "-update", "1", "-q:v", "3", dst]);
    if (await written()) return;
  }
  throw failure ?? new Error(`No frame at ${time.toFixed(2)} s`);
}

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

export async function frameStrip(files: string[], dst: string, height = 560) {
  const inputs = files.flatMap((f) => ["-i", f]);
  const scaled = files.map((_, i) => `[${i}:v]scale=-2:${height}[f${i}]`).join(";");
  const joined = files.map((_, i) => `[f${i}]`).join("");
  await run("ffmpeg", [
    ...inputs,
    "-filter_complex", `${scaled};${joined}hstack=inputs=${files.length}`,
    "-frames:v", "1", "-q:v", "4",
    dst,
  ]);
}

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

export async function extractClip(src: string, start: number, duration: number, dst: string) {
  await run("ffmpeg", [
    "-ss", Math.max(0, start).toFixed(3), "-t", duration.toFixed(3), "-i", src,
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "26", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-b:a", "96k",
    "-movflags", "+faststart",
    dst,
  ]);
}

export async function extractWav(src: string, dst: string, window?: { start: number; duration: number }) {
  await run("ffmpeg", [
    ...(window ? ["-ss", Math.max(0, window.start).toFixed(3), "-t", window.duration.toFixed(3)] : []),
    "-i", src,
    "-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le",
    dst,
  ]);
}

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
