import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { Usage, type StageUsage } from "@/ai/usage";

/**
 * Bump when a prompt or a stage's logic changes, so cached results from the old version are not
 * reused. Each stage also mixes its model and inputs into the key.
 */
export const PIPELINE_VERSION = "1";

/**
 * Runs `fn` once per distinct key and stores the result (and what it cost) on disk. The evaluation
 * reruns the pipeline many times while one stage is being tuned; this makes every other stage free.
 * Cached cost is still added to `usage`, so reports show what a fresh review costs.
 */
export async function cached<T>(
  dir: string | null,
  stage: string,
  key: unknown,
  usage: Usage,
  fn: (usage: Usage) => Promise<T>,
): Promise<T> {
  if (!dir) return fn(usage);
  const hash = createHash("sha1").update(JSON.stringify([PIPELINE_VERSION, stage, key])).digest("hex").slice(0, 16);
  const file = path.join(dir, `${stage}-${hash}.json`);
  try {
    const hit = JSON.parse(await readFile(file, "utf8")) as { value: T; usage: Record<string, StageUsage> };
    for (const [name, entry] of Object.entries(hit.usage)) usage.merge(name, entry);
    return hit.value;
  } catch {
    // miss
  }
  const local = new Usage();
  const value = await fn(local);
  for (const [name, entry] of local.stages) usage.merge(name, entry);
  await mkdir(dir, { recursive: true });
  await writeFile(file, JSON.stringify({ value, usage: local.toJSON() }));
  return value;
}
