import { createWriteStream } from "node:fs";
import { readdir, rm } from "node:fs/promises";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { MODELS } from "@/ai/models";
import { OutOfCreditError } from "@/ai/openrouter";
import type { ReviewResult, ReviewStatus } from "@/domain/review";
import { probe } from "@/media/ffmpeg";
import {
  createReview,
  deleteExpired,
  loadResult,
  loadStatus,
  pruneWorkFiles,
  reviewDir,
  saveResult,
  saveStatus,
} from "@/repository/review-store";
import { LIMITS, VIDEO_EXTENSIONS } from "@/service/config";
import { hasCredit, markOutOfCredit } from "@/service/credit-service";
import { runReview } from "@/service/pipeline/run-review";

export class UploadError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

interface QueueState {
  running: Set<string>;
  waiting: string[];
  lastCleanup: number;
}
// Survives hot reload in development; in production there is one process.
const queue: QueueState = ((globalThis as Record<string, unknown>).__reviewQueue ??= {
  running: new Set<string>(),
  waiting: [],
  lastCleanup: 0,
}) as QueueState;

export async function acceptUpload(body: ReadableStream<Uint8Array>, fileName: string): Promise<string> {
  const ext = path.extname(fileName).toLowerCase();
  if (!VIDEO_EXTENSIONS.includes(ext)) {
    throw new UploadError(`Upload a video file (${VIDEO_EXTENSIONS.join(", ")}).`, 415);
  }
  const status = await createReview(fileName);
  const original = path.join(reviewDir(status.id), `original${ext}`);
  let received = 0;
  const counter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      received += chunk.length;
      if (received > LIMITS.maxUploadBytes) callback(new UploadError(`The file is over ${LIMITS.maxUploadBytes / 1024 / 1024} MB.`, 413));
      else callback(null, chunk);
    },
  });
  try {
    await pipeline(Readable.fromWeb(body as import("node:stream/web").ReadableStream), counter, createWriteStream(original));
    if (received === 0) throw new UploadError("The upload was empty.", 400);
    let info;
    try {
      info = await probe(original);
    } catch (error) {
      console.warn(`upload ${status.id}: probe failed (${received} bytes): ${(error as Error).message}`);
      throw new UploadError("This file could not be read as a video.", 415);
    }
    if (info.duration > LIMITS.maxDurationSeconds) {
      throw new UploadError(`The episode is ${Math.round(info.duration)} s long; the limit is ${LIMITS.maxDurationSeconds} s.`, 413);
    }
  } catch (error) {
    await rm(reviewDir(status.id), { recursive: true, force: true });
    throw error instanceof UploadError ? error : new UploadError("The upload did not complete.", 400);
  }
  queue.waiting.push(status.id);
  pump();
  return status.id;
}

function pump() {
  if (Date.now() - queue.lastCleanup > 3600_000) {
    queue.lastCleanup = Date.now();
    void deleteExpired();
  }
  while (queue.running.size < LIMITS.concurrentReviews && queue.waiting.length) {
    const id = queue.waiting.shift()!;
    queue.running.add(id);
    void process_(id)
      .catch((error) => console.error(`review ${id}: could not record the outcome:`, error))
      .finally(() => {
        queue.running.delete(id);
        pump();
      });
  }
}

async function process_(id: string) {
  const status = await loadStatus(id);
  if (!status) return;
  const startedAt = Date.now();

  if (!(await hasCredit())) {
    status.state = "failed";
    status.outOfCredit = true;
    await saveStatus(status);
    await pruneWorkFiles(id).catch(() => undefined);
    return;
  }
  status.state = "running";
  await saveStatus(status);

  // Stage updates arrive from parallel stages; writes are chained so they never interleave.
  let writing = Promise.resolve();
  const persist = () => {
    writing = writing.then(() => saveStatus(status)).catch(() => undefined);
  };

  try {
    const dir = reviewDir(id);
    const originalName = (await readdir(dir)).find((f) => f.startsWith("original"));
    if (!originalName) throw new Error("The uploaded file is missing.");
    const output = await runReview({
      original: path.join(dir, originalName),
      workDir: dir,
      cache: false,
      onStage: (stage, state, message) => {
        status.stages[stage] = state;
        if (state === "failed" && message) {
          console.warn(`review ${id}: stage ${stage} failed: ${message}`);
          status.messages.push(`${stage} check unavailable for this review.`);
        }
        persist();
      },
    });
    const result: ReviewResult = {
      id,
      video: output.video,
      shots: output.shots,
      issues: output.issues,
      costUsd: output.usage.totalUsd,
      durationMs: Date.now() - startedAt,
      incomplete: output.incomplete,
      models: { ...MODELS },
    };
    await saveResult(result);
    status.state = "done";
    const finished = Object.entries(output.timings).map(([stage, t]) => `${stage} ${t.end.toFixed(0)}`).join(", ");
    console.info(`review ${id}: ${result.issues.length} notes, $${result.costUsd.toFixed(3)}, ${(result.durationMs / 1000).toFixed(0)} s (stages done at s: ${finished})`);
  } catch (error) {
    status.state = "failed";
    if (error instanceof OutOfCreditError) {
      status.outOfCredit = true;
      status.messages = [];
      markOutOfCredit();
    } else {
      console.error(`review ${id} failed:`, error);
      status.messages = ["The review could not be completed. Please try again."];
    }
  }
  await writing;
  await saveStatus(status);
  await pruneWorkFiles(id).catch(() => undefined);
}

export interface ReviewView {
  status: ReviewStatus;
  result: ReviewResult | null;
  queuePosition: number | null;
}

export async function getReview(id: string): Promise<ReviewView | null> {
  const status = await loadStatus(id);
  if (!status) return null;
  // A review that was queued or running when the server restarted will never finish.
  if ((status.state === "queued" || status.state === "running") && !queue.running.has(id) && !queue.waiting.includes(id)) {
    status.state = "failed";
    status.messages.push("The review was interrupted by a server restart. Please upload the episode again.");
    await saveStatus(status);
  }
  const position = queue.waiting.indexOf(id);
  return {
    status,
    result: status.state === "done" ? await loadResult(id) : null,
    queuePosition: position >= 0 ? position + 1 : null,
  };
}
