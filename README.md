# Microdrama Reviewer

An AI first pass on microdrama episodes. Upload an episode as a video file. The reviewer returns a list of issues, each with a **timecode, category, one-sentence description and severity (critical or minor)**, shown next to the video. Selecting an issue takes the player to that moment.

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
- ffmpeg makes a constant-25 fps copy of the episode. Every timecode is measured on it, so ffmpeg, the models and the player agree to the frame.
- The player streams this same copy. A smaller copy with sound is made for the model that watches the whole episode.

**3. Shots** (`src/service/pipeline/shots.ts`)
- ffmpeg scores how much each frame differs from the previous one.
- A cut is a score over a fixed threshold, or a spike well above the local median. The second rule catches cuts between two similar shots, which a fixed threshold misses.
- Each shot is examined on its own from here on, and every note points to a real moment.

**4. Evidence** (`src/service/pipeline/evidence.ts`)
- For each shot: three full-resolution frames (start, middle, end, kept clear of the cuts), plus a 4 fps frame grid that shows what changes during the shot.

**5. Checks, in parallel.** Each has its own narrow prompt in `src/ai/agents/`.

| Check | What it does | Files |
|---|---|---|
| Watch | The whole episode with sound: lip-sync, voices, anything that needs time to notice, and a timed transcript | `watch-agent.ts` |
| Characters | 1. Find every person in each shot, with boxes. 2. Crop face and figure. 3. Group the crops into characters. 4. Lay each character's appearances side by side and compare face, hair, outfit, accessories and age. Look-alikes the grouping wasn't sure of are compared too. | `character-agent.ts`, `pipeline/characters.ts` |
| Continuity | The last frame before every cut next to the first frame after it: props, set, lighting, time of day, positions | `continuity-agent.ts` |
| Visual defects | Each shot's frames and grid against a checklist: hands, faces, eyes, morphing over time, things that appear or vanish, garbled on-screen text, rendering glitches | `defect-agent.ts` |
| Audio | Code measures loudness (EBU R128) and silences, and flags dropouts, volume jumps at cuts, sound cut off at a cut, and spikes. A listening model hears a 6-second clip of each and decides whether it is a fault or intended (a dramatic pause, a music hit). | `pipeline/audio.ts`, `audio-agent.ts` |
| Story and pacing | Code measures from the transcript and the cuts: time to the first line, stretches without dialogue, share of runtime with dialogue, speech rate, long shots. A model watches the episode with those numbers and answers a strategist checklist: hook in the first 3 s, slow stretches, missing or slow reactions, missing setup, a reveal spent too early, completeness, cliffhanger, missing subtitles. | `pipeline/pacing.ts`, `story-agent.ts` |

**6. Verification, cheapest first** (`src/service/pipeline/run-review.ts`, `verify-agent.ts`)

Scanners over-report, and false positives cost as much as misses, so no visual or lip-sync finding becomes a note unverified.
- Code drops what can't be true. For example, two crops from the same shot are two people, not one character who changed.
- A cheap vision model re-checks each remaining finding against its evidence: the shot's frames, zoomed crops of the region, and for something that changed, the frame from the earlier moment.
- Verdicts below 0.8 confidence go to a stronger model with the same evidence. So do lip-sync and voice findings, which get a clip with sound.
- Only verdicts of "real" with enough confidence are kept, and the verifier rewrites each note to say exactly what the evidence shows.

Audio and story notes were already judged by their own stage and need enough confidence there.

**7. Merge** (`merge-agent.ts`)
- The same problem found by two checks becomes one note.
- Notes are sorted by time and saved as the result.

**8. Inspect** (`src/frontend/review/review-view.tsx`)
- The notes are listed next to the player, with category filters.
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
| Per-shot defects, cut comparisons | `openai/gpt-6.1-terra` | fine detail at low cost per call |
| People and boxes, whole episode, audio, story | `google/gemini-3.8-flash` | reliable boxes; takes video with sound |
| Verification, first pass | `openai/gpt-6-luna` | cheap vision; settles most findings |
| Verification when unsure, clips with sound | `google/gemini-4-hydrogen` | stronger, and a different family from the scanner |
| Merge, evaluation judge | `openai/gpt-6-luna` | text only, cheap |

Every role can be switched with one environment variable (`src/ai/models.ts`), and results improve with stronger models without any code change. The harness was built to give consistent results with inexpensive models. Where a cheap model isn't sure, the finding falls back to a stronger one.

**Cost and time:** about $0.15 and 2 minutes for an episode with 30 shots. A fast-cut episode with 60–80 shots in two minutes costs $0.8–1.2 and takes 3–6 minutes, because most calls are per shot.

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

Put each example episode in its own folder with the strategist's notes:

```
examples/episode-1/episode.mp4
examples/episode-1/notes.json     [{ "time": "0:12.5", "category": "continuity", "severity": "minor", "description": "..." }]
```

A note about the whole episode (pacing, for example) can use `"time": "whole"`.

```bash
npm run eval                                   # every episode: this reviewer and the baseline
npm run eval -- --mode pipeline --only episode-1
```

A judge model matches our notes to the strategist's: the same problem within 2 seconds or in the same shot.
- **What it prints:** the share of the strategist's notes found, the share of our notes that are false positives, timecode accuracy, and cost and time per review.
- **What it writes to `runs/`:** a report listing every missed note and every false positive.
- **Caching:** model results are cached per stage and model, so after changing one stage only that stage is paid for again.

Videos and notes are not committed.

## Configuration

Everything is an environment variable (see [.env.example](.env.example)). Only the API key is required.

| Variable | Default | What it sets |
|---|---|---|
| `FOXELLI_OPENROUTER_API_KEY` | (required) | OpenRouter key |
| `MODEL_SCAN`, `MODEL_CENSUS`, `MODEL_WATCH`, `MODEL_STORY`, `MODEL_VERIFY`, `MODEL_VERIFY_STRONG`, `MODEL_MERGE`, `MODEL_JUDGE` | see Models | the model for each role |
| `VERIFY_SURE` | 0.8 | below this, a verdict goes to the strong verifier |
| `KEEP_MIN`, `STORY_MIN` | 0.6, 0.7 | confidence a note needs to be kept |
| `MAX_UPLOAD_MB`, `MAX_DURATION_S` | 500, 180 | upload limits |
| `REVIEWS_PER_IP_PER_DAY`, `CONCURRENT_REVIEWS` | 10, 2 | load limits |
| `MIN_CREDIT_USD` | 1 | uploads pause below this balance |
| `DATA_DIR`, `RETENTION_DAYS` | `./data`, 3 | where reviews are stored, and for how long |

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
