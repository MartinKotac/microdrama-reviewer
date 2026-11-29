import { randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { STAGES, type ReviewResult, type ReviewStatus } from "@/domain/review";

/**
 * Reviews live on disk, one folder each: no database. A review is written once by its job and then
 * only read by id, which is what files are good at.
 *
 *   <DATA_DIR>/reviews/<id>/status.json   stage progress, rewritten as the job runs
 *   <DATA_DIR>/reviews/<id>/result.json   the notes, cost and duration
 *   <DATA_DIR>/reviews/<id>/proxy.mp4     the copy the player streams
 */
const ROOT = path.resolve(process.env.DATA_DIR || "./data", "reviews");
const RETENTION_DAYS = Number(process.env.RETENTION_DAYS) || 3;
const ID = /^[A-Za-z0-9_-]{12}$/;

export const reviewDir = (id: string) => {
  if (!ID.test(id)) throw new Error("Invalid review id");
  return path.join(ROOT, id);
};

export const isReviewId = (id: string) => ID.test(id);

export async function createReview(fileName: string): Promise<ReviewStatus> {
  const id = randomBytes(9).toString("base64url");
  await mkdir(reviewDir(id), { recursive: true });
  const status: ReviewStatus = {
    id,
    fileName: fileName.slice(0, 200),
    createdAt: new Date().toISOString(),
    state: "queued",
    stages: Object.fromEntries(STAGES.map((s) => [s.key, "pending"])) as ReviewStatus["stages"],
    messages: [],
  };
  await saveStatus(status);
  return status;
}

async function writeJson(file: string, value: unknown) {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, JSON.stringify(value, null, 2));
  await rename(tmp, file);
}

async function readJson<T>(file: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(file, "utf8")) as T;
  } catch {
    return null;
  }
}

export const saveStatus = (status: ReviewStatus) => writeJson(path.join(reviewDir(status.id), "status.json"), status);
export const loadStatus = (id: string) => readJson<ReviewStatus>(path.join(reviewDir(id), "status.json"));
export const saveResult = (result: ReviewResult) => writeJson(path.join(reviewDir(result.id), "result.json"), result);
export const loadResult = (id: string) => readJson<ReviewResult>(path.join(reviewDir(id), "result.json"));
export const proxyPath = (id: string) => path.join(reviewDir(id), "proxy.mp4");

/** After a review, only what the page needs is kept: frames, crops and the upload itself go. */
export async function pruneWorkFiles(id: string) {
  const dir = reviewDir(id);
  for (const entry of await readdir(dir)) {
    if (entry === "status.json" || entry === "result.json" || entry === "proxy.mp4") continue;
    await rm(path.join(dir, entry), { recursive: true, force: true });
  }
}

/** Deletes reviews older than the retention period. */
export async function deleteExpired() {
  let entries: string[];
  try {
    entries = await readdir(ROOT);
  } catch {
    return;
  }
  const cutoff = Date.now() - RETENTION_DAYS * 24 * 3600 * 1000;
  for (const entry of entries) {
    const dir = path.join(ROOT, entry);
    try {
      if ((await stat(dir)).mtimeMs < cutoff) await rm(dir, { recursive: true, force: true });
    } catch {
      // already gone
    }
  }
}
