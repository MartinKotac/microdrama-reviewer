import { isReviewId } from "@/repository/review-store";
import { getReview } from "@/service/review-service";

export const dynamic = "force-dynamic";

export async function GET(_request: Request, ctx: RouteContext<"/api/reviews/[id]">) {
  const { id } = await ctx.params;
  if (!isReviewId(id)) return Response.json({ error: "Not found" }, { status: 404 });
  const review = await getReview(id);
  if (!review) return Response.json({ error: "Not found" }, { status: 404 });
  return Response.json(review, { headers: { "Cache-Control": "no-store" } });
}
