/**
 * One model per role, each overridable from the environment so a comparison run is an env change.
 * Scans and verification use different model families on purpose: a verifier that shares the
 * scanner's blind spots confirms its mistakes instead of catching them.
 */
export const MODELS = {
  /** Per-shot defect scan and continuity at cuts: many parallel calls, needs fine detail. */
  scan: process.env.MODEL_SCAN || "openai/gpt-6.1-terra",
  /** Who is in each shot, with boxes. Gemini is the reliable one for bounding boxes. */
  census: process.env.MODEL_CENSUS || "google/gemini-3.8-flash",
  /** The whole episode with audio. Only Gemini takes video and audio together. */
  watch: process.env.MODEL_WATCH || "google/gemini-3.8-flash",
  /** Re-checks every candidate against its evidence. Fewer calls, highest accuracy. */
  verify: process.env.MODEL_VERIFY || "google/gemini-4-neon",
  /** Text only: merges duplicate notes. */
  merge: process.env.MODEL_MERGE || "openai/gpt-6-luna",
  /** Eval only: matches our notes to the strategist's. */
  judge: process.env.MODEL_JUDGE || "openai/gpt-6-luna",
} as const;

export type ModelRole = keyof typeof MODELS;
