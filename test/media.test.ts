import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { makeProxy, probe, run, sceneScores } from "@/media/ffmpeg";
import { measureAudio } from "@/service/pipeline/audio";
import { detectShots } from "@/service/pipeline/shots";

let dir: string;
let proxy: string;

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
  await makeProxy(original, proxy, true);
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
  const shots = detectShots(await sceneScores(proxy), 6);
  assert.equal(shots.length, 3);
  assert.ok(Math.abs(shots[1].start - 2) < 0.05);
  assert.ok(Math.abs(shots[2].start - 4) < 0.05);
});

test("measures the volume jumps at both cuts", async () => {
  const shots = detectShots(await sceneScores(proxy), 6);
  const findings = await measureAudio(proxy, shots, 6);
  const jumps = findings.filter((f) => f.kind === "volume_jump");
  assert.equal(jumps.length, 2);
  assert.ok(jumps.some((j) => Math.abs(j.time - 2) < 0.05));
  assert.ok(jumps.some((j) => Math.abs(j.time - 4) < 0.05));
});
