export const MODELS = {
  scan: process.env.MODEL_SCAN || "openai/gpt-6.1-terra",
  census: process.env.MODEL_CENSUS || "google/gemini-3.8-flash",
  watch: process.env.MODEL_WATCH || "google/gemini-3.8-flash",
  story: process.env.MODEL_STORY || "google/gemini-3.8-flash",
  verify: process.env.MODEL_VERIFY || "openai/gpt-6-luna",
  verifyStrong: process.env.MODEL_VERIFY_STRONG || "google/gemini-4-hydrogen",
  merge: process.env.MODEL_MERGE || "openai/gpt-6-luna",
  judge: process.env.MODEL_JUDGE || "openai/gpt-6-luna",
} as const;

export type ModelRole = keyof typeof MODELS;
