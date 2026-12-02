import { module, test } from 'qunit';
import { setupTest } from 'warpdrive-abort-controller/tests/helpers';
import { useLegacyStore } from '@warp-drive/legacy';
import { JSONAPICache } from '@warp-drive/json-api';
import {
  MockNetwork,
  track,
  tick,
  type Outcome,
} from 'warpdrive-abort-controller/tests/helpers/mock-network';

type Store = InstanceType<ReturnType<typeof useLegacyStore>>;

/**
 * When the requests are aborted relative to the network call:
 *
 * - `in-flight`: every request has been issued and the handler is waiting on
 *   the network when the abort happens.
 * - `before-send`: the abort happens synchronously after the requests are
 *   issued, before the handler has had a chance to run ("the request hadn't
 *   fired before it was retried").
 */
const TIMINGS = ['in-flight', 'before-send'] as const;
type Timing = (typeof TIMINGS)[number];

interface Scenario {
  name: string;
  /** One entry per `store.request` call: the cache key it requests. */
  keys: string[];
  /** One entry per `store.request` call: the controller it registers. */
  controllers: string[];
  /** Controllers to abort. */
  abort: string[];
}

const urlFor = (key: string) => `/api/${key}`;

/**
 * Expected behavior: a request for a cache key is only cancelled once every
 * controller registered for that cache key has aborted. A caller whose own
 * controller aborted sees an AbortError, but that must not cancel the request
 * for the callers that are still waiting on it.
 */
function expectationsFor(scenario: Scenario) {
  const aborted = new Set(scenario.abort);
  const keys = [...new Set(scenario.keys)];

  const cancelledKeys = new Set(
    keys.filter((key) =>
      scenario.keys.every(
        (k, i) => k !== key || aborted.has(scenario.controllers[i]!),
      ),
    ),
  );

  return {
    keys,
    cancelledKeys,
    outcomes: scenario.controllers.map((controller): Outcome =>
      aborted.has(controller) ? 'aborted' : 'resolved',
    ),
  };
}

const SCENARIOS: Record<string, Scenario[]> = {
  'same cache key': [
    {
      name: 'only the first controller is aborted',
      keys: ['rows', 'rows', 'rows'],
      controllers: ['a', 'b', 'c'],
      abort: ['a'],
    },
    {
      name: 'only the last controller is aborted',
      keys: ['rows', 'rows', 'rows'],
      controllers: ['a', 'b', 'c'],
      abort: ['c'],
    },
    {
      name: 'only a middle controller is aborted',
      keys: ['rows', 'rows', 'rows'],
      controllers: ['a', 'b', 'c'],
      abort: ['b'],
    },
    {
      name: 'all controllers are aborted',
      keys: ['rows', 'rows', 'rows'],
      controllers: ['a', 'b', 'c'],
      abort: ['a', 'b', 'c'],
    },
    {
      name: 'only the first controller is NOT aborted',
      keys: ['rows', 'rows', 'rows'],
      controllers: ['a', 'b', 'c'],
      abort: ['b', 'c'],
    },
    {
      name: 'two requests share a controller and it is aborted',
      keys: ['rows', 'rows'],
      controllers: ['shared', 'shared'],
      abort: ['shared'],
    },
    {
      name: 'two requests share an aborted controller, a third has its own',
      keys: ['rows', 'rows', 'rows'],
      controllers: ['shared', 'shared', 'own'],
      abort: ['shared'],
    },
    {
      name: 'two requests share a controller, a third has its own, all aborted',
      keys: ['rows', 'rows', 'rows'],
      controllers: ['shared', 'shared', 'own'],
      abort: ['shared', 'own'],
    },
  ],
  'different cache keys (regression)': [
    {
      name: 'all controllers are aborted',
      keys: ['rows-1', 'rows-2', 'rows-3'],
      controllers: ['a', 'b', 'c'],
      abort: ['a', 'b', 'c'],
    },
    {
      name: 'only the first controller is aborted',
      keys: ['rows-1', 'rows-2', 'rows-3'],
      controllers: ['a', 'b', 'c'],
      abort: ['a'],
    },
  ],
  'one controller across different cache keys': [
    {
      name: 'the shared controller is aborted',
      keys: ['rows', 'count'],
      controllers: ['shared', 'shared'],
      abort: ['shared'],
    },
    {
      name: 'the shared controller is not aborted',
      keys: ['rows', 'count'],
      controllers: ['shared', 'shared'],
      abort: [],
    },
    {
      name: 'the shared controller is aborted but one key has another live controller',
      keys: ['rows', 'count', 'rows'],
      controllers: ['shared', 'shared', 'own'],
      abort: ['shared'],
    },
  ],
};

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
        url: urlFor(key),
        method: 'GET',
        controller,
      } as Parameters<Store['request']>[0]),
    );
  }

  for (const [group, scenarios] of Object.entries(SCENARIOS)) {
    module(group, function () {
      for (const scenario of scenarios) {
        for (const timing of TIMINGS) {
          test(`${scenario.name} (${timing})`, async function (assert) {
            await runScenario(assert, scenario, timing);
          });
        }
      }
    });
  }

  async function runScenario(
    assert: Assert,
    scenario: Scenario,
    timing: Timing,
  ) {
    const expected = expectationsFor(scenario);
    const controllers = new Map(
      scenario.controllers.map((name) => [name, new AbortController()]),
    );

    const futures = scenario.keys.map((key, i) =>
      request(key, controllers.get(scenario.controllers[i]!)!),
    );

    if (timing === 'in-flight') await tick();
    for (const name of scenario.abort) controllers.get(name)!.abort();

    await tick();
    network.respondAll();

    assert.deepEqual(
      await Promise.all(futures.map((future) => future.outcome())),
      expected.outcomes,
      'each caller only sees an abort when its own controller aborted',
    );

    for (const key of expected.keys) {
      const calls = network.callsFor(urlFor(key));

      if (expected.cancelledKeys.has(key)) {
        assert.true(
          calls.every((call) => call.status === 'aborted'),
          `${key}: every controller aborted, so the request was cancelled (${describe(calls)})`,
        );
      } else {
        assert.strictEqual(
          calls.length,
          1,
          `${key}: requests were deduped into one network call`,
        );
        assert.deepEqual(
          calls.map((call) => call.status),
          ['resolved'],
          `${key}: a live controller remained, so the request was not cancelled`,
        );
      }
    }

    // A fresh request for any of the keys must settle and not hang on a
    // request that was cancelled out from under it.
    const followUps = expected.keys.map((key) =>
      request(key, new AbortController()),
    );
    await tick();
    network.respondAll();

    assert.deepEqual(
      await Promise.all(followUps.map((future) => future.outcome())),
      expected.keys.map((): Outcome => 'resolved'),
      'follow-up requests for the same keys resolve',
    );
  }

  /**
   * The production report: a component registers a controller that aborts
   * when it is torn down, and a second component asks for the same cache key
   * after the first has already aborted. The second request must not be
   * attached to the aborted one and left hanging.
   */
  module('a new request arrives after the first was aborted', function () {
    for (const timing of TIMINGS) {
      test(`same cache key (${timing})`, async function (assert) {
        const first = new AbortController();
        const second = new AbortController();

        const firstFuture = request('rows', first);
        if (timing === 'in-flight') await tick();
        first.abort();

        const secondFuture = request('rows', second);
        await tick();
        network.respondAll();

        assert.strictEqual(
          await firstFuture.outcome(),
          'aborted',
          'the first caller sees its abort',
        );
        assert.strictEqual(
          await secondFuture.outcome(),
          'resolved',
          'the second caller still gets a response',
        );
      });

      test(`same cache key, aborted while a later request is queued (${timing})`, async function (assert) {
        const first = new AbortController();
        const second = new AbortController();

        const firstFuture = request('rows', first);
        if (timing === 'in-flight') await tick();
        const secondFuture = request('rows', second);
        first.abort();

        // The table re-runs: the second consumer re-requests with a new controller.
        second.abort();
        const thirdFuture = request('rows', new AbortController());
        await tick();
        network.respondAll();

        assert.deepEqual(
          [
            await firstFuture.outcome(),
            await secondFuture.outcome(),
            await thirdFuture.outcome(),
          ],
          ['aborted', 'aborted', 'resolved'],
          'only the request with a live controller resolves',
        );
      });
    }
  });
});

function describe(calls: { id: number; status: string }[]) {
  return (
    calls.map((call) => `#${call.id} ${call.status}`).join(', ') || 'no calls'
  );
}
