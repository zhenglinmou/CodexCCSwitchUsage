import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { readComposerModelSelection } from '../src/injector-script.mjs';
import { readTargetSelection } from '../src/target-session.mjs';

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

test('selection reads are isolated, bounded, and close their one-shot socket on rejection', async () => {
  const client = {
    closed: false,
    async evaluate(expression) {
      if (expression.includes('location.href ===')) return true;
      return { model: 'ccs-zlm/gpt-6.1-sol', conversationId: 'chat-a', credential: 'never-return' };
    },
    close() { this.closed = true; },
  };
  const selection = await readTargetSelection({ webSocketDebuggerUrl: 'ws://main' }, '__TEST__', async () => client);
  assert.deepEqual(selection, { model: 'ccs-zlm/gpt-6.1-sol', conversationId: 'chat-a' });
  assert.equal(client.closed, true);
  client.closed = false;
  client.evaluate = async () => false;
  await assert.rejects(readTargetSelection({}, '__TEST__', async () => client), /身份校验/);
  assert.equal(client.closed, true);
});

function hostHarness() {
  const source = fs.readFileSync(new URL('../src/host.mjs', import.meta.url), 'utf8');
  const section = (start, end) => source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start)));
  const pending = [];
  const injected = [];
  const writes = [];
  const providers = new Map(['a', 'b'].map(id => [id, { id, name: id }]));
  const state = {
    selectedModel: 'ccs-a/gpt', selectedConversationId: 'chat-a', selectedProviderId: 'a',
    displaySelectionRevision: 1, currentProviderRefreshRevision: 0,
    lastPayload: { status: 'ok', providerId: 'a' }, lastProviderId: '', lastProviderSignature: '', lastQueryAt: 0,
    currentProviderRefreshPending: false, currentProviderRefreshForcePending: false,
    currentProviderRefreshInjectPending: false, currentProviderRefreshPromise: null, currentProviderQueryActive: false,
    stopped: false, CURRENT_PROVIDER_REFRESH_MS: 300_000,
    repository: { getAggregation: () => ({}), getForModel: model => providers.get(/^ccs-(.)[/]/.exec(model)?.[1]) || null },
    hubService: {
      findProvider: id => providers.get(id),
      refreshProvider: id => new Promise((resolve, reject) => pending.push({ id, resolve, reject })),
    },
    syncHubProviders: () => ({ succeeded: true }),
    recentRequestInterest: { active: () => false },
    cancelRecentRequestsRefresh() {}, updateRecentRequestsState() {},
    syncRecentRequests() {}, requestRecentRequestsRefresh() {},
    providerRefreshSignature: provider => provider.id,
    currentProviderRefreshIntervalMs: () => 300_000,
    payloadWithRecentRequests: payload => payload,
    hubItemToUsagePayload: (provider, item) => ({ ...item, providerId: provider.id, providerName: provider.name }),
    writeUsageCache: payload => writes.push(payload.providerId),
    writeStatus() {}, scheduleCurrentProviderRefresh() {}, safeMessage: error => String(error),
  };
  state.requestTargetSync = async () => { injected.push(state.lastPayload.providerId); };
  vm.createContext(state);
  vm.runInContext(section('function getDisplayProvider()', 'function payloadWithRecentRequests(')
    + section('async function refreshCurrentProvider(', 'function openHubFromAction('), state);
  return { state, pending, injected, writes };
}

for (const lateFailure of [false, true]) {
  test(`switching suppliers starts the new balance immediately and rejects a late old ${lateFailure ? 'error' : 'balance'}`, async () => {
    const { state, pending, injected, writes } = hostHarness();
    const old = state.requestCurrentProviderRefresh(false, true);
    state.acceptSelection({ model: 'ccs-b/gpt', conversationId: 'chat-b' });
    assert.deepEqual(pending.map(item => item.id), ['a', 'b']);
    assert.equal(state.lastPayload.providerId, 'b');
    assert.equal(state.lastPayload.status, 'loading');
    const current = state.currentProviderRefreshPromise;
    pending[1].resolve({ status: 'ok', remaining: 42 });
    await current;
    if (lateFailure) pending[0].reject(new Error('old supplier failed'));
    else pending[0].resolve({ status: 'ok', remaining: 999 });
    await old;
    assert.equal(state.lastPayload.providerId, 'b');
    assert.equal(state.lastPayload.remaining, 42);
    assert.equal(state.lastPayload.queryError, undefined);
    assert.deepEqual(injected, ['b', 'b'], 'loading and completed payloads both belong to the new supplier');
    assert.deepEqual(writes, ['b']);
  });
}

test('a model or chat change within the same supplier preserves its in-flight balance', async () => {
  const { state, pending, injected } = hostHarness();
  const active = state.requestCurrentProviderRefresh(true, true);
  state.acceptSelection({ model: 'ccs-a/another-model', conversationId: 'chat-b' });
  assert.equal(state.displaySelectionRevision, 1);
  assert.equal(pending.length, 1);
  pending[0].resolve({ status: 'ok', remaining: 17 });
  await active;
  assert.equal(state.lastPayload.remaining, 17);
  assert.deepEqual(injected, ['a', 'a']);
});

test('a loading balance cannot suppress the query after a selection handoff', async () => {
  const { state, pending } = hostHarness();
  state.lastProviderId = 'a';
  state.lastProviderSignature = 'a';
  state.lastQueryAt = Date.now();
  state.lastPayload = { providerId: 'a', status: 'loading' };
  const active = state.requestCurrentProviderRefresh(false, true);
  assert.equal(pending.length, 1);
  pending[0].resolve({ status: 'ok', remaining: 13 });
  await active;
  assert.equal(state.lastPayload.remaining, 13);
});

for (const lateFailure of [false, true]) {
  test(`recent calls keep the new supplier when an old ${lateFailure ? 'failure' : 'response'} arrives late`, async () => {
    const { state } = hostHarness();
    const source = fs.readFileSync(new URL('../src/host.mjs', import.meta.url), 'utf8');
    const calls = [];
    Object.assign(state, {
      RECENT_REQUEST_LIMIT: 10, AbortController, Date,
      recentRequestProviderId: 'a', recentRequests: [], recentRequestsSignature: '', recentRequestsLoading: false,
      recentRequestsSource: 'provider_log', recentRequestsPreciseCost: true, recentRequestsFetchedAt: '', recentRequestsMessage: '',
      recentRequestsRefreshController: null,
      REMOTE_RECENT_REQUEST_SOURCES: new Set(['provider_log']),
    });
    state.repository.getRecentRequests = () => [];
    state.hubService.queryRequestUsage = (id, options) => new Promise((resolve, reject) => calls.push({ id, options, resolve, reject }));
    vm.runInContext(source.slice(source.indexOf('function payloadWithRecentRequests('), source.indexOf('function wakeFallbackPoll(')), state);
    const old = state.refreshRecentRequests();
    assert.equal(calls[0].options.limit, 10);
    state.selectedModel = 'ccs-b/gpt';
    state.displaySelectionRevision += 1;
    state.lastPayload = { status: 'ok', providerId: 'b' };
    const current = state.refreshRecentRequests();
    calls[1].resolve({ source: 'provider_log', preciseCostAvailable: true, items: [{ model: 'supplier-b', inputTokens: 5 }] });
    await current;
    if (lateFailure) calls[0].reject(new Error('old request failed'));
    else calls[0].resolve({ source: 'provider_log', items: [{ model: 'supplier-a' }] });
    await old;
    assert.equal(state.recentRequestProviderId, 'b');
    assert.equal(state.lastPayload.providerId, 'b');
    assert.equal(state.lastPayload.recentRequests[0].model, 'supplier-b');
    assert.equal(state.lastPayload.recentRequestsLoading, false);
  });
}
