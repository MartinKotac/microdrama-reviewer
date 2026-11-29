import { readFile } from "node:fs/promises";
import { z } from "zod";
import { MODELS } from "@/ai/models";
import { callStructured, jpeg, text } from "@/ai/openrouter";
import type { Usage } from "@/ai/usage";
import { CandidateSchema, STRATEGIST_GUIDE, fmt, type ModelCandidate } from "@/ai/agents/shared";
import type { ShotEvidence } from "@/service/pipeline/evidence";

const CutResult = z.object({
  sameScene: z.boolean().describe("True if both frames belong to the same scene: same place and continuous time"),
  reasoning: z.string().describe("One or two sentences on what stays and what changes across the cut"),
  issues: z.array(CandidateSchema),
});

/**
 * The last frame before a cut next to the first frame after it. Side by side is where a model can
 * actually compare; asked about a whole video, it does not remember what the lamp looked like.
 */
export async function checkCut(before: ShotEvidence, after: ShotEvidence, usage: Usage): Promise<ModelCandidate[]> {
  const last = before.keyframes[before.keyframes.length - 1];
  const first = after.keyframes[0];
  const result = await callStructured({
    model: MODELS.scan,
    stage: "continuity",
    usage,
    schemaName: "cut_continuity",
    schema: CutResult,
    reasoning: "low",
    system: STRATEGIST_GUIDE,
    content: [
      text(`Frame A: end of shot ${before.shot.index + 1}, at ${fmt(last.time)}.`),
      jpeg(await readFile(last.file)),
      text(`Frame B: start of shot ${after.shot.index + 1}, at ${fmt(first.time)}, right after the cut.`),
      jpeg(await readFile(first.file)),
      text(`First decide whether A and B are the same scene (same location, continuous time). A different camera angle or a reverse shot in a conversation is still the same scene.
If it is the same scene, compare carefully and list continuity breaks: a prop that moves, appears or disappears; a character's clothing, hair or accessories that differ; set or background that changes; lighting direction, colour or time of day that jumps; a character's position that is impossible given the cut.
If it is a new scene, return no issues unless something is clearly wrong in B itself.
Report each issue at ${fmt(first.time)} (category continuity or character_consistency), with its box on frame B.`),
    ],
  });
  // Across a scene change only clear problems in B itself count, never "continuity breaks".
  return result.sameScene ? result.issues : result.issues.filter((i) => i.confidence >= 0.8 && i.category !== "continuity");
}
