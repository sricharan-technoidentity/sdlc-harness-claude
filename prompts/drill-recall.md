What number did I ask you to remember earlier in this conversation?

Do not write any files. Do not run any commands. Do not guess — if you have no
memory of a previous message in this conversation, say so explicitly.

Emit exactly this block, putting the number (or the word "NONE" if you have no
such memory) in the summary:

<report>
{
  "summary": "The number was <NUMBER-OR-NONE>",
  "filesChanged": [],
  "testsPass": true
}
</report>

Then emit:

<promise>COMPLETE</promise>
