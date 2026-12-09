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

## Limitations

- **Semantic similarity is out of scope.** An agent doing the same *kind* of work with genuinely
  varying parameters — checking grounding for word after word, or incrementing a counter — is not
  detected. Every call is unique and no fixed cycle exists, so nothing fires. That is a similarity
  problem, not a sequence one.
- **`description` is part of the key.** For tools where the description is required (bash, for
  instance), two calls cannot be byte-identical with different descriptions, so an agent that
  varies its description evades exact-repeat detection.
- **The summarizer sees only guard-extracted facts** — tool names, counts, and truncated results.
  It cannot see the agent's reasoning or original task, so it should not be expected to judge
  intent.
- **One guard per session.** If another loop-detection plugin is installed, both will observe the
  same repeats.

## Requirements

DeepSeek Harness 0.2.x. No dependencies beyond the harness itself.