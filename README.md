# pi-extension-delegate

A pi package that gives the model a `delegate` tool: hand one self-contained task to a **child session
running inside the parent's own process** — no fork, no child OS process — and receive only its final answer.

The child works in a fresh context, so its tool calls, file reads and intermediate steps never enter the
parent's transcript. That is the point. Work done in the parent stays in the parent's window and is re-sent
on every following turn, so a long task inflates the window and the original goal loses its share of it.
Delegation keeps the parent small — the answer comes back, the transcript does not — and gives the child one
focused instruction instead of the parent's unfinished business.

Designed for synchronous, context-isolated delegation, particularly with local LLMs and single-slot
inference servers. No parallel agent execution by design: the tool blocks until the child finishes and
there is one child at a time, so a server that handles one request at a time never sees two at once.

## Install

```bash
pi install npm:pi-extension-delegate
```

Or install from the repository directly:

```bash
pi install git:github.com/boucaron/pi-extension-delegate@v0.1.12
```

Or try it for one invocation without installing:

```bash
pi -e ./pi-extension-delegate
```

Pi supplies `@earendil-works/pi-coding-agent`, `@earendil-works/pi-tui` and `typebox` to extensions, so the
package declares them as `peerDependencies` and carries no runtime dependencies.

It runs on a stock pi 1.10.0 or newer, with no fork and no patched build: the package imports only what
`@earendil-works/pi-coding-agent` exports publicly (`pi.appendUsage()` arrived in 1.10.0), and carries its own
short token formatter and usage reader rather than reaching for helpers the footer keeps private.

## What it does

- **In-process child session**: `SessionManager.inMemory(cwd)` + `createAgentSession()` builds a headless
  session with a fresh message history, in the same Node process as the parent.
- **Engineered context per child**: the child starts from its system prompt plus the pushed instruction,
  so it does not inherit the parent's accumulated transcript. Only its final answer comes back.
- **The caller states the return contract**: `task` is the work and `expectation` (optional) is the shape,
  length, or fields the caller wants back. The child never sees the parent transcript, so both travel in
  the instruction the tool composes.
- **Depth passed at the call**: a module `WeakMap` keyed by session manager records each session's depth
  before `createAgentSession()`. The child reads its own depth in its tool call, so a chain is bounded
  without any model-facing parameter. `MAX_DEPTH = 3`: the fourth generation refuses with an `isError`
  result instead of spawning.
- **Interaction with the child**: `/child <message>` steers a child that is still running, or continues
  the finished one; `/child-cancel` stops it; `/child-detail` develops the newest line in full; `/child-log`
  writes its transcript to a file.
- **Live activity in the TUI, not in the transcript**: while the child runs, a widget above the editor
  shows what it is doing, in order — `~ thinking …`, `. bash find src …` while a tool runs, then its
  output tail, `v … (1.5s)` on success or `x …` on failure, and `> reply …` for the text it is writing.
  The panel shows at most 10 lines, newest at the bottom, with `... N earlier` on top once older lines
  scroll off, and never enters the parent session. Activity beyond 200 entries is dropped, so a long child
  cannot grow memory without limit. With `hasUI: false` (print mode) the widget is skipped.
- **Developing one line**: the panel keeps one line per entry, which is too little to tell a slow step from
  a stuck one. `/child-detail` develops the newest entry over up to 14 lines — the tail is what matters, so
  earlier lines are dropped and counted instead of scrolled past — and draws it as a component rather than a
  string array, which is what lets it outgrow the 10 lines the TUI keeps for a widget. Press it again for the
  compact panel back. It reaches the view while the child runs; once the run ends the panel is cleared and
  there is nothing left to develop.
- **Nested activity, relayed up**: a grandchild has no screen of its own either, so each level reports what
  it sees to the level above through a registry keyed by session manager, and the parent draws it one level
  deeper: `  ↳ ~ thinking …`, `  ↳ v read src/a.ts`, `  ↳ > reply …`. The middle session stays out of the
  parent's context and out of the transcript; only the top level's widget shows it, cleared with the run.
- **Footer label**: a status line under the footer stats reads `delegate: <task> (L1)` while the child
  runs, so the depth is visible before the depth guard ever fires. `L2` and `L3` mark a nested
  delegation. It is cleared when the run finishes; a failed run keeps it, next to the error. The parent
  draws every level, including nested ones: the child is headless, so its own extension has no UI to draw
  with, and the parent sees the child's `delegate` call in the event stream it subscribes to.
- **Delegation tally**: a second footer status reads `delegations 2 · ↑2.4k ↓680` and stays after the
  run, because the footer clears statuses only on an extension reload or a session switch. It counts every
  delegation at every depth, each child recording the parent's tally for its own session, so a grandchild's
  tokens land in the same total, and it moves while the child runs, once per assistant message. The arrows and abbreviations read like the footer's own (`↑` prompt tokens, `↓` completion tokens), so the
  tally sits beside the stats line above it without importing anything the footer keeps private: the package
  carries its own eight-line abbreviation and its own reader for the usage a message or entry names, so it
  runs on a stock pi. Plus the cached prompt tokens once a
  provider reports them (`· 12k cache`); no cost. A caching provider serves most of the child's prompt from
  cache and keeps it out of `↑`, so without the cache figure a delegation reads far smaller than it is.
  Display state for one session, never in the transcript, lost on restart.
  It counts what pi's own footer counts: streamed assistant messages, tool-result messages that carry usage,
  compactions and branch summaries inside the child, and usage an extension in the child recorded with
  `appendUsage()`. What it does not count is the parent's own tokens. A child kept alive after its run is
  still counted: the subscription outlives the delegation, so a child continued with `/child` adds only what
  that turn spends, and the subscription ends when the parent session ends or a later delegation replaces it.
  A level is only counted if
  that child could delegate at all: the child discovers extensions from the agent dir and the project, not
  from the `-e` paths the CLI was started with, so `pi install` is what gives a child the delegate tool.
- **Cooperative cancel**: the tool's `signal` is wired to `child.abort()`. Nothing is killed — the child
  shares the parent's event loop, so cancel asks it to stop.

## Use

```text
Use delegate to list the files in this directory, expecting two sentences with no preamble.
```

The second half becomes `expectation`, which the tool appends to the child's instruction under
"Return format the caller expects:". Omit it and the child receives the bare task.

Reaching the child afterwards:

```text
/child use rg instead of find
/child-detail
/child-cancel
/child-log
```

The child session is kept for the life of the parent session, so these reach the child that ran last.
`/child` while the child runs calls `steer()` — the message joins the run in flight instead of starting a
new turn; once the run is over it calls `prompt()` and the child keeps its own context. Extension
commands run immediately even while the parent streams, so steering is usable mid-run.

`/child-log` writes the child's transcript, one line per message, to a file in the temp directory. While a
view is live it appends the newest entry's whole text under "## Newest", which is the part that does not
fit a line.

## Recursion

Installing the package is what makes the depth limit reachable: extension discovery reads
`cwd/.pi/extensions` and the agent directory, so an installed package **is** loaded by the child and the
child has the `delegate` tool. Each generation passes the task down until depth 3 answers
`Depth limit reached (3)`.

Loading it with `-e` does not propagate to the child — the `-e` argument is not a discovery directory —
so in that mode the guard is never reached by prompting.

## Notes and limits

- **Built for a local model with a single connection slot.** Delegation is sequential: the tool blocks
  until the child finishes and there is one child at a time, so a server with a single slot never sees
  two concurrent requests. The child also reuses the parent's provider registrations and credentials, so
  it talks to the same local endpoint rather than opening another one.
- **Compaction is on at every level; built-in extensions are not.** Compaction is core session behaviour
  (gated only by the `compaction.enabled` setting), so it applies to the child too. Built-in extensions
  come from `extensionFactories`, which only the CLI supplies, so a child sees the extensions it discovers
  — installed packages and project extensions — and not the parent's built-ins. The child's tool set
  therefore follows what the running pi discovers, not the parent's loadout.
- **The child gets its own model runtime, with the parent's provider registrations copied in.** A child
  session builds a fresh runtime that only knows the builtin providers, so a model on an
  extension-registered provider (a custom provider, or `llama.cpp`) would fail with "No API key found".
  The tool copies the parent's registered providers into the child's runtime; credentials still come from
  the agent dir's `auth.json`.
- **One child at a time.** The tool blocks until the child finishes; there is no parallel mode.
- **Same cwd as the parent.** A child in another project would load that project's context files and
  extensions with the parent's privileges, which is why it keeps one directory.
- **The returned text is not capped.** A long answer re-inflates the parent window; pruning it is the
  model's job via the `context` tool. `expectation` steers what comes back, not how much of it.
- **Parent token totals are not affected.** What the child spends reaches the parent's own session usage and
  the footer tally, but not the parent's transcript, so its context window is untouched.
- **The child session stays alive.** The manager is in-memory, so nothing is written to disk, but the run
  can still be inspected or stopped afterwards.

## Tests

The test suite lives in pi's repository, because it drives the extension through pi's own harness:
`packages/coding-agent/test/delegate-extension.test.ts`, on the branch `me/context-call-return-tool` in
[boucaron/pi](https://github.com/boucaron/pi). Run it from a checkout of that branch:

```bash
cd packages/coding-agent && node "$(git rev-parse --show-toplevel)/node_modules/vitest/dist/cli.js" \
  --run test/delegate-extension.test.ts
```

It covers the tool call, the depth guard, the child's loader reload, the widget, the developed view, and the four commands.

The branch matters: the `context` tool this extension's history refers to is a builtin added on that
branch, and the loader fix landed there too. On `main` the test file does not exist.

## Comparison with pi's `subagent` example

pi's `subagent` example spawns a separate `pi` process and parses its JSONL output: real OS isolation,
hard kill on cancel, and no depth guard. This package drops the fork and the isolation in exchange for
visibility inside the parent, tighter control over the child's session, and a recursion bound.