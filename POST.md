# dsh-sequence-guard — launch post drafts

Single post for a paid X account, plus a longer Reddit version. Behavior and thresholds below reflect
the current implementation; historical measurements are identified and sourced at the bottom.

---

## Version A — X post (paid, long-form)

**TLDR: I built a DSH plugin that detects repeated calls, reasoning loops, and other stalled-agent patterns. It steers first, then recovers the turn with a handoff instead of closing the session: github.com/AndriiZvorygin/dsh-sequence-guard**

Qwen4-35B-A3B at UD-IQ4_XS, served locally through Strata on an RTX 3090 I downclock to 250W for longevity. DSH's own telemetry puts decode at 180+ tok/s — and that aggregates across every provider in the session, so it's a floor, not a peak.

Then it got stuck in a loop.

An agent ran `echo "Tool calls: N"` 253 times in a row, incrementing N from 47 to 299. It didn't crash, hang, or run out of context. It just kept going. Its final message, unprompted: *"I'm stuck in a loop."*

It knew. It kept going anyway.

That's the expensive part of agent loops. The agent isn't broken — it's working, spending tokens, producing nothing. Both obvious fixes are bad: kill the session and you lose completed work, or ignore it and burn hours.

So I wrote dsh-sequence-guard. It watches tool calls and results, but also reasoning and assistant text. With the default threshold, call 4 gets the first correction, call 5 a firmer one, call 6 the final warning, and call 7 cancels the turn and queues recovery. The session stays open and the inbox is kept; unsaved and in-flight work is not guaranteed to survive cancellation.

The hand-off uses facts extracted from the session log. A summarizer subagent is enabled by default and inherits the parent model route unless configured otherwise; it receives extracted facts, not the full conversation. Disable it to use the built-in summary without an extra model request. If it fails or times out, recovery continues with the built-in facts.

**Several detection shapes fire:**

**Identical repeats.** Same tool and arguments, with results that are not advancing.

**Repeating sequences.** A cycle of two to five *different* calls that keeps recurring — `read a, write a, read b, write b` over and over fires even though no single call ever repeats identically. Rotating tool names across four cycles is caught separately. These steer once rather than restart, since reading and editing files in sequence is legitimate work.

**Calls differing only in numbers.** This is the one that catches my 300-call session. `echo "Tool calls: 47"` then 48 then 49 is the same call every time, but exact matching sees 253 unique strings. Digits collapse to a placeholder and the pattern counts across the whole turn — which matters, because a counter incremented hundreds of times never fits in a sliding window.

The trap there is false positives: fetching fifty different credentials looks identical once the values become `#`. So a pattern only counts when its *results* are alike too. Many distinct results means real variety; one result, or results trivially derived from the call itself, means nothing is being learned.

**An agent that says it's looping.** When the assistant's text or reasoning admits to being stuck or going in circles, the guard steers immediately instead of waiting for the call counter. Reasoning counts too — a model with thinking on often notices the repetition there first.

Legitimate waiting stays exempt: `[poll]`, `[polling]`, `[wait]`, or `[waiting]` in the description or arguments bypasses the ordinary ladder and gets one notice at 80 repeats by default. The system prompt teaches `[poll]`.

The guard also catches repetitive reasoning, repeated assistant text, and announced-but-unissued tool calls. These signals are heuristic and do not prove that the agent's intent is looping.

**What it still doesn't catch:** an agent doing the same *kind* of work where every call genuinely differs — checking grounding for word after word, each returning different content. No fixed cycle, legitimately varied results. That's semantic similarity, a harder problem than sequence matching, and I left it out rather than ship something that pretends to solve it.

**Why this pairing matters.** Quantized local models drift into repetition more readily than large frontier ones, and when they do you're burning your own electricity instead of someone else's API budget. Catching a loop in seven unchanged calls instead of three hundred is the difference between a hiccup and an afternoon. If you're running a 24GB card locally, this is worth having.

Historical replay results and throughput figures below describe the specific runs cited in the source table; they are not a general accuracy or performance guarantee. Run `npm test` for the current suite. MIT.

## Version B — Reddit post (r/LocalLLaMA)

**Title:** A plugin that catches AI agents stuck in tool-call loops — including the ones where every call is technically unique

### Side note on the task that caused this

The agent was doing vocabulary grounding for a project of mine: checking whether code identifiers
match a dictionary of unique English senses, one sense per entry mapped to WordNet, so a function
name resolves to exactly one meaning. That's part of a longer-term effort to give agents a shared
vocabulary — the reason they duplicate existing code is often that they have no common language for
describing what a function does.

It matters here only because grounding work is repetitive by nature: check this word, then that word,
then the next. That's exactly the shape of task where agents get stuck.

### The problem

An agent of mine made 300 tool calls in a single turn. It never crashed, never hung, never ran out
of context. It just kept going.

The session log afterwards: the first 46 calls were legitimate — checking whether various words were
grounded, each with different parameters. Then at call 47 it switched to running
`echo "Tool calls: N"` and incremented N from 47 to 299. Two hundred fifty-three calls producing
nothing.

Its final message, unprompted: *"I'm stuck in a loop. The lead agent told me to stop and report, but
I've been repeating the same tool call over and over."*

It knew. It kept going anyway.

This is expensive in a specific way. The agent isn't broken — it's working, spending tokens, and
producing nothing. Both obvious fixes are bad: killing the session throws away completed work, and
ignoring the loop wastes hours. An overnight session of mine sat idle after a loop event and burned
time until I noticed.

### What I built

[dsh-sequence-guard](https://github.com/AndriiZvorygin/dsh-sequence-guard) is a DeepSeek Harness
plugin that watches the whole sequence of tool results, not just individual calls.

| Repeats in a row | Action |
|---|---|
| 4 | First correction |
| 5 | Firmer correction |
| 6 | Final warning with handoff summary |
| 7 | Turn cancelled; recovery handoff queued |
| After that | That exact call refused for the next 40 tool calls |

The session does not end, and the inbox is kept. Cancellation can still lose unsaved or in-flight work.

### The restart summary

When it restarts the turn, the plugin builds a hand-off from facts extracted from the agent's own
session log. The summarizer is prompted to explain what the turn established, where it stalled, and a
next step; when available, it also reports what the repeated call was *waiting for* and whether its
last result already answered that.

That third part matters more than it sounds. Most loops are an agent waiting for something to change
— a build, a server, a background job — and re-running the call to check. Telling it "your last
result already answers this" breaks the pattern in a way that "stop repeating" does not.

The handoff is based on facts extracted from the session log. A summarizer subagent is enabled by
default and inherits the parent's LLM route unless an explicit provider/model pair is configured;
only extracted facts, not the full conversation, are put in its prompt. Set `summarizer.enabled: false`
to avoid the extra model request. Failure or timeout falls back to the built-in facts and recovery
continues.

### Legitimate waiting is exempt

Some repetition is correct behavior. `[poll]` (also `[polling]`, `[wait]`, or `[waiting]`) in a
description or arguments bypasses the ordinary ladder and gets one notice at the configured limit
(80 by default). The plugin adds a system prompt section teaching `[poll]`.

### What it catches

**Identical repeats.** Same tool name plus same arguments and unchanged results. Four calls trigger
the first correction; the seventh triggers default recovery if the loop continues.

**Repeating sequences.** A cycle of two to five *different* calls that keeps recurring inside the
tracking window fires too — `read a, write a, read b, write b` over and over gets caught even though no
single call ever repeats identically. Tool names rotating in a fixed pattern across four or more full
cycles is detected separately. These steer once rather than restarting, deliberately: reading and
editing files in sequence is legitimate work, and a false restart would cost more than a missed nudge.

**Calls that differ only in their numbers.** This is the one that catches my 300-call session, and it
took two attempts to get right.

`echo "Tool calls: 47"` then 48 then 49 is the same call every time, but exact matching sees 253 unique
strings. Collapsing digits to a placeholder fixes that — except it also makes legitimate batch work
look identical. This session's own 51 credential fetches normalize to the same pattern once the values
become `#`, and flagging those would be useless.

So two things were needed. First, the pattern has to count across the **whole turn**, not a sliding
window: a counter incremented hundreds of times never has that many calls in view at once, so counting
inside a 30-call window misses exactly the loop it's meant to catch. Second, a pattern only counts when
its *results* are alike too. Many distinct results means real variety; one result, or results
trivially derived from the call itself, means nothing is being learned.

**An agent that says it's looping.** When the assistant's text or reasoning admits to being stuck,
going in circles, or repeating itself, the guard steers immediately rather than waiting for the call
counter to reach its threshold. Reasoning is watched as well as text — a model with thinking on often
notices the repetition there first, and models that emit no reasoning simply never match on it.

The guard also detects degenerate reasoning, repeated assistant text, and multiple announcements of a
tool call without actually emitting it. These all steer or follow the configured recovery path; they
are not proof that the agent's intent is semantically repetitive.

### What it still doesn't catch

**Semantic similarity.** An agent doing the same *kind* of work where every call genuinely differs —
checking grounding for word after word, each returning different content. No fixed cycle exists and the
results legitimately vary, so nothing fires.

That needs judging whether calls are similar in *intent* rather than matching a pattern, which is a
genuinely harder problem. I left it out deliberately rather than shipping something that pretends to
solve it.

There's also a wrinkle worth knowing: for tools where `description` is required (bash, for instance),
two calls can't be byte-identical with different descriptions, so varying the description evades
exact-repeat detection. That falls out of exact matching rather than being a bug.

### Why local models matter here

In the profile used for this test, the parent route was strata/qwen4-35b-a3b-ud-iq4-xs — Qwen4-35B-A3B
at UD-IQ4_XS quantization, served locally through [Strata](https://github.com/alesha-pro/Strata) on
an RTX 3090 downclocked to 250W for longevity. DSH's own telemetry puts decode at 180+ tok/s, and
that figure aggregates across every provider in the session, so it's a floor rather than a peak. The
plugin itself inherits the parent route by default; Strata is not a dependency.

A quantized local model is exactly where loop guards pay off. Small models drift into repetition more
readily than large frontier ones, and when they do you're burning your own electricity instead of
someone else's API budget. Catching the loop in seven unchanged calls instead of three hundred is the
difference between a hiccup and an afternoon.

### Verified behavior

Replaying real sessions through the guard:

| Session | Result |
|---|---|
| The 300-call loop | Current default ladder: three interventions, then one restart |
| 657 legitimate calls from a working session | No false positives |

Getting there took two fixes worth mentioning. My first implementation fired **124 restarts** on the
loop instead of one, because it re-triggered on every subsequent call rather than following an
escalation ladder. And my first false-positive test was invalid — I extracted tool results with the
wrong field name, so every result came back empty and the guard looked clean for the wrong reason.

An archived forced-loop test from an earlier build:

```
[sequence-guard] turn restarted with a summarizer summary (848 chars)
```

and the agent resumed. The old probe's stopping count predates the current default threshold and should
not be used to describe current escalation timing.

Overnight journal evidence: 22 exact-repeat detections, 3 turn restarts, zero sessions closed.

The current test suite covers the escalation ladder, pattern detectors, recovery ordering,
summarizer fallbacks, and artifacts-first behavior; run `npm test` for its current count. MIT licensed,
no dependencies beyond the harness.

## Sources for every claim above

| Claim | Evidence |
|---|---|
| 300 tool calls, counting loop from call 47 | `sessions/--home-htaf-pyac-pyac--/7c400778.../session.v4.jsonl.zstd` — 298 bash + 2 read |
| Agent's own "I'm stuck in a loop" | Same log, step 301 assistant message |
| 22 detections, 3 restarts overnight | `journalctl --user -u dsh-web.service` |
| 848-char summary on a real restart | `tmp-seqguard-test/headless-*.log` (5 runs: 452/628/700/761/848) |
| Agent diagnosed its own restart | `headless-085559.log` closing report |
| 300-call loop caught after the fix | Replay of the real session: 2 corrections then 1 restart |
| No false positives on real work | Replay of 657 calls from a working session |
| Current tests | `dsh-sequence-guard && npm test` (count changes as the suite evolves) |
| Dictionary: unique senses, WordNet mapping | `pyac/software-documentation/design-specification/pyac-vliw-dictionary.md:475` — "equal English surfaces do not merge distinct senses" |

## Notes before posting

- **Keep the honest boundary in the Reddit version.** r/LocalLLaMA is skeptical of tooling posts. The
  post now leads with capability, but it still states plainly what the guard does *not* catch — that's
  what makes the rest credible.
- **Keep the remaining limitation honest.** It no longer misses the 300-call session — that's fixed —
  but it still doesn't judge semantic similarity. Saying so plainly is what makes the rest credible.
- **The grounding background is framing, not a second product.** It's positioned as part of a
  long-term solution to agents duplicating work, not as the thing being launched. If someone asks
  what the dictionary is, that's a reply — don't let it dilute the loop-guard story.
- **Repo is public and installable** via Plugins → Add plugin from the repo URL.
- **The two implementation bugs are worth mentioning if asked.** The first version fired 124 restarts
  on one loop instead of one, and my first false-positive test passed for the wrong reason because I'd
  read results with the wrong field name. Both are in the Reddit post; volunteering them tends to land
  better than being caught out on them.
