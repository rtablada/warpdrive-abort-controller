import { module, test } from 'qunit';
import { setupTest } from 'warpdrive-abort-controller/tests/helpers';
import { useLegacyStore } from '@warp-drive/legacy';
import { JSONAPICache } from '@warp-drive/json-api';
import {
  MockNetwork,
  tick,
  track,
} from 'warpdrive-abort-controller/tests/helpers/mock-network';

type Store = InstanceType<ReturnType<typeof useLegacyStore>>;

/**
 * Expected behavior: a request for a cache key is only cancelled once every
 * controller registered for that cache key has aborted. A caller whose own
 * controller aborted sees an AbortError, but that must not cancel the request
 * for the callers that are still waiting on it.
 */
module('Integration | WarpDrive | abort controllers', function (hooks) {
  setupTest(hooks);

  let network: MockNetwork;
  let store: Store;

  hooks.beforeEach(function () {
    network = new MockNetwork();
    const TestStore = useLegacyStore({
      linksMode: false,
      cache: JSONAPICache,
      handlers: [network.handler],
    });
    (this.owner as unknown as { unregister(name: string): void }).unregister(
      'service:store',
    );
    this.owner.register('service:store', TestStore);
    store = this.owner.lookup('service:store') as Store;
  });

  hooks.afterEach(function () {
    // Don't let a hanging request leak into the next test.
    network.respondAll();
  });

  function request(key: string, controller: AbortController) {
    // `controller` is accepted at runtime but not part of StoreRequestInput's type.
    return track(
      store.request({
        url: `/api/${key}`,
        method: 'GET',
        controller,
      } as Parameters<Store['request']>[0]),
    );
  }

  /** The status of each network call made for `key`, in order. */
  function networkCalls(key: string) {
    return network.callsFor(`/api/${key}`).map((call) => call.status);
  }

  /** Let any queued requests reach the network, then respond to them. */
  async function respond() {
    await tick();
    network.respondAll();
  }

  module('same cache key', function () {
    test('only the first controller is aborted', async function (assert) {
      const a = new AbortController();
      const b = new AbortController();
      const c = new AbortController();

      const first = request('rows', a);
      const second = request('rows', b);
      const third = request('rows', c);
      await tick();

      a.abort();
      await respond();

      assert.strictEqual(await first.outcome(), 'aborted');
      assert.strictEqual(await second.outcome(), 'resolved');
      assert.strictEqual(await third.outcome(), 'resolved');
      assert.deepEqual(
        networkCalls('rows'),
        ['resolved'],
        'one network call, not cancelled',
      );
    });

    test('only the last controller is aborted', async function (assert) {
      const a = new AbortController();
      const b = new AbortController();
      const c = new AbortController();

      const first = request('rows', a);
      const second = request('rows', b);
      const third = request('rows', c);
      await tick();

      c.abort();
      await respond();

      assert.strictEqual(await first.outcome(), 'resolved');
      assert.strictEqual(await second.outcome(), 'resolved');
      assert.strictEqual(await third.outcome(), 'aborted');
      assert.deepEqual(
        networkCalls('rows'),
        ['resolved'],
        'one network call, not cancelled',
      );
    });

    test('only a middle controller is aborted', async function (assert) {
      const a = new AbortController();
      const b = new AbortController();
      const c = new AbortController();

      const first = request('rows', a);
      const second = request('rows', b);
      const third = request('rows', c);
      await tick();

      b.abort();
      await respond();

      assert.strictEqual(await first.outcome(), 'resolved');
      assert.strictEqual(await second.outcome(), 'aborted');
      assert.strictEqual(await third.outcome(), 'resolved');
      assert.deepEqual(
        networkCalls('rows'),
        ['resolved'],
        'one network call, not cancelled',
      );
    });

    test('all controllers are aborted', async function (assert) {
      const a = new AbortController();
      const b = new AbortController();
      const c = new AbortController();

      const first = request('rows', a);
      const second = request('rows', b);
      const third = request('rows', c);
      await tick();

      a.abort();
      b.abort();
      c.abort();
      await respond();

      assert.strictEqual(await first.outcome(), 'aborted');
      assert.strictEqual(await second.outcome(), 'aborted');
      assert.strictEqual(await third.outcome(), 'aborted');
      assert.deepEqual(
        networkCalls('rows'),
        ['aborted'],
        'the network call was cancelled',
      );

      const followUp = request('rows', new AbortController());
      await respond();

      assert.strictEqual(
        await followUp.outcome(),
        'resolved',
        'a fresh request for the same key resolves',
      );
    });

    test('only the first controller is NOT aborted', async function (assert) {
      const a = new AbortController();
      const b = new AbortController();
      const c = new AbortController();

      const first = request('rows', a);
      const second = request('rows', b);
      const third = request('rows', c);
      await tick();

      b.abort();
      c.abort();
      await respond();

      assert.strictEqual(await first.outcome(), 'resolved');
      assert.strictEqual(await second.outcome(), 'aborted');
      assert.strictEqual(await third.outcome(), 'aborted');
      assert.deepEqual(
        networkCalls('rows'),
        ['resolved'],
        'one network call, not cancelled',
      );
    });

    test('two requests share a controller and it is aborted', async function (assert) {
      const shared = new AbortController();

      const first = request('rows', shared);
      const second = request('rows', shared);
      await tick();

      shared.abort();
      await respond();

      assert.strictEqual(await first.outcome(), 'aborted');
      assert.strictEqual(await second.outcome(), 'aborted');
      assert.deepEqual(
        networkCalls('rows'),
        ['aborted'],
        'the network call was cancelled',
      );

      const followUp = request('rows', new AbortController());
      await respond();

      assert.strictEqual(
        await followUp.outcome(),
        'resolved',
        'a fresh request for the same key resolves',
      );
    });

    test('two requests share an aborted controller, a third has its own', async function (assert) {
      const shared = new AbortController();
      const own = new AbortController();

      const first = request('rows', shared);
      const second = request('rows', shared);
      const third = request('rows', own);
      await tick();

      shared.abort();
      await respond();

      assert.strictEqual(await first.outcome(), 'aborted');
      assert.strictEqual(await second.outcome(), 'aborted');
      assert.strictEqual(await third.outcome(), 'resolved');
      assert.deepEqual(
        networkCalls('rows'),
        ['resolved'],
        'one network call, not cancelled',
      );
    });

    test('two requests share a controller, a third has its own, all are aborted', async function (assert) {
      const shared = new AbortController();
      const own = new AbortController();

      const first = request('rows', shared);
      const second = request('rows', shared);
      const third = request('rows', own);
      await tick();

      shared.abort();
      own.abort();
      await respond();

      assert.strictEqual(await first.outcome(), 'aborted');
      assert.strictEqual(await second.outcome(), 'aborted');
      assert.strictEqual(await third.outcome(), 'aborted');
      assert.deepEqual(
        networkCalls('rows'),
        ['aborted'],
        'the network call was cancelled',
      );
    });
  });

  /**
   * Same as above, but the abort happens synchronously after the requests are
   * issued, before the handler has run ("the request hadn't fired before it
   * was retried").
   */
  module('same cache key, aborted before the request is sent', function () {
    test('only the first controller is aborted', async function (assert) {
      const a = new AbortController();
      const b = new AbortController();
      const c = new AbortController();

      const first = request('rows', a);
      const second = request('rows', b);
      const third = request('rows', c);

      a.abort();
      await respond();

      assert.strictEqual(await first.outcome(), 'aborted');
      assert.strictEqual(await second.outcome(), 'resolved');
      assert.strictEqual(await third.outcome(), 'resolved');
      assert.deepEqual(
        networkCalls('rows'),
        ['resolved'],
        'one network call, not cancelled',
      );
    });

    test('only the last controller is aborted', async function (assert) {
      const a = new AbortController();
      const b = new AbortController();
      const c = new AbortController();

      const first = request('rows', a);
      const second = request('rows', b);
      const third = request('rows', c);

      c.abort();
      await respond();

      assert.strictEqual(await first.outcome(), 'resolved');
      assert.strictEqual(await second.outcome(), 'resolved');
      assert.strictEqual(await third.outcome(), 'aborted');
      assert.deepEqual(
        networkCalls('rows'),
        ['resolved'],
        'one network call, not cancelled',
      );
    });

    test('only a middle controller is aborted', async function (assert) {
      const a = new AbortController();
      const b = new AbortController();
      const c = new AbortController();

      const first = request('rows', a);
      const second = request('rows', b);
      const third = request('rows', c);

      b.abort();
      await respond();

      assert.strictEqual(await first.outcome(), 'resolved');
      assert.strictEqual(await second.outcome(), 'aborted');
      assert.strictEqual(await third.outcome(), 'resolved');
      assert.deepEqual(
        networkCalls('rows'),
        ['resolved'],
        'one network call, not cancelled',
      );
    });

    test('all controllers are aborted', async function (assert) {
      const a = new AbortController();
      const b = new AbortController();
      const c = new AbortController();

      const first = request('rows', a);
      const second = request('rows', b);
      const third = request('rows', c);

      a.abort();
      b.abort();
      c.abort();
      await respond();

      assert.strictEqual(await first.outcome(), 'aborted');
      assert.strictEqual(await second.outcome(), 'aborted');
      assert.strictEqual(await third.outcome(), 'aborted');
      assert.notOk(
        networkCalls('rows').includes('resolved'),
        'the network call was cancelled or never made',
      );

      const followUp = request('rows', new AbortController());
      await respond();

      assert.strictEqual(
        await followUp.outcome(),
        'resolved',
        'a fresh request for the same key resolves',
      );
    });

    test('only the first controller is NOT aborted', async function (assert) {
      const a = new AbortController();
      const b = new AbortController();
      const c = new AbortController();

      const first = request('rows', a);
      const second = request('rows', b);
      const third = request('rows', c);

      b.abort();
      c.abort();
      await respond();

      assert.strictEqual(await first.outcome(), 'resolved');
      assert.strictEqual(await second.outcome(), 'aborted');
      assert.strictEqual(await third.outcome(), 'aborted');
      assert.deepEqual(
        networkCalls('rows'),
        ['resolved'],
        'one network call, not cancelled',
      );
    });
  });

  module('different cache keys (regression)', function () {
    test('all controllers are aborted', async function (assert) {
      const a = new AbortController();
      const b = new AbortController();
      const c = new AbortController();

      const first = request('rows-1', a);
      const second = request('rows-2', b);
      const third = request('rows-3', c);
      await tick();

      a.abort();
      b.abort();
      c.abort();
      await respond();

      assert.strictEqual(await first.outcome(), 'aborted');
      assert.strictEqual(await second.outcome(), 'aborted');
      assert.strictEqual(await third.outcome(), 'aborted');
      assert.deepEqual(networkCalls('rows-1'), ['aborted']);
      assert.deepEqual(networkCalls('rows-2'), ['aborted']);
      assert.deepEqual(networkCalls('rows-3'), ['aborted']);
    });

    test('only the first controller is aborted', async function (assert) {
      const a = new AbortController();
      const b = new AbortController();
      const c = new AbortController();

      const first = request('rows-1', a);
      const second = request('rows-2', b);
      const third = request('rows-3', c);
      await tick();

      a.abort();
      await respond();

      assert.strictEqual(await first.outcome(), 'aborted');
      assert.strictEqual(await second.outcome(), 'resolved');
      assert.strictEqual(await third.outcome(), 'resolved');
      assert.deepEqual(networkCalls('rows-1'), ['aborted']);
      assert.deepEqual(networkCalls('rows-2'), ['resolved']);
      assert.deepEqual(networkCalls('rows-3'), ['resolved']);
    });
  });

  module('one controller across different cache keys', function () {
    test('the shared controller is aborted', async function (assert) {
      const shared = new AbortController();

      const rows = request('rows', shared);
      const count = request('count', shared);
      await tick();

      shared.abort();
      await respond();

      assert.strictEqual(await rows.outcome(), 'aborted');
      assert.strictEqual(await count.outcome(), 'aborted');
      assert.deepEqual(networkCalls('rows'), ['aborted']);
      assert.deepEqual(networkCalls('count'), ['aborted']);
    });

    test('the shared controller is not aborted', async function (assert) {
      const shared = new AbortController();

      const rows = request('rows', shared);
      const count = request('count', shared);
      await respond();

      assert.strictEqual(await rows.outcome(), 'resolved');
      assert.strictEqual(await count.outcome(), 'resolved');
      assert.deepEqual(networkCalls('rows'), ['resolved']);
      assert.deepEqual(networkCalls('count'), ['resolved']);
    });

    test('the shared controller is aborted but one key has another live controller', async function (assert) {
      const shared = new AbortController();
      const own = new AbortController();

      const rows = request('rows', shared);
      const count = request('count', shared);
      const otherRows = request('rows', own);
      await tick();

      shared.abort();
      await respond();

      assert.strictEqual(await rows.outcome(), 'aborted');
      assert.strictEqual(await count.outcome(), 'aborted');
      assert.strictEqual(await otherRows.outcome(), 'resolved');
      assert.deepEqual(
        networkCalls('rows'),
        ['resolved'],
        'rows still has a live controller, so it was not cancelled',
      );
      assert.deepEqual(
        networkCalls('count'),
        ['aborted'],
        'count had no live controllers, so it was cancelled',
      );
    });
  });

  /**
   * The production report: a component registers a controller that aborts
   * when it is torn down, and another consumer asks for the same cache key
   * after the first has already aborted. The new request must not be attached
   * to the aborted one.
   */
  module('a new request arrives after the first was aborted', function () {
    test('while the first request is in flight', async function (assert) {
      const first = new AbortController();
      const second = new AbortController();

      const firstRequest = request('rows', first);
      await tick();
      first.abort();

      const secondRequest = request('rows', second);
      await respond();

      assert.strictEqual(await firstRequest.outcome(), 'aborted');
      assert.strictEqual(
        await secondRequest.outcome(),
        'resolved',
        'the second caller still gets a response',
      );
    });

    test('before the first request is sent', async function (assert) {
      const first = new AbortController();
      const second = new AbortController();

      const firstRequest = request('rows', first);
      first.abort();

      const secondRequest = request('rows', second);
      await respond();

      assert.strictEqual(await firstRequest.outcome(), 'aborted');
      assert.strictEqual(
        await secondRequest.outcome(),
        'resolved',
        'the second caller still gets a response',
      );
    });

    test('a table re-runs while the first request is in flight', async function (assert) {
      const first = new AbortController();
      const second = new AbortController();
      const third = new AbortController();

      const firstRequest = request('rows', first);
      await tick();
      const secondRequest = request('rows', second);
      first.abort();

      // The table re-runs: the second consumer re-requests with a new controller.
      second.abort();
      const thirdRequest = request('rows', third);
      await respond();

      assert.strictEqual(await firstRequest.outcome(), 'aborted');
      assert.strictEqual(await secondRequest.outcome(), 'aborted');
      assert.strictEqual(
        await thirdRequest.outcome(),
        'resolved',
        'the request with a live controller resolves',
      );
    });

    test('a table re-runs before the first request is sent', async function (assert) {
      const first = new AbortController();
      const second = new AbortController();
      const third = new AbortController();

      const firstRequest = request('rows', first);
      const secondRequest = request('rows', second);
      first.abort();

      // The table re-runs: the second consumer re-requests with a new controller.
      second.abort();
      const thirdRequest = request('rows', third);
      await respond();

      assert.strictEqual(await firstRequest.outcome(), 'aborted');
      assert.strictEqual(await secondRequest.outcome(), 'aborted');
      assert.strictEqual(
        await thirdRequest.outcome(),
        'resolved',
        'the request with a live controller resolves',
      );
    });
  });
});
