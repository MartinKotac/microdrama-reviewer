# Microdrama Reviewer

An AI first pass on microdrama episodes. Upload an episode as a video file; the reviewer returns a list of issues, each with a **timecode, category, one-sentence description and severity (critical or minor)**, shown next to the video. Selecting an issue takes the player to that moment.

- **Live:** https://foxelli.spoj.app
- **Approach and accuracy (one page):** [docs/approach.md](docs/approach.md)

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
npm run review -- path/to/episode.mp4              # prints the notes, cost and time
npm run review -- path/to/episode.mp4 --baseline   # the standard one-prompt approach, for comparison
```

A review of a 1–2 minute episode takes about two to six minutes, depending on how many shots it has. Its cost is shown with the result.

## Measure accuracy

Put each example episode in its own folder with the strategist's notes:

```
examples/episode-1/episode.mp4
examples/episode-1/notes.json     [{ "time": "0:12.5", "category": "continuity", "severity": "minor", "description": "..." }]
```

```bash
npm run eval                                   # every episode: this reviewer and the baseline
npm run eval -- --mode pipeline --only episode-1
```

A judge model matches each of our notes to the strategist's: the same problem within 2 seconds or in the same shot. The script prints the share of the strategist's notes found, the share of our notes that are false positives, timecode accuracy, and cost and time per review. It writes a report listing every missed note and every false positive to `runs/`. Model results are cached per stage, so rerunning after changing one stage only pays for that stage. Videos and notes are not committed.

## How it examines the video

The standard approach (whole video and one prompt to a vision model) finds about one issue in five, according to the brief; `npm run review -- episode.mp4 --baseline` runs it for comparison. The video model samples about one frame a second at low resolution, and it can't hold a face in memory across a minute of footage. This reviewer turns the episode into evidence a model can judge reliably:

1. **Shots.** ffmpeg finds every cut, so each shot is examined on its own and every note points to a real moment. A constant-frame-rate copy keeps timecodes identical in ffmpeg, the models and the player.
2. **Evidence.** For each shot, three full-resolution frames plus a 4 fps frame grid that shows what changes during the shot.
3. **Focused checks, in parallel:**
   - **Characters:** people are located in every shot, cropped, grouped into characters, and each character's appearances compared side by side.
   - **Continuity:** the last frame before every cut next to the first frame after it.
   - **Visual defects:** each shot against a narrow checklist of hands, faces, morphing over time, on-screen text and rendering.
   - **Audio:** loudness jumps, silences and cut-offs measured by code, then judged by a listening model.
   - **Whole episode with sound:** lip-sync, voices, and a timed transcript.
   - **Story and pacing:** code measures the time to the first line, stretches without dialogue, speech rate and long shots from the transcript and the cuts. A model watching the episode judges those numbers against a strategist checklist: hook, slow stretches, missing reactions, missing setup, a reveal spent too early, the cliffhanger, missing subtitles.
4. **Verification, cheapest first.** Code drops what can't be true (two crops from the same shot are two people, not one changed character). A cheap vision model re-checks each remaining finding against its evidence: the shot's frames and zoomed crops, and for a change over time, the frame from before. Only findings it is unsure of, and lip-sync or audio findings that need a clip with sound, go to a stronger model. Findings that don't hold up are dropped.
5. **Merge.** Duplicates found by different checks become one note.

Details, the model chosen for each role, and the measured accuracy are in [docs/approach.md](docs/approach.md).

### The harness matters more than the model

The accuracy comes from the harness: cutting the episode into shots, measuring what code can measure, putting the right evidence side by side, and deciding in code what a model never needs to see. Each model only answers a narrow question about evidence prepared for it, so a model is called only when it's needed, and the cheapest one that can answer goes first.

The work went into making the harness give consistent results with inexpensive models: the same evidence, the same narrow questions and the same code rules on every run, so the outcome depends as little as possible on which model answers. Where a cheap model isn't sure, there is a fallback: the finding goes to a stronger model (`MODEL_VERIFY_STRONG`) with the same evidence, and its verdict decides.

The models were chosen to keep a review cheap: about $0.15 for an episode with 30 shots, and $0.8–1.2 for a fast-cut 2-minute episode with 60–80 shots, since most calls are per shot. Every role can be switched to a stronger model with one environment variable (see [Configuration](#configuration)), and results improve with better models without changing any code. To compare models, run `npm run eval` with different `MODEL_*` settings; results are cached per stage and model, so only the stages whose model changed are paid for again.

## Configuration

All settings are environment variables (see [.env.example](.env.example)). Only `FOXELLI_OPENROUTER_API_KEY` is required. The model for each role can be overridden, for example `MODEL_VERIFY_STRONG=openai/gpt-6.2-sol`, and so can the limits.

## Project layout

| Path | What it holds |
|---|---|
| `src/service/pipeline/` | The review, stage by stage. Start at `run-review.ts` |
| `src/ai/` | OpenRouter client, model per role (`models.ts`), cost tracking, and one agent per model call in `agents/` |
| `src/media/` | ffmpeg and ffprobe |
| `src/app/` | Pages (`/` upload, `/review/[id]` notes and player) and API routes |
| `src/frontend/` | Browser code by feature |
| `src/domain/`, `src/repository/` | Shared types; reviews stored on disk |
| `scripts/` | `review` and `eval` command-line tools |
| `test/` | Unit tests (`npm test`, including ffmpeg on a generated clip) |

Checks: `npm run typecheck`, `npm test`, `npm run build`.

## Deployment notes

- **No database.** Each review is a folder on a volume holding its status, its result and the player's copy of the video. Frames and the upload are deleted when the review finishes, and whole reviews after three days.
- **Limits.** 500 MB and 3 minutes per episode, 10 reviews per IP per day, two reviews at a time (the rest queue). When the OpenRouter credit runs out, uploads pause with a notice instead of failing halfway through a review.
- **Hosting.** One Docker container behind Caddy on a single server. Images are built by GitHub Actions (`.github/workflows/deploy.yml`), triggered manually, with secrets in the repository settings. Forks can't deploy.
