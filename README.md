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

In the DeepSeek Harness Web GUI, open **Plugins** → **Add plugin** and point it at this repository.

As a profile dependency, add to the profile's `package.json`:

```json
{
  "dependencies": { "dsh-sequence-guard": "github:AndriiZvorygin/dsh-sequence-guard" },
  "dsh": { "profile": { "bundles": ["dsh-sequence-guard"] } }
}
```

The bundle name is the package name — DSH resolves bundles by package name from `node_modules`, so
`@local/...` scoped names will not match unless the package declares that scope.

### Overriding config in a profile

A profile's `cordis.patch.yml` can override settings. The row `id` is the plugin's **registered name**
(`sequence-guard`), not the package name (`dsh-sequence-guard`):

```yaml
- id: sequence-guard
  name: 'dsh-sequence-guard'
  config:
    summarizer:
      provider: strata
      model: qwen4-35b-a3b-ud-iq4-xs
```

**A mismatched `id` fails silently** — no error, no warning; the config simply never applies. The
startup line prints the effective route, so `summarizer inherits the parent route` when you configured
a route means the row did not bind.

Or install from a local clone:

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
| 6 | Turn cancelled and restarted with a summary of what that turn established (default) |
| After that | That exact call refused for the next 40 tool calls |

With the opt-in `artifactsFirstRecovery` setting described below, the final recovery point instead
recommends a clean session in the same workspace and does not cancel the current session.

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
    repeatThreshold: 3    # three steers at +1..+3, restart at +4
    maxPolls: 80          # declared [poll] repeats before one notice
    pattern:
      enabled: true       # detect calls differing only in their numbers
      minRepeat: 12       # such calls before the ladder starts
    selfReport:
      enabled: true       # steer when the agent says it is looping
    narration:
      enabled: true       # detect announcing a call without emitting it
      minCount: 5         # announcements in one stream before steering
    textRepetition:
      enabled: true       # detect the same assistant message produced again
      minCount: 3         # occurrences of one message before steering
    reasoning:
      enabled: true       # detect degenerate thinking loops
      minChars: 4000      # below this, thinking is too short to judge
      repeatFraction: 0.35 # share of repeated sentences that means spinning
      silentEnabled: false # length alone is not a loop; off by default
      silentChars: 60000  # only used when silentEnabled is true
      maxEscalations: 3   # nudge, reflect, then restart
    summarizer:
      # provider / model   route the summary to a subagent; omit to build it locally
      timeoutMs: 60000     # deadline before falling back to the built-in summary
    artifactsFirstRecovery:
      enabled: false      # recommend a clean, separate session instead of summarizing the worn transcript
```

When `artifactsFirstRecovery.enabled` is true, the final recovery point recommends starting a
separate session in the same workspace and inspecting durable code, experiment records, and test
results without importing the old transcript. It does **not** create or take ownership of that
session: the guard has no safe UI/inbox handoff API. The existing session is kept (and is not
cancelled on the exact-repeat path), so confirm that important work is saved before leaving it.
The default remains the existing same-session recovery.

`pattern.minRepeat` counts across the whole turn rather than the sliding window, because a counter
incremented hundreds of times never has that many calls in view at once. The result-variance test is
what keeps legitimate batch work from tripping it; raise `minRepeat` if you see false positives on
long runs of similar commands.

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

## The escalation ladder

A repeated tool call gets three warnings before anything is cancelled, so an agent that changes
course after the first one never loses its in-flight work:

| Repeat | What happens |
|---|---|
| +1 | Warn, and list what avoids a restart: change the call, mark it `[poll]`, or report the blocker |
| +2 | Warn again; say this is the last chance before the turn stops |
| +3 | Final warning naming the consequence: cancelled and restarted with a written summary |
| +4 | Cancel the turn and follow up with a summarizer-written hand-off |

Each warning states the consequence and the alternatives, so the agent knows what it is being
measured against rather than receiving a vague nudge. Declared `[poll]` calls are exempt at every
stage — waiting for something to change is legitimate work, not a loop.

The final warning carries the summary while the turn is still alive, so an agent that changes course
here gets what it would have got from the restart without losing its in-flight work.

### The ladder resets on progress

Escalation state is cleared when a call starts producing different results:

- A result that differs from the last one for a key clears that key's stage, pattern count and poll count.
- The trailing-run count stops where results changed, so a long batch of distinct calls is not read as one run.
- Reasoning resets when a stream grows past `minChars` and still shows no degenerate pattern.

Without this the counters would be lifetime totals: an agent warned once would keep its stage position
forever, and a pattern counted across hours of legitimate work would stay accumulated.

### Degenerate reasoning

Reasoning escalates separately, one stage per model call:

1. Nudge it to finish the thought and respond.
2. Reflect its own reasoning back — which sentences it kept repeating and how often, where it actually
   got to, and an instruction to state a conclusion. Seeing the loop is what breaks it; a model cannot
   judge its own repetition from inside.
3. Restart the turn with a summary, as for a repeated tool call.

The reflection is built from the stream itself, so no model call is involved and nothing can fail.

**Length alone is not evidence.** Deep reasoning legitimately runs to tens of thousands of characters:
one session measured a median block of 4,269 characters, p90 of 28,303 and a maximum of 311,457, with
31% of blocks over a 12,000-character bar. Treating length as evidence restarted a third of that
session's turns. The length rule is therefore off by default (`silentEnabled: false`).

## Known limitations

- **A steer cannot interrupt a stream in progress.** It lands at the next step boundary, so a block
  already tens of thousands of characters deep finishes before the message arrives. The intervention
  helps on the following step, not the current one. Only cancelling reaches mid-call, which is why the
  restart path exists.
- **Legitimate long deliberation** can look like a stall to any length-based heuristic, which is why
  detection keys on repetition instead.
- The guard observes calls and results; it cannot tell whether a *different* approach would have worked.

## What it detects

**Exact repeats.** The guard keys on tool name plus arguments. Four identical calls in a row trigger
a correction; six restart the turn.

**Repeating sequences.** A cycle of two to five *different* calls that keeps recurring inside the
tracking window is caught too — `read a, write a, read b, write b` over and over fires even though no
single call ever repeats. Similarly, tool names rotating in a fixed pattern (`read, write, read,
write`) across four or more full cycles is detected as tool-cycling.

These weaker patterns only steer once rather than restarting a turn, because they also occur in
legitimate exploration — reading and editing files in sequence is normal work.

**Calls that differ only in numbers.** `echo "count: 47"` then `echo "count: 48"` and so on are the
same call as far as a loop is concerned, even though no two are byte-identical. Digits collapse to a
placeholder and the pattern is counted across the whole turn.

Because naive digit-normalization also matches legitimate batch work — fetching fifty different
credentials looks identical once values become `#` — a pattern only counts when its *results* are
alike too. Many distinct results means real variety; one result, or results trivially derived from the
call itself, means nothing is being learned.

**An agent that says it is looping.** When the assistant's text or reasoning admits to being stuck,
going in circles, or repeating itself, the guard steers immediately rather than waiting for the call
counter to reach its threshold. One nudge per turn.

**Degenerate reasoning.** The model deliberating in circles without acting — no tool call at all, so
nothing reaches the tool-result path and the pattern guard cannot see it. What happens instead is a
thinking stream that grows without converging: the same conclusions restated, the same decision
re-opened. Observed in practice at 18,000 and 25,000 characters of reasoning with no output.

Detection is on **repetition**, not length. Long thinking is normal work: one deep-reasoning session
measured a median block of 4,269 characters, p90 of 28,303 and a maximum of 311,457, with 31% of blocks
over a 12,000-character bar. Treating length as evidence restarted a third of that session's turns and
the agent reported being unable to act at all. The length rule is therefore off by default.

This escalates one stage per model call:

1. Nudge it to finish the thought and respond.
2. Reflect its own reasoning back — which sentences it kept repeating and how often, where it actually
   got to, and an instruction to state a conclusion. Seeing the loop is what breaks it; a model cannot
   judge its own repetition from inside.
3. Restart the turn with a summary, as for a repeated tool call.

The reflection is built from the stream itself, so no model call is involved and nothing can fail.

**Announcing a call without making it.** A distinct failure: the model deliberates about a tool call,
says it will make it, and never emits it. No result arrives, so nothing reaches the call counter, and
each announcement is rephrased rather than repeated — so neither exact-repeat nor restated-reasoning
fires. One session was measured with 197 reasoning blocks containing five or more announcements, one
reaching 48,268 characters across 21 of them, each ending mid-intent rather than on a result.

The guard counts announcement phrases per stream and steers once at five or more, recovering the call
the model described from its own prose — `read(file_path="...")` written out in the reasoning — and
showing it back verbatim. The system prompt also states plainly that announcing is not calling, since
sections are re-assembled at every step and the reminder is present before deliberation starts.

**Repeated assistant text.** The agent produces the same message over and over while tool calls vary by timestamp or count, so no call-based detector fires. One session was measured with the same 772-character message produced 26 times across steps 59-85 of a single turn while cycling four "final summary" bash variants. The guard tracks distinct text blocks and steers once per block when it reaches the threshold.

**What it does not catch:** an agent doing the same *kind* of work with genuinely varying parameters —
checking grounding for word after word, where each check is a different word and returns different
content. Every call is unique, no fixed cycle exists, and the results legitimately differ. That is a
semantic-similarity problem, not a sequence one.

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

109 assertions cover the escalation ladder, repeating-sequence, tool-cycling and number-varying
detection, inbox preservation on cancel, registry caller resolution, settle ordering before the
recovery append, `[poll]` exemption, refusal windows, summarizer failure and timeout fallbacks,
stall-info surfacing, the self-reported-loop nudge, degenerate-reasoning detection, and the
reflection it produces. Two tests document the semantic-similarity boundary explicitly.

To force a real loop end to end, run it in a throwaway profile rather than a live session — the
guard's restart would cancel your own turn.

## Requirements

DeepSeek Harness 0.2.x. No dependencies beyond the harness.

## License

MIT — see [LICENSE](LICENSE).
