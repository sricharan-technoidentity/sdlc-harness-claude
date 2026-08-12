You are working in an isolated sandbox on branch `{{SOURCE_BRANCH}}`.
Your work is committed to that branch and reviewed by a human before it merges.

## Task

Issue #{{ISSUE_NUMBER}}: {{ISSUE_TITLE}}

{{ISSUE_BODY}}

## Previous attempt

{{PREVIOUS_FAILURE}}

(If the section above is empty, this is the first attempt. If it contains test
output, your previous attempt did not pass — read it carefully and fix the
actual cause rather than adjusting the test to match the bug.)

## How to work

1. Read the relevant code before changing it.
2. Make the smallest change that fixes the issue.
3. Run the test suite yourself: `npm test`.
4. Commit your work with a clear message. Commit even if you are not finished —
   commits are the durable record of this run, and an uncommitted change is
   lost if this sandbox dies.

Do not change test expectations to make a failing test pass unless the test is
demonstrably asserting the wrong thing — and say so explicitly in your caveats
if you do.

## Required output

When you are done, emit exactly one block in this format, as the last thing you
output:

<report>
{
  "summary": "one or two sentences on what you changed and why",
  "filesChanged": ["relative/path.js"],
  "testsPass": true,
  "caveats": ["anything you could not do, or chose not to do"]
}
</report>

Rules for that block — it is stored in a permanent audit log outside this
network, so treat it as published:

- `summary` is **prose**, under 600 characters. Describe what you changed and
  why. Do not reproduce code: no fenced blocks, no pasted functions. Naming an
  identifier is fine; quoting an implementation is not.
- `filesChanged` is PATHS only — never file contents.
- `caveats` follows the same prose rule as `summary`.

Keep the whole block small. Your full reasoning already lives in the run log;
this block is the summary a human reads months later.

Then emit the completion signal on its own line:

<promise>COMPLETE</promise>
