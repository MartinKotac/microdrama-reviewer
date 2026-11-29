# Approach and accuracy

_Draft. The accuracy numbers come from `npm run eval` on the three example episodes and are filled in once they have run._

## How the system examines the video

The standard approach sends the whole episode to a vision model with one prompt and identifies about 20% of the strategist's notes. Three reasons explain most of that gap, and the design answers each:

1. **The model doesn't see enough.** A video model samples about one frame per second at low resolution. A hand that fuses for 0.4 s, or a garbled sign, never reaches it clearly. → The reviewer finds every cut and looks at each shot itself: three full-resolution frames plus a 4 fps frame grid that shows what changes during the shot. Regions in question are cropped and zoomed before the verifier sees them.
2. **The model can't compare across time.** "Her face changed between shot 4 and shot 9" needs the model to remember a face for a minute. → Comparisons are made explicit: each character's appearances are cropped and laid side by side, and the frames on both sides of every cut are shown together. Models are much better at "are these the same?" than at remembering.
3. **One prompt checks everything at once and decides nothing carefully.** → Each check has a narrow checklist. A model from a different family then re-checks every candidate against its evidence (verification) and drops what doesn't hold up. False positives cost 25% of the score, and scanners over-report.

Things a meter does better than a model are measured: cuts (frame-to-frame scene scores), loudness jumps, silences and audio cut-offs (EBU R128 loudness, silence detection). A listening model judges each measured anomaly, so a dramatic pause isn't reported as a dropout. One whole-episode pass with sound covers what needs time and audio: lip-sync, voices, and the story (opening hook, slow stretches, cliffhanger).

| Role | Model | Why |
|---|---|---|
| Per-shot scans, cut comparisons | `openai/gpt-6.1-terra` | strong fine-detail vision at low cost per call; many calls run in parallel |
| People and boxes | `google/gemini-3.8-flash` | reliable bounding boxes |
| Whole episode with sound | `google/gemini-3.8-flash` | the only family that takes video and audio together |
| Verification | `google/gemini-4-neon` | most accurate on fine visual detail; a different family from the scanner |
| Merge, evaluation judge | `openai/gpt-6-luna` | text only, cheap |

## Accuracy on the example episodes

| | Found (recall) | False positives | Timecodes | Cost / review | Time / review |
|---|---|---|---|---|---|
| Standard approach (measured) | – | – | – | – | – |
| This reviewer | – | – | – | – | – |
| This reviewer, held-out episode | – | – | – | – | – |

Matching: a judge model pairs our notes with the strategist's when they describe the same problem within 2 s or in the same shot. Scores are reported per episode with one episode held out of all tuning, because tuning and reporting on the same three episodes would overstate accuracy on new ones.

## What did not work

_To be filled from the evaluation runs._

## What it still misses

_To be filled from the evaluation runs._
