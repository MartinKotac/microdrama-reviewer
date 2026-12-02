import { readFile } from "node:fs/promises";
import { z } from "zod";
import { MODELS } from "@/ai/models";
import { callStructured, mp4, text } from "@/ai/openrouter";
import type { Usage } from "@/ai/usage";
import { CandidateSchema, STRATEGIST_GUIDE, fmt } from "@/ai/agents/shared";
import type { Shot } from "@/domain/review";

const WatchResult = z.object({
  transcript: z.array(
    z.object({
      start: z.number(),
      end: z.number(),
      speaker: z.string().describe("Who speaks, by appearance if no name is given, or 'narrator'"),
      line: z.string(),
    }),
  ),
  summary: z.string().describe("Who the characters are (by name if said, otherwise by appearance) and what happens, scene by scene, in four to eight sentences"),
  issues: z.array(
    CandidateSchema.extend({
      before: z
        .number()
        .nullable()
        .describe("For something that changed between two moments: seconds of the earlier moment that shows how it looked before; null otherwise"),
    }),
  ),
});
export type WatchResult = z.infer<typeof WatchResult>;

export async function watchEpisode(watchCopy: string, shots: Shot[], usage: Usage): Promise<WatchResult> {
  const video = await readFile(watchCopy);
  const shotList = shots.map((s) => `shot ${s.index + 1}: ${fmt(s.start)}–${fmt(s.end)}`).join("\n");
  return callStructured({
    model: MODELS.watch,
    stage: "watch",
    usage,
    schemaName: "episode_watch",
    schema: WatchResult,
    reasoning: "medium",
    maxTokens: 16000,
    system: STRATEGIST_GUIDE,
    content: [
      mp4(video),
      text(`Watch and listen to the whole episode. The cuts were measured precisely; use them to anchor every time you give:
${shotList}

Give every time in plain seconds from the start of the episode (75.5, never 1:15.5 or 115.5 for 1:15.5).
1. Transcribe every spoken line with start and end time and who says it.
2. Summarise the episode.
3. List the issues that need time, motion and sound to notice (single shots and story are judged separately):
   - performance (category performance): an expression, gesture or delivery that doesn't fit the line or the moment: too casual, too calm, no emotion, the wrong emotion, a reaction that is missing or flat; a voice that sounds robotic, flat or like text-to-speech; wrong stress or intonation on a line; an unwanted accent; lines rushed with no pauses, or a voice-over that gets no moment to land;
   - audio (category audio): lip movement that does not match the line; a voice that changes for the same character; missing or cut-off dialogue; a voice-over or line too quiet to hear over music; music or effects that start or stop abruptly; volume jumps; a sound effect the action needs that is missing or too weak;
   - also any character, continuity or visual problem you clearly see.
   For performance, name the character and the line, and say what the moment needs instead.
Give each issue the time where it is most visible or audible. When something changed (a ring, an outfit, hair, a prop), give the time where it looks wrong and, as \`before\`, the time of an earlier moment that shows how it looked.`),
    ],
  });
}
