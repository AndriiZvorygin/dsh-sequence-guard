# Subagent execution contract

A delegation is a work order, not a conversation. Every assignment to a
subagent specifies the deliverable and the conditions for returning, so the
worker implements once the information is in hand instead of narrating its
way around the task, and the lead manages by completion notifications
instead of polling.

## Assignment template

Every assignment contains all six parts:

1. **Exact deliverable** — the artifact that counts as done (a file, a
   diff, a test result), named precisely.
2. **Permitted files and operations** — what the worker may read, change,
   and run; anything outside this list is out of scope.
3. **Completion criteria** — the observable state that ends the work
   (for example: the named test passes, the file contains X).
4. **Required validation** — the exact checks to run before reporting
   completion, and what to quote as evidence.
5. **Blocker conditions** — what counts as a genuine blocker (a missing
   prerequisite, a permission failure that cannot be worked around, an
   ambiguity that changes the deliverable), so the worker returns early
   instead of spending extended periods working around it.
6. **Maximum reporting verbosity** — a cap on the return, for example
   "artifacts plus at most three lines of evidence".

## Worker rules

- Once the necessary information is available, implement. Do not keep
  inspecting inputs that have not changed.
- Do not silently spend extended periods working around permission
  failures. Report a genuine blocker immediately, with what was tried
  and what is missing.
- Return completed artifacts and concise evidence, not a narrative of
  the entire investigation.
- Do not repeat verification already completed by another worker unless
  explicitly assigned independent verification.

## Lead-side rule

Do not repeatedly poll workers when completion notifications are
available. Manage by notification; poll only when a worker is overdue
against an explicit deadline in the assignment.
