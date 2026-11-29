import { notFound } from "next/navigation";
import { ReviewView } from "@/frontend/review/review-view";
import { isReviewId } from "@/repository/review-store";

export default async function ReviewPage({ params }: PageProps<"/review/[id]">) {
  const { id } = await params;
  if (!isReviewId(id)) notFound();
  return <ReviewView id={id} />;
}
