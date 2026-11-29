import { hasCredit } from "@/service/credit-service";
import { releaseReview, reserveReview } from "@/service/rate-limit";
import { UploadError, acceptUpload } from "@/service/review-service";
import { clientIp } from "@/web/request-context";

export const dynamic = "force-dynamic";

/** Upload an episode: the raw file is the request body, its name in `x-file-name`. */
export async function POST(request: Request) {
  if (!(await hasCredit())) {
    return Response.json({ error: "Reviews are paused: the AI credit for this demo is used up.", outOfCredit: true }, { status: 402 });
  }
  if (!request.body) return Response.json({ error: "No file received." }, { status: 400 });
  const ip = clientIp(request);
  const slot = reserveReview(ip);
  if (slot === null) {
    return Response.json({ error: "Daily review limit reached for this connection. Try again tomorrow." }, { status: 429 });
  }
  let fileName = "episode.mp4";
  try {
    fileName = decodeURIComponent(request.headers.get("x-file-name") ?? fileName);
  } catch {
    // keep the default name
  }
  try {
    const id = await acceptUpload(request.body, fileName);
    return Response.json({ id }, { status: 201 });
  } catch (error) {
    releaseReview(ip, slot);
    if (error instanceof UploadError) return Response.json({ error: error.message }, { status: error.status });
    console.error("upload failed:", error);
    return Response.json({ error: "The upload failed. Please try again." }, { status: 500 });
  }
}
