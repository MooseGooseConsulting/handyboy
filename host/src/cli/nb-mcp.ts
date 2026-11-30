#!/usr/bin/env node
/**
 * hb-mcp -- Handyboy as a stdio MCP server (src/mcp.ts).
 *
 *   claude mcp add handyboy -- /path/to/handyboy/host/bin/hb-mcp
 *
 * stdout carries JSON-RPC only, so anything else goes to stderr. Lines are handled
 * concurrently: a cancellation has to reach us while handyboy_run is still waiting.
 */
import { readFileSync } from 'node:fs';
import readline from 'node:readline';
import { createMcpServer, socketChannel } from '../mcp.ts';

const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string };

const server = createMcpServer({
  write: (msg) => process.stdout.write(JSON.stringify(msg) + '\n'),
  open: socketChannel(),
  version: pkg.version,
});

const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on('line', (line) => {
  if (!line.trim()) return;
  server.handle(line).catch((error: unknown) => {
    process.stderr.write(`hb-mcp: ${(error as Error).message}\n`);
  });
});
// The client closing stdin is the MCP shutdown signal. A run already handed to
// Handyboy keeps going, as it does when hb-run is interrupted: its run log and saved
// files are still written, and hb-cancel stops it.
lines.on('close', () => process.exit(0));
