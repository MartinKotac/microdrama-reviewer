import { readFile } from "node:fs/promises";
import { z } from "zod";
import { MODELS } from "@/ai/models";
import { callStructured, mp4, text } from "@/ai/openrouter";
import type { Usage } from "@/ai/usage";
import { STRATEGIST_GUIDE, fmt } from "@/ai/agents/shared";
import { Severity } from "@/domain/review";
import type { Line } from "@/service/pipeline/pacing";

export const STORY_ASPECTS = ["hook", "pacing", "reactions", "setup", "reveal", "completeness", "ending", "subtitles", "delivery", "acting"] as const;
/** Aspects that are notes on the performance rather than the story. */
export const PERFORMANCE_ASPECTS: readonly string[] = ["delivery", "acting"];

const StoryResult = z.object({
  subtitles: z.boolean().describe("True if the spoken lines appear as burned-in subtitles on screen"),
  issues: z.array(
    z.object({
      aspect: z.enum(STORY_ASPECTS),
      time: z.number().describe("Seconds of the moment the note concerns: the start of the slow stretch, the reveal, the missing reaction; 0 for the opening"),
      severity: Severity,
      description: z.string().describe("One sentence a writer or editor can act on"),
      confidence: z.number().describe("0 to 1: how sure you are a strategist would ask for this change"),
    }),
  ),
});
export type StoryResult = z.infer<typeof StoryResult>;

const CHECKLIST = `Judge the episode the way a microdrama strategist does. Viewers decide in the first seconds whether to scroll away, and most watch without sound.
- hook: does something gripping (conflict, a shocking line or image) happen in the first 3 seconds? An opening spent on walking, running or establishing shots loses the viewer.
- pacing: stretches where nothing moves the story; people moving or reacting unnaturally slowly; a story stretched far beyond the time it needs.
- reactions: when something dramatic happens, do the people present react on screen? Bystanders' and family's reactions are often the most entertaining part, and missing or slow ones flatten the scene.
- setup: is a character's motive, relationship or background missing, so the conflict doesn't land?
- reveal: is the big twist spent too early, leaving nothing to build toward?
- completeness: does the episode tell a whole piece of story, or is a needed beat missing?
- ending: does it end on a cliffhanger that makes the viewer want the next episode?
- subtitles: dialogue should be readable on screen; report missing subtitles once, at 0.
Story notes: at most six.

Then the performance, line by line through the transcript, listening:
- delivery: a line read with the wrong emotion or intensity for the moment (calm where it should be urgent, positive where it should be worried), wrong stress or intonation, a robotic, flat or text-to-speech sound, an unwanted accent, lines rushed with no pauses, a voice-over that gets no moment to land;
- acting: a face or body that shows no emotion, or the wrong one, at a dramatic moment; a reaction too casual for what just happened.
Name the character and quote the line, and say what the moment needs. Performance notes: at most eight, each at the start of the line.

Use the measurements; they are exact. Report only what a strategist would ask to change. Give a confidence of 0.7 or more only when the problem is clear on one watch.`;

export async function judgeStory(watchCopy: string, summary: string, transcript: (Line & { speaker: string })[], measured: string[], usage: Usage): Promise<StoryResult> {
  const lines = transcript.map((l) => `${fmt(l.start)}-${fmt(l.end)} ${l.speaker}: ${l.line}`).join("\n");
  return callStructured({
    model: MODELS.story,
    stage: "story",
    usage,
    schemaName: "story_review",
    schema: StoryResult,
    reasoning: "medium",
    system: `${STRATEGIST_GUIDE}\n\n${CHECKLIST}`,
    content: [
      mp4(await readFile(watchCopy)),
      text(`Summary: ${summary}\n\nMeasured pacing:\n${measured.map((m) => `- ${m}`).join("\n")}\n\nTranscript:\n${lines || "(no dialogue)"}`),
    ],
  });
}
