import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createMcpServer, socketChannel } from '../src/mcp.ts';
import type { OutboundMsg } from '../src/protocol.ts';
import { TriggerServer } from '../src/trigger.ts';

/**
 * These drive the real TriggerServer on a temp socket. The only fake is the
 * extension: `send` receives what the host would push over the native port, and the
 * test answers by publishing run-log events the way the dispatcher does.
 */
let dir = '';
let socketPath = '';
let trigger: TriggerServer;
let toExtension: OutboundMsg[] = [];
let extensionConnected = true;
let onRunStart: (runId: string, msg: OutboundMsg) => void = () => {};

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'handyboy-mcp-'));
  socketPath = path.join(dir, 'trigger.sock');
  toExtension = [];
  extensionConnected = true;
  onRunStart = () => {};
  trigger = new TriggerServer({
    socketPath,
    send: (msg) => {
      toExtension.push(msg);
      if (msg.type === 'run.start') setImmediate(() => onRunStart(msg.runId, msg));
    },
    keyStatus: async () => ({ ready: true }),
    extensionConnected: () => extensionConnected,
    hostVersion: '0.0.1',
    pid: () => 4242,
  });
  await trigger.start();
});

afterEach(async () => {
  await trigger.close();
  await rm(dir, { recursive: true, force: true });
});

interface Rpc {
  jsonrpc: '2.0';
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown> & { content?: Array<{ text: string }>; isError?: boolean };
  error?: { code: number; message: string };
}

function client(sock = socketPath) {
  const out: Rpc[] = [];
  const waiters: Array<() => void> = [];
  const server = createMcpServer({
    write: (msg) => {
      out.push(msg as Rpc);
      for (const w of waiters.splice(0)) w();
    },
    open: socketChannel(sock),
    version: '0.0.1',
  });
  const reply = (id: number) =>
    new Promise<Rpc>((resolve) => {
      const check = () => {
        const hit = out.find((m) => m.id === id && !m.method);
        if (hit) resolve(hit);
        else waiters.push(check);
      };
      check();
    });
  return { out, server, reply };
}

const call = (id: number, name: string, args: Record<string, unknown> = {}, meta?: Record<string, unknown>) =>
  JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args, ...(meta ? { _meta: meta } : {}) } });

/** The events a finished capture run appends, in the order the extension writes them. */
function finishRun(runId: string, status: string, message: string) {
  trigger.publish(runId, { kind: 'run.started', runId, url: 'https://www.ebay.com/', at: 1 });
  trigger.publish(runId, { kind: 'leader.plan', plan: 'run ebay-capture, then save its rows', subgoals: [], replan: false, at: 2 });
  trigger.publish(runId, { kind: 'model.usage', role: 'leader', model: 'm', promptChars: 10, at: 3 });
  trigger.publish(runId, { kind: 'tool.call', role: 'follower', call: { name: 'run_userscript', args: {} }, at: 4 });
  trigger.publish(runId, {
    kind: 'file.saved',
    runId,
    filename: 'ebay-u2.json',
    bytes: 581_120,
    path: `/home/u/.local/share/handyboy/artifacts/${runId}/ebay-u2.json`,
    at: 5,
  });
  trigger.publish(runId, { kind: 'run.ended', status, message, steps: 7, at: 6 });
  trigger.publish(runId, { type: 'run.end', runId, status, message, steps: 7, at: 7 });
}

it('handyboy_run hands the whole task to the extension and returns its report and saved file paths when the run ends', async () => {
  onRunStart = (runId) => finishRun(runId, 'done', 'Saved 480 rows to ebay-u2.json.');
  const { server, out, reply } = client();

  await server.handle(
    call(1, 'handyboy_run', { prompt: 'capture sold u.2 listings', url: 'https://www.ebay.com/', options: { readOnly: true } }, { progressToken: 'p1' }),
  );
  const res = await reply(1);

  const start = toExtension.find((m) => m.type === 'run.start');
  expect(start).toMatchObject({ type: 'run.start', prompt: 'capture sold u.2 listings', url: 'https://www.ebay.com/', options: { readOnly: true } });
  expect(res.result?.isError).toBeUndefined();
  expect(res.result?.structuredContent).toMatchObject({
    status: 'done',
    message: 'Saved 480 rows to ebay-u2.json.',
    steps: 7,
    files: [{ filename: 'ebay-u2.json', bytes: 581_120 }],
  });
  expect(res.result?.content?.[0]?.text).toContain('ebay-u2.json (581120 bytes)');

  const progress = out.filter((m) => m.method === 'notifications/progress').map((m) => m.params);
  expect(progress.every((p) => p?.progressToken === 'p1')).toBe(true);
  expect(progress.map((p) => p?.progress)).toEqual([1, 2, 3, 4]);
  // Token usage is noise to a caller; plans, tool calls and saved files are not.
  expect(progress.map((p) => String(p?.message))).toEqual([
    'started on https://www.ebay.com/',
    'plan: run ebay-capture, then save its rows',
    'follower calls run_userscript',
    expect.stringMatching(/^saved .*ebay-u2\.json \(581120 bytes\)$/),
  ]);
});

it('a run that ends blocked comes back as a tool error that still carries the agents report', async () => {
  onRunStart = (runId) => finishRun(runId, 'blocked', 'eBay showed a challenge page.');
  const { server, reply } = client();

  await server.handle(call(2, 'handyboy_run', { prompt: 'capture' }));
  const res = await reply(2);

  expect(res.result?.isError).toBe(true);
  expect(res.result?.structuredContent).toMatchObject({ status: 'blocked', message: 'eBay showed a challenge page.' });
});

it('no progress notifications are sent when the client did not ask for them', async () => {
  onRunStart = (runId) => finishRun(runId, 'done', 'ok');
  const { server, out, reply } = client();

  await server.handle(call(3, 'handyboy_run', { prompt: 'capture' }));
  await reply(3);

  expect(out.some((m) => m.method === 'notifications/progress')).toBe(false);
});

it('a client cancelling the tool call stops the run in the browser and gets no answer for it', async () => {
  let started = '';
  onRunStart = (runId) => {
    started = runId;
  };
  const { server, out } = client();

  // Not awaited: handle() resolves only once the run ends, as a client's call would.
  const running = server.handle(call(4, 'handyboy_run', { prompt: 'capture', runId: 'run-cancel-me' }));
  await expect.poll(() => started).toBe('run-cancel-me');
  await server.handle(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 4 } }));

  expect(toExtension).toContainEqual({ type: 'run.abort', runId: 'run-cancel-me' });
  trigger.publish('run-cancel-me', { type: 'run.end', runId: 'run-cancel-me', status: 'aborted', message: 'stopped', steps: 2, at: 9 });
  await running;
  expect(out.filter((m) => m.id === 4)).toEqual([]);
});

it('a cancellation that arrives while the socket is still opening never sends the run', async () => {
  const { server, out } = client();

  const running = server.handle(call(15, 'handyboy_run', { prompt: 'capture', runId: 'run-early-cancel' }));
  await server.handle(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 15 } }));
  await running;

  expect(toExtension).toEqual([]);
  expect(out.filter((m) => m.id === 15)).toEqual([]);
});

it('a cancellation that arrives after the run is sent but before the host names it still stops it', async () => {
  let started = '';
  onRunStart = (runId) => {
    started = runId;
  };
  const out: Rpc[] = [];
  let cancelNow = (): void => {};
  const open = socketChannel(socketPath);
  const server = createMcpServer({
    write: (msg) => out.push(msg as Rpc),
    // Cancels in the gap between sending op: run and reading the host's accepted.
    open: async (onResponse, onClose) => {
      const channel = await open(onResponse, onClose);
      return {
        send: (req) => {
          channel.send(req);
          if (req.op === 'run') cancelNow();
        },
        close: () => channel.close(),
      };
    },
    version: '0.0.1',
  });
  cancelNow = () => void server.handle(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 16 } }));

  const running = server.handle(call(16, 'handyboy_run', { prompt: 'capture', runId: 'run-mid-cancel' }));
  await expect.poll(() => started).toBe('run-mid-cancel');
  await expect.poll(() => toExtension.filter((m) => m.type === 'run.abort')).toEqual([{ type: 'run.abort', runId: 'run-mid-cancel' }]);
  trigger.publish('run-mid-cancel', { type: 'run.end', runId: 'run-mid-cancel', status: 'aborted', message: '', steps: 0, at: 1 });
  await running;
  expect(out.filter((m) => m.id === 16)).toEqual([]);
});

it('cancelling request "1" leaves the run of request 1 alone, as JSON-RPC keeps the two ids distinct', async () => {
  let started = '';
  onRunStart = (runId) => {
    started = runId;
  };
  const { server, reply } = client();

  const running = server.handle(call(1, 'handyboy_run', { prompt: 'capture', runId: 'run-numeric-id' }));
  await expect.poll(() => started).toBe('run-numeric-id');
  await server.handle(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: '1' } }));

  expect(toExtension.some((m) => m.type === 'run.abort')).toBe(false);
  trigger.publish('run-numeric-id', { type: 'run.end', runId: 'run-numeric-id', status: 'done', message: 'ok', steps: 1, at: 1 });
  await running;
  expect((await reply(1)).result?.structuredContent).toMatchObject({ status: 'done' });
});

it('a cancel for a call that has already been answered does not silence a later call with the same id', async () => {
  const { server, out } = client();

  await server.handle(call(18, 'handyboy_status'));
  await server.handle(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 18 } }));
  await server.handle(call(18, 'handyboy_status'));

  expect(out.filter((m) => m.id === 18)).toHaveLength(2);
});

it('handyboy_run refuses a runId the run log would reject, before anything is sent', async () => {
  const { server, reply } = client();

  await server.handle(call(17, 'handyboy_run', { prompt: 'capture', runId: 'march capture.1' }));
  const res = await reply(17);

  expect(res.result?.isError).toBe(true);
  expect(res.result?.content?.[0]?.text).toBe('handyboy_run: runId must match [A-Za-z0-9_-]{1,64}.');
  expect(toExtension).toEqual([]);
});

it('handyboy_run says the host refused it when no extension is connected', async () => {
  extensionConnected = false;
  const { server, reply } = client();

  await server.handle(call(5, 'handyboy_run', { prompt: 'capture' }));
  const res = await reply(5);

  expect(res.result?.isError).toBe(true);
  expect(res.result?.content?.[0]?.text).toBe('Handyboy refused the run: no extension connected to the host');
});

it('a tool call fails with the reason, rather than hanging, when no host is listening', async () => {
  const { server, reply } = client(path.join(dir, 'nobody-home.sock'));

  await server.handle(call(6, 'handyboy_run', { prompt: 'capture' }));
  const res = await reply(6);

  expect(res.result?.isError).toBe(true);
  expect(res.result?.content?.[0]?.text).toMatch(/^Cannot reach the Handyboy host: no host listening at .*nobody-home\.sock/);
});

it('the host dropping the connection mid-run ends the tool call instead of leaving it waiting', async () => {
  onRunStart = () => void trigger.close();
  const { server, reply } = client();

  await server.handle(call(7, 'handyboy_run', { prompt: 'capture', runId: 'run-dropped' }));
  const res = await reply(7);

  expect(res.result?.isError).toBe(true);
  expect(res.result?.content?.[0]?.text).toBe('The host closed the connection before run run-dropped ended.');
});

it('handyboy_cancel asks the extension to stop the named run', async () => {
  const { server, reply } = client();

  await server.handle(call(8, 'handyboy_cancel', { runId: 'run-x' }));
  const res = await reply(8);

  expect(toExtension).toContainEqual({ type: 'run.abort', runId: 'run-x' });
  expect(res.result?.content?.[0]?.text).toBe('Asked Handyboy to stop run-x.');
});

it('handyboy_status reports whether the extension is connected and the key is ready', async () => {
  const { server, reply } = client();

  await server.handle(call(9, 'handyboy_status'));
  const res = await reply(9);

  expect(res.result?.structuredContent).toEqual({ ok: true, extensionConnected: true, hostVersion: '0.0.1', pid: 4242, key: { ready: true } });
});

it('handyboy_run rejects an empty prompt without starting a run', async () => {
  const { server, reply } = client();

  await server.handle(call(10, 'handyboy_run', { prompt: '   ' }));
  const res = await reply(10);

  expect(res.result?.isError).toBe(true);
  expect(toExtension).toEqual([]);
});

it('initialize echoes a protocol version it supports and tools/list offers the three tools', async () => {
  const { server, reply } = client();

  await server.handle(JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } }));
  await server.handle(JSON.stringify({ jsonrpc: '2.0', id: 12, method: 'initialize', params: { protocolVersion: '1999-01-01' } }));
  await server.handle(JSON.stringify({ jsonrpc: '2.0', id: 13, method: 'tools/list' }));

  expect((await reply(11)).result).toMatchObject({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'handyboy' } });
  expect((await reply(12)).result?.protocolVersion).toBe('2025-11-25');
  const tools = (await reply(13)).result?.tools as Array<{ name: string }>;
  expect(tools.map((t) => t.name)).toEqual(['handyboy_run', 'handyboy_cancel', 'handyboy_status']);
});

it('an unknown method gets method-not-found, a notification gets no reply, and bad JSON gets a parse error', async () => {
  const { server, out, reply } = client();

  await server.handle(JSON.stringify({ jsonrpc: '2.0', id: 14, method: 'resources/list' }));
  await server.handle(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }));
  await server.handle('{not json');

  expect((await reply(14)).error).toMatchObject({ code: -32601 });
  expect(out).toHaveLength(2);
  expect(out[1]).toMatchObject({ id: null, error: { code: -32700 } });
});

it('hb-mcp speaks MCP over stdio against a live host socket', async () => {
  const bin = fileURLToPath(new URL('../bin/hb-mcp', import.meta.url));
  const child = spawn(bin, [], { env: { ...process.env, HANDYBOY_SOCK: socketPath }, stdio: ['pipe', 'pipe', 'pipe'] });
  const lines: Rpc[] = [];
  let buf = '';
  child.stdout.on('data', (chunk: Buffer) => {
    buf += chunk.toString('utf8');
    let nl: number;
    while ((nl = buf.indexOf('\n')) >= 0) {
      lines.push(JSON.parse(buf.slice(0, nl)) as Rpc);
      buf = buf.slice(nl + 1);
    }
  });
  const exited = new Promise<number | null>((resolve) => child.on('exit', resolve));

  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } }) + '\n');
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  child.stdin.write(call(2, 'handyboy_status') + '\n');
  await expect.poll(() => lines.length, { timeout: 10_000 }).toBe(2);
  child.stdin.end();

  expect(lines[0]).toMatchObject({ id: 1, result: { serverInfo: { name: 'handyboy', version: '0.0.1' } } });
  expect(lines[1]).toMatchObject({ id: 2, result: { structuredContent: { extensionConnected: true, pid: 4242 } } });
  expect(await exited).toBe(0);
});
