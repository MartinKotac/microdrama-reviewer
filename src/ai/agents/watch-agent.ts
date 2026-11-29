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
  summary: z.string().describe("Two or three sentences: what happens in the episode"),
  issues: z.array(CandidateSchema),
});
export type WatchResult = z.infer<typeof WatchResult>;

/**
 * The one stage that sees the episode as a viewer does, with sound. It owns what only shows up
 * over time or in the audio: lip-sync, voices, audio quality and the story. Its visual findings
 * are candidates like any other and go through verification.
 */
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

1. Transcribe every spoken line with start and end time and who says it.
2. Summarise the episode.
3. List the issues, focusing on what needs time and sound to notice:
   - audio: lines whose lip movement does not match, a voice that changes for the same character, missing or cut-off dialogue, music or effects that start or stop abruptly, volume jumps;
   - story: is there a hook in the first 3 seconds, stretches where nothing moves the story, does the ending leave a cliffhanger that lands;
   - also any character, continuity or visual problem you clearly see.
Give each issue the time where it is most visible or audible. Report story notes at the moment they concern (the opening, the slow stretch, the ending).`),
    ],
  });
}
