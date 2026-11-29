import { z } from "zod";
import { MODELS } from "@/ai/models";
import { callStructured, text } from "@/ai/openrouter";
import type { Usage } from "@/ai/usage";
import { fmt } from "@/ai/agents/shared";
import { CATEGORY_LABEL, type Issue } from "@/domain/review";

const Groups = z.object({
  groups: z.array(
    z.object({
      ids: z.array(z.string()).describe("Ids of notes that describe the same problem"),
      description: z.string().describe("One sentence covering the merged note; mention later repeats with their times"),
    }),
  ),
});

/**
 * Several stages see the same problem (the defect scan and the whole-episode pass both notice a
 * mangled hand). A text-only pass groups notes about the same problem so the strategist reads it once.
 */
export async function groupDuplicates(issues: Issue[], usage: Usage) {
  const list = issues
    .map((i) => `- id ${i.id} at ${fmt(i.time)} [${CATEGORY_LABEL[i.category]}]: ${i.description}`)
    .join("\n");
  const result = await callStructured({
    model: MODELS.merge,
    stage: "merge",
    usage,
    schemaName: "duplicate_groups",
    schema: Groups,
    reasoning: "low",
    system: "You edit review notes for a video production team.",
    content: [
      text(`Review notes for one episode:\n${list}

Group notes that describe the same problem: the same defect noticed twice, or the same inconsistency repeating (the same character's changed outfit noted in several shots). Notes about different problems, different characters or clearly different moments stay separate, even if similar in kind. Return only groups of two or more ids, each with one merged sentence.`),
    ],
  });
  return result.groups.filter((g) => g.ids.length >= 2);
}
