import { readFile } from "node:fs/promises";
import { z } from "zod";
import { MODELS } from "@/ai/models";
import { callStructured, text, wav } from "@/ai/openrouter";
import type { Usage } from "@/ai/usage";
import { STRATEGIST_GUIDE, fmt } from "@/ai/agents/shared";
import { Severity } from "@/domain/review";
import type { AudioFinding } from "@/service/pipeline/audio";

const Listening = z.object({
  isProblem: z.boolean().describe("True only if a viewer would hear this as a mistake, not as intended"),
  description: z.string().describe("One sentence, strategist style, describing what is heard"),
  severity: Severity,
  confidence: z.number(),
});

/** A listening model hears the few seconds around a measured anomaly and judges it. */
export async function judgeAudioFinding(clip: string, clipStart: number, finding: AudioFinding, usage: Usage) {
  return callStructured({
    model: MODELS.watch,
    stage: "audio",
    usage,
    schemaName: "audio_judgement",
    schema: Listening,
    reasoning: "low",
    system: STRATEGIST_GUIDE,
    content: [
      wav(await readFile(clip)),
      text(`This clip starts at ${fmt(clipStart)} in the episode. Our meter measured: ${finding.measured}.
Listen around ${fmt(finding.time)}. Is it an audio mistake a viewer would notice (dialogue or music cut off mid-word or mid-note, a jarring volume jump, audio dropping out, a distorted spike), or is it intended (a dramatic pause, a scene transition, a deliberate music hit, natural quiet)?`),
    ],
  });
}
