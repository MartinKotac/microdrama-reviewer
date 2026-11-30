# Approach and accuracy

## How the system examines the video

The standard approach sends the whole episode to a vision model with one prompt and, according to the brief, finds about 20% of the strategist's notes. It is built in for comparison (`--baseline`), but I did not score it against strategist notes. Three reasons explain most of that gap, and the design answers each:

1. **The model doesn't see enough.** A video model samples about one frame per second at low resolution, so a hand that fuses for 0.4 s or a garbled sign never reaches it clearly. → The reviewer finds every cut and examines each shot itself: three full-resolution frames plus a 4 fps frame grid showing what changes during the shot. Regions in question are cropped and zoomed for the verifier.
2. **The model can't compare across time.** "Her face changed between shot 4 and shot 9" needs a face held in memory for a minute. → Comparisons are made explicit: each character's appearances are cropped and laid side by side, and the frames on both sides of every cut are shown together.
3. **One prompt checks everything at once and decides nothing carefully.** → Each check has a narrow checklist, and every candidate is re-checked against its evidence before it becomes a note. False positives cost 25% of the score, and scanners over-report.

Code measures what a meter does better than a model: cuts, loudness jumps, silences and audio cut-offs. A model only judges each measured anomaly. One whole-episode pass with sound covers lip-sync, voices and story.

**The harness matters more than the model.** Verification runs cheapest first. Code drops what can't be true, a cheap vision model settles most candidates, and only those it is unsure of (plus clips with sound) go to a stronger model. Every role is one environment variable, so better models improve results without code changes.

| Role | Model | Why |
|---|---|---|
| Per-shot scans, cut comparisons | `openai/gpt-6.1-terra` | strong fine-detail vision at low cost per call |
| People and boxes | `google/gemini-3.8-flash` | reliable bounding boxes |
| Whole episode with sound | `google/gemini-3.8-flash` | takes video and audio together |
| Verification, first pass | `openai/gpt-6-luna` | cheap vision; settles most findings |
| Verification, when unsure, and clips with sound | `google/gemini-4-hydrogen` | stronger; a different family from the scanner |
| Merge, evaluation judge | `openai/gpt-6-luna` | text only, cheap |

## Results on test episodes

No strategist notes for Foxelli episodes were available, so I tested on public episodes of two kinds.

**AI-generated episodes** (the target content; first 2 minutes of public AI dramas, 480p), with the notes checked by hand against the frames:

| Episode | Shots | Notes | Confirmed real | Cost | Time |
|---|---|---|---|---|---|
| ai-ex-billionaire | 61 | 5 | 4: garbled invitation text, "luckyc oin" subtitle typo, phone vanishing across a cut, audio jump. 1 overstated: a jump cut marked critical | $0.77 | 3.2 min |
| ai-baby-thoughts | 77 | 12 | about 6: truncated and covered subtitles, outfit and earring changes, black edge line. About 5 are the uploader's censor blurs, reported as smears | $1.18 | 6.1 min |

Of 30 visual candidates in the second episode, verification kept 14. The baseline's typical false positives ("warped hand", "face morphs") were among the rejected.

**Live-action episodes** (three professionally shot episodes, 1.5–2.5 min), with notes written by a reviewer who makes videos. All 11 notes are about story and editing: no subtitles, a slow opening hook, slow reactions, missing reactions from bystanders, a reveal that comes too early. The reviewer found none of them. It reported real continuity slips the human didn't note (a ring worn before the ceremony, a veil that disappears), and a "no cliffhanger" story note that fell below the confidence cut.

## What did not work

- **A cheaper census model** (`gemini-3.1-flash-lite`) merged six different guests into one character. That produced bogus "her face changed" candidates and *raised* the verification cost. Reverted.
- **Judging a change from one frame.** "The ring changed" can't be confirmed from the frame where it looks wrong. The watch pass now gives the earlier moment too, and the verifier sees both frames.
- **Flagging possibly-same characters** didn't catch a bride whose hair went from blonde to brunette: the veil and warm light made every crop read as "light brown".
- **One strong verifier for everything** cost about $0.16 per review. The cheap-first cascade costs $0.03 for the same verdicts on the same episode.

## What it still misses

- **Story and pacing.** Story is one line in the whole-episode prompt, and it scores below the cut. What a human noticed first (a dead first 15 s, slow reactions, no subtitles) could be measured cheaply: time to the first line, gaps between lines, shot lengths, whether burned-in text exists. That is the next stage to build.
- **Intentional edits.** Censor blurs, and probably stylised effects, are reported as defects.
- **Cost scales with the cut rate.** About $0.15 for a 30-shot episode, but fast-cut AI episodes have 60–80 shots in 2 minutes and cost $0.8–1.2, mostly in per-shot scans. Batching several shots per call is the obvious fix.
- **Run-to-run variance** in the whole-episode pass: a run reports 2–5 candidates, and not always the same ones.
