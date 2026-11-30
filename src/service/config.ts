export function numberOr(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === "") return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export const LIMITS = {
  maxUploadBytes: numberOr(process.env.MAX_UPLOAD_MB, 500) * 1024 * 1024,
  maxDurationSeconds: numberOr(process.env.MAX_DURATION_S, 180),
  reviewsPerIpPerDay: numberOr(process.env.REVIEWS_PER_IP_PER_DAY, 10),
  minCreditUsd: numberOr(process.env.MIN_CREDIT_USD, 1),
  concurrentReviews: Math.max(1, numberOr(process.env.CONCURRENT_REVIEWS, 2)),
};

export const VIDEO_EXTENSIONS = [".mp4", ".mov", ".m4v", ".webm", ".mkv", ".avi"];
