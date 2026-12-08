# Microdrama Reviewer

An AI first pass on microdrama episodes. Upload an episode as a video file. The reviewer returns a list of issues, each with a **timecode, category, one-sentence description and severity**, shown next to the video. Selecting an issue takes the player to that moment.

Severity says what the editor does with a note, and the list can be filtered by it:

| Severity | Meaning |
|---|---|
| **Critical** | Absolutely needs an edit: the viewer can't follow the scene, a visible defect, a voice you can't hear or that sounds robotic. |
| **Needs human** | A person should decide: a matter of taste or direction, or something the reviewer can't settle from the video. |
| **Skippable** | Real, but barely affects quality: polish an editor can skip. |

- **Live:** https://foxelli.spoj.app

## The idea

The standard approach sends the whole video to a vision model with one prompt. According to the brief, it finds about one issue in five. A video model samples about one frame a second at low resolution, it can't hold a face in memory across a minute of footage, and one prompt that checks everything decides nothing carefully.

This reviewer turns the episode into evidence a model can judge reliably:

- cut it into shots;
- measure in code everything a meter does better than a model;
- put the right frames side by side;
- ask each model one narrow question;
- re-check every finding before it becomes a note.

The accuracy comes from this harness, not from one big model. That is why inexpensive models are enough for most of the work.

## What happens to an uploaded episode

Each step names the file that does it.

**1. Upload and queue**
- The browser streams the file with a progress bar (`src/frontend/upload/upload-form.tsx`) to `POST /api/reviews` (`src/app/api/reviews/route.ts`).
- The server checks:
  - that AI credit is left (`src/service/credit-service.ts`);
  - the daily limit per IP (`src/service/rate-limit.ts`);
  - size and duration (`src/service/review-service.ts`). A file that isn't a readable video is rejected.
- Two reviews run at a time and the rest wait in a queue. The page polls `GET /api/reviews/[id]` and shows each stage as it runs.

**2. Prepare** (`src/media/ffmpeg.ts`)
- One ffmpeg pass decodes the upload once and writes three things: a constant-25 fps copy, a smaller copy with sound for the model that watches the whole episode, and the scene scores the cuts are found from. Decoding a 1440p upload is most of the work, so it is done once.
- Every timecode is measured on the 25 fps copy, so ffmpeg, the models and the player agree to the frame. The player streams this same copy.

**3. Shots** (`src/service/pipeline/shots.ts`)
- ffmpeg scores how much each frame differs from the previous one.
- A cut is a score over a fixed threshold, or a spike well above the local median. The second rule catches cuts between two similar shots, which a fixed threshold misses.
- Each shot is examined on its own from here on, and every note points to a real moment.

**4. Evidence** (`src/service/pipeline/evidence.ts`)
- For each shot: three frames (start, middle, end, kept clear of the cuts) and the same three side by side as one strip. All frames come out of the 25 fps copy in one pass instead of one seek per frame.
- The verifier also gets a 4 fps frame grid that shows what changes during a shot. Grids are made only for the shots that have a finding.
- Evidence is extracted while the whole-episode model is already watching: that model needs only the small copy and the cuts.

**5. Checks, in parallel.** Each has its own narrow prompt in `src/ai/agents/`.

| Check | What it does | Files |
|---|---|---|
| Watch | The whole episode with sound: lip-sync, voices, anything that needs time to notice, a timed transcript, and a summary of who is who | `watch-agent.ts` |
| Shot sequences | Runs after Watch. One call per 8 consecutive shots (each window shares a shot with the next, so every cut is seen once): the strips, each shot's measured length, the dialogue over them and the summary. The model first reads every shot (size, faces visible or from behind, film or in-story camera, framing, whether it lands at its length, whether its purpose is clear), then writes notes on visual storytelling, visible performance, pacing, generation defects and continuity at each cut. Code turns the readings into notes a meter would write: runs of wide or faceless shots, cuts into in-story camera footage, shots too short to land. | `window-agent.ts`, `run-review.ts` |
| Characters | 1. Find every person, eight shots per call, with boxes. 2. Crop face and figure. 3. Group the crops into characters. 4. Lay each character's appearances side by side and compare face, hair, outfit, accessories and age. Look-alikes the grouping wasn't sure of are compared too. | `character-agent.ts`, `pipeline/characters.ts` |
| Audio | Code measures loudness (EBU R128) and silences, and flags dropouts, volume jumps at cuts, sound cut off at a cut, and spikes. A listening model hears a 6-second clip of each and decides whether it is a fault or intended (a dramatic pause, a music hit). | `pipeline/audio.ts`, `audio-agent.ts` |
| Listening | Runs after Watch. The dialogue is cut into clips of about 20 s, never splitting a line, and each clip goes to a model with sound and its transcript lines. For every line it says what the moment calls for and how the line actually sounds, rates the delivery 1–5 against a professional actor, and labels the voice (natural or robotic), accent, timing and audibility. Its own notes are kept, and code writes a note for any line rated 2 or below that it left without one. | `listen-agent.ts`, `run-review.ts` |
| Story and pacing | Code measures from the transcript and the cuts: time to the first line, stretches without dialogue, share of runtime with dialogue, speech rate, long shots. A model watches the episode with those numbers and answers a strategist checklist: hook in the first 3 s, slow stretches, missing or slow reactions, missing setup, a reveal spent too early, completeness, cliffhanger. Then it goes through the transcript line by line for performance: delivery (wrong emotion, intonation, a robotic or text-to-speech voice, no pauses) and acting. | `pipeline/pacing.ts`, `story-agent.ts` |

**6. Verification, cheapest first** (`src/service/pipeline/run-review.ts`, `verify-agent.ts`)

Scanners over-report, and false positives cost as much as misses, so no objective finding (a defect, a continuity break, a character change, lip-sync) becomes a note unverified.
- Code drops what can't be true. For example, two crops from the same shot are two people, not one character who changed.
- A cheap vision model re-checks each remaining finding against its evidence: the shot's frames, zoomed crops of the region, and for something that changed, the frame from the earlier moment.
- Verdicts below 0.8 confidence go to a stronger model with the same evidence. So do lip-sync and voice findings, which get a clip with sound.
- Only verdicts of "real" with enough confidence are kept, and the verifier rewrites each note to say exactly what the evidence shows.

- Verification starts per source as soon as that source is done: the character findings are checked while the shot sequences are still being reviewed.

Judgement calls (visual storytelling, performance, pacing, story) are not sent to the verifier: a second model's taste settles them no better than the first's. Each must say what the viewer fails to get, and a confidence cutoff tuned on the strategists' examples (`SUBJECTIVE_MIN`) decides which stay. Audio notes were already judged by their own stage.

**Severity.** Every model picks one of the three severities from the same definition (`STRATEGIST_GUIDE` in `src/ai/agents/shared.ts`). Code then applies three rules (`run-review.ts`):
- Critical needs strong evidence: a verifier's confidence of at least 0.8 for a defect, or the scanner's own 0.8 for a judgement call (`CRITICAL_MIN`). Anything weaker becomes Needs human.
- A defect the verifier is sure of is either worth an edit or not: Critical or Skippable. When the verifier can't choose, the scanner's call decides.
- Judgement calls a little under the keep cutoff (from `NEEDS_HUMAN_MIN` up to `SUBJECTIVE_MIN`) are no longer dropped: they are kept as Needs human. So are the notes code writes from the shot readings and the line labels, because a meter flagged them and a person should judge them.

**7. Merge** (`merge-agent.ts`)
- The same problem found by two checks at the same moment (within 3 s) becomes one note. A repeat later in the episode stays its own note, because a strategist writes it again each time.
- The strongest notes are kept, about one per 2 s of runtime at most (`NOTE_EVERY_S`), critical first and skippable last, then sorted by time.

**8. Inspect** (`src/frontend/review/review-view.tsx`)
- The notes are listed next to the player, with filters for severity and category that combine.
- Clicking a note seeks the player, and the note at the current time is highlighted.
- The player streams the video with HTTP range requests (`src/app/api/reviews/[id]/video/route.ts`).

**Storage:** there's no database (`src/repository/review-store.ts`).
- Each review is a folder with its status, result and the player's copy of the video.
- Frames and the upload are deleted when the review ends, and whole reviews after three days.

**Credit:** every call reports its cost, and the review shows the total (`src/ai/usage.ts`).
- When the API key's credit runs out, uploads pause with a notice instead of failing halfway through a review.

### Models

All calls go through OpenRouter with JSON-schema structured output (`src/ai/openrouter.ts`).

| Role | Default model | Why |
|---|---|---|
| Shot sequences, character comparisons | `openai/gpt-6.1-terra` | fine detail across many images at low cost |
| People and boxes, whole episode, audio, story | `google/gemini-3.8-flash` | reliable boxes; takes video with sound |
| Verification, first pass | `openai/gpt-6-luna` | cheap vision; settles most findings |
| Verification when unsure, clips with sound | `google/gemini-4-hydrogen` | stronger, and a different family from the scanner |
| Merge, evaluation judge | `openai/gpt-6-luna` | text only, cheap |

Every role can be switched with one environment variable (`src/ai/models.ts`), and results improve with stronger models without any code change. The harness was built to give consistent results with inexpensive models. Where a cheap model isn't sure, the finding falls back to a stronger one.

**Cost and time:** measured on the example episodes (1.5–3.5 minutes, 50–90 shots): $0.47–0.63 and 4–6 minutes per review. Shots are reviewed eight per call, so cost grows with the number of shots far more slowly than with one call per shot (the first version cost $1.20 for 77 shots). The character comparison is about 40% of the cost.

## Run it

You need **Node 22**, **ffmpeg** (with `ffprobe`) on the PATH, and an **OpenRouter API key** ([openrouter.ai/settings/keys](https://openrouter.ai/settings/keys)).

```bash
git clone https://github.com/MartinKotac/microdrama-reviewer.git
cd microdrama-reviewer
cp .env.example .env.local          # then set FOXELLI_OPENROUTER_API_KEY in .env.local
npm install
npm run dev                         # open http://localhost:3000 and upload an episode
```

**With Docker** (no local Node or ffmpeg needed). This runs the same production image the server runs:

```bash
cp .env.example .env.local          # set FOXELLI_OPENROUTER_API_KEY
docker compose -f compose.dev.yaml up --build
# open http://localhost:3000; stop with: docker compose -f compose.dev.yaml down
```

**From the command line**, without the web app:

```bash
npm run review -- path/to/episode.mp4              # notes, every candidate with its verdict, cost per stage
npm run review -- path/to/episode.mp4 --baseline   # the standard one-prompt approach, for comparison
```

## Measure accuracy

The example episodes are the company's internal material, so they stay out of the repository: `examples/` is ignored. Put them there as they were shared (`<Series>/<Episode>/v1.mp4 … vN.mp4` and `notes.json`), and list the cuts to score in `examples/eval-set.json`:

```json
{ "episodes": [
  { "name": "series-a-01-v2", "dir": "Series A/Episode 01", "version": 2, "split": "tune",
    "tags": ["vd", "vs", "vs", "..."] }
] }
```

Each entry is one cut with the notes the strategists left on it. `tags` holds one tag per note, in order: the category we would file it under (`vs` visual storytelling, `pf` performance, `st` story, `vd` visual defect, `cc` character, `co` continuity, `au` audio), or `x` for creative direction no reviewer could find in the video alone ("change the line to…"). The tags are written by hand, so scoring needs no extra model call.

```bash
npm run eval                                        # the tuning cuts: this reviewer and the baseline
npm run eval -- --split holdout                     # the held-out cut, run once at the end
npm run eval -- --mode pipeline --only series-a-01-v2
```

A judge model matches our notes to the strategist's: the same problem within 2 seconds or in the same shot.
- **What it prints:** the share of detectable strategist notes found, the share of all notes found, the share of our notes that are false positives, timecode accuracy, and cost and time per review.
- **Severity:** `eval-set.json` can hold a hand label per note (`"severity": ["c", "h", "s", …]` for critical, needs human, skippable). The report shows how often our severity matches the label on matched notes, critical precision and recall, and the false positives per severity.
- **Time:** when each stage finished, and how long each stage waited on models.
- **What it writes to `runs/`:** a report listing every missed note, every false positive and every valid extra.
- **Caching:** model results are cached per stage, model and prompt version (`src/service/pipeline/cache.ts`), so after changing one stage only that stage is paid for again, and changing a cutoff or the note cap re-scores for the price of the judge.

## Configuration

Everything is an environment variable (see [.env.example](.env.example)). Only the API key is required.

| Variable | Default | What it sets |
|---|---|---|
| `FOXELLI_OPENROUTER_API_KEY` | (required) | OpenRouter key |
| `MODEL_SCAN`, `MODEL_CENSUS`, `MODEL_WATCH`, `MODEL_STORY`, `MODEL_VERIFY`, `MODEL_VERIFY_STRONG`, `MODEL_MERGE`, `MODEL_JUDGE` | see Models | the model for each role |
| `VERIFY_SURE` | 0.8 | below this, a verdict goes to the strong verifier |
| `KEEP_MIN`, `STORY_MIN`, `SUBJECTIVE_MIN` | 0.6, 0.7, 0.6 | confidence a verified note, a story note and a judgement call need to be kept |
| `NEEDS_HUMAN_MIN` | 0.5 | judgement calls from here up to `SUBJECTIVE_MIN` are kept as Needs human |
| `CRITICAL_MIN` | 0.8 | confidence a judgement call needs to stay Critical |
| `NOTE_EVERY_S` | 2 | at most one note per this many seconds of runtime |
| `MAX_UPLOAD_MB`, `MAX_DURATION_S` | 500, 240 | upload limits |
| `REVIEWS_PER_IP_PER_DAY`, `CONCURRENT_REVIEWS` | 10, 2 | load limits |
| `MIN_CREDIT_USD` | 1 | uploads pause below this balance |
| `DATA_DIR`, `RETENTION_DAYS` | `./data`, 10 | where reviews are stored, and for how long |

## Project layout

| Path | What it holds |
|---|---|
| `src/service/pipeline/` | The review, stage by stage. Start at `run-review.ts` |
| `src/ai/` | OpenRouter client, model per role, cost tracking, and one agent per kind of model call in `agents/` |
| `src/media/` | ffmpeg and ffprobe |
| `src/app/` | Pages (`/` upload, `/review/[id]` notes and player) and API routes |
| `src/frontend/` | Browser code by feature |
| `src/domain/`, `src/repository/` | Shared types; reviews stored on disk |
| `scripts/` | `review` and `eval` command-line tools |
| `test/` | Unit tests (`npm test`), including ffmpeg on a generated clip |

Checks: `npm run typecheck`, `npm test`, `npm run build`.

## Deployment

- **Server:** one Docker container (`Dockerfile`, `compose.yaml`) behind Caddy on a single server, with reviews on a volume.
- **Workflow:** `.github/workflows/deploy.yml` is triggered by hand. It typechecks and tests, builds the image to GitHub's registry, pulls it on the server, swaps the Caddy site file only if it validates, and waits for `/api/health`.
- **Secrets:** they live in the repository settings and in the server's `.env`, never in the repo.
- **Forks** can't deploy.
