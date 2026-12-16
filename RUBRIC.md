# Launch Post Rubric

Use this rubric when revising the launch posts for `dsh-sequence-guard`. Score each criterion as
**pass**, **revise**, or **fact-check**. It covers both the X post and the Reddit version; where they
diverge, the platform note says which applies.

## Audience and language

- Write for engineers who run their own inference. Assume they know what quantization, context
  windows, and token throughput mean; do not explain them.
- Prefer short sentences and concrete nouns. Explain a DSH-specific term (steer, turn restart, inbox)
  the first time it appears — a reader from another harness will not know it.
- Keep numbers precise rather than rounded. A technical reader treats "about 200" as noise; give the
  measured figure and say how it was measured.
- Do not use civic or inspirational register. No "hope", "community", or "shared future" framing —
  those read as marketing to this audience.
- Keep the vocabulary-grounding material a side note. It is context for why the task loops, not the
  product being announced.

## Narrative structure

- Lead with the model and hardware in both versions: the local Qwen4-35B-A3B UD-IQ4_XS setup at 180+
  tok/s on a downclocked RTX 3090 is what this audience is currently discussing, and it is the hook.
- Move from the concrete failure to the tool, not the reverse. The 300-call session is the evidence;
  the plugin is the response to it.
- State what the guard catches before what it does not. A capability-first structure with an honest
  boundary at the end reads as credible; a limitation-first structure reads as a disclaimer.
- Let each detection shape answer one question: what does it catch, and why is that hard?
- End with verified evidence and the install path, not a call to action.

## Technical accuracy

- Every empirical number must trace to a measurement or a log. Distinguish those historical
  measurements from implementation defaults (such as `repeatThreshold: 3` and `maxPolls: 80`). The
  sources table at the bottom of `POST.md` is the record; if a claim is not in it, add a source or cut it.
- Distinguish measured from reported. The 180+ tok/s figure comes from DSH's own session telemetry
  (`decodeTokens / decodeMs`) and aggregates across all providers in the session, so it is a floor.
  A direct benchmark of the same server measured 162–168 tok/s on 800-token generations. Do not present
  either as "the" throughput without saying which it is.
- State the 250W power limit as the author's configuration, not a verified measurement — NVML is not
  readable from this environment.
- Do not claim the guard catches semantic loops. It catches exact repeats, repeating sequences,
  number-varying patterns, self-reported loops, degenerate reasoning, repeated assistant text, and
  announced-but-unissued calls. An agent doing genuinely varied work of the same kind is still out of scope.
- When describing detection, be precise about mechanism: digits collapse to a placeholder and the
  pattern counts across the whole turn; a pattern only fires when its results are alike too. Do not
  summarize this as "fuzzy matching" or "similarity detection".
- Keep the default exact-repeat ladder exact: first correction at call `repeatThreshold + 1`, firm
  correction at `+2`, final warning at `+3`, and default cancellation/recovery at `+4` (7 calls with
  the default threshold of 3). An unchanged result is required for the trailing run. `[poll]` allows
  `maxPolls` repeats before one notice.
- Report the test count from a current `npm test` run, not from memory; the suite changes over time.

## Honesty about limitations and bugs

- Keep the remaining limitation stated plainly: semantic similarity is out of scope, and varying a
  required `description` evades exact-repeat detection.
- Volunteer implementation failures rather than hiding them. Two are worth keeping: the first pattern
  implementation fired 124 restarts on one loop instead of one, and the first false-positive test passed
  for the wrong reason because results were read with the wrong field name.
- Do not claim visual or in-panel verification that has not happened. The icon was verified by
  rasterization only, not by viewing it in the Plugins panel.
- Do not assert performance figures as measured unless they were measured here.

## Tone and persuasion

- Keep the voice direct, technical, and unhedged. Confidence comes from specificity, not adjectives.
- Use active verbs and name what acts: the guard steers, cancels, restarts, refuses.
- Avoid slogans without a mechanism. "Catches loops" is a slogan; "counts calls whose arguments differ
  only in digits, across the whole turn" is a mechanism.
- Avoid long lists. When a list is necessary, keep it to the detection shapes or the escalation ladder.
- Do not oversell. If a feature has a caveat, state the caveat in the same sentence as the feature.

## Platform and production

- **X:** single long-form post, no thread. TLDR line must fit 280 characters — verify with a character
  count, not by eye. Body currently around 720 words.
- **Reddit (r/LocalLLaMA):** longer format acceptable, currently around 1435 words. Use headings and
  tables; this audience reads them. Title should carry the news, not a teaser about limitations.
- Keep `POST.md` uncommitted unless asked — it is marketing copy, and `package.json`'s `files` array
  does not include it, so it never ships in an install.
- Re-run `npm test` before publishing any number that depends on it.
