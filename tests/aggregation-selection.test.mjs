import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { buildInjectorScript, readComposerModelSelection } from '../src/injector-script.mjs';
import { acknowledgePageAction } from '../src/target-session.mjs';
import { currentProviderRefreshIntervalMs, RecentRequestInterestTracker, resolveComposerProviderId } from '../src/host-scheduling.mjs';

function picker(model, conversationId) {
  let fiber = { memoizedProps: { conversationId }, return: null };
  fiber = { memoizedProps: { model, models: [], onSelectModel() {} }, return: fiber };
  for (let index = 0; index < 50; index += 1) fiber = { memoizedProps: {}, return: fiber };
  const trigger = { '__reactFiber$test': fiber, getAttribute: () => null };
  return { trigger, footer: { querySelector: () => trigger } };
}

test('composer selection retains the exact aggregation prefix even when model labels are identical', () => {
  const first = picker('ccs-tyz/gpt-6.1-sol', 'chat-a');
  const second = picker('ccs-zlm/gpt-6.1-sol', 'chat-b');
  assert.deepEqual(readComposerModelSelection(first.footer), { model: 'ccs-tyz/gpt-6.1-sol', conversationId: 'chat-a' });
  assert.deepEqual(readComposerModelSelection(second.footer), { model: 'ccs-zlm/gpt-6.1-sol', conversationId: 'chat-b' });
  assert.deepEqual(readComposerModelSelection(null), { model: '', conversationId: '' });
  second.trigger.getAttribute = key => key === 'aria-busy' ? 'true' : null;
  assert.deepEqual(readComposerModelSelection(second.footer), { model: '', conversationId: '' });
});

test('composer selection reads the committed React tree rather than an obsolete alternate', () => {
  const old = picker('ccs-tyz/gpt-6.1-sol', 'chat-a');
  const current = picker('ccs-zlm/gpt-6.1-sol', 'chat-a');
  const oldFiber = old.trigger.__reactFiber$test;
  const currentFiber = current.trigger.__reactFiber$test;
  oldFiber.alternate = currentFiber;
  let root = oldFiber;
  while (root.return) root = root.return;
  root.alternate = {};
  root.stateNode = { current: root.alternate };
  assert.equal(readComposerModelSelection(old.footer).model, 'ccs-zlm/gpt-6.1-sol');
});

test('an exact title acknowledgement captures only bounded, mounted composer state', async () => {
  const title = 'Codex\u2063\u2063pending';
  const document = { title };
  const window = { __TEST__: { getPageState(acknowledged) {
    assert.equal(acknowledged, true);
    return {
      epoch: '1234-test',
      selections: [
        { composerId: 1, model: 'ccs-a/gpt', conversationId: 'never-return' },
        { composerId: 2, model: 'ccs-b/gpt' },
        { composerId: 3, model: 'x'.repeat(257) },
      ],
      refreshes: [
        { composerId: 1, token: 5, model: 'ccs-a/gpt' },
        { composerId: 2, token: 6, model: 'ccs-b/gpt' },
        { composerId: 3, token: 7, model: 'ccs-c/gpt' },
      ],
      requests: { composerId: 2, token: 1, model: 'ccs-a/gpt' },
    };
  } } };
  const client = {
    closed: false,
    async evaluate(expression) {
      if (expression.includes('location.href ===')) return true;
      return vm.runInNewContext(expression, { document, window });
    },
    close() { this.closed = true; },
  };
  const target = { webSocketDebuggerUrl: 'ws://main' };
  const result = await acknowledgePageAction(target, title, '__TEST__', async () => client);
  assert.deepEqual([...result.pageState.selections], [[1, 'ccs-a/gpt'], [2, 'ccs-b/gpt']]);
  assert.deepEqual(result.pageState.refreshes.map(action => action.composerId), [1, 2]);
  assert.deepEqual(result.pageState.requests, { composerId: 2, token: 1, model: 'ccs-b/gpt' });
  assert.equal(document.title, 'Codex');
  assert.equal(client.closed, true);

  client.closed = false;
  client.evaluate = async () => false;
  await assert.rejects(acknowledgePageAction(target, title, '__TEST__', async () => client), /身份校验/);
  assert.equal(client.closed, true);
});

function section(source, start, end) {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from + start.length);
  assert.ok(from >= 0 && to > from);
  return source.slice(from, to);
}

test('each composer resolves cached balances locally and scopes history by its anchor and token', () => {
  const primary = { id: 1, selection: { model: 'ccs-a/gpt' } };
  const side = { id: 2, selection: { model: 'ccs-b/gpt' } };
  const state = {
    primary,
    routes: new Map([['a', 'a'], ['b', 'b'], ['c', 'c']]),
    defaultProviderId: 'a',
    balances: new Map([
      ['a', { providerId: 'a', remaining: 17 }],
      ['b', { providerId: 'b', remaining: 42 }],
      ['c', { providerId: 'c', providerName: 'Cold supplier', status: 'loading' }],
    ]),
    popoverAnchor: side,
    popoverMode: 'requests',
    requestRefreshToken: 3,
    recentRequests: { providerId: 'b', composerId: 2, token: 3, recentRequests: ['side-history'] },
  };
  const unknownSelection = { status: 'error' };
  const functions = section(buildInjectorScript(), 'function composerBalance(', 'function focusPopover(');
  const { composerBalance, popoverBalance } = vm.runInNewContext(
    functions + '\n({ composerBalance, popoverBalance })',
    { state, resolveComposerProviderId, unknownSelection },
  );
  assert.equal(composerBalance(primary).remaining, 17);
  assert.equal(composerBalance(side).remaining, 42);
  assert.equal(popoverBalance().recentRequests[0], 'side-history');

  side.selection.model = 'ccs-c/gpt';
  assert.equal(composerBalance(side).providerName, 'Cold supplier');
  assert.equal(composerBalance(side).status, 'loading');
  assert.equal(popoverBalance().recentRequests, undefined);
  assert.equal(composerBalance(primary).remaining, 17);
  side.selection.model = 'ccs-unknown/gpt';
  assert.strictEqual(composerBalance(side), unknownSelection);
  side.selection.model = 'gpt';
  assert.equal(composerBalance(side).remaining, 17);
});

function hostHarness() {
  const source = fs.readFileSync(new URL('../src/host.mjs', import.meta.url), 'utf8');
  const providers = new Map(['a', 'b', 'c'].map(id => [id, { id, name: id }]));
  const balances = new Map();
  const balanceCalls = [];
  const recentCalls = [];
  const localReads = [];
  const state = {
    routes: new Map([['a', 'a'], ['b', 'b']]),
    defaultProvider: providers.get('a'),
    pageStates: new Map(),
    recentRequestInterest: new RecentRequestInterestTracker(),
    balanceRefreshes: new Map(), balanceRetryAt: new Map(), currentProviderRefreshTimer: null,
    cachedUsage: null, cachedProviderSignature: '', lastPayload: null,
    RECENT_REQUEST_LIMIT: 10, CURRENT_PROVIDER_REFRESH_MS: 300_000,
    REMOTE_RECENT_REQUEST_SOURCES: new Set(['provider_log']),
    stopped: false, Date, AbortController,
    setTimeout() {}, clearTimeout() {},
    repository: { getRecentRequests(id) { localReads.push(id); return []; } },
    hubService: {
      findProvider: id => providers.get(id),
      getFooterBalance: id => balances.get(id),
      refreshProvider: id => new Promise((resolve, reject) => balanceCalls.push({ id, resolve, reject })),
      queryRequestUsage: (id, options) => new Promise((resolve, reject) => recentCalls.push({ id, options, resolve, reject })),
    },
    resolveComposerProviderId, currentProviderRefreshIntervalMs,
    providerRefreshSignature: provider => provider?.id,
    hubItemToUsagePayload: (provider, item) => ({ ...item, providerId: provider.id }),
    normalizedRecentRequest: item => item,
    writeStatus() {}, writeUsageCache() {}, requestTargetSync() {}, safeMessage: error => String(error),
  };
  vm.createContext(state);
  vm.runInContext(section(source, 'function resolveProviderId(', 'function normalizedRecentRequest(')
    + section(source, 'function updateRecentRequestsState(', 'function wakeFallbackPoll(')
    + section(source, 'function requestCurrentProviderRefresh(', 'function openHubFromAction(')
    + section(source, 'function releasePage(', 'async function syncTargets('), state);
  return { state, balances, balanceCalls, recentCalls, localReads };
}

function composerState(selections, requests = null) {
  return { epoch: '1234-test', selections: new Map(selections), requests };
}

test('visible providers refresh concurrently, while an offscreen provider keeps its cached schedule', async () => {
  const { state, balances, balanceCalls } = hostHarness();
  state.acceptPageState('page', composerState([[1, 'ccs-a/gpt'], [2, 'ccs-b/gpt']]));
  state.scheduleCurrentProviderRefresh();
  await Promise.resolve();
  assert.deepEqual(balanceCalls.map(call => call.id), ['a', 'b']);
  const active = [...state.balanceRefreshes.values()].map(refresh => refresh.promise);

  const finish = (call, remaining) => {
    const payload = { status: 'ok', providerId: call.id, remaining };
    balances.set(call.id, { payload, lastAttemptAt: new Date().toISOString() });
    call.resolve(payload);
  };
  finish(balanceCalls[1], 42);
  await active[1];
  state.acceptPageState('page', composerState([[1, 'ccs-b/gpt']]));
  finish(balanceCalls[0], 999);
  await active[0];
  state.footerSnapshot();
  assert.equal(state.lastPayload.providerId, 'b');
  assert.equal(state.lastPayload.remaining, 42);
  assert.equal(balanceCalls.length, 2, 'the cached balance suppresses a duplicate query on return');
});

test('manual refreshes keep the originating composer and finish independently', async () => {
  const { state, balances, balanceCalls } = hostHarness();
  const selections = [[1, 'ccs-a/gpt'], [2, 'ccs-b/gpt']];
  state.acceptPageState('page', composerState(selections));
  const page = state.pageStates.get('page');
  state.refreshPageBalances(page, [
    { composerId: 1, token: 5, model: 'ccs-a/gpt' },
    { composerId: 2, token: 6, model: 'ccs-b/gpt' },
  ]);
  await Promise.resolve();
  const active = [...state.balanceRefreshes.values()].map(refresh => refresh.promise);
  const finish = async index => {
    const call = balanceCalls[index];
    const payload = { status: 'ok', providerId: call.id, remaining: 5 };
    balances.set(call.id, { payload, lastAttemptAt: new Date().toISOString() });
    call.resolve(payload);
    await active[index];
  };
  await finish(1);
  assert.deepEqual(Array.from(page.completedRefreshes, ([id, token]) => [id, token]), [[2, 6]]);
  await finish(0);
  assert.deepEqual(Array.from(page.completedRefreshes, ([id, token]) => [id, token]), [[2, 6], [1, 5]]);
});

for (const lateFailure of [false, true]) {
  test('changing the request popover anchor cancels the old query even when it returns late (' + (lateFailure ? 'error' : 'success') + ')', async () => {
    const { state, recentCalls, localReads } = hostHarness();
    const selections = [[1, 'ccs-a/gpt'], [2, 'ccs-b/gpt']];
    state.acceptPageState('page', composerState(selections));
    assert.deepEqual(localReads, [], 'without a popover no history is read');
    state.acceptPageState('page', composerState(selections, { composerId: 2, token: 1, model: 'ccs-b/gpt' }));
    state.acceptPageState('page', composerState(selections, { composerId: 1, token: 2, model: 'ccs-a/gpt' }));
    assert.deepEqual(localReads, ['b', 'a']);
    assert.deepEqual(recentCalls.map(call => call.id), ['b', 'a']);
    assert.equal(recentCalls[0].options.limit, 10);
    assert.equal(recentCalls[0].options.signal.aborted, true);

    recentCalls[1].resolve({ source: 'provider_log', items: [{ model: 'main-history' }] });
    if (lateFailure) recentCalls[0].reject(new Error('old request failed'));
    else recentCalls[0].resolve({ source: 'provider_log', items: [{ model: 'side-history' }] });
    await new Promise(resolve => setImmediate(resolve));
    const page = state.pageStates.get('page');
    assert.equal(page.recent.payload.composerId, 1);
    assert.equal(page.recent.payload.providerId, 'a');
    assert.equal(page.recent.payload.recentRequests[0].model, 'main-history');
    assert.equal(page.recent.payload.recentRequestsLoading, false);
    state.acceptPageState('page', composerState(selections));
    assert.equal(page.recent, null);
  });
}
