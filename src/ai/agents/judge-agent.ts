import { z } from "zod";
import { MODELS } from "@/ai/models";
import { callStructured, text } from "@/ai/openrouter";
import type { Usage } from "@/ai/usage";
import { fmt } from "@/ai/agents/shared";
import type { Shot } from "@/domain/review";

export interface Note {
  id: string;
  time: number;
  category: string;
  description: string;
}

const Judgement = z.object({
  matches: z.array(
    z.object({
      strategistId: z.string(),
      reviewId: z.string(),
      reasoning: z.string(),
    }),
  ),
  unmatchedReview: z.array(
    z.object({
      reviewId: z.string(),
      label: z.enum(["valid_extra", "false_positive"]),
      reasoning: z.string(),
    }),
  ),
});
export type Judgement = z.infer<typeof Judgement>;

/**
 * Evaluation only. Decides which of our notes describe the same problem as a strategist's note.
 * A match needs the same problem at the same moment: within 2 seconds, or in the same shot.
 * Our notes that match nothing are labelled as a real issue the strategist did not list, or a
 * false positive. Labels for unmatched notes are the judge's opinion; check them by hand.
 */
export async function judgeReview(strategist: Note[], review: Note[], shots: Shot[], usage: Usage): Promise<Judgement> {
  const list = (notes: Note[]) => notes.map((n) => `- ${n.id} at ${fmt(n.time)} (shot ${shotIndex(shots, n.time) + 1}) [${n.category}]: ${n.description}`).join("\n");
  return callStructured({
    model: MODELS.judge,
    stage: "judge",
    usage,
    schemaName: "review_judgement",
    schema: Judgement,
    reasoning: "medium",
    system: "You grade an automated video review against an expert's notes, strictly and consistently.",
    content: [
      text(`The expert strategist's notes on an episode:
${list(strategist)}

The automated review's notes on the same episode:
${list(review)}

1. For every strategist note, find the review note that describes the same problem (same character/object/defect, same kind of fault) at the same moment: within 2 seconds, or in the same shot. Wording and category may differ. A vaguer review note still matches if it clearly points at the same problem. One review note may match several strategist notes if it genuinely covers all of them. Leave a strategist note unmatched if nothing covers it.
2. For every review note that matches no strategist note, label it valid_extra (a real, actionable issue the strategist did not write down) or false_positive (wrong, vague, or not worth acting on). Be strict: a generic or speculative note is a false positive.`),
    ],
  });
}

function shotIndex(shots: Shot[], time: number) {
  const i = shots.findIndex((s) => time >= s.start && time < s.end);
  return i >= 0 ? i : shots.length - 1;
}
