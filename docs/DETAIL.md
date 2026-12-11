# Sequence guard

An agent that gets stuck repeating one tool call burns hours without producing anything.
This plugin notices, corrects the agent, and — if corrections fail — restarts the turn with a
summary of what it had already established, so work is never lost and the session keeps going.

## What it does

The guard watches every tool result in a session and tracks exact repeats: the same tool name
with the same arguments. When one call repeats in a row, it escalates.

| Repeats in a row | Action |
|---|---|
| 4 | A short correction is steered into the agent |
| 5 | A firmer correction |
| 6 | The turn is cancelled and restarted with a summary of what that turn established |
| After that | That exact call is refused for the next 40 tool calls |

The session is never ended. A restart keeps the inbox, so nothing already in flight is lost,
and the agent resumes on a fresh turn with context about where it was.

## The `[poll]` escape hatch

Some repetition is legitimate: waiting for a build, a server, or a background job. Put `[poll]`
at the start of a tool call's `description` to declare that intent. Declared polls are exempt
from correction and restart, and only receive one notice after 80 repetitions.

The guard also teaches the tag through a system prompt section, so agents learn it without
reading the documentation.

## The restart summary

On a restart, the guard writes a hand-off note for the agent from facts extracted out of its own
session log: what the turn established, what was in progress when it stalled, and what to try
instead. It also reports what the repeated call was waiting for, whether its last result already
answered that, and one concrete next step.

By default this summary is built locally from the session log — no model call, no cost, no
network. You can instead route it to a subagent for prose quality:

```yaml
summarizer:
  provider: strata          # optional; omit to build locally
  model: qwen4-35b-a3b-ud-iq4-xs
  timeoutMs: 60000
```

The summarizer child inherits the parent's LLM route when no explicit route is named, which needs
no extra authorization. If it fails or times out, the guard falls back to the built-in summary and
the restart proceeds regardless — a broken summarizer never costs an agent its recovery.

### A verified configuration

This plugin was developed and tested against a local model server, and that route is confirmed
working end to end — a real loop produced `turn restarted with a summarizer summary (848 chars)`
and the agent resumed cleanly:

```yaml
summarizer:
  provider: strata
  model: qwen4-35b-a3b-ud-iq4-xs
  timeoutMs: 60000
```

`strata` here is a private OpenAI-compatible endpoint (`http://127.0.0.1:8081/v1`) serving
Qwen4-35B-A3B UD-IQ4_XS through [Strata](https://github.com/alesha-pro/Strata), an optimized CUDA
fork for RTX 3090 (`sm_86`). That build reports 285–1,039 tok/s solo on a single 3090 with this
quantization. It is an example of a working route, not a default — you will not have it unless you
run a similar server.

**Any provider reachable from your Harness process works the same way.** Name one you already have
configured; if you omit `provider` and `model`, the child inherits the parent's route and needs no
configuration at all. The strata route is a quality option, not a requirement — with no summarizer
route named, the guard builds the summary locally and the restart still works. A local server is a
good fit here specifically because the summary is short and latency-bound rather than
throughput-bound.

## Configuration

```yaml
- id: sequence-guard
  name: 'dsh-sequence-guard'
  config:
    windowSize: 30        # how many recent calls to track per key
    repeatThreshold: 3    # corrections start at threshold + 1; restart at threshold + 3
    maxPolls: 80          # declared [poll] repeats before one notice
    summarizer:
      timeoutMs: 60000
```

All fields are optional. The defaults above are what ships.

## What it detects

**Exact repeats.** Keyed on tool name plus arguments. Four identical calls in a row trigger a
correction; six restart the turn.

**Repeating sequences.** A cycle of two to five *different* calls recurring inside the tracking window
is caught as `cycle-repeat` — `read a, write a, read b, write b` over and over fires even though no
single call ever repeats identically. Tool names rotating in a fixed pattern across four or more full
cycles is caught separately as `tool-cycling`.

These weaker patterns steer once instead of restarting, because they also occur in legitimate
exploration: reading and editing files in sequence is normal work, and a false restart would be worse
than a missed nudge.

**Calls differing only in numbers.** `echo "count: 47"` then 48 then 49 are the same call as far as a
loop is concerned. Digits collapse to `#`, whitespace collapses, and the pattern is counted across the
whole turn rather than the sliding window — a counter incremented hundreds of times never has that
many calls in view at once.

Naive digit-normalization also matches legitimate batch work: fetching fifty different credentials
looks identical once the values become `#`. So a pattern only counts when its *results* are alike too.
Many distinct results means real variety; one result, or results trivially derived from the call
itself, means nothing is being learned.

**An agent admitting it is looping.** The assistant's text and reasoning are watched for phrases like
"I'm stuck", "caught in a loop", or "going in circles". On a match the guard steers once per turn
rather than waiting for the call counter to reach its threshold. Reasoning is included because a model
with thinking on often notices the repetition there first; models that emit no reasoning simply never
match on it.

**Degenerate reasoning.** The model deliberating in circles without acting. No tool call is involved,
so nothing reaches `tools/result` and the pattern guard cannot see it; detection watches the stream
itself. Observed shapes include restated conclusions ("OK, I think the key insight is..." recurring)
and long reasoning with no output at all — measured in practice at 18,861 and 25,705 characters.

Detection splits sentences and measures what share of them repeat. A high repeated share means
restating.

**Length alone is not evidence.** An earlier version treated reasoning over `silentChars` with no
output as a stall, which was wrong: deep reasoning legitimately runs to tens of thousands of
characters. One long session measured a median block of 4,269 characters, p90 of 28,303 and a maximum
of 311,457, with 31% of blocks over the old 12,000 threshold. Acting on length restarted a third of
that session's turns — 22 restarts in about twelve minutes — and the agent reported that its turns
kept being killed before it could act. The repeated-sentence rule never false-fired across the same
session. `silentEnabled` is therefore false by default.

The escalation advances one stage per model call, because the agent needs a chance to respond between
nudges:

1. Nudge it to finish the thought and respond.
2. Reflect its own reasoning back — the sentences it kept repeating with counts, where it actually got
   to, and an instruction to state a conclusion. A model cannot judge its own repetition from inside, so
   showing it the loop is the intervention that works.
3. Restart the turn with a summary, as for a repeated tool call.

The reflection is built from the stream itself: no model call, no cost, nothing that can fail. At most
one stage advances per stream, so a single long stall does not walk the whole ladder before the agent
has responded.

**Announcing a call without making it.** A distinct failure with its own cause. The model deliberates
about a tool call, announces it, and never emits it: no result arrives, so nothing reaches the call
counter, and each announcement is rephrased rather than repeated, so neither exact-repeat nor
restated-reasoning fires. One session was measured with 197 reasoning blocks containing five or more
announcements, one reaching 48,268 characters across 21 separate announcements, each ending mid-intent
rather than on a conclusion.

`narrationCount()` counts announcement phrases per stream. At `minCount` (5) the guard steers once, and
`announcedCall()` recovers the call from the model's own prose — shapes like `read(file_path="...")`
written out in the reasoning — so the steer can name the exact call rather than describing the problem.
Replayed against real sessions: 260 blocks caught in the looping session, with the described call
recoverable in 257 of them.

The system prompt carries an "Emitting a tool call" section stating that announcing is not calling.

**Repeated assistant text.** A shape that defeated every call-based detector: the assistant text repeats verbatim while tool calls vary by timestamp or count. One session produced the same 772-character message 26 times across steps 59-85 of a single turn, cycling four "final summary" bash variants. The guard tracks distinct normalized text blocks in a capped history and steers once per block at the threshold.

The detection runs after each stream completes, comparing the accumulated text against recent history. Short blocks (under 40 characters) are excluded to avoid flagging brief confirmations. Distinct messages never accumulate into a false positive.
Sections are re-assembled at every step (`systemPrompt.assemble()` runs inside `preStep()`), so the
reminder is present before deliberation begins rather than only after it fails.

## Limitations

- **A steer cannot interrupt a stream in progress.** `preStep()` claims the inbox before each model
  call and `step()` then runs that call to completion, so an injected message reaches the agent at the
  next boundary — not mid-stream. A block already tens of thousands of characters deep finishes before
  the steer arrives. Only `cancel()` reaches mid-call, which is why the restart path exists.
- **Semantic similarity is out of scope.** An agent doing the same *kind* of work with genuinely
  varying parameters — checking grounding for word after word, where each check uses a different word
  and returns different content — is not detected. Every call is unique, no fixed cycle exists, and the
  results legitimately differ. That is a similarity problem, not a sequence one.
- **`description` is part of the key.** For tools where the description is required (bash, for
  instance), two calls cannot be byte-identical with different descriptions, so an agent that
  varies its description evades exact-repeat detection.
- **The summarizer sees only guard-extracted facts** — tool names, counts, and truncated results.
  It cannot see the agent's reasoning or original task, so it should not be expected to judge
  intent.
- **One guard per session.** If another loop-detection plugin is installed, both will observe the
  same repeats.

## State lifecycle

Guard state lives in a `WeakMap` keyed by agent instance, so it is per agent rather than per session
and would otherwise be a lifetime total. Three resets keep escalation scoped to the episode that
earned it:

| Trigger | What clears |
|---|---|
| A result differs from the last one for a key | That key's stage, pattern count, pattern results and poll count |
| Results changed within the trailing run | The run stops counting there, so a batch of distinct calls is not one run |
| A stream passes `minChars` with no degenerate pattern | `reasoningStage` and `admitted` |

The reasoning reset only fires above `minChars`. Judging an early delta of a fresh stream would see
short text, conclude "no loop", and clear a legitimate escalation before the stall developed — that
broke two tests before it was caught.

## Requirements

DeepSeek Harness 0.2.x. No dependencies beyond the harness itself.