import { z } from "zod";
import { Category, Severity } from "@/domain/review";

/**
 * What a content strategist at a microdrama studio is looking for. Every prompt starts from this so
 * the stages agree on what counts as an issue and how serious it is.
 */
export const STRATEGIST_GUIDE = `You review microdramas before release: serialized vertical dramas told in 1-2 minute episodes for the phone, built from AI-generated shots. Each shot was generated separately, so the typical failures are the ones generation causes:
- a character's face, hair, outfit, makeup or apparent age changes from one shot to the next;
- props, set, lighting or time of day jump between shots of the same scene;
- distorted hands (extra or missing or fused fingers, impossible poses), distorted faces or eyes, melting or morphing objects, limbs or bodies merging, things appearing or vanishing mid-shot, flicker, warped backgrounds;
- garbled or illegible on-screen text (signs, phone screens, documents, captions);
- lip movement that does not match the spoken line; a wrong, missing or changed voice; abrupt audio cuts or volume jumps;
- story: a weak opening hook, slow stretches, a cliffhanger that does not land.

Write each note the way a strategist would: one plain sentence a production team can act on, naming who or what and what is wrong (e.g. "The woman's earrings disappear between the two shots of the kitchen argument.").

Severity:
- critical: a viewer notices it on the first watch, or it breaks immersion or the story (a face swap, a mangled hand or face in a close-up, missing dialogue audio, unreadable text the plot depends on);
- minor: subtle, noticed on a second look (a small prop shift, slight lighting change, background artifact).

Only report real problems worth fixing. Do not report intentional style (stylised grading, deliberate camera moves, a scene change to a new place or time, a costume change the story explains), compression noise, or the vertical framing itself. When unsure, lower the confidence rather than inventing detail.`;

/** A candidate issue as models return it. `box` is optional evidence for the verifier. */
export const CandidateSchema = z.object({
  time: z.number().describe("Seconds from the start of the episode where the problem is most visible"),
  category: Category,
  severity: Severity,
  description: z.string().describe("One sentence, strategist style"),
  confidence: z.number().describe("0 to 1: how sure you are this is a real problem worth fixing"),
  box: z
    .array(z.number())
    .nullable()
    .describe("Region of the problem on the frame nearest `time` as [ymin, xmin, ymax, xmax], each 0-1000; null if it is not a region"),
});
export type ModelCandidate = z.infer<typeof CandidateSchema>;

export const CandidateList = z.object({ issues: z.array(CandidateSchema) });

export function normalizeBox(box: number[] | null | undefined): [number, number, number, number] | null {
  if (!box || box.length !== 4) return null;
  const [ymin, xmin, ymax, xmax] = box.map((v) => Math.min(1000, Math.max(0, v)));
  if (ymax - ymin < 5 || xmax - xmin < 5) return null;
  return [ymin, xmin, ymax, xmax];
}

export const clamp01 = (value: number) => Math.min(1, Math.max(0, Number.isFinite(value) ? value : 0));

export const fmt = (seconds: number) => `${seconds.toFixed(2)}s`;
