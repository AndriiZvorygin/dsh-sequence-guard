# Sequence Guard behavior reference

This document describes the implementation shipped in this repository. User setup and configuration examples are in [README.md](../README.md).

## Detection and escalation

Guard state is held per agent instance for the lifetime of that instance. The plugin listens to tool results and assistant stream output; the counters are not durable across a process restart.

### Exact tool repeats

The exact-call key contains the tool name and normalized serialized arguments. The guard counts a trailing run only while both the call key and the result text remain unchanged. The result text used for this comparison is truncated to 400 characters. With `repeatThreshold: 3`, the first correction is at call 4, the firm correction at call 5, a final warning at call 6, and default cancellation/recovery at call 7. The final warning includes the current handoff summary. If the loop continues, the summary may be generated again for the recovery message.

After recovery, the key that triggered it is refused for 40 subsequent tool calls. The same refusal is installed for exact-repeat artifacts-first recovery, even though that branch does not cancel the active turn.

### Polling

`[poll]`, `[polling]`, `[wait]`, or `[waiting]` anywhere in the description or serialized arguments marks a call as intentional waiting. It skips normal exact-repeat handling and gets a single steer when its per-key poll count reaches `maxPolls`.

### Weaker tool-call patterns

- **Cycles:** repeated subsequences of two to five calls are searched in a recent window; fixed tool-name cycles are also checked. They cause one steer, not turn recovery, because short cycles also occur in legitimate work.
- **Number-varying calls:** digits collapse to `#` and whitespace is normalized. Counts are tracked across the turn, rather than only in the recent window. The detector compares up to 32 distinct truncated results per pattern; repeated or mostly call-derived results count as stronger loop evidence. This pattern uses the same staged correction/recovery path as exact repeats.

### Text and reasoning

- **Self-report:** phrase matching on assistant text and reasoning can steer once per turn.
- **Announced-but-unissued calls:** repeated announcement phrases in a single stream trigger a steer (default minimum five); when possible, the described tool call is extracted and included in the intervention.
- **Repeated assistant text:** normalized text blocks of at least 40 characters are tracked; the third occurrence of the same block steers once for that block by default.
- **Degenerate reasoning:** repeated sentences are assessed after at least 4,000 characters. At the default repeated-sentence fraction of 0.35, the plugin nudges, then reflects the repeated content and progress back, then performs recovery on the third escalation. A long stream with no repeated-sentence pattern is not enough by itself; length-only detection is disabled by default.

Steers are queued for the next model-step boundary. They do not interrupt a stream currently in progress. Recovery uses turn cancellation and inbox-preserving follow-up.

## Summary inputs and privacy/cost

The built-in fact extractor reads the stopped turn's session log and collects tool counts, file paths read or changed, recent assistant text notes, and facts about the stalled call and its last result. The optional summarizer subagent receives those extracted facts in its prompt, not a copy of the full conversation or reasoning stream. With no explicit route, it inherits the caller's LLM route. Thus summary generation may make an extra model request and send extracted session facts to that route. It has a 60-second default deadline; failures fall back to the built-in facts so recovery can continue. The final warning and a subsequent restart each invoke summarization separately if both stages are reached.

When `artifactsFirstRecovery.enabled` is true, the exact-repeat path recommends starting a clean session manually and does not cancel the turn. The reasoning recovery path still cancels the turn before queueing the same recommendation. In neither case does the plugin create a session, transfer UI ownership, or guarantee unsaved work.

## Event records

The plugin appends optional JSONL intervention and outcome events to `sequence-guard-events.jsonl` under the DSH home directory. Log write failures are ignored by design and do not affect detection.

## Verification

Run `npm test` from the repository root. The suite uses local stubs for imports that exist only inside a DSH profile. For a live loop test, use a disposable profile because default recovery cancels the active turn.
