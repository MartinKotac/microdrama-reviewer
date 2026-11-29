import { mkdir } from "node:fs/promises";
import path from "node:path";
import { compareAppearances, groupCharacters, shotCensus, type Appearance } from "@/ai/agents/character-agent";
import { clamp01, normalizeBox } from "@/ai/agents/shared";
import { OutOfCreditError } from "@/ai/openrouter";
import type { Usage } from "@/ai/usage";
import type { Candidate } from "@/domain/review";
import { cropRegion, imageSize } from "@/media/ffmpeg";
import type { ShotEvidence } from "@/service/pipeline/evidence";
import { mapSettled } from "@/service/pipeline/limit";

const MAX_APPEARANCES_PER_CHARACTER = 12;

/**
 * Character consistency in three steps: find people in every shot (census), group the crops into
 * characters (registry), then compare each character's appearances side by side.
 */
export async function checkCharacters(
  evidence: ShotEvidence[],
  dir: string,
  usage: Usage,
  signal?: AbortSignal,
): Promise<{ candidates: Candidate[]; errors: string[] }> {
  await mkdir(dir, { recursive: true });
  const fatal = (e: unknown) => e instanceof OutOfCreditError;

  const census = await mapSettled(
    evidence,
    6,
    async (ev) => {
      const frame = ev.keyframes[1];
      const people = await shotCensus(frame, usage);
      const size = await imageSize(frame.file);
      const found: Appearance[] = [];
      for (const [i, person] of people.entries()) {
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
      return found;
    },
    fatal,
    signal,
  );
  // Each phase is judged against its own calls: all failing means the check did not run.
  if (evidence.length && census.errors.length === evidence.length) throw new Error(`Census failed: ${census.errors[0]}`);
  const appearances = census.results.flatMap((r) => r ?? []);
  const partial = census.errors.length ? [`census: ${census.errors.length} of ${evidence.length} calls failed`] : [];
  if (appearances.length < 2) return { candidates: [], errors: partial };

  const characters = await groupCharacters(appearances, usage);
  const byId = new Map(appearances.map((a) => [a.id, a]));

  const recurring = characters.filter((c) => c.appearances.length >= 2);
  const comparisons = await mapSettled(
    recurring,
    4,
    async (character) => {
      const own = character.appearances
        .map((id) => byId.get(id))
        .filter((a): a is Appearance => Boolean(a))
        .sort((a, b) => a.time - b.time);
      const sampled = sample(own, MAX_APPEARANCES_PER_CHARACTER);
      const result = await compareAppearances(character.name, sampled, usage);
      return result.issues.flatMap((issue): Candidate[] => {
        const at = byId.get(issue.appearance);
        if (!at) return [];
        const other = byId.get(issue.comparedTo);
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
  if (recurring.length && comparisons.errors.length === recurring.length) {
    throw new Error(`Character comparisons failed: ${comparisons.errors[0]}`);
  }
  if (comparisons.errors.length) partial.push(`comparisons: ${comparisons.errors.length} of ${recurring.length} calls failed`);
  return { candidates: comparisons.results.flatMap((r) => r ?? []), errors: partial };
}

function sample<T>(items: T[], max: number): T[] {
  if (items.length <= max) return items;
  const step = items.length / max;
  return Array.from({ length: max }, (_, i) => items[Math.floor(i * step)]);
}
