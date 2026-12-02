import { readFile } from "node:fs/promises";
import { z } from "zod";
import { MODELS } from "@/ai/models";
import { callStructured, jpeg, text, type ContentPart } from "@/ai/openrouter";
import type { Usage } from "@/ai/usage";
import { CandidateSchema, STRATEGIST_GUIDE, fmt, type ModelCandidate } from "@/ai/agents/shared";
import type { ShotEvidence } from "@/service/pipeline/evidence";

export interface WindowContext {
  totalShots: number;
  duration: number;
  summary: string;
  /** Spoken lines that overlap the window, already formatted with times and speakers. */
  lines: string[];
}

const ShotRead = z.object({
  shot: z.number().describe("Shot number as given"),
  shows: z.string().describe("A few words: what this shot shows and what it is for in the scene"),
  size: z.enum(["wide", "medium", "close", "insert"]).describe("wide: whole bodies or the whole room; insert: an object or a detail"),
  faces: z.enum(["visible", "from_behind", "none"]).describe("Can we see the face of the person the shot is about?"),
  pointOfView: z
    .enum(["film", "in_world_camera"])
    .describe("in_world_camera: footage from a camera inside the story (a monitor, a phone, CCTV, a crew camera's viewfinder)"),
  framing: z.enum(["clear", "unclear"]).describe("unclear: nothing in the centre, the subject cut off, too small or lost in the frame"),
  readsAtLength: z.enum(["yes", "too_short", "too_long"]).describe("Against its measured length: can the viewer take it in, or does it outstay its content?"),
  purpose: z.enum(["clear", "unclear"]).describe("unclear: the viewer can't tell what the shot is for or what it shows"),
});
export type ShotRead = z.infer<typeof ShotRead>;

const WindowResult = z.object({
  shots: z.array(ShotRead).describe("Read the sequence first: one entry per shot, before judging anything"),
  issues: z.array(
    CandidateSchema.extend({
      shot: z.number().describe("Shot number the note is about"),
      why: z
        .string()
        .describe("What exactly is wrong or what the viewer fails to get, citing the line, the neighbouring shot or the visible detail"),
    }),
  ),
});
export type WindowFinding = ModelCandidate & { shot: number; why: string };
export interface WindowReview {
  shots: ShotRead[];
  findings: WindowFinding[];
}

const CHECKLIST = `Review these consecutive shots as a sequence, the way the strategist watches the cut: shot by shot, asking of each one "what is this frame for, and does the viewer get it?". Fill in \`shots\` for every shot first, then write the notes. Label strictly, as a viewer who sees each shot once at full speed on a phone: if that viewer would not get what a shot shows, whose view it is or why it is there, it is unclear; if it is gone before they can, it is too short.
A. Visual storytelling (most notes are here): is it clear what happens, who this is, where we are, whose camera or point of view this is? Does each shot have a purpose and lead into the next? Is the subject framed, or is nothing in the centre? Are there runs of wide shots or shots from behind with no faces? Is a character introduced (a name card, a first line) without being shown properly? Does the picture show what the dialogue is about? Does an action contradict the line or the logic? Is the transition into or out of this sequence abrupt or confusing? Is a reaction shot or close-up missing where the emotion should land? Does a story-critical effect read?
B. Performance you can see: an expression or body language that doesn't fit the line or the moment (too casual, no emotion, wrong emotion).
C. Pacing: use the measured shot lengths. A shot held far longer than its content needs, a shot too short to read, a reaction cut away too fast.
D. Generation defects in each strip: hands, faces, eyes, objects that float, morph or appear from nowhere, garbled or badly laid-out on-screen text (a name card's layout counts), an effect or a figure that looks obviously artificial or unrealistic.
E. Continuity across each cut in the same scene: a character's face, hair, outfit or state (wet, injured, tired) changing; props, set, lighting or time of day jumping.

Categories: visual_storytelling for A, performance for B, story for C, visual_defect for D, continuity or character_consistency for E.
Write each note as the problem first, the way a strategist would say it ("Not clear whose camera this is: we cut to monitor footage nobody has set up."), then what would fix it if that is short.
Put each note at the shot it concerns, with a time inside that shot. Give a box only for a defect or continuity break you can point at: [ymin, xmin, ymax, xmax] 0-1000 over that shot's whole strip image; otherwise null.
Strategists write densely: in a fast-cut sequence they often comment on every second shot. Note every shot a strategist would ask to change, and none that works. Give 0.7 or more only when the problem is clear on one watch; give less to a matter of taste.`;

export async function reviewWindow(window: ShotEvidence[], context: WindowContext, usage: Usage): Promise<WindowReview> {
  const first = window[0].shot;
  const last = window[window.length - 1].shot;
  const content: ContentPart[] = [
    text(`Episode: ${fmt(context.duration)} long, ${context.totalShots} shots. What happens: ${context.summary || "(no summary)"}
This sequence: shots ${first.index + 1}–${last.index + 1}, ${fmt(first.start)}–${fmt(last.end)}.
Dialogue during it:
${context.lines.length ? context.lines.join("\n") : "(none)"}

Each image shows one shot: its start, middle and end frames side by side.`),
  ];
  for (const ev of window) {
    const { shot } = ev;
    content.push(text(`Shot ${shot.index + 1}: ${fmt(shot.start)}–${fmt(shot.end)} (${(shot.end - shot.start).toFixed(1)} s)`), jpeg(await readFile(ev.strip)));
  }
  content.push(text(CHECKLIST));

  const result = await callStructured({
    model: MODELS.scan,
    stage: "windows",
    usage,
    schemaName: "sequence_review",
    schema: WindowResult,
    reasoning: "medium",
    system: STRATEGIST_GUIDE,
    content,
  });
  const byNumber = new Map(window.map((ev) => [ev.shot.index + 1, ev]));
  const shots = result.shots.filter((s) => byNumber.has(s.shot));
  const findings = result.issues.flatMap((issue): WindowFinding[] => {
    const ev = byNumber.get(issue.shot);
    if (!ev || !issue.why.trim()) return [];
    const category = issue.category === "other" ? "visual_storytelling" : issue.category;
    const onFrame = stripBoxToFrame(issue.box, ev);
    return [{ ...issue, category, ...(onFrame ?? { box: null }) }];
  });
  return { shots, findings };
}

/**
 * The model boxes a region on the strip (three frames side by side). Find which frame the box
 * sits on, move the box into that frame's coordinates and point the note at that frame's time.
 */
export function stripBoxToFrame(box: number[] | null | undefined, ev: ShotEvidence): { box: number[]; time: number } | null {
  if (!box || box.length !== 4) return null;
  const panels = ev.keyframes.length;
  const width = 1000 / panels;
  const [ymin, xmin, ymax, xmax] = box;
  const panel = Math.min(panels - 1, Math.max(0, Math.floor((xmin + xmax) / 2 / width)));
  const toFrame = (x: number) => Math.min(1000, Math.max(0, (x - panel * width) * panels));
  return { box: [ymin, toFrame(xmin), ymax, toFrame(xmax)], time: ev.keyframes[panel].time };
}
