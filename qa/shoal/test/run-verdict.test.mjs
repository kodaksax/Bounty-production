/** A swarm that never reached the app must not pass for a clean run. */
import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';

import { errorReasons, testedNothing } from '../bin/lib/run-verdict.mjs';

describe('testedNothing', () => {
  it('is true when every agent errored, or none ran', () => {
    assert.equal(testedNothing({ total: 3, completed: 0, gaveUp: 0, errored: 3 }), true);
    assert.equal(testedNothing({ total: 0, completed: 0, gaveUp: 0, errored: 0 }), true);
    assert.equal(testedNothing(null), true);
  });

  it('is false once one agent used the app, even if it gave up', () => {
    assert.equal(testedNothing({ total: 3, completed: 0, gaveUp: 1, errored: 2 }), false);
    assert.equal(testedNothing({ total: 1, completed: 1, gaveUp: 0, errored: 0 }), false);
  });
});

describe('errorReasons', () => {
  const state = (agentId, status, lastThought) => ({ type: 'agent_state', state: { agentId, status, lastThought } });

  it('groups the final reason of each errored agent', () => {
    const events = [
      state('a', 'thinking', 'looking around'),
      state('a', 'error', 'error: 401 invalid key'),
      state('b', 'error', 'error: 401 invalid key'),
      state('c', 'done', 'finished'),
      { type: 'finding' },
    ];
    assert.deepEqual(errorReasons(events), [{ reason: 'error: 401 invalid key', count: 2 }]);
  });
});
