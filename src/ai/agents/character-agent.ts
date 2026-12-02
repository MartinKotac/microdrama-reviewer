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

const BatchCensus = z.object({
  frames: z.array(
    z.object({
      frame: z.number().describe("Frame number as given"),
      people: Census.shape.people,
    }),
  ),
});

/** Locates the people in several frames in one call; boxes are per frame. */
export async function batchCensus(frames: Frame[], usage: Usage): Promise<CensusPerson[][]> {
  const content: ContentPart[] = [];
  for (const [i, frame] of frames.entries()) content.push(text(`Frame ${i + 1}:`), jpeg(await readFile(frame.file)));
  content.push(
    text("For every frame, list every person whose face or upper body is clearly visible (skip tiny background extras). Boxes as [ymin, xmin, ymax, xmax] normalised to 0-1000 on that frame. Return one entry per frame, with an empty list when nobody is visible."),
  );
  const result = await callStructured({
    model: MODELS.census,
    stage: "characters",
    usage,
    schemaName: "batch_census",
    schema: BatchCensus,
    reasoning: "minimal",
    system: "You locate people in film frames precisely.",
    content,
  });
  return frames.map((_, i) => result.frames.find((f) => f.frame === i + 1)?.people ?? []);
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
  possiblySame: z
    .array(
      z.object({
        a: z.string().describe("Name of one character, exactly as above"),
        b: z.string().describe("Name of the other character, exactly as above"),
        reason: z.string().describe("What suggests they are one person in the story (same role, costume, partner, scene)"),
      }),
    )
    .describe("Pairs you put apart that might be one character drawn inconsistently"),
});

export async function groupCharacters(appearances: Appearance[], usage: Usage) {
  const content: ContentPart[] = [];
  for (const a of appearances) {
    content.push(text(`${a.id} (shot ${a.shot + 1}, ${fmt(a.time)}): ${a.description}`), jpeg(await readFile(a.personCrop)));
  }
  content.push(
    text(`These crops come from one episode of a drama. Group them into characters: which crops show the same character in the story? Group by role, not by exact look; the same character may look slightly different between shots because the shots were generated separately, and those are exactly the differences we are looking for later. Use clothing, setting, hair and face together. Every id goes into exactly one character.
Then list as possiblySame every pair of characters you kept apart that could be one person in the story drawn inconsistently: the same role (the bride, the groom), the same costume, the same partner or place, but a different face, hair colour or build. Leave it empty when every character is clearly a different person.`),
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
  return result;
}

const Comparison = z.object({
  looks: z
    .array(
      z.object({
        appearance: z.string(),
        hairColour: z.string().describe("As seen, e.g. 'platinum blonde', 'dark brown'"),
        hairStyle: z.string(),
        face: z.string().describe("Face shape, eyes, nose, skin"),
        outfitAndAccessories: z.string(),
      }),
    )
    .describe("What you see in each appearance, one entry per id, before comparing"),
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

export async function compareAppearances(name: string, appearances: Appearance[], usage: Usage, doubt?: string) {
  const content: ContentPart[] = [text(`Character: ${name}. Appearances in story order:`)];
  for (const a of appearances) {
    content.push(text(`${a.id} — shot ${a.shot + 1}, ${fmt(a.time)}:`));
    if (a.faceCrop) content.push(jpeg(await readFile(a.faceCrop)));
    content.push(jpeg(await readFile(a.personCrop)));
  }
  content.push(
    text(`${doubt ? `These appearances were first sorted into two characters, but they may be one person in the story drawn inconsistently (${doubt}). Decide from the story context (role, costume, partner, scene) whether they are one character. If they are clearly two different people, report nothing. If they are one character, treat them as below.\n` : ""}These are all the same character. First describe each appearance on its own in \`looks\`. Then establish their usual look and compare the entries: find every appearance where it breaks: a different face (bone structure, eyes, nose, skin), hair colour, length or style, clothing or accessories, makeup, or apparent age.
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
