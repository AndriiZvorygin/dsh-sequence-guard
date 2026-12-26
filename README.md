![dsh-sequence-guard](icon.png)

# dsh-sequence-guard

Sequence Guard is a DeepSeek Harness plugin that detects several kinds of stalled agent behavior: repeated tool calls, cycling call patterns, number-varying commands with unchanging results, repetitive reasoning or assistant text, and calls announced but never emitted. It steers the agent first. By default, a persistent loop cancels the current turn and queues a handoff for a fresh turn in the same session; it does not close the session.

![Sequence guard](icon.svg)

## What it detects

| Pattern | Default response |
|---|---|
| Same tool and arguments, with the same result | Three corrections, then default turn recovery if it continues |
| A short recurring sequence of calls or fixed tool-name cycle | One steer; these weaker signals do not restart on their own |
| Calls differing only in digits | Escalating corrections when results are also alike; can restart if the pattern persists |
| Assistant says it is stuck or going in circles | One steer per turn |
| Reasoning repeatedly restates the same sentences | Nudge, reflect the repeated reasoning back, then turn recovery |
| Repeated announcements of a tool call without emitting it | One steer; the described call is included when it can be recovered |
| Same longer assistant message repeated while tool calls vary | One steer for that repeated message |
| Declared polling | Exempt from normal loop handling; one notice after the configured poll limit |

These are heuristics, not semantic intent detection. For example, the guard may not catch an agent doing the same kind of work with genuinely varying arguments and results.

## Exact-repeat escalation

With the default `repeatThreshold: 3`, the first correction is sent on the fourth identical call **when its result has not changed**. The next identical calls receive a firmer correction and a final warning; the turn is cancelled on the seventh unchanged repeat if the agent continues.

| Call number | Default action |
|---:|---|
| 4 | First correction |
| 5 | Firmer correction |
| 6 | Final warning with a handoff summary |
| 7 | Cancel the turn, wait for it to settle, then queue a recovery message |

The restarted turn receives the still-pending inbox and the recovery message. The exact call that triggered recovery is refused for the next 40 tool calls. A changed result breaks the unchanged-result run and resets that call's escalation state.

### Intentional polling

The guard recognizes `[poll]`, `[polling]`, `[wait]`, or `[waiting]` in the tool description or arguments. Such calls bypass the ordinary repeat ladder. At `maxPolls` (80 by default), the guard sends one notice for that exact poll call. The system prompt also explains how to mark a legitimate poll.

## Benchmark

A small A/B comparison ran three task shapes twice per condition on a local GPU (Qwen4-35B-A3B, 300 s cap per run, fresh workspace each run). The only difference between conditions is the guard.

| Task shape | Guard off | Guard on |
|---|---|---|
| Poll a file that never changes | 85 and 349 identical calls; both hit the cap without finishing | Steered at call 4; the agent switched to `[poll]`-declared calls and finished all 30 polls in 18 s |
| Sanctioned repetition (9 identical calls) | Ran the full loop (6–9 calls) | Steered at call 4; the agent stopped at 4–5 calls |
| Baseline multi-step task | Did the work but hit the cap both runs | Completed both runs in ~2 minutes |

The poll row is the point: unguarded, the agent loops forever on an unchanged file; one correction pushes it to declare its polling, which the exemption then allows, and the task completes. Exact-repeat did not misfire on the baseline task, and the nudges did not block legitimate work.

Two runs per shape on a shared GPU are indicative, not statistical, and the guard is not a guarantee — in one guarded poll run the agent stalled in reasoning and still hit the cap. The guard also intervenes on repetition whether or not it was sanctioned, which is intended for a loop detector.

## Install

In the DeepSeek Harness Web GUI, open **Plugins** → **Add plugin** and point it at this repository.

Alternatively, add the bundle as a profile dependency:

```json
{
  "dependencies": {
    "dsh-sequence-guard": "github:AndriiZvorygin/dsh-sequence-guard"
  },
  "dsh": {
    "profile": {
      "bundles": ["dsh-sequence-guard"]
    }
  }
}
```

The bundle name is the package name (`dsh-sequence-guard`). To stop interventions, disable **Sequence guard** in the profile's Plugins panel. It applies across sessions in that profile.

## Configuration

All fields are optional. This shows the current defaults:

```yaml
- id: sequence-guard
  name: 'dsh-sequence-guard'
  config:
    windowSize: 30
    repeatThreshold: 3
    maxPolls: 80
    pattern:
      enabled: true
      minRepeat: 12
    selfReport:
      enabled: true
    narration:
      enabled: true
      minCount: 5
    textRepetition:
      enabled: true
      minCount: 3
    reasoning:
      enabled: true
      minChars: 4000
      repeatFraction: 0.35
      silentEnabled: false
      silentChars: 60000
      maxEscalations: 3
    summarizer:
      enabled: true
      timeoutMs: 60000
    artifactsFirstRecovery:
      enabled: false
```

For a profile override, the patch row's `id` is the plugin's registered name, `sequence-guard`, not the package name:

```yaml
- id: sequence-guard
  name: 'dsh-sequence-guard'
  config:
    artifactsFirstRecovery:
      enabled: true
```

A mismatched `id` means the override does not bind. Check the startup line for the effective summarizer route and the plugin logs for interventions.

## Recovery and summaries

By default, recovery cancels the stuck turn, keeps the inbox, waits for the turn to settle, then queues a handoff for the next turn. The summary is based on facts Sequence Guard extracts from the session log: tool counts, files read or changed, recent assistant notes, the stalled call, and its last result. The summarizer does not receive a copy of the entire conversation.

A summarizer subagent is **enabled by default**. Unless both `provider` and `model` are set, it inherits the parent session's LLM route. This makes an additional model request; if it is disabled, unavailable, fails, or reaches `timeoutMs` (60 seconds by default), the plugin falls back to the built-in fact summary and continues recovery. Set both route fields to use a different configured provider/model:

```yaml
summarizer:
  enabled: true
  provider: strata
  model: qwen4-35b-a3b-ud-iq4-xs
  timeoutMs: 60000
```

The `strata` route is only an example; it is not bundled with this plugin. To avoid the model request entirely, set `summarizer.enabled: false`.

### Artifacts-first recovery (experimental)

With `artifactsFirstRecovery.enabled: true`, the final recovery message recommends opening a new clean session manually in the same workspace and inspecting saved code, diffs, experiment records, and tests without importing the old transcript. Sequence Guard does **not** create or transfer to that session.

On the exact-repeat path this recommendation replaces cancellation: the current turn stays active, and the triggering call is still refused. On the reasoning-loop recovery path, the turn is cancelled and the recommendation is queued after it settles. In either case, save and verify durable work before leaving the old session; unsaved or in-flight work is not preserved by this plugin.

## Operational notes and limits

- A steer is delivered at the next model-step boundary; it cannot interrupt a response stream already in progress. Turn cancellation is the only mid-turn interruption.
- Exact matching includes the complete tool arguments, including `description` when present. Varying an argument can avoid the exact-repeat detector.
- Number normalization and short-cycle checks catch some non-identical loops, but there is no semantic-similarity detector.
- Reasoning length alone is not evidence of a loop. Length-only detection is disabled by default (`silentEnabled: false`); repetitive reasoning sentences are the default signal.
- The built-in handoff is limited to facts available in the session log. It cannot infer the original task or the agent's private reasoning if those facts were not recorded.
- The plugin appends machine-readable intervention/outcome events to `sequence-guard-events.jsonl` in the DSH home directory. A failure to write this optional log does not disable detection.
- Context hygiene is advisory only: the guard steers once when a window accumulates many identical short acknowledgements, but it never edits conversation history or the inference stream. Actual pruning stays with the mounted `dsh-compaction-tool-result-pruner` and `dsh-compaction-basic` packages, which trim oversized results and preserve complete tool-call/result pairs.
- If another loop-detection plugin is active, both plugins can observe and intervene on the same behavior.

For detector details, state lifecycle, and summary inputs, see [the technical reference](docs/TECHNICAL.md).

For delegating work to subagents, see [the subagent execution contract](docs/SUBAGENT-CONTRACT.md): an assignment template and worker-side rules that keep delegation execution-oriented.

## Development

The test runner exercises the plugin source with stubs for imports only available inside DSH:

```bash
npm test
```

The suite covers detection and escalation, restart/inbox ordering, polling, summarizer routing and fallbacks, and artifacts-first recovery. It prints the current assertion count; the count changes as tests are added.

For an end-to-end loop test, use a disposable profile: the default recovery path cancels the active turn.

## Requirements

The package declares DeepSeek Harness compatibility as `>=0.2.0 <0.3.0` in `package.json`. Verify compatibility before using it with a different DSH version line.

## License

MIT — see [LICENSE](LICENSE).
