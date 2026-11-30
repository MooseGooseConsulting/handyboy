/**
 * `hb-mcp`: Handyboy as a stdio MCP server, so an outside agent (Claude Code, Codex,
 * anything that speaks MCP) can hand Handyboy a task.
 *
 * It adds no model of its own. `handyboy_run` passes the task to the run Handyboy
 * already has, over the host's control socket (`trigger.ts`), so the Leader and the
 * Follower do the work in the user's live Chrome, with the models and settings saved
 * in the side panel. The caller gets the outcome: status, the agents' final report,
 * and the paths of any files they saved. Rows stay on disk; they never pass through
 * the caller's context.
 *
 * The MCP surface is hand-written (initialize, tools/list, tools/call, ping, progress
 * and cancellation notifications) rather than taken from an SDK: the host has no
 * runtime dependencies, and the stdio transport is one JSON-RPC object per line. The
 * closest prior art (agent-sh/agent-chrome-bridge, nexibeo/jev-browser-control) does
 * the same. See docs/research/outside-invocation.md.
 */
import { connect, onResponses, send } from './cli/socket-client.ts';
import { RUN_ID_RE, type SocketRequest, type SocketResponse } from './protocol.ts';

/** Newest first. The client's version is echoed when we know it, as the spec asks. */
export const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

/** One connection to the host's control socket. */
export interface ControlChannel {
  send(req: SocketRequest): void;
  close(): void;
}

/** Opens a control channel; `onClose` fires once when the host side goes away. */
export type OpenChannel = (
  onResponse: (msg: SocketResponse) => void,
  onClose: () => void,
) => Promise<ControlChannel>;

/** A control channel over the host's unix socket: one connection per tool call, as hb-run uses it. */
export function socketChannel(socketPath?: string): OpenChannel {
  return async (onResponse, onClose) => {
    const sock = await connect(socketPath);
    onResponses(sock, onResponse);
    // A dropped socket must still end the call, or the client waits forever.
    sock.on('close', onClose);
    sock.on('error', () => sock.destroy());
    return {
      send: (req) => send(sock, req),
      close: () => sock.end(),
    };
  };
}

export interface McpServerDeps {
  /** Writes one JSON-RPC message to the client. */
  write(msg: unknown): void;
  open: OpenChannel;
  version: string;
}

type Id = string | number;
interface Rpc {
  jsonrpc?: string;
  id?: Id | null;
  method?: string;
  params?: Record<string, unknown>;
}

interface ToolText {
  content: Array<{ type: 'text'; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

export const TOOLS = [
  {
    name: 'handyboy_run',
    title: 'Hand a browser task to Handyboy',
    description:
      "Runs a whole task with Handyboy's own Leader and Follower agents in the user's real, signed-in Chrome, " +
      'on the tab the user has open (or on `url`, which that tab navigates to first). Uses the models and settings ' +
      'saved in the side panel. Handyboy can run its userscripts, for example `ebay-capture` or `aliexpress-capture`, ' +
      'and save their rows with save_file: the result lists the saved file paths, never the rows. ' +
      'Blocks until the run ends and streams its steps as progress. One run at a time.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'The task, in plain language, with every requirement.' },
        url: { type: 'string', description: 'Navigate the tab here before the run starts.' },
        options: {
          type: 'object',
          description: 'Run options, as hb-run --option k=v takes them (for example {"navMode":"dom","readOnly":true}).',
          additionalProperties: true,
        },
        runId: {
          type: 'string',
          pattern: '^[A-Za-z0-9_-]{1,64}$',
          description: 'Use this run id instead of a generated one. Refused while a run with the same id is going.',
        },
      },
      required: ['prompt'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  },
  {
    name: 'handyboy_cancel',
    title: 'Stop a Handyboy run',
    description: 'Stops the run with this id.',
    inputSchema: {
      type: 'object',
      properties: { runId: { type: 'string' } },
      required: ['runId'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'handyboy_status',
    title: 'Is Handyboy ready?',
    description:
      'Whether the host is up and the extension is connected, and key readiness for every configured provider. ' +
      'A run checks only the providers its models use, so one provider not ready does not mean a run will be refused.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
] as const;

/** The run-log events worth a progress line. The rest (tokens, snapshots) is noise to a caller. */
function progressLine(event: Record<string, unknown>): string | null {
  switch (event.kind) {
    case 'run.started':
      return `started on ${String(event.url ?? '')}`;
    case 'leader.plan':
      return `plan: ${String(event.plan ?? '').slice(0, 300)}`;
    case 'handoff':
      return `${String(event.from)} -> ${String(event.to)}: ${String(event.reason ?? '').slice(0, 200)}`;
    case 'tool.call': {
      const call = event.call as { name?: unknown } | undefined;
      return call?.name ? `${String(event.role)} calls ${String(call.name)}` : null;
    }
    case 'file.saved':
      return `saved ${String(event.path)} (${String(event.bytes)} bytes)`;
    default:
      return null;
  }
}

export function createMcpServer(deps: McpServerDeps): { handle(line: string): Promise<void> } {
  /** JSON-RPC request id -> run id, so a client's cancellation can stop the run. */
  const runsByRequest = new Map<string, string>();
  /** Requests the client cancelled. The spec says not to answer them. */
  const cancelledRequests = new Set<string>();
  /** tools/call requests still being answered. A cancel for any other id has nothing to stop. */
  const inFlight = new Set<string>();
  /** Keyed with the id's JSON, so request "1" and request 1 stay distinct, as JSON-RPC has them. */
  const key = (id: unknown) => JSON.stringify(id);
  const stopRun = (runId: string) =>
    oneShot({ op: 'cancel', runId }, (m) => m.op === 'cancelled').catch(() => undefined);

  const reply = (id: Id, result: unknown) => deps.write({ jsonrpc: '2.0', id, result });
  const fail = (id: Id | null, code: number, message: string) =>
    deps.write({ jsonrpc: '2.0', id, error: { code, message } });
  const text = (body: string, structured?: Record<string, unknown>, isError = false): ToolText => ({
    content: [{ type: 'text', text: body }],
    ...(structured ? { structuredContent: structured } : {}),
    ...(isError ? { isError: true } : {}),
  });

  /** Sends one request and resolves on the first response the predicate accepts. */
  async function oneShot(req: SocketRequest, done: (msg: SocketResponse) => boolean): Promise<SocketResponse> {
    return new Promise((resolve, reject) => {
      let settled = false;
      let channel: ControlChannel | null = null;
      deps
        .open(
          (msg) => {
            if (settled || (!done(msg) && msg.op !== 'error')) return;
            settled = true;
            channel?.close();
            resolve(msg);
          },
          () => {
            if (!settled) {
              settled = true;
              reject(new Error('the host closed the connection without answering'));
            }
          },
        )
        .then(
          (opened) => {
            channel = opened;
            if (settled) opened.close();
            else opened.send(req);
          },
          (error: Error) => {
            settled = true;
            reject(error);
          },
        );
    });
  }

  async function runTool(requestId: Id, args: Record<string, unknown>, progressToken: unknown): Promise<ToolText> {
    const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : '';
    if (!prompt) return text('handyboy_run needs a non-empty prompt.', undefined, true);
    if (args.runId !== undefined && (typeof args.runId !== 'string' || !RUN_ID_RE.test(args.runId))) {
      return text('handyboy_run: runId must match [A-Za-z0-9_-]{1,64}.', undefined, true);
    }
    const req: SocketRequest = {
      op: 'run',
      prompt,
      ...(typeof args.url === 'string' && args.url ? { url: args.url } : {}),
      ...(typeof args.runId === 'string' && args.runId ? { runId: args.runId } : {}),
      ...(args.options && typeof args.options === 'object' ? { options: args.options as Record<string, unknown> } : {}),
    };

    return new Promise((resolve) => {
      let runId = typeof req.runId === 'string' ? req.runId : '';
      let status = 'unknown';
      let message = '';
      let steps = 0;
      let progress = 0;
      const files: Array<{ filename: string; path: string; bytes: number }> = [];
      let finished = false;
      let channel: ControlChannel | null = null;

      const finish = (result: ToolText) => {
        if (finished) return;
        finished = true;
        runsByRequest.delete(key(requestId));
        channel?.close();
        resolve(result);
      };
      const summary = (isError: boolean) => {
        const lines = [`Status: ${status}`, `Steps: ${steps}`, `Run: ${runId}`, `Report: ${message || '(none)'}`];
        if (files.length) lines.push('Files saved:', ...files.map((f) => `- ${f.path} (${f.bytes} bytes)`));
        finish(text(lines.join('\n'), { runId, status, message, steps, files }, isError));
      };

      deps
        .open(
          (msg) => {
            if (msg.op === 'accepted') {
              runId = msg.runId;
              runsByRequest.set(key(requestId), runId);
              // Cancelled before the host had named the run: stop it now that it has one.
              if (cancelledRequests.has(key(requestId))) void stopRun(runId);
              return;
            }
            if (msg.op === 'error') {
              finish(text(`Handyboy refused the run: ${msg.message}`, undefined, true));
              return;
            }
            if (msg.op === 'event') {
              const event = (msg.event ?? {}) as Record<string, unknown>;
              if (event.kind === 'file.saved') {
                files.push({ filename: String(event.filename), path: String(event.path), bytes: Number(event.bytes) });
              }
              if (event.kind === 'run.ended' || event.type === 'run.end') {
                status = String(event.status);
                message = String(event.message ?? '');
                steps = Number(event.steps ?? steps);
              }
              const line = progressLine(event);
              if (line && progressToken !== undefined) {
                progress += 1;
                deps.write({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken, progress, message: line } });
              }
              return;
            }
            if (msg.op === 'end') summary(status !== 'done');
          },
          () => {
            if (finished) return;
            if (status !== 'unknown') summary(status !== 'done');
            else finish(text(`The host closed the connection before run ${runId || '(not started)'} ended.`, undefined, true));
          },
        )
        .then(
          (opened) => {
            channel = opened;
            if (finished) opened.close();
            // Cancelled while the socket was opening: the run was never sent, so there is
            // nothing in the browser to stop. The reply is dropped, as for any cancelled call.
            else if (cancelledRequests.has(key(requestId))) finish(text('Cancelled before the run was sent.', undefined, true));
            else opened.send(req);
          },
          (error: Error) => finish(text(`Cannot reach the Handyboy host: ${error.message}`, undefined, true)),
        );
    });
  }

  async function callTool(id: Id, params: Record<string, unknown>): Promise<ToolText> {
    const name = params.name;
    const args = (params.arguments && typeof params.arguments === 'object' ? params.arguments : {}) as Record<string, unknown>;
    const meta = params._meta as { progressToken?: unknown } | undefined;
    try {
      if (name === 'handyboy_run') return await runTool(id, args, meta?.progressToken);
      if (name === 'handyboy_cancel') {
        const runId = typeof args.runId === 'string' ? args.runId : '';
        if (!runId) return text('handyboy_cancel needs a runId.', undefined, true);
        const res = await oneShot({ op: 'cancel', runId }, (m) => m.op === 'cancelled');
        return res.op === 'cancelled'
          ? text(`Asked Handyboy to stop ${runId}.`, { runId })
          : text(`Could not cancel: ${res.op === 'error' ? res.message : res.op}`, undefined, true);
      }
      if (name === 'handyboy_status') {
        const res = await oneShot({ op: 'status' }, (m) => m.op === 'status');
        if (res.op !== 'status') return text(`Status failed: ${res.op === 'error' ? res.message : res.op}`, undefined, true);
        const { op: _op, ...rest } = res;
        return text(JSON.stringify(rest), rest as Record<string, unknown>);
      }
      return text(`Unknown tool ${String(name)}.`, undefined, true);
    } catch (error) {
      return text(`Cannot reach the Handyboy host: ${(error as Error).message}`, undefined, true);
    }
  }

  async function handle(line: string): Promise<void> {
    let msg: Rpc;
    try {
      msg = JSON.parse(line) as Rpc;
    } catch {
      fail(null, -32700, 'parse error');
      return;
    }
    const { id, method } = msg;
    const params = msg.params ?? {};
    const isRequest = id !== undefined && id !== null;

    switch (method) {
      case 'initialize': {
        if (!isRequest) return;
        const asked = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
        reply(id, {
          protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
          capabilities: { tools: {} },
          serverInfo: { name: 'handyboy', version: deps.version },
          instructions:
            "Handyboy runs browser tasks with its own agents in the user's real Chrome. Give handyboy_run the whole task; " +
            'it returns when the run ends. Collected rows are saved to files, not returned.',
        });
        return;
      }
      case 'ping':
        if (isRequest) reply(id, {});
        return;
      case 'tools/list':
        if (isRequest) reply(id, { tools: TOOLS });
        return;
      case 'tools/call': {
        if (!isRequest) return;
        inFlight.add(key(id));
        const result = await callTool(id, params).finally(() => inFlight.delete(key(id)));
        if (!cancelledRequests.delete(key(id))) reply(id, result);
        return;
      }
      case 'notifications/cancelled': {
        const requestId = key(params.requestId);
        // A cancel that crossed its own answer would otherwise stay recorded, and silence
        // a later call that happened to reuse the id.
        if (!inFlight.has(requestId)) return;
        cancelledRequests.add(requestId);
        const runId = runsByRequest.get(requestId);
        if (runId) await stopRun(runId);
        return;
      }
      default:
        if (isRequest) fail(id, -32601, `method not found: ${String(method)}`);
    }
  }

  return { handle };
}
