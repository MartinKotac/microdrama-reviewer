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

**With Docker** (no local Node or ffmpeg needed):

```bash
cp .env.example .env.local          # set FOXELLI_OPENROUTER_API_KEY
docker compose -f compose.yaml -f compose.local.yaml up --build
# open http://localhost:3000
```

**From the command line**, without the web app:

```bash
npm run review -- path/to/episode.mp4              # prints the notes, cost and time
npm run review -- path/to/episode.mp4 --baseline   # the standard one-prompt approach, for comparison
```

A review of a 1–2 minute episode takes about two to three minutes. Its cost is shown with the result.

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

The standard approach (whole video and one prompt to a vision model) finds about one issue in five. The video model samples about one frame a second at low resolution, and it can't hold a face in memory across a minute of footage. This reviewer turns the episode into evidence a model can judge reliably:

1. **Shots.** ffmpeg finds every cut, so each shot is examined on its own and every note points to a real moment. A constant-frame-rate copy keeps timecodes identical in ffmpeg, the models and the player.
2. **Evidence.** For each shot, three full-resolution frames plus a 4 fps frame grid that shows what changes during the shot.
3. **Focused checks, in parallel:**
   - **Characters:** people are located in every shot, cropped, grouped into characters, and each character's appearances compared side by side.
   - **Continuity:** the last frame before every cut next to the first frame after it.
   - **Visual defects:** each shot against a narrow checklist of hands, faces, morphing over time, on-screen text and rendering.
   - **Audio:** loudness jumps, silences and cut-offs measured by code, then judged by a listening model.
   - **Whole episode with sound:** lip-sync, voices and story (hook, pacing, cliffhanger).
4. **Verification.** A model from a different family re-checks every finding against its evidence: zoomed crops, or a short clip with sound. Findings that don't hold up are dropped.
5. **Merge.** Duplicates found by different checks become one note.

Details, the model chosen for each role, and the measured accuracy are in [docs/approach.md](docs/approach.md).

## Configuration

All settings are environment variables (see [.env.example](.env.example)). Only `FOXELLI_OPENROUTER_API_KEY` is required. The model for each role can be overridden, for example `MODEL_VERIFY=openai/gpt-6.2-sol`, and so can the limits.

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
