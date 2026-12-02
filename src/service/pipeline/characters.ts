import { mkdir } from "node:fs/promises";
import path from "node:path";
import { batchCensus, compareAppearances, groupCharacters, type Appearance } from "@/ai/agents/character-agent";
import { clamp01, normalizeBox } from "@/ai/agents/shared";
import { OutOfCreditError } from "@/ai/openrouter";
import type { Usage } from "@/ai/usage";
import type { Candidate } from "@/domain/review";
import { cropRegion, imageSize } from "@/media/ffmpeg";
import type { ShotEvidence } from "@/service/pipeline/evidence";
import { mapSettled } from "@/service/pipeline/limit";

const MAX_APPEARANCES_PER_CHARACTER = 8;
const MAX_DOUBTFUL_PAIRS = 3;
const CENSUS_BATCH = 8;

export async function checkCharacters(
  evidence: ShotEvidence[],
  dir: string,
  usage: Usage,
  signal?: AbortSignal,
): Promise<{ candidates: Candidate[]; errors: string[]; cast: string[] }> {
  await mkdir(dir, { recursive: true });
  const fatal = (e: unknown) => e instanceof OutOfCreditError;

  const batches: ShotEvidence[][] = [];
  for (let i = 0; i < evidence.length; i += CENSUS_BATCH) batches.push(evidence.slice(i, i + CENSUS_BATCH));
  const census = await mapSettled(
    batches,
    4,
    async (batch) => {
      const people = await batchCensus(batch.map((ev) => ev.keyframes[1]), usage);
      const found: Appearance[] = [];
      for (const [b, ev] of batch.entries()) {
        const frame = ev.keyframes[1];
        const size = await imageSize(frame.file);
        for (const [i, person] of people[b].entries()) {
          const personBox = normalizeBox(person.personBox);
          if (!personBox) continue;
          const id = `S${ev.shot.index + 1}P${i + 1}`;
          const personCrop = path.join(dir, `${id}-person.jpg`);
          await cropRegion(frame.file, personBox, size, personCrop, 0.05);
          const faceBox = normalizeBox(person.faceBox);
          let faceCrop: string | null = null;
          if (faceBox) {
            faceCrop = path.join(dir, `${id}-face.jpg`);
            await cropRegion(frame.file, faceBox, size, faceCrop, 0.35);
          }
          found.push({
            id,
            shot: ev.shot.index,
            time: frame.time,
            description: `${person.description}; hair: ${person.hair}; outfit: ${person.outfit}; age: ${person.apparentAge}`,
            personCrop,
            faceCrop,
          });
        }
      }
      return found;
    },
    fatal,
    signal,
  );
  if (batches.length && census.errors.length === batches.length) throw new Error(`Census failed: ${census.errors[0]}`);
  const appearances = census.results.flatMap((r) => r ?? []);
  const partial = census.errors.length ? [`census: ${census.errors.length} of ${batches.length} calls failed`] : [];
  if (appearances.length < 2) return { candidates: [], errors: partial, cast: [] };

  const registry = await groupCharacters(appearances, usage);
  const byId = new Map(appearances.map((a) => [a.id, a]));
  const appearancesOf = (ids: string[]) =>
    ids
      .map((id) => byId.get(id))
      .filter((a): a is Appearance => Boolean(a))
      .sort((a, b) => a.time - b.time)
      .filter((a, i, all) => all.findIndex((b) => b.shot === a.shot) === i);

  const jobs: { name: string; own: Appearance[]; doubt?: string }[] = registry.characters
    .map((c) => ({ name: c.name, own: appearancesOf(c.appearances) }))
    .filter((job) => job.own.length >= 2);
  const byName = new Map(registry.characters.map((c) => [c.name, c]));
  for (const pair of registry.possiblySame.slice(0, MAX_DOUBTFUL_PAIRS)) {
    const a = byName.get(pair.a);
    const b = byName.get(pair.b);
    if (!a || !b || a === b) continue;
    const shotsA = new Set(appearancesOf(a.appearances).map((x) => x.shot));
    if (appearancesOf(b.appearances).some((x) => shotsA.has(x.shot))) continue;
    jobs.push({ name: `${a.name} / ${b.name}`, own: appearancesOf([...a.appearances, ...b.appearances]), doubt: pair.reason });
  }

  const comparisons = await mapSettled(
    jobs,
    4,
    async (job) => {
      const sampled = sample(job.own, MAX_APPEARANCES_PER_CHARACTER);
      const result = await compareAppearances(job.name, sampled, usage, job.doubt);
      return result.issues.flatMap((issue): Candidate[] => {
        const at = byId.get(issue.appearance);
        const other = byId.get(issue.comparedTo);
        if (!at || (other && other.shot === at.shot)) return [];
        const crops = (a: Appearance, label: string) => [
          ...(a.faceCrop ? [{ caption: `${label} face (shot ${a.shot + 1})`, file: a.faceCrop }] : []),
          { caption: `${label} full figure (shot ${a.shot + 1})`, file: a.personCrop },
        ];
        return [
          {
            id: "",
            time: at.time,
            category: "character_consistency",
            severity: issue.severity,
            description: issue.description,
            confidence: clamp01(issue.confidence),
            source: `characters:${issue.aspect}`,
            shot: at.shot,
            otherShot: other?.shot ?? null,
            box: null,
            evidence: [...(other ? crops(other, "Earlier") : []), ...crops(at, "This")],
          },
        ];
      });
    },
    fatal,
    signal,
  );
  if (jobs.length && comparisons.errors.length === jobs.length) {
    throw new Error(`Character comparisons failed: ${comparisons.errors[0]}`);
  }
  if (comparisons.errors.length) partial.push(`comparisons: ${comparisons.errors.length} of ${jobs.length} calls failed`);
  const cast = [
    ...registry.characters.map((c) => `${c.name}: ${c.appearances.join(", ")}`),
    ...registry.possiblySame.map((p) => `possibly the same: ${p.a} / ${p.b} (${p.reason})`),
    ...jobs.map((job, i) => `compared ${job.name}: ${comparisons.results[i]?.length ?? "failed"} findings`),
  ];
  return { candidates: comparisons.results.flatMap((r) => r ?? []), errors: partial, cast };
}

function sample<T>(items: T[], max: number): T[] {
  if (items.length <= max) return items;
  const step = items.length / max;
  return Array.from({ length: max }, (_, i) => items[Math.floor(i * step)]);
}
