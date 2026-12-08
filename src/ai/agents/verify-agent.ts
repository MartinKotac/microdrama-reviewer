import { readFile } from "node:fs/promises";
import { z } from "zod";
import { MODELS } from "@/ai/models";
import { callStructured, jpeg, mp4, text, type ContentPart } from "@/ai/openrouter";
import type { Usage } from "@/ai/usage";
import { SEVERITY_HINT, STRATEGIST_GUIDE, fmt } from "@/ai/agents/shared";
import { CATEGORY_LABEL, Severity, type Candidate } from "@/domain/review";

const Verdicts = z.object({
  verdicts: z.array(
    z.object({
      id: z.string(),
      verdict: z.enum(["real", "not_real", "not_worth_fixing"]),
      reasoning: z.string().describe("One sentence: what you see in the evidence that decides it"),
      confidence: z.number().describe("0 to 1: how sure you are of the verdict"),
      severity: Severity.describe(SEVERITY_HINT),
      time: z.number().describe("Best time in seconds for the note; keep the candidate's time unless the evidence shows a better one"),
      description: z.string().describe("Final note: one sentence, strategist style, corrected to what the evidence shows"),
    }),
  ),
});
export type Verdict = z.infer<typeof Verdicts>["verdicts"][number] & { model?: string };

export interface EvidenceImage {
  caption: string;
  file: string;
}

const VERIFY_INSTRUCTIONS = `You are the second reviewer. A first-pass scanner raised the candidate issues below. Scanners over-report: roughly half of their candidates are wrong (misread pixels, motion blur, intended style, a new scene mistaken for a continuity jump) or too small to act on. Check each candidate against the evidence yourself.
- real: you can see (or hear) the problem in the evidence and a strategist would ask for a fix;
- not_real: the evidence does not show it, or it is explained by angle, light, blur, compression or intent;
- not_worth_fixing: it is there but no viewer would notice or care.
Judge every candidate independently and return one verdict per id. Rewrite the description so it states exactly what the evidence shows. Give a low confidence when the evidence is too small, blurred or ambiguous to decide; a stronger reviewer will look again.`;

function candidateList(candidates: Candidate[]): string {
  return candidates
    .map((c) => `- id ${c.id} at ${fmt(c.time)}${c.before != null ? ` (compared with ${fmt(c.before)})` : ""} [${CATEGORY_LABEL[c.category]}, ${c.severity}]: ${c.description}`)
    .join("\n");
}

export async function verifyWithImages(
  candidates: Candidate[],
  images: EvidenceImage[],
  context: string,
  usage: Usage,
  model: string = MODELS.verify,
): Promise<Verdict[]> {
  const content: ContentPart[] = [text(context)];
  for (const image of images) content.push(text(image.caption), jpeg(await readFile(image.file)));
  content.push(text(`Candidates:\n${candidateList(candidates)}`));
  const result = await callStructured({
    model,
    stage: model === MODELS.verify ? "verify" : "verify-strong",
    usage,
    schemaName: "verdicts",
    schema: Verdicts,
    reasoning: "medium",
    system: `${STRATEGIST_GUIDE}\n\n${VERIFY_INSTRUCTIONS}`,
    content,
  });
  return result.verdicts.map((v) => ({ ...v, model }));
}

export async function verifyWithClip(candidates: Candidate[], clip: string, clipStart: number, usage: Usage): Promise<Verdict[]> {
  const result = await callStructured({
    model: MODELS.verifyStrong,
    stage: "verify-strong",
    usage,
    schemaName: "verdicts",
    schema: Verdicts,
    reasoning: "medium",
    system: `${STRATEGIST_GUIDE}\n\n${VERIFY_INSTRUCTIONS}`,
    content: [
      mp4(await readFile(clip)),
      text(`This clip starts at ${fmt(clipStart)} in the episode; give times in episode seconds.\nCandidates:\n${candidateList(candidates)}`),
    ],
  });
  return result.verdicts.map((v) => ({ ...v, model: MODELS.verifyStrong }));
}
