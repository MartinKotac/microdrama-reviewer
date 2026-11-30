import { remainingCredit } from "@/ai/openrouter";
import { LIMITS } from "@/service/config";

const CHECK_EVERY_MS = 60_000;
let checkedAt = 0;
let lastValue: number | null = null;
let exhaustedAt = 0;

export async function hasCredit(): Promise<boolean> {
  if (Date.now() - checkedAt > CHECK_EVERY_MS) {
    lastValue = await remainingCredit();
    checkedAt = Date.now();
    if (lastValue !== null) console.info(`OpenRouter credit remaining: $${lastValue.toFixed(2)}`);
    // A top-up clears the pause; so does an unknown balance, so a key whose balance OpenRouter
    // does not report is not paused forever: the next review tries and finds out.
    if (lastValue === null || lastValue >= LIMITS.minCreditUsd) exhaustedAt = 0;
  }
  if (exhaustedAt) return false;
  // Unknown is not the same as empty: let the review try and fail on a real 402.
  return lastValue === null || lastValue >= LIMITS.minCreditUsd;
}

export function markOutOfCredit() {
  exhaustedAt = Date.now();
  checkedAt = Date.now();
  console.error("OpenRouter credit exhausted: top up at openrouter.ai/settings/credits");
}
