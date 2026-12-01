import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { onResponses } from '../src/cli/socket-client.ts';
import type { OutboundMsg, SocketResponse } from '../src/protocol.ts';
import { TriggerServer } from '../src/trigger.ts';

let dir = '';
let socketPath = '';
let trigger: TriggerServer;
let toExtension: OutboundMsg[] = [];

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'handyboy-trigger-runs-'));
  socketPath = path.join(dir, 'trigger.sock');
  toExtension = [];
  trigger = new TriggerServer({
    socketPath,
    send: (msg) => void toExtension.push(msg),
    keyStatus: async () => ({ ready: true }),
    extensionConnected: () => true,
    hostVersion: '0.0.1',
  });
  await trigger.start();
});

afterEach(async () => {
  await trigger.close();
  await rm(dir, { recursive: true, force: true });
});

/** One socket client: every response it got, and whether the host closed it. */
async function open(lines: string[]) {
  const sock = net.createConnection(socketPath);
  await new Promise((resolve) => sock.once('connect', resolve));
  const got: SocketResponse[] = [];
  let closed = false;
  onResponses(sock, (msg) => got.push(msg));
  sock.on('close', () => {
    closed = true;
  });
  for (const line of lines) sock.write(line + '\n');
  return { got, closed: () => closed, sock };
}

const run = (runId?: string) => JSON.stringify({ op: 'run', prompt: 'capture', ...(runId === undefined ? {} : { runId }) });
const end = (runId: string) => ({ type: 'run.end', runId, status: 'done', message: 'ok', steps: 1, at: 1 });

it('a run whose id the run log would reject is refused before it reaches the extension', async () => {
  const c = await open([run('march capture.1')]);

  await expect.poll(() => c.got).toEqual([{ op: 'error', message: 'runId must match [A-Za-z0-9_-]{1,64}' }]);
  await expect.poll(() => c.closed()).toBe(true);
  expect(toExtension).toEqual([]);
});

it('a second run under a live id is refused, and the first caller still gets its own end', async () => {
  const first = await open([run('inventory')]);
  await expect.poll(() => first.got).toEqual([{ op: 'accepted', runId: 'inventory' }]);

  const second = await open([run('inventory')]);
  await expect.poll(() => second.got).toEqual([{ op: 'error', message: 'run inventory is already in progress' }]);
  expect(toExtension.filter((m) => m.type === 'run.start')).toHaveLength(1);

  trigger.publish('inventory', end('inventory'));
  await expect.poll(() => first.got.map((m) => m.op)).toEqual(['accepted', 'event', 'end']);
});

it('an id is free again once its run ends, even if its caller left before the end', async () => {
  const first = await open([run('nightly')]);
  await expect.poll(() => first.got).toEqual([{ op: 'accepted', runId: 'nightly' }]);
  first.sock.destroy();
  await expect.poll(() => first.closed()).toBe(true);

  trigger.publish('nightly', end('nightly'));
  const again = await open([run('nightly')]);
  await expect.poll(() => again.got).toEqual([{ op: 'accepted', runId: 'nightly' }]);
});

it('a multi-byte character split across two reads arrives whole', () => {
  const sock = new EventEmitter() as unknown as net.Socket;
  const got: SocketResponse[] = [];
  onResponses(sock, (msg) => got.push(msg));
  const line = Buffer.from(JSON.stringify({ op: 'error', message: 'café ✓' }) + '\n', 'utf8');
  const cut = line.indexOf(Buffer.from('é')) + 1;

  sock.emit('data', line.subarray(0, cut));
  sock.emit('data', line.subarray(cut));

  expect(got).toEqual([{ op: 'error', message: 'café ✓' }]);
});
