import { z } from "zod";

export const CATEGORIES = [
  "character_consistency",
  "continuity",
  "visual_defect",
  "visual_storytelling",
  "performance",
  "audio",
  "story",
  "other",
] as const;
export const Category = z.enum(CATEGORIES);
export type Category = z.infer<typeof Category>;

export const CATEGORY_LABEL: Record<Category, string> = {
  character_consistency: "Character consistency",
  continuity: "Continuity",
  visual_defect: "Visual defect",
  visual_storytelling: "Visual storytelling",
  performance: "Performance",
  audio: "Audio",
  story: "Story",
  other: "Other",
};

export const SEVERITIES = ["critical", "needs_human", "skippable"] as const;
export const Severity = z.enum(SEVERITIES);
export type Severity = z.infer<typeof Severity>;

export const SEVERITY_LABEL: Record<Severity, string> = {
  critical: "Critical",
  needs_human: "Needs human",
  skippable: "Skippable",
};

export const SEVERITY_RANK: Record<Severity, number> = { critical: 2, needs_human: 1, skippable: 0 };

/** Reviews made before the three levels existed say "minor"; they are shown as they were. */
export type ShownSeverity = Severity | "minor";

export const SHOWN_SEVERITY_LABEL: Record<ShownSeverity, string> = { ...SEVERITY_LABEL, minor: "Minor" };

export function severityLevels(severities: string[]): ShownSeverity[] {
  return severities.includes("minor") ? ["critical", "minor"] : [...SEVERITIES];
}

export interface Issue {
  id: string;
  time: number;
  category: Category;
  severity: Severity;
  description: string;
  confidence: number;
  source: string;
}

export interface Candidate {
  id: string;
  time: number;
  category: Category;
  severity: Severity;
  description: string;
  confidence: number;
  source: string;
  shot: number;
  /** For a judgement call: what the viewer fails to get, as the scanner argued it. */
  why?: string;
  /** Optional region on the frame at `time`, 0-1000 normalized [ymin, xmin, ymax, xmax]. */
  box?: [number, number, number, number] | null;
  otherShot?: number | null;
  before?: number | null;
  evidence?: { caption: string; file: string }[];
}

export interface Shot {
  index: number;
  start: number;
  end: number;
}

export interface VideoInfo {
  duration: number;
  width: number;
  height: number;
  fps: number;
  hasAudio: boolean;
}

export const STAGES = [
  { key: "prepare", label: "Preparing the video" },
  { key: "shots", label: "Finding the cuts" },
  { key: "evidence", label: "Extracting frames" },
  { key: "watch", label: "Watching and listening to the episode" },
  { key: "characters", label: "Checking characters across shots" },
  { key: "windows", label: "Reviewing the shots in sequence" },
  { key: "audio", label: "Measuring the audio" },
  { key: "story", label: "Judging the story and pacing" },
  { key: "listen", label: "Listening to every line" },
  { key: "verify", label: "Verifying every finding" },
  { key: "merge", label: "Merging duplicates" },
] as const;
export type StageKey = (typeof STAGES)[number]["key"];

export type StageState = "pending" | "running" | "done" | "skipped" | "failed";

export interface ReviewStatus {
  id: string;
  fileName: string;
  createdAt: string;
  state: "queued" | "running" | "done" | "failed";
  stages: Record<StageKey, StageState>;
  messages: string[];
  outOfCredit?: boolean;
}

export interface ReviewResult {
  id: string;
  video: VideoInfo;
  shots: Shot[];
  issues: Issue[];
  costUsd: number;
  durationMs: number;
  incomplete: string[];
  models: Record<string, string>;
}

export function formatTime(seconds: number): string {
  // Round first, so 59.97 becomes 1:00.0 rather than 0:60.0.
  const s = Math.round(Math.max(0, seconds) * 10) / 10;
  const m = Math.floor(s / 60);
  const rest = s - m * 60;
  return `${m}:${rest.toFixed(1).padStart(4, "0")}`;
}
