import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { discoverInspector, loopbackAddress } from '../index.js';

const servers: http.Server[] = [];
afterEach(() => servers.splice(0).forEach((s) => s.close()));

async function serve(handler: http.RequestListener): Promise<number> {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
}

/** An inspector listing whose socket URL is `socket`. */
const listing = (socket: (port: number) => string, extra = false) =>
  serve((req, res) => {
    const target = { type: 'node', webSocketDebuggerUrl: socket(req.socket.localPort!) };
    res.end(JSON.stringify(extra ? [target, target] : [target]));
  });

const never: typeof fetch = () => {
  throw new Error('asked the network');
};

describe('only a loopback inspector is attached to', () => {
  it.each(['http://10.0.0.5:9229', 'http://example.invalid:9229', 'http://[::ffff:10.0.0.5]:9229', 'http://0.0.0.0:9229'])(
    'refuses %s without asking it anything',
    async (url) => {
      await expect(discoverInspector(url, { fetchImpl: never })).rejects.toMatchObject({ code: 'NOT_LOOPBACK' });
    },
  );

  it('refuses localhost when any address it resolves to is elsewhere', async () => {
    for (const addresses of [['192.0.2.7'], ['127.0.0.1', '192.0.2.7'], []]) {
      await expect(loopbackAddress('localhost', async () => addresses)).rejects.toMatchObject({ code: 'NOT_LOOPBACK' });
    }
    await expect(loopbackAddress('localhost', async () => ['127.0.0.1'])).resolves.toBe('127.0.0.1');
  });

  it('refuses other schemes and credentials', async () => {
    for (const url of ['ws://127.0.0.1:9229/x', 'https://127.0.0.1:9229', 'http://u:p@127.0.0.1:9229', 'http://127.0.0.1']) {
      await expect(discoverInspector(url, { fetchImpl: never })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    }
  });

  it('refuses a redirect', async () => {
    const port = await serve((_req, res) => {
      res.writeHead(302, { location: 'http://192.0.2.7/json/list' }).end();
    });
    await expect(discoverInspector(`http://127.0.0.1:${String(port)}`)).rejects.toMatchObject({ code: 'REDIRECT' });
  });

  it('refuses a socket somewhere else, and a list of several', async () => {
    const elsewhere = await listing((port) => `ws://192.0.2.7:${String(port)}/x`);
    const otherPort = await listing(() => 'ws://127.0.0.1:1/x');
    const two = await listing((port) => `ws://127.0.0.1:${String(port)}/x`, true);
    await expect(discoverInspector(`http://127.0.0.1:${String(elsewhere)}`)).rejects.toMatchObject({ code: 'NOT_LOOPBACK' });
    await expect(discoverInspector(`http://127.0.0.1:${String(otherPort)}`)).rejects.toMatchObject({ code: 'NOT_LOOPBACK' });
    await expect(discoverInspector(`http://127.0.0.1:${String(two)}`)).rejects.toMatchObject({ code: 'NOT_AN_INSPECTOR' });
  });
});
