import { mkdir } from "node:fs/promises";
import path from "node:path";
import { formatTime } from "@/domain/review";
import { runReview } from "@/service/pipeline/run-review";

const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith("--"));
if (!file) {
  console.error("Usage: npm run review -- <video> [--baseline] [--no-cache]");
  process.exit(1);
}
const mode = args.includes("--baseline") ? "baseline" : "pipeline";
const name = `${path.basename(path.dirname(path.resolve(file)))}-${path.basename(file, path.extname(file))}`;
const workDir = path.resolve("runs", "single", name, mode);
await mkdir(workDir, { recursive: true });

const started = Date.now();
const output = await runReview({
  original: path.resolve(file),
  workDir,
  cache: !args.includes("--no-cache"),
  mode,
  onStage: (stage, state, message) => {
    if (state !== "pending") console.log(`  ${stage.padEnd(11)} ${state}${message ? ` — ${message}` : ""}`);
  },
});

console.log(`\n${output.shots.length} shots, ${output.issues.length} notes, $${output.usage.totalUsd.toFixed(3)}, ${((Date.now() - started) / 1000).toFixed(0)} s\n`);
for (const issue of output.issues) {
  console.log(`${formatTime(issue.time).padStart(6)}  ${issue.severity.padEnd(11)} ${issue.category.padEnd(22)} ${issue.description}  (${issue.confidence.toFixed(2)}, ${issue.source})`);
}
if (output.cast.length) console.log(`\nCast:\n${output.cast.map((line) => `  ${line}`).join("\n")}`);
console.log("\nCandidates:");
for (const { candidate: c, verdict: v } of output.trace) {
  console.log(`  ${formatTime(c.time).padStart(6)} ${(v ? `${v.verdict} ${v.confidence.toFixed(2)} ${v.model?.split("/")[1] ?? ""}` : "unverified").padEnd(34)} ${c.source.padEnd(22)} ${c.description}${v ? ` — ${v.reasoning}` : ""}`);
}
if (output.incomplete.length) console.log(`\nIncomplete: ${output.incomplete.join("; ")}`);
console.log("\nCost by stage:");
for (const [stage, u] of output.usage.stages) console.log(`  ${stage.padEnd(11)} ${u.calls} calls  $${u.costUsd.toFixed(4)}  ${u.models.join(", ")}`);
