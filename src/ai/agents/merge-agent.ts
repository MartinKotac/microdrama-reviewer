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

Group notes that describe the same problem at the same moment: the same defect or the same shot noted twice by different checks. A problem of the same kind at another moment is a separate note (a strategist writes "wide shots again" each time it happens), so notes more than 3 seconds apart stay separate, as do notes about different problems or characters. Return only groups of two or more ids, each with one merged sentence.`),
    ],
  });
  return result.groups.filter((g) => g.ids.length >= 2);
}
