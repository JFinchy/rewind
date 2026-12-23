import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { createMcpServer, type McpServer } from '../server.js';

const TOKEN = 'synthetic-token-not-real-0123456789abcdef';
let server: McpServer | undefined;
afterEach(async () => {
  await server?.stop();
  server = undefined;
});

async function start(bodyDrainTimeoutMs?: number) {
  server = createMcpServer({
    authToken: TOKEN,
    cases: [],
    ...(bodyDrainTimeoutMs === undefined ? {} : { bodyDrainTimeoutMs }),
  });
  return (await server.startHttpServer({ port: 0 })).url;
}

/** Send `chunks` bytes in pieces; `finish: false` leaves the request open. */
function post(url: string, bytes: number, finish = true): Promise<number | 'destroyed'> {
  return new Promise((resolve) => {
    const req = http.request(`${url}/mcp`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
    });
    req.on('response', (res) => {
      res.resume();
      resolve(res.statusCode!);
    });
    req.on('error', () => resolve('destroyed'));
    const piece = 'x'.repeat(64 * 1024);
    let left = bytes;
    const write = (): void => {
      while (left > 0) {
        const chunk = piece.slice(0, Math.min(piece.length, left));
        left -= chunk.length;
        if (!req.write(chunk)) {
          req.once('drain', write);
          return;
        }
      }
      if (finish) req.end();
    };
    write();
  });
}

describe('oversized request bodies', () => {
  it('answers 413 once the whole body is read, every time', async () => {
    const url = await start();
    for (let i = 0; i < 10; i += 1) expect(await post(url, 4 * 1024 * 1024)).toBe(413);
  });

  it('destroys the socket past the hard cap', async () => {
    const url = await start();
    expect(await post(url, 12 * 1024 * 1024, false)).toBe('destroyed');
  });

  it('destroys the socket of an oversized upload that stalls', async () => {
    const url = await start(100);
    expect(await post(url, 2 * 1024 * 1024, false)).toBe('destroyed');
  });
});
