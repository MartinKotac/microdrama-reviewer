import { mkdtemp, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { cropRegion, extractClip, extractWav, imageSize, parseSceneScores, prepareCopies, probe, PROXY_FPS } from "@/media/ffmpeg";
import { measureAudio } from "@/service/pipeline/audio";
import { extractEvidence, frameAt, shotGrids } from "@/service/pipeline/evidence";
import { detectShots, DEFAULT_SHOT_OPTIONS } from "@/service/pipeline/shots";

const files = process.argv.slice(2);
if (!files.length) {
  console.error("Usage: npx tsx scripts/check-media.ts <video>...");
  process.exit(1);
}

function expect(condition: boolean, message: string) {
  if (!condition) throw new Error(message);
}

async function step<T>(name: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw new Error(`${name}: ${error instanceof Error ? error.message : error}`);
  }
}

async function nonEmpty(file: string) {
  expect((await stat(file)).size > 0, `${path.basename(file)} is empty`);
}

async function check(file: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "check-"));
  try {
    const started = Date.now();
    const video = await probe(file);
    const proxy = path.join(dir, "proxy.mp4");
    const watch = path.join(dir, "watch.mp4");
    const scores = parseSceneScores(await prepareCopies(file, { proxy, watch }, video.hasAudio));
    const prepared = (Date.now() - started) / 1000;

    const proxyInfo = await probe(proxy);
    const watchInfo = await probe(watch);
    expect(Math.abs(proxyInfo.duration - video.duration) < 0.5, `proxy lasts ${proxyInfo.duration} s, source ${video.duration} s`);
    expect(Math.abs(watchInfo.duration - video.duration) < 0.5, `watch copy lasts ${watchInfo.duration} s`);
    expect(proxyInfo.hasAudio === video.hasAudio && watchInfo.hasAudio === video.hasAudio, "audio lost in a copy");
    expect(Math.abs(scores.length - video.duration * PROXY_FPS) <= video.duration * PROXY_FPS * 0.02 + 2, `${scores.length} scene scores for ${video.duration} s`);

    const shots = detectShots(scores, video.duration, DEFAULT_SHOT_OPTIONS);
    expect(shots.length > 0 && Math.abs(shots.at(-1)!.end - video.duration) < 0.5, "shots do not cover the video");

    const evidence = await step("keyframes and strips", () => extractEvidence(proxy, shots, video.duration, dir));
    for (const { shot, keyframes, strip } of evidence) {
      expect(keyframes.length === 3, `shot ${shot.index} has ${keyframes.length} keyframes`);
      for (const k of keyframes) {
        expect(k.time >= shot.start - 0.05 && k.time <= shot.end + 0.05, `keyframe ${k.time} s outside shot ${shot.index}`);
        await nonEmpty(k.file);
      }
      await nonEmpty(strip);
    }

    for (const shot of [shots[0], shots.at(-1)!]) for (const grid of await step(`grids of shot ${shot.index} (${shot.start}-${shot.end} s)`, () => shotGrids(proxy, shot, dir))) await nonEmpty(grid.file);
    for (const time of [0, video.duration / 2, Math.max(0, video.duration - 0.05)]) {
      const frame = await step(`frame at ${time.toFixed(2)} s`, () => frameAt(proxy, time, dir));
      const crop = path.join(dir, `crop-${time.toFixed(2)}.jpg`);
      await step(`crop at ${time.toFixed(2)} s`, async () => cropRegion(frame.file, [200, 200, 800, 800], await imageSize(frame.file), crop));
      await nonEmpty(crop);
    }

    const clipLength = Math.min(4, video.duration);
    const middle = Math.max(0, video.duration / 2 - clipLength / 2);
    await step("watch clip", () => extractClip(watch, middle, clipLength, path.join(dir, "watch-clip.mp4")));
    await step("proxy clip", () => extractClip(proxy, middle, clipLength, path.join(dir, "proxy-clip.mp4")));
    let audio = "no audio";
    if (video.hasAudio) {
      await step("line audio", () => extractWav(proxy, path.join(dir, "line.wav"), { start: middle, duration: clipLength }));
      audio = `${(await step("audio checks", () => measureAudio(proxy, shots, video.duration))).length} audio findings`;
    }
    const keyframes = evidence.reduce((n, e) => n + e.keyframes.length, 0);
    return `${video.width}x${video.height}, ${video.duration.toFixed(0)} s, ${shots.length} shots, ${keyframes} keyframes, ${audio}; copies ${prepared.toFixed(0)} s, all ${((Date.now() - started) / 1000).toFixed(0)} s`;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

let failed = 0;
for (const file of files) {
  try {
    console.log(`ok    ${path.basename(file)}: ${await check(file)}`);
  } catch (error) {
    failed++;
    console.log(`FAIL  ${path.basename(file)}: ${error instanceof Error ? error.message : error}`);
  }
}
console.log(`${files.length - failed}/${files.length} videos passed`);
process.exit(failed ? 1 : 0);
