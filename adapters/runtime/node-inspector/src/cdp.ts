/** A small client for the inspector protocol, over the built-in websocket. */

export interface InspectorSession {
  send(method: string, params?: Record<string, unknown>): Promise<unknown>;
  on(listener: (method: string, params: unknown) => void): void;
  close(): void;
}

const TIMEOUT_MS = 10_000;

/** Connect to an address {@link discoverInspector} returned. */
export async function connectInspector(webSocketUrl: string): Promise<InspectorSession> {
  const socket = new WebSocket(webSocketUrl);
  const pending = new Map<number, (message: { result?: unknown; error?: { message: string } }) => void>();
  const listeners: ((method: string, params: unknown) => void)[] = [];
  let nextId = 0;

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('The inspector did not answer')), TIMEOUT_MS);
    socket.addEventListener('open', () => {
      clearTimeout(timer);
      resolve();
    });
    socket.addEventListener('error', () => {
      clearTimeout(timer);
      reject(new Error('Could not connect to the inspector'));
    });
  });
  socket.addEventListener('message', (event) => {
    const message = JSON.parse(String(event.data)) as {
      id?: number;
      method?: string;
      params?: unknown;
      result?: unknown;
      error?: { message: string };
    };
    if (message.id !== undefined) pending.get(message.id)?.(message);
    else if (message.method !== undefined) {
      for (const listener of listeners) listener(message.method, message.params);
    }
  });
  socket.addEventListener('close', () => {
    for (const settle of pending.values()) settle({ error: { message: 'connection closed' } });
  });

  return {
    send(method, params = {}) {
      return new Promise((resolve, reject) => {
        if (socket.readyState !== WebSocket.OPEN) {
          reject(new Error(`${method} failed: connection closed`));
          return;
        }
        const id = (nextId += 1);
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`${method} timed out`));
        }, TIMEOUT_MS);
        pending.set(id, (message) => {
          clearTimeout(timer);
          pending.delete(id);
          // The protocol's message can quote target data, so it is not passed on.
          if (message.error !== undefined) reject(new Error(`${method} failed`));
          else resolve(message.result);
        });
        socket.send(JSON.stringify({ id, method, params }));
      });
    },
    on(listener) {
      listeners.push(listener);
    },
    close() {
      socket.close();
    },
  };
}
