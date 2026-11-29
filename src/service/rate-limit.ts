import { LIMITS } from "@/service/config";

const DAY = 24 * 3600 * 1000;
const store: Map<string, number[]> = ((globalThis as Record<string, unknown>).__reviewRate ??= new Map()) as Map<string, number[]>;

function recent(ip: string): number[] {
  const now = Date.now();
  const list = (store.get(ip) ?? []).filter((t) => now - t < DAY);
  store.set(ip, list);
  return list;
}

/**
 * Reviews per client per day, in memory (a restart resets it, which is fine for a demo). A slot is
 * reserved when the upload starts, so parallel uploads cannot all slip past the limit, and given
 * back if the upload is rejected, so rejected files are free.
 */
export function reserveReview(ip: string): number | null {
  const list = recent(ip);
  if (list.length >= LIMITS.reviewsPerIpPerDay) return null;
  const stamp = Date.now() + Math.random();
  list.push(stamp);
  return stamp;
}

export function releaseReview(ip: string, stamp: number) {
  const list = store.get(ip);
  const index = list?.indexOf(stamp) ?? -1;
  if (list && index >= 0) list.splice(index, 1);
}
