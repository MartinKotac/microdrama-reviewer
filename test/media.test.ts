import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { anyFrame, extractFrame, extractFrames, parseSceneScores, prepareCopies, probe, run } from "@/media/ffmpeg";
import { measureAudio } from "@/service/pipeline/audio";
import { detectShots } from "@/service/pipeline/shots";

let dir: string;
let proxy: string;
let scores: { time: number; score: number }[];

// Three 2-second shots of different test patterns; the middle one is much louder.
before(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "reviewer-test-"));
  const original = path.join(dir, "episode.mp4");
  await run("ffmpeg", [
    "-f", "lavfi", "-i", "testsrc2=s=360x640:r=30:d=2",
    "-f", "lavfi", "-i", "mandelbrot=s=360x640:r=30",
    "-f", "lavfi", "-i", "smptebars=s=360x640:r=30:d=2",
    "-f", "lavfi", "-i", "sine=f=440:d=2",
    "-f", "lavfi", "-i", "sine=f=660:d=2",
    "-f", "lavfi", "-i", "sine=f=330:d=2",
    "-filter_complex",
    "[1:v]trim=duration=2,setpts=PTS-STARTPTS[m];[0:v][m][2:v]concat=n=3:v=1:a=0[v];[4:a]volume=8[a2];[3:a][a2][5:a]concat=n=3:v=0:a=1[a]",
    "-map", "[v]", "-map", "[a]", "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac",
    original,
  ]);
  proxy = path.join(dir, "proxy.mp4");
  scores = parseSceneScores(await prepareCopies(original, { proxy, watch: path.join(dir, "watch.mp4") }, true));
});

after(async () => {
  await rm(dir, { recursive: true, force: true });
});

test("probe reads duration, size and audio", async () => {
  const info = await probe(proxy);
  assert.ok(Math.abs(info.duration - 6) < 0.1);
  assert.equal(info.width, 360);
  assert.equal(info.height, 640);
  assert.equal(info.hasAudio, true);
});

test("finds the two cuts", async () => {
  const shots = detectShots(scores, 6);
  assert.equal(shots.length, 3);
  assert.ok(Math.abs(shots[1].start - 2) < 0.05);
  assert.ok(Math.abs(shots[2].start - 4) < 0.05);
});

test("measures the volume jumps at both cuts", async () => {
  const shots = detectShots(scores, 6);
  const findings = await measureAudio(proxy, shots, 6);
  const jumps = findings.filter((f) => f.kind === "volume_jump");
  assert.equal(jumps.length, 2);
  assert.ok(jumps.some((j) => Math.abs(j.time - 2) < 0.05));
  assert.ok(jumps.some((j) => Math.abs(j.time - 4) < 0.05));
});

test("the watch copy is small and keeps the sound", async () => {
  const info = await probe(path.join(dir, "watch.mp4"));
  assert.ok(Math.abs(info.duration - 6) < 0.15);
  assert.equal(info.fps, 10);
  assert.equal(info.hasAudio, true);
});

test("frames come out in one pass, one per requested time, at the nearest proxy frame", async () => {
  const frames = await extractFrames(proxy, [0.5, 2.51, 0.5, 5.99], 6, dir, "f");
  assert.deepEqual(frames.map((f) => f.time), [0.52, 2.52, 0.52, 5.96]);
  assert.equal(frames[0].file, frames[2].file);
  const [first, second] = await Promise.all([frames[0], frames[1]].map((f) => run("ffprobe", ["-v", "error", "-show_entries", "stream=width", "-of", "csv=p=0", f.file])));
  assert.equal(first.stdout.trim(), "360");
  assert.equal(second.stdout.trim(), "360");
});

test("frames left from an earlier run in the same folder are not reused", async () => {
  const { writeFile, readdir } = await import("node:fs/promises");
  await writeFile(path.join(dir, "g-0002.jpg"), "stale");
  const frames = await extractFrames(proxy, [1], 6, dir, "g");
  assert.equal(frames.length, 1);
  assert.deepEqual((await readdir(dir)).filter((f) => f.startsWith("g-")), ["g-0001.jpg"]);
});

test("the frame expression stays shallow however many frames are asked for", () => {
  const numbers = Array.from({ length: 900 }, (_, i) => i * 7);
  const expression = anyFrame(numbers);
  let depth = 0;
  let deepest = 0;
  for (const c of expression) {
    if (c === "(") deepest = Math.max(deepest, ++depth);
    if (c === ")") depth--;
  }
  assert.ok(deepest <= 12);
  assert.equal(expression.match(/eq\(n/g)?.length, numbers.length);
});

test("a frame asked for just past the end of the copy is its last frame; far past it is an error", async () => {
  const last = path.join(dir, "last.jpg");
  await extractFrame(proxy, 6.2, last);
  assert.ok((await probe(last)).width > 0);
  await assert.rejects(extractFrame(proxy, 30, path.join(dir, "none.jpg")));
});
