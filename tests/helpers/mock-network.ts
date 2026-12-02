import type { Context, Handler } from '@warp-drive/core/request';

export interface NetworkCall {
  id: number;
  url: string;
  signal: AbortSignal | undefined;
  status: 'pending' | 'resolved' | 'aborted';
  respond(): void;
}

/**
 * A terminal request handler that stands in for `fetch`.
 *
 * Every request that reaches the handler is recorded as a `NetworkCall` and
 * stays pending until the test calls `respondAll()`. Like `fetch`, it honors
 * the `signal` it was handed: an already-aborted signal rejects immediately,
 * and aborting later rejects the pending call with an `AbortError`.
 */
export class MockNetwork {
  calls: NetworkCall[] = [];

  handler: Handler = {
    request: <T>(context: Context): Promise<T> => {
      const { url = '', signal } = context.request;
      const call: NetworkCall = {
        id: this.calls.length + 1,
        url,
        signal,
        status: 'pending',
        respond: () => {},
      };
      this.calls.push(call);

      return new Promise<T>((resolve, reject) => {
        const abort = () => {
          if (call.status !== 'pending') return;
          call.status = 'aborted';
          reject(toAbortError(signal?.reason));
        };

        if (signal?.aborted) {
          abort();
          return;
        }
        signal?.addEventListener('abort', abort, { once: true });

        call.respond = () => {
          if (call.status !== 'pending') return;
          call.status = 'resolved';
          signal?.removeEventListener('abort', abort);
          resolve({ data: [], meta: { url, callId: call.id } } as T);
        };
      });
    },
  };

  callsFor(url: string): NetworkCall[] {
    return this.calls.filter((call) => call.url === url);
  }

  respondAll(): void {
    for (const call of this.calls) call.respond();
  }
}

function toAbortError(reason: unknown): Error {
  if (reason instanceof Error && reason.name === 'AbortError') return reason;
  return new DOMException(
    typeof reason === 'string' ? reason : 'The operation was aborted.',
    'AbortError',
  );
}

export type Outcome =
  'resolved' | 'aborted' | 'pending' | `rejected: ${string}`;

/**
 * Tracks a request future's outcome from the moment it is issued (so an abort
 * is never reported as an unhandled rejection), and lets the test read the
 * outcome later without a hanging request hanging the test.
 */
export function track(future: PromiseLike<unknown>) {
  const settled = Promise.resolve(future).then(
    (): Outcome => 'resolved',
    (error: unknown): Outcome =>
      isAbortError(error)
        ? 'aborted'
        : `rejected: ${error instanceof Error ? error.message : String(error)}`,
  );

  return {
    async outcome(timeout = 250): Promise<Outcome> {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const pending = new Promise<Outcome>((resolve) => {
        timer = setTimeout(() => resolve('pending'), timeout);
      });

      try {
        return await Promise.race([settled, pending]);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

function isAbortError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    error.name === 'AbortError'
  );
}

export function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}
