# dsh-sequence-guard

A DeepSeek Harness plugin that catches an agent stuck repeating one tool call, corrects it, and
restarts the turn with a summary — instead of letting it loop for hours or ending the session.

![Sequence guard](icon.svg)

## Why

An agent that gets stuck in a repeat loop is expensive in a specific way: it keeps working, keeps
spending tokens, and produces nothing. The obvious fixes are both bad — ending the session throws
away completed work, and ignoring the loop wastes hours.

This plugin sits between them. It detects the repeat, nudges the agent twice, and if that fails it
cancels the turn and restarts it with a hand-off note written from the agent's own session log. The
session continues; the work stands.

## Install

In the DeepSeek Harness Web GUI, open **Plugins** → **Add plugin** and point it at this repository,
or install from a local clone:

```bash
git clone https://github.com/AndriiZvorygin/dsh-sequence-guard.git
```

Then enable **Sequence guard** in the Plugins panel. The change applies to every session in the
profile and survives restart.

## What it does

| Repeats in a row | Action |
|---|---|
| 4 | Short correction steered into the agent |
| 5 | Firmer correction |
| 6 | Turn cancelled and restarted with a summary of what that turn established |
| After that | That exact call refused for the next 40 tool calls |

Legitimate waiting is exempt: put `[poll]` at the start of a tool call's `description` and it may
repeat up to 80 times before one notice. The guard adds a system prompt section teaching agents the
tag, so they learn it without reading these docs.

## Configuration

Every field is optional; these are the defaults.

```yaml
- id: sequence-guard
  name: 'dsh-sequence-guard'
  config:
    windowSize: 30        # recent calls tracked per repeat key
    repeatThreshold: 3    # corrections at +1, restart at +3
    maxPolls: 80          # declared [poll] repeats before one notice
    summarizer:
      # provider / model   route the summary to a subagent; omit to build it locally
      timeoutMs: 60000     # deadline before falling back to the built-in summary
```

The restart summary is built locally by default — no model call, no cost. Naming a `provider` and
`model` routes it to a subagent instead; the child inherits the parent's route when none is named,
which needs no extra authorization. If the summarizer fails or times out, the guard uses the
built-in summary and restarts anyway.

### Example: a local model server

This plugin was tested against a private OpenAI-compatible endpoint serving Qwen4-35B-A3B UD-IQ4_XS
through [Strata](https://github.com/alesha-pro/Strata), an optimized CUDA fork for RTX 3090. That
route is confirmed working end to end — a real loop produced
`turn restarted with a summarizer summary (848 chars)` and the agent resumed cleanly:

```yaml
summarizer:
  provider: strata                    # declared under llm-pi-ai.providers
  model: qwen4-35b-a3b-ud-iq4-xs
  timeoutMs: 60000
```

You will not have a `strata` provider unless you run something similar. **Any provider already
reachable from your Harness works the same way** — name one you have, or omit both fields to inherit
the parent's route and configure nothing. The explicit route improves summary quality; it is not
required for the guard to work.

A local server suits this well because the summary is short: what matters is time-to-first-token,
not sustained throughput.

## Known limitations

## What it detects

**Exact repeats.** The guard keys on tool name plus arguments. Four identical calls in a row trigger
a correction; six restart the turn.

**Repeating sequences.** A cycle of two to five *different* calls that keeps recurring inside the
tracking window is caught too — `read a, write a, read b, write b` over and over fires even though no
single call ever repeats. Similarly, tool names rotating in a fixed pattern (`read, write, read,
write`) across four or more full cycles is detected as tool-cycling.

These weaker patterns only steer once rather than restarting a turn, because they also occur in
legitimate exploration — reading and editing files in sequence is normal work.

**What it does not catch:** an agent doing the same *kind* of work with genuinely varying parameters —
checking grounding for word after word, or incrementing a counter. Every call is unique and no fixed
cycle exists, so nothing fires. That is a semantic-similarity problem, not a sequence one.

**`description` is part of the key.** Where a tool requires a description (bash does), two calls cannot
be byte-identical with different descriptions, so varying the description evades exact-repeat
detection. This follows from exact matching rather than being a bug.

**The summarizer sees only what the guard extracts** — tool names, counts, truncated results. It
cannot see the agent's reasoning or original task, so don't expect it to judge intent.

## Development

Tests run against the live plugin source with a stubbed LLM import:

```bash
npm test
```

34 assertions cover the escalation ladder, repeating-sequence and tool-cycling detection, inbox
preservation on cancel, registry caller resolution, settle ordering before the recovery append,
`[poll]` exemption, refusal windows, summarizer failure and timeout fallbacks, and stall-info
surfacing. One test documents the semantic-similarity boundary explicitly.

To force a real loop end to end, run it in a throwaway profile rather than a live session — the
guard's restart would cancel your own turn.

## Requirements

DeepSeek Harness 0.2.x. No dependencies beyond the harness.

## License

MIT — see [LICENSE](LICENSE).