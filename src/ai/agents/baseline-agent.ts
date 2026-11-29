import { readFile } from "node:fs/promises";
import { MODELS } from "@/ai/models";
import { callStructured, mp4, text } from "@/ai/openrouter";
import type { Usage } from "@/ai/usage";
import { CandidateList, STRATEGIST_GUIDE, type ModelCandidate } from "@/ai/agents/shared";

/**
 * The standard approach the brief describes, kept as a reference for the evaluation: the whole
 * video and one prompt. Same model and guidance as the watch stage, so the comparison measures
 * the pipeline, not a better prompt.
 */
export async function baselineReview(watchCopy: string, usage: Usage): Promise<ModelCandidate[]> {
  const video = await readFile(watchCopy);
  const result = await callStructured({
    model: MODELS.watch,
    stage: "baseline",
    usage,
    schemaName: "episode_review",
    schema: CandidateList,
    reasoning: "medium",
    maxTokens: 12000,
    system: STRATEGIST_GUIDE,
    content: [
      mp4(video),
      text("Review this episode and list every issue a content strategist would flag before release, with the time in seconds where each is most visible."),
    ],
  });
  return result.issues;
}
