import { readFile } from "node:fs/promises";
import { z } from "zod";
import { MODELS } from "@/ai/models";
import { callStructured, jpeg, text, type ContentPart } from "@/ai/openrouter";
import type { Usage } from "@/ai/usage";
import { STRATEGIST_GUIDE, fmt } from "@/ai/agents/shared";
import type { Frame } from "@/service/pipeline/evidence";
import { Severity } from "@/domain/review";

const Box = z.array(z.number()).describe("[ymin, xmin, ymax, xmax], each 0-1000");

const Census = z.object({
  people: z.array(
    z.object({
      description: z.string().describe("Short identifying description: gender, hair, clothing"),
      faceBox: Box.nullable().describe("Tight box around the face; null if the face is not visible"),
      personBox: Box.describe("Box around the person from head to as far down as visible"),
      hair: z.string(),
      outfit: z.string(),
      apparentAge: z.string(),
    }),
  ),
});
export type CensusPerson = z.infer<typeof Census>["people"][number];

/** Who is in the shot, with boxes so we can crop them. Gemini is reliable at boxes. */
export async function shotCensus(frame: Frame, usage: Usage): Promise<CensusPerson[]> {
  const result = await callStructured({
    model: MODELS.census,
    stage: "characters",
    usage,
    schemaName: "shot_census",
    schema: Census,
    reasoning: "minimal",
    system: "You locate people in film frames precisely.",
    content: [
      jpeg(await readFile(frame.file)),
      text("List every person whose face or upper body is clearly visible (skip tiny background extras). Boxes as [ymin, xmin, ymax, xmax] normalised to 0-1000."),
    ],
  });
  return result.people;
}

export interface Appearance {
  id: string;
  shot: number;
  time: number;
  description: string;
  personCrop: string;
  faceCrop: string | null;
}

const Registry = z.object({
  characters: z.array(
    z.object({
      name: z.string().describe("A short label, e.g. 'woman in red coat'"),
      appearances: z.array(z.string()).describe("Appearance ids that show this character"),
    }),
  ),
});

/** Groups appearances into characters by looking at all the crops together. */
export async function groupCharacters(appearances: Appearance[], usage: Usage) {
  const content: ContentPart[] = [];
  for (const a of appearances) {
    content.push(text(`${a.id} (shot ${a.shot + 1}, ${fmt(a.time)}): ${a.description}`), jpeg(await readFile(a.personCrop)));
  }
  content.push(
    text(`These crops come from one episode of a drama. Group them into characters: which crops show the same character in the story? Group by role, not by exact look; the same character may look slightly different between shots because the shots were generated separately, and those are exactly the differences we are looking for later. Use clothing, setting, hair and face together. Every id goes into exactly one character.`),
  );
  const result = await callStructured({
    model: MODELS.census,
    stage: "characters",
    usage,
    schemaName: "character_registry",
    schema: Registry,
    reasoning: "low",
    system: "You keep track of the cast in film footage.",
    content,
  });
  return result.characters;
}

const Comparison = z.object({
  establishedLook: z.string().describe("The character's usual face, hair, outfit and age across most appearances"),
  issues: z.array(
    z.object({
      appearance: z.string().describe("Id of the appearance where the change shows"),
      comparedTo: z.string().describe("Id of the earlier appearance it contradicts"),
      aspect: z.enum(["face", "hair", "outfit", "age", "makeup", "accessories", "body"]),
      description: z.string().describe("One sentence, strategist style, naming the character and what changed"),
      severity: Severity,
      confidence: z.number(),
    }),
  ),
});
export type ConsistencyIssue = z.infer<typeof Comparison>["issues"][number];

/**
 * One character, every appearance in time order, faces and full figures side by side. This is the
 * comparison a vision model is good at; remembering a face across a two-minute video is not.
 */
export async function compareAppearances(name: string, appearances: Appearance[], usage: Usage) {
  const content: ContentPart[] = [text(`Character: ${name}. Appearances in story order:`)];
  for (const a of appearances) {
    content.push(text(`${a.id} — shot ${a.shot + 1}, ${fmt(a.time)}:`));
    if (a.faceCrop) content.push(jpeg(await readFile(a.faceCrop)));
    content.push(jpeg(await readFile(a.personCrop)));
  }
  content.push(
    text(`These are all the same character. Establish their usual look, then find every appearance where it breaks: a different face (bone structure, eyes, nose, skin), hair colour, length or style, clothing or accessories, makeup, or apparent age.
Ignore what lighting, camera angle, expression or motion blur explain. A full costume change between clearly different scenes (another day, another place) may be intended: report it only with low confidence.
Report each break once, at the first appearance where it shows, comparing it to the appearance that shows the usual look.`),
  );
  return callStructured({
    model: MODELS.scan,
    stage: "characters",
    usage,
    schemaName: "character_consistency",
    schema: Comparison,
    reasoning: "low",
    system: STRATEGIST_GUIDE,
    content,
  });
}
