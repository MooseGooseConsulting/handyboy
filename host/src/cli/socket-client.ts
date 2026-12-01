import net from 'node:net';
import { StringDecoder } from 'node:string_decoder';
import { socketPath } from '../paths.ts';
import type { SocketRequest, SocketResponse } from '../protocol.ts';

/** Connect to the dev trigger socket and stream NDJSON responses. */
export function connect(p: string = socketPath()): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(p);
    sock.once('connect', () => resolve(sock));
    sock.once('error', (err: NodeJS.ErrnoException) => {
      reject(
        err.code === 'ENOENT' || err.code === 'ECONNREFUSED'
          ? new Error(`no host listening at ${p} (is Chrome running with the dev host? HANDYBOY_DEV=1)`)
          : err,
      );
    });
  });
}

export function send(sock: net.Socket, req: SocketRequest): void {
  sock.write(JSON.stringify(req) + '\n');
}

export function onResponses(sock: net.Socket, fn: (msg: SocketResponse) => void): void {
  let buf = '';
  // A multi-byte character can straddle two reads; decoding each chunk on its own
  // would turn both halves into replacement characters.
  const decoder = new StringDecoder('utf8');
  sock.on('data', (chunk: Buffer) => {
    buf += decoder.write(chunk);
    let nl: number;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) fn(JSON.parse(line) as SocketResponse);
    }
  });
}
