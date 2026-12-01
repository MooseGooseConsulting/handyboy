# Invoking Handyboy from outside

How another agent (Claude Code, Codex, any MCP client) hands Handyboy a task, and what the
projects that already do this chose. Written 2026-11-30, alongside `host/src/mcp.ts`.

## What was asked

The user, 2026-11-30, on what N-02 meant:

> "what HandyBoy's requirements list really meant was, you know, we should get it working first,
> then we can accept model commands from outsides … there should be no new LLM … the whole reason
> we can go these places is because my live browser is being driven."

> "I don't want to involve it. I do want to involve its agents … previously that wasn't required.
> Like we just hadn't done it yet. But like yes, we should find a way to invoke it from outside."

Read back as three conditions:

- The caller brings no model into the run. The Leader and Follower do the work, on the models
  chosen in the side panel (R-11, C-07).
- The run happens in the user's live, signed-in Chrome, on the tab the user has open (R-01).
  That is the reason to go through Handyboy at all.
- The caller hands over a task and gets the outcome back. What the caller may do below the level
  of a whole task is not decided; see open question 4.

## Where the path runs

```mermaid
flowchart LR
  subgraph outside["Outside caller: any MCP client"]
    C["Claude Code / Codex<br/>its own model, its own context"]
  end
  subgraph machine["User's machine, user's uid"]
    M["hb-mcp<br/>stdio MCP server<br/>no model, no key"]
    S[("host socket<br/>0600, dev only")]
    H["native host<br/>holds the OpenRouter key"]
  end
  subgraph chrome["User's real Chrome"]
    E["extension worker<br/>Leader + Follower"]
    T["user's open tab<br/>signed-in sessions"]
  end
  OR(["OpenRouter<br/>free Nemotron pair"])

  C -- "tools/call handyboy_run {prompt, url, options}" --> M
  M -- "notifications/progress: plan, tool calls, saved files" --> C
  M -- "result: status, report, file paths, never rows" --> C
  C -. "notifications/cancelled" .-> M
  M -- "op run / cancel / status (NDJSON)" --> S
  S --> H
  H -- "run.start / run.abort (native messaging, 1 MB cap)" --> E
  E -- "runlog.append, artifact.save" --> H
  H -- "event per run-log line, then end" --> S
  E -- "llm.request: model chosen in side panel" --> H
  H -- "key attached here only" --> OR
  E -- "DOM / userscripts" --> T

  C -. "FORBIDDEN: no model of the caller's inside the run" .-x E
  C -. "FORBIDDEN: no CDP attach to the user's profile" .-x T
  T -. "FORBIDDEN: no page can reach the socket" .-x S

  classDef out fill:#fde2c8,stroke:#b45309,color:#000
  classDef mine fill:#d9f0d3,stroke:#2f6b2f,color:#000
  classDef key fill:#f7d6e0,stroke:#9d174d,color:#000
  classDef browser fill:#dbe4ff,stroke:#3b5bdb,color:#000
  classDef ext fill:#eeeeee,stroke:#555,color:#000
  class C out
  class M,S mine
  class H key
  class E,T browser
  class OR ext
```

The new piece is `hb-mcp` (green). Everything from the socket rightwards already existed for
`hb-run`. The forbidden edges are the three things an outside caller could otherwise be tempted
into: putting its own model in the loop, attaching to Chrome over CDP, or reaching the control
socket from a page.

## Prior art

Each was cloned and read; file references are at the commit named.

| Project | How the outside agent reaches the browser | What the caller gets | Guard on the control channel | Taken here |
| --- | --- | --- | --- | --- |
| [agent-sh/agent-chrome-bridge](https://github.com/agent-sh/agent-chrome-bridge) `307c1f1` | stdio MCP server (`bin/mcp-server.js`, hand-written JSON-RPC over `readline`, line 286) → unix-socket broker (`bin/broker.js:444-448`, `chmod 0600`) → native host → extension (`runtime.connectNative`, `extension/runtime-worker.js:31`) | Low-level tools: snapshot, click, type, navigate. The caller's model drives every step | Socket file mode 0600 in a 0700 state dir (`lib/socket-path.js`) | The shape: stdio MCP in front of a 0600 unix socket in front of the native host. Hand-written JSON-RPC, no SDK |
| [nexibeo/jev-browser-control](https://github.com/nexibeo/jev-browser-control) `1c752b8` | stdio MCP server (`mcp/server.mjs`) → loopback WebSocket hub that the extension dials (`ws://127.0.0.1:<port>/extension`) | Both: low-level tools, and `jev_task`, which hands a whole goal to the extension's own agent and streams its steps as `notifications/progress` (`mcp/server.mjs:51-104`) | The hub accepts the extension only from its `chrome-extension://` Origin, refuses any peer that sends an Origin at all ("peers are local Node processes, never pages"), and checks a per-install token from a file (`mcp/lib/hub.mjs:26, 93-105`) | `handyboy_run` is the `jev_task` pattern: task in, steps as progress, outcome out |
| [koltyakov/browser-bridge](https://github.com/koltyakov/browser-bridge) `c8424bd` | Go daemon between CLI/MCP and the extension | Low-level tools | Windows: named pipe with an owner-and-SYSTEM-only DACL, `D:P(A;;GA;;;SY)(A;;GA;;;OW)` (`internal/bridge/transport_windows.go:26`) | Nothing yet; it is the answer to open question 2 if the host ever has a Go or native piece |

What separates them is the second column. agent-chrome-bridge and browser-bridge hand the
caller's model the steering wheel, which is the "new LLM" the user ruled out: the caller's model
would be choosing every click. jev offers both, and its `jev_task` is the one that matches.

Not taken:

- **CDP attach to the live profile** (`chrome-devtools-mcp --autoConnect`, browser-use). Branded
  Chrome raises a consent dialog per connection and shows the automation banner; see
  `live-testing-practice.md` §3 and `stealth-harness-landscape.md`. R-02 rules it out for runs.
- **`chrome.debugger` relays** (Playwright MCP Bridge). Infobar and contention; already rejected in
  `live-testing-practice.md` §5.
- **An extension-dialed loopback WebSocket** (jev). It works on every OS, but any local process can
  try the port and a page can try `ws://127.0.0.1`, so it needs the Origin check and a token. The
  unix socket needs neither on Linux and macOS. It may still be the Windows answer.
- **The MCP SDK.** The host has no runtime dependencies (`host/package.json`), and the stdio
  transport is one JSON object per line. Revisit if Handyboy ever serves MCP over HTTP.

## What `hb-mcp` does now

- `handyboy_run {prompt, url?, options?, runId?}` sends `op: run` and waits for `end`. Run-log
  events become `notifications/progress` when the caller passed a `progressToken`: the start, each
  Leader plan, handoffs, tool calls and saved files. Token usage and snapshots are left out.
  The result carries `status`, the agents' final message, `steps`, `runId` and every `file.saved`
  path. Rows never pass through the caller.
- A run that ends anything other than `done` comes back with `isError: true` and still carries the
  report, so the caller sees why it was `blocked`.
- `notifications/cancelled` sends `op: cancel` for that call's run, including a cancel that arrives
  before the host has named the run. The cancelled call gets no reply, as the MCP spec asks.
- `handyboy_cancel {runId}` and `handyboy_status` wrap the existing ops.
- When the client closes stdin, `hb-mcp` exits and a run in progress keeps going, as it does when
  `hb-run` is interrupted. Its run log and saved files are still written.

Proof is in `host/test/mcp.test.ts`, which drives the real `TriggerServer` on a temp socket and
spawns `bin/hb-mcp` over stdio. Not yet proved: a run started this way against the live extension.

## Open questions

1. **The dev gate.** The socket is bound only with `HANDYBOY_DEV=1`, so outside invocation works
   only on a dev install. Is outside invocation a normal feature now, and if so does the socket
   lose the dev gate, or get its own switch?
2. **Windows (#77).** `TriggerServer.start()` fails there with `listen EACCES`. Node's `net` can
   listen on a named pipe but cannot set its security descriptor
   ([nodejs/node#47086](https://github.com/nodejs/node/issues/47086)), so a pipe from Node is open to
   other local users. The two known ways out: a loopback TCP port with a per-install token and a
   refused browser `Origin` (jev), or a small native piece that creates the pipe with an
   owner-only DACL (browser-bridge).
3. **Callers on other machines.** An agent on another box in the home lab would need the socket
   relayed over the tailnet. Nothing here does that; it is a separate decision about who may drive
   the user's signed-in Chrome.
4. **Below the whole task.** Should an outside caller also get Handyboy's own tools (run a named
   userscript, read the page) without a Leader/Follower run? That is cheaper for capture jobs, but
   the caller's model would then be choosing actions, which is the line the user drew.
5. **Concurrency.** The extension has one run slot and refuses a second run while one is active
   (`src/runtime/runManager.ts:328`). Callers that queue work need to know that, or `hb-mcp` needs
   a queue.
