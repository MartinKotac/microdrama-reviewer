import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { Readable } from "node:stream";
import { isReviewId, proxyPath } from "@/repository/review-store";

export const dynamic = "force-dynamic";

/** Streams the episode's proxy with Range support, so the player can seek to any note. */
export async function GET(request: Request, ctx: RouteContext<"/api/reviews/[id]/video">) {
  const { id } = await ctx.params;
  if (!isReviewId(id)) return new Response("Not found", { status: 404 });
  const file = proxyPath(id);
  let size: number;
  try {
    size = (await stat(file)).size;
  } catch {
    return new Response("Not ready", { status: 404 });
  }

  const headers: Record<string, string> = {
    "Content-Type": "video/mp4",
    "Accept-Ranges": "bytes",
    "Cache-Control": "private, max-age=3600",
  };
  const range = request.headers.get("range")?.match(/bytes=(\d*)-(\d*)/);
  // "bytes=-" names no range at all: answer with the whole file.
  if (!range || (!range[1] && !range[2])) {
    return new Response(Readable.toWeb(createReadStream(file)) as ReadableStream, { headers: { ...headers, "Content-Length": String(size) } });
  }
  let start = range[1] ? Number(range[1]) : NaN;
  let end = range[2] ? Number(range[2]) : size - 1;
  if (Number.isNaN(start)) {
    // "bytes=-500": the last 500 bytes
    start = Math.max(0, size - end);
    end = size - 1;
  }
  end = Math.min(end, size - 1);
  if (start > end || start >= size) {
    return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${size}` } });
  }
  return new Response(Readable.toWeb(createReadStream(file, { start, end })) as ReadableStream, {
    status: 206,
    headers: { ...headers, "Content-Range": `bytes ${start}-${end}/${size}`, "Content-Length": String(end - start + 1) },
  });
}
