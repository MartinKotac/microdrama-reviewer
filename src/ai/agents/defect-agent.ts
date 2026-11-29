import { readFile } from "node:fs/promises";
import { MODELS } from "@/ai/models";
import { callStructured, jpeg, text, type ContentPart } from "@/ai/openrouter";
import type { Usage } from "@/ai/usage";
import { CandidateList, STRATEGIST_GUIDE, fmt, type ModelCandidate } from "@/ai/agents/shared";
import type { ShotEvidence } from "@/service/pipeline/evidence";

/**
 * One shot, looked at closely: three full-resolution frames for detail, and frame grids for what
 * changes during the shot. A narrow checklist instead of "find anything wrong".
 */
export async function scanShotForDefects(evidence: ShotEvidence, totalShots: number, usage: Usage): Promise<ModelCandidate[]> {
  const { shot } = evidence;
  const content: ContentPart[] = [
    text(`Shot ${shot.index + 1} of ${totalShots}, ${fmt(shot.start)}–${fmt(shot.end)}.`),
  ];
  for (const frame of evidence.keyframes) {
    content.push(text(`Full frame at ${fmt(frame.time)}:`), jpeg(await readFile(frame.file)));
  }
  for (const grid of evidence.grids) {
    content.push(
      text(`Frame grid, read left to right then top to bottom, at ${grid.times.map(fmt).join(", ")}:`),
      jpeg(await readFile(grid.file)),
    );
  }
  content.push(
    text(`Inspect this shot for generation defects. Go through each check deliberately:
1. Hands: count fingers on every visible hand; look for fused, extra, missing or bent-wrong fingers, hands merging with objects.
2. Faces and bodies: asymmetric or melting features, wrong eyes or teeth, limbs that bend impossibly or merge, extra limbs.
3. Over time (grids): anything that morphs, flickers, pops in or out, changes shape or identity during the shot; objects sliding without cause.
4. Text: any sign, screen, document or caption that is garbled, misspelled or unreadable.
5. Rendering: warped backgrounds, smeared regions, duplicated objects, broken physics.
For every problem give the time of the frame where it is clearest and its box on that frame (on the full frame if one is close, otherwise the grid time with box null). Return an empty list if the shot is clean; most shots have zero or one real problem.`),
  );
  const result = await callStructured({
    model: MODELS.scan,
    stage: "defects",
    usage,
    schemaName: "shot_defects",
    schema: CandidateList,
    reasoning: "low",
    system: STRATEGIST_GUIDE,
    content,
  });
  return result.issues.map((issue) => ({ ...issue, category: issue.category === "other" ? "visual_defect" : issue.category }));
}
