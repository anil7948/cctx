# cctx

## The rule every change must follow

cctx exists to **cut the input tokens Claude Code sends**. Claude should ask cctx
for what it needs (a function, a file's details, some logic, any question about
the code) and get exactly that, instead of reading whole files into its context.

Before changing anything, check:

1. **Does it lower total input tokens for a real task?** Measure whole sessions,
   not one tool call. A small answer that makes Claude read the file anyway is a loss.
2. **Is the answer enough to act on?** Return complete, exact code with file and
   line numbers. Never lose something Claude needs; never present a summary as code.
3. **Will Claude really use it?** A tool Claude ignores saves nothing. Test that too.
4. **Does it keep long sessions smaller,** so compaction comes later or not at all?

Output tokens are secondary: cctx has little control over them.

## How it is enforced and measured

- `src/claude/rule.ts` is the rule Claude sees at session start and after compaction.
- `src/hook/pre-tool.ts` sends the first diff, search and long read of a session to cctx, then lets each through.
- `cctx coverage` shows code that came through cctx and around it. Look at what goes around it to find the next gap.
- Benchmark whole sessions with and without cctx, on questions, a review and an edit, and check answers as well as tokens.

## Constraints

- Free and local only. No paid APIs or hosted services; the user's code stays on their machine.
- No code or logic from GitNexus.
- Validate an idea with a measurement before building it, and publish only measured numbers.
- Hooks never grant permissions, and pass the original through on any doubt.
