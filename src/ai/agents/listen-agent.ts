import { readFile } from "node:fs/promises";
import { z } from "zod";
import { MODELS } from "@/ai/models";
import { callStructured, mp4, text } from "@/ai/openrouter";
import type { Usage } from "@/ai/usage";
import { STRATEGIST_GUIDE, fmt } from "@/ai/agents/shared";
import { Severity } from "@/domain/review";

export interface SpokenLine {
  start: number;
  end: number;
  speaker: string;
  line: string;
}

const LineRead = z.object({
  line: z.number().describe("Line number as given"),
  moment: z.string().describe("A few words: what the moment calls for (fear, anger, quiet grief, urgency...)"),
  heard: z.string().describe("A few words: how the line actually sounds and looks"),
  delivery: z.number().describe("1-5 against how a professional actor would play this moment: 5 nothing to fix, 3 passable but a strategist would ask for more, 1 wrong for the moment"),
  emotion: z.enum(["fits", "wrong", "flat"]).describe("Does the delivery and the face carry what the moment calls for?"),
  voice: z.enum(["natural", "robotic"]).describe("robotic: synthetic, text-to-speech, monotone or oddly stressed"),
  accent: z.enum(["consistent", "off"]).describe("off: an accent that doesn't fit the character or changes between their lines"),
  timing: z.enum(["ok", "rushed", "no_room"]).describe("rushed: no pauses between phrases; no_room: the line (often a voice-over) gets no moment to land before the next"),
  audible: z.enum(["clear", "hard_to_hear"]).describe("hard_to_hear: too quiet, buried under music or effects, or cut off"),
});
export type LineRead = z.infer<typeof LineRead>;

const Listening = z.object({
  lines: z.array(LineRead).describe("One entry per line, in order"),
  notes: z.array(
    z.object({
      line: z.number().describe("The line the note is about"),
      category: z.enum(["performance", "audio"]).describe("audio for audibility and accent, performance for the rest"),
      severity: Severity,
      description: z.string().describe("One sentence: who, the line (quoted briefly), what is wrong and what the moment needs"),
      confidence: z.number().describe("0 to 1: how sure you are a strategist would ask for this change"),
    }),
  ),
});
export type ListeningResult = z.infer<typeof Listening>;

const QUESTIONS = `You are listening for one thing: how the dialogue is performed and heard. Strategists send many notes on voices in AI-generated episodes: a line read with the wrong emotion ("too positive, should be concerned"), no emotion at a dramatic moment, a robotic or text-to-speech sound, the wrong word stressed, an accent that doesn't fit, lines rushed with no pauses, a voice-over that is too quiet or gets no moment to land.
Listen to every line in the clip. First fill in \`lines\`: what each moment calls for, how it actually sounds, the delivery rating, then the labels. Then write a note for each line a strategist would ask to redo.
Judge as demandingly as the strategist does. These voices are AI-generated: lines often sound right in isolation but carry the wrong intensity for the moment (calm where it should be urgent, pleasant where it should be threatening), and strategists flag several lines a minute. A typical AI-voiced line rates 2 or 3; reserve 4 and 5 for lines a strategist would not touch.`;

export async function listenToLines(clip: string, clipStart: number, lines: SpokenLine[], context: string, usage: Usage): Promise<ListeningResult> {
  const list = lines.map((l, i) => `${i + 1}. ${fmt(l.start)}–${fmt(l.end)} ${l.speaker}: "${l.line}"`).join("\n");
  return callStructured({
    model: MODELS.watch,
    stage: "listen",
    usage,
    schemaName: "dialogue_listening",
    schema: Listening,
    reasoning: "low",
    system: `${STRATEGIST_GUIDE}\n\n${QUESTIONS}`,
    content: [
      mp4(await readFile(clip)),
      text(`What the episode is about: ${context || "(no summary)"}
This clip starts at ${fmt(clipStart)} in the episode; the times below are episode times.
Lines in this clip:
${list}`),
    ],
  });
}

/** Groups consecutive lines into clips of about `target` seconds, never splitting a line. */
export function dialogueChunks<T extends { start: number; end: number }>(lines: T[], target = 20): T[][] {
  const sorted = [...lines].filter((l) => Number.isFinite(l.start) && Number.isFinite(l.end) && l.end > l.start).sort((a, b) => a.start - b.start);
  const chunks: T[][] = [];
  for (const line of sorted) {
    const current = chunks[chunks.length - 1];
    if (current && line.end - current[0].start <= target) current.push(line);
    else chunks.push([line]);
  }
  return chunks;
}
