import fs from 'node:fs';
import path from 'node:path';
import { BrowserCallbackBroker } from './browser-callback-broker.mjs';
import { closeCdpHttpClient, isCodexTargetCandidate, listCdpTargets } from './cdp-client.mjs';
import { ProviderRepository } from './provider-repository.mjs';
import { ProviderRequestUsageEngine } from './provider-request-usage.mjs';
import { ProviderTemplateStore } from './provider-templates.mjs';
import { HubServer } from './hub-server.mjs';
import { currentProviderRefreshIntervalMs, RecentRequestInterestTracker, resolveComposerProviderId } from './host-scheduling.mjs';
import { ProviderQueryEngine } from './hub-provider-adapters.mjs';
import { hubItemToUsagePayload, HubService, safeHubMessage } from './hub-service.mjs';
import { buildInjectorScript, INJECTOR_VERSION, UPDATE_GLOBAL } from './injector-script.mjs';
import { KeyedBackoff } from './keyed-backoff.mjs';
import { decodePageActionQueue } from './page-action-channel.mjs';
import { isProcessAlive, ProcessExitMonitor } from './process-lifecycle.mjs';
import { getDefaultDatabasePath } from './platform.mjs';
import { secureAtomicWriteFileSync, secureMkdirSync, secureWriteFileSync } from './secure-files.mjs';
import { acknowledgePageAction, installTargetOnce, settleTargetOperations } from './target-session.mjs';

const DATABASE_WATCH_DEBOUNCE_MS = 100;
const CURRENT_PROVIDER_REFRESH_MS = 300_000;
const WATCHER_RETRY_MS = 1_000;
const PAGE_ACTION_POLL_MS = 1_000;
const AGGREGATION_PAGE_ACTION_POLL_MS = 250;
const DATABASE_AUDIT_MS = 60_000;
const INJECTOR_AUDIT_MS = 300_000;
const STATUS_HEARTBEAT_MS = 300_000;
const HUB_RETRY_MS = 5_000;
const RECENT_REQUEST_LIMIT = 10;
const CODEX_PROCESS_POLL_MS = 1_000;
const REMOTE_RECENT_REQUEST_SOURCES = new Set(['provider_log', 'provider_account_log', 'openai_codex_session']);
const REMOTE_RECENT_REQUEST_REFRESH_DEBOUNCE_MS = 750;
const MAX_USAGE_CACHE_BYTES = 1_000_000;

function readLocalVersion(relativePath) {
  try {
    const value = JSON.parse(fs.readFileSync(new URL(relativePath, import.meta.url), 'utf8'));
    return String(value?.version || '').slice(0, 32);
  } catch {
    return '';
  }
}

const APP_VERSION = readLocalVersion('../package.json');
const EXPECTED_COMPANION_VERSION = readLocalVersion('../browser-companion/manifest.json');
const HOST_STARTED_AT = new Date().toISOString();

function parseArgs(argv) {
  const result = { port: 0, database: getDefaultDatabasePath(), runtimeDir: path.join(process.cwd(), 'runtime'), codexPid: 0 };
  for (let index = 0; index < argv.length; index += 1) {
    const option = argv[index];
    const value = argv[index + 1];
    if (option === '--port') { result.port = Number(value); index += 1; }
    else if (option === '--database') { result.database = value; index += 1; }
    else if (option === '--runtime-dir') { result.runtimeDir = value; index += 1; }
    else if (option === '--codex-pid') { result.codexPid = Number(value); index += 1; }
    else throw new Error(`Unknown host argument: ${option}`);
  }
  if (!Number.isInteger(result.port) || result.port < 1 || result.port > 65_535) throw new Error('A valid CDP port is required.');
  if (!Number.isInteger(result.codexPid) || result.codexPid <= 0) throw new Error('A live Codex root PID is required.');
  if (!String(result.database || '').trim()) throw new Error('A CCSwitch database path is required.');
  if (!String(result.runtimeDir || '').trim()) throw new Error('A runtime directory is required.');
  return result;
}

const args = parseArgs(process.argv.slice(2));
if (!isProcessAlive(args.codexPid)) throw new Error(`Codex root process ${args.codexPid} is not running.`);
secureMkdirSync(args.runtimeDir);
const statusPath = path.join(args.runtimeDir, 'status.json');
const pidPath = path.join(args.runtimeDir, 'host.pid');
const cachePath = path.join(args.runtimeDir, 'usage-cache.json');
const repository = new ProviderRepository(args.database);
const browserBroker = new BrowserCallbackBroker();
const hubQueryEngine = new ProviderQueryEngine(repository, browserBroker);
const providerRequestUsageEngine = new ProviderRequestUsageEngine({
  browserBroker,
  codexSessionUsageOptions: { indexPath: path.join(args.runtimeDir, 'codex-session-index.json') },
});
const providerTemplateStore = new ProviderTemplateStore(path.join(args.runtimeDir, 'hub-template-bindings.json'));
const hubService = new HubService(repository, hubQueryEngine, {
  cachePath: path.join(args.runtimeDir, 'hub-cache.json'),
  requestUsageEngine: providerRequestUsageEngine,
  templateStore: providerTemplateStore,
});
const hubServer = new HubServer(hubService, {
  tokenPath: path.join(args.runtimeDir, 'hub-token'),
  companionTokenPath: path.join(args.runtimeDir, 'companion-token'),
  browserBroker,
  preferencesPath: path.join(args.runtimeDir, 'hub-preferences.json'),
  diagnostics: () => ({
    appVersion: APP_VERSION,
    injectorVersion: INJECTOR_VERSION,
    expectedCompanionVersion: EXPECTED_COMPANION_VERSION,
    codexProcessId: args.codexPid,
    hostProcessId: process.pid,
    cdpPort: args.port,
    connectedPages: mountedPages,
    connectionError: lastConnectionError,
    databaseWatch: Boolean(databaseWatcher),
    controlWatch: Boolean(controlWatcher),
    hubRunning: Boolean(hubServer.boundPort),
    hubPort: hubServer.boundPort || 0,
    startedAt: HOST_STARTED_AT,
  }),
});
const injectorScript = buildInjectorScript();
const targetInstallBackoff = new KeyedBackoff();

function readUsageCache() {
  try {
    const stats = fs.statSync(cachePath);
    if (!stats.isFile() || stats.size <= 0 || stats.size > MAX_USAGE_CACHE_BYTES) return null;
    const cached = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    const usage = cached?.usage;
    if (cached?.version !== 2 || !usage || usage.status !== 'ok' || !usage.providerId) return null;
    return { ...usage, providerSignature: String(cached.providerSignature || '') };
  } catch {
    return null;
  }
}

function writeUsageCache(payload, providerSignature = '') {
  const cachePayload = { ...payload };
  delete cachePayload.recentRequests;
  delete cachePayload.recentRequestsLoading;
  delete cachePayload.recentRequestsSource;
  delete cachePayload.recentRequestsPreciseCost;
  delete cachePayload.recentRequestsFetchedAt;
  delete cachePayload.recentRequestsMessage;
  try {
    secureAtomicWriteFileSync(cachePath, JSON.stringify({
      version: 2,
      providerSignature,
      usage: cachePayload,
    }), { encoding: 'utf8' });
    lastUsageCacheError = '';
    return true;
  } catch (error) {
    lastUsageCacheError = safeMessage(error);
    return false;
  }
}

let cachedUsage = readUsageCache();
let cachedProviderSignature = String(cachedUsage?.providerSignature || '');
if (cachedUsage) {
  try {
    const currentProvider = repository.getCurrent();
    const cacheMatchesCurrent = Boolean(
      currentProvider
      && cachedUsage.providerId === currentProvider.id
      && cachedProviderSignature
      && cachedProviderSignature === providerRefreshSignature(currentProvider)
    );
    if (!cacheMatchesCurrent) {
      cachedUsage = null;
      cachedProviderSignature = '';
    } else {
      cachedUsage = hubItemToUsagePayload(currentProvider, { status: 'ok', usage: cachedUsage });
    }
  } catch {
    cachedUsage = null;
    cachedProviderSignature = '';
  }
}
let lastPayload = cachedUsage || { status: 'loading', providerName: 'CCSwitch', message: '读取中…' };
const pageStates = new Map();
let routes = null;
let defaultProvider = null;
let stopped = false;
let stopReason = null;
let lastStatusWriteAt = 0;
let lastConnectionError = null;
let lastHubError = null;
let mountedPages = 0;
let mountedTargetIds = new Set();
let lastInjectorAuditAt = 0;
let lastFooterRevision = -1;
const recentActionSignatures = new Set();
const recentActionSignatureOrder = [];
let databaseWatcher = null;
let databaseWatchTimer = null;
let databaseChangeToken = repository.getChangeToken();
let lastDatabaseAuditAt = Date.now();
let controlWatcher = null;
let currentProviderRefreshTimer = null;
const balanceRefreshes = new Map();
const balanceRetryAt = new Map();
let targetSyncPromise = null;
let targetSyncPending = false;
let targetAuditPending = false;
let fallbackWake = null;
let lastHubStartAttemptAt = 0;
const recentRequestInterest = new RecentRequestInterestTracker();
let codexProcessMonitor = null;
let lastUsageCacheError = '';
let lastStatusSignature = '';

secureWriteFileSync(pidPath, String(process.pid), { encoding: 'utf8' });

function writeStatus(extra = {}) {
  const stopping = stopped || extra.running === false;
  const now = Date.now();
  const status = {
    running: !stopping,
    pid: stopping ? null : process.pid,
    codexProcessId: args.codexPid,
    port: args.port,
    provider: lastPayload.providerName || '',
    usageStatus: lastPayload.status || 'loading',
    error: lastPayload.queryError || (lastPayload.status === 'error' ? lastPayload.message || null : null),
    eventDrivenTargets: false,
    databaseWatch: stopping ? false : Boolean(databaseWatcher),
    controlWatch: stopping ? false : Boolean(controlWatcher),
    fallbackPollMs: WATCHER_RETRY_MS,
    databaseAuditMs: DATABASE_AUDIT_MS,
    targetAuditMs: INJECTOR_AUDIT_MS,
    pageActionPollMs: routes ? AGGREGATION_PAGE_ACTION_POLL_MS : PAGE_ACTION_POLL_MS,
    codexProcessPollMs: CODEX_PROCESS_POLL_MS,
    targetInstallFailures: targetInstallBackoff.failures,
    targetInstallRetryMs: targetInstallBackoff.remainingMs(),
    connectedPages: mountedPages,
    connectionError: lastConnectionError,
    hubRunning: stopping ? false : Boolean(hubServer.boundPort),
    hubPort: stopping ? null : (hubServer.boundPort || null),
    hubProviders: hubService.getSummary().providers,
    browserCompanion: stopping ? false : browserBroker.isConnected(),
    hubError: lastHubError,
    usageCacheError: lastUsageCacheError || null,
    updatedAt: new Date(now).toISOString(),
    stopReason,
    ...extra,
    ...(stopping ? {
      running: false,
      pid: null,
      databaseWatch: false,
      controlWatch: false,
      connectedPages: 0,
      hubRunning: false,
      hubPort: null,
      browserCompanion: false,
    } : {}),
  };
  const signature = JSON.stringify({ ...status, updatedAt: '' });
  if (!stopping && signature === lastStatusSignature && now - lastStatusWriteAt < STATUS_HEARTBEAT_MS) return true;
  try {
    secureAtomicWriteFileSync(statusPath, JSON.stringify(status, null, 2), { encoding: 'utf8' });
    lastStatusSignature = signature;
    lastStatusWriteAt = now;
    return true;
  } catch {
    return false;
  }
}

function safeMessage(error) {
  return safeHubMessage(error);
}

function providerRefreshSignature(provider) {
  return hubService.getProviderConfigurationFingerprint(provider);
}

function resolveProviderId(model) {
  return resolveComposerProviderId(model, routes, defaultProvider?.id || '');
}

function footerBalance(providerId) {
  const balance = hubService.getFooterBalance(providerId);
  if (balance && !balance.lastAttemptAt && cachedUsage?.providerId === providerId
    && defaultProvider?.id === providerId && cachedProviderSignature === providerRefreshSignature(defaultProvider)) {
    return { payload: cachedUsage, lastAttemptAt: cachedUsage.updatedAt };
  }
  return balance;
}

function footerSnapshot() {
  const ids = new Set(routes?.values());
  if (defaultProvider) ids.add(defaultProvider.id);
  const balances = new Map();
  for (const id of ids) {
    const balance = footerBalance(id);
    if (balance) balances.set(id, balance.payload);
  }
  const mainPage = pageStates.values().next().value;
  const model = mainPage?.selections.values().next().value;
  lastPayload = balances.get(resolveProviderId(model)) || {
    status: routes && !model ? 'loading' : 'error',
    providerName: routes ? '聚合模式' : 'CCSwitch',
    message: routes ? (model ? '当前模型未匹配到聚合供应商' : '') : '没有找到当前 Codex 供应商',
  };
  return {
    routes: routes ? [...routes] : null,
    defaultProviderId: defaultProvider?.id || '',
    balances: [...balances],
  };
}

function normalizedRecentRequest(item, defaults = {}) {
  const number = (value, fallback = 0) => {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
  };
  const optionalInteger = value => {
    if (value == null || value === '') return null;
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
  };
  const text = (value, maximum = 160) => String(value || '').replace(/\s+/g, ' ').trim().slice(0, maximum);
  const rawTotalCost = item?.totalCost ?? item?.totalCostUsd;
  const totalCost = rawTotalCost == null || rawTotalCost === '' ? null : number(rawTotalCost, null);
  const costUnit = text(item?.costUnit || defaults.costUnit || 'USD', 24) || 'USD';
  const parsedStatusCode = optionalInteger(item?.statusCode);
  const statusCode = parsedStatusCode > 0 ? parsedStatusCode : null;
  const success = typeof item?.success === 'boolean'
    ? item.success
    : statusCode == null || (statusCode >= 200 && statusCode < 400);
  return {
    createdAt: text(item?.createdAt, 40),
    model: text(item?.model),
    requestModel: text(item?.requestModel),
    inputTokens: Math.trunc(number(item?.inputTokens, 0)),
    outputTokens: Math.trunc(number(item?.outputTokens, 0)),
    cacheReadTokens: Math.trunc(number(item?.cacheReadTokens, 0)),
    cacheCreationTokens: Math.trunc(number(item?.cacheCreationTokens, 0)),
    totalCost,
    totalCostUsd: costUnit.toUpperCase() === 'USD' ? totalCost : null,
    costUnit,
    costExact: item?.costExact === true || defaults.costExact === true,
    costSource: text(item?.costSource || defaults.costSource, 40),
    latencyMs: optionalInteger(item?.latencyMs),
    firstTokenMs: optionalInteger(item?.firstTokenMs),
    statusCode,
    success,
  };
}

function updateRecentRequestsState(recent, items, options = {}) {
  const payload = {
    composerId: recent.composerId,
    token: recent.token,
    providerId: recent.providerId,
    recentRequests: (Array.isArray(items) ? items : []).slice(0, RECENT_REQUEST_LIMIT)
      .map(item => normalizedRecentRequest(item, options)),
    recentRequestsLoading: options.loading === true,
    recentRequestsSource: options.source || '',
    recentRequestsPreciseCost: options.preciseCost === true,
    recentRequestsFetchedAt: options.fetchedAt || '',
    recentRequestsMessage: options.message ? safeMessage(options.message) : '',
  };
  const signature = JSON.stringify(payload);
  if (signature === recent.signature) return false;
  recent.payload = payload;
  recent.signature = signature;
  return true;
}

function syncLocalRecentRequests(recent, provider, options = {}) {
  const followsCodexLogin = provider?.followsCodexLogin === true;
  const items = provider && !followsCodexLogin ? repository.getRecentRequests(provider.id, RECENT_REQUEST_LIMIT) : [];
  return updateRecentRequestsState(recent, items, {
    source: followsCodexLogin ? 'openai_codex_session' : 'ccswitch_local',
    costExact: false,
    costSource: 'ccswitch_local',
    costUnit: 'USD',
    fetchedAt: String(items[0]?.createdAt || ''),
    ...options,
  });
}

function cancelRecentRequestsRefresh(page) {
  if (!page.recent) return false;
  clearTimeout(page.recent.timer);
  page.recent.controller?.abort(new Error('最近请求面板已切换或关闭'));
  page.recent = null;
  return true;
}

function syncRecentRequestProvider(page) {
  const request = page.requests;
  if (!request || !recentRequestInterest.has(page.id)) return cancelRecentRequestsRefresh(page);
  const providerId = resolveProviderId(request.model);
  const provider = hubService.findProvider(providerId);
  const matched = provider?.id === providerId ? provider : null;
  const configuration = providerRefreshSignature(matched);
  if (page.recent?.composerId === request.composerId && page.recent.token === request.token
    && page.recent.providerId === (matched?.id || '') && page.recent.configuration === configuration) return false;

  cancelRecentRequestsRefresh(page);
  const recent = { composerId: request.composerId, token: request.token, providerId: matched?.id || '', configuration };
  page.recent = recent;
  if (!matched) {
    updateRecentRequestsState(recent, [], { message: '当前会话没有可查询的供应商' });
    return true;
  }
  try {
    syncLocalRecentRequests(recent, matched, { loading: true });
  } catch {
    updateRecentRequestsState(recent, [], { loading: true });
  }
  void refreshRecentRequests(page, recent, matched);
  return true;
}

async function refreshRecentRequests(page, recent, provider) {
  if (page.recent !== recent || stopped) return;
  if (recent.controller) {
    recent.refreshAgain = true;
    return;
  }
  const controller = new AbortController();
  recent.controller = controller;
  recent.refreshAgain = false;
  try {
    const result = await hubService.queryRequestUsage(provider.id, { limit: RECENT_REQUEST_LIMIT, signal: controller.signal });
    if (controller.signal.aborted || page.recent !== recent) return;
    updateRecentRequestsState(recent, result?.items, {
      source: String(result?.source || 'ccswitch_local'),
      preciseCost: result?.preciseCostAvailable === true,
      fetchedAt: String(result?.fetchedAt || new Date().toISOString()),
      message: String(result?.message || ''),
    });
  } catch (error) {
    if (controller.signal.aborted || page.recent !== recent) return;
    const message = safeMessage(error);
    try {
      syncLocalRecentRequests(recent, provider, { message: provider.followsCodexLogin
        ? '无法读取 Codex 官方会话：' + message
        : '第三方逐请求用量查询失败，显示 CCSwitch 本地估算：' + message });
    } catch {
      updateRecentRequestsState(recent, [], { message: '逐请求用量查询失败：' + message });
    }
  } finally {
    recent.controller = null;
    if (page.recent === recent && !stopped) {
      requestTargetSync({ audit: true });
      if (recent.refreshAgain) void refreshRecentRequests(page, recent, provider);
    }
  }
}

function syncRecentRequestsAfterDatabaseChange() {
  let changed = false;
  for (const page of pageStates.values()) {
    if (syncRecentRequestProvider(page)) {
      changed = true;
      continue;
    }
    const recent = page.recent;
    const provider = hubService.findProvider(recent?.providerId);
    if (!provider || !recent) continue;
    if (REMOTE_RECENT_REQUEST_SOURCES.has(recent.payload?.recentRequestsSource)) {
      clearTimeout(recent.timer);
      recent.timer = setTimeout(() => refreshRecentRequests(page, recent, provider), REMOTE_RECENT_REQUEST_REFRESH_DEBOUNCE_MS);
    } else if (!recent.controller) {
      try { changed = syncLocalRecentRequests(recent, provider) || changed; } catch {}
    }
  }
  return changed;
}

function wakeFallbackPoll() {
  fallbackWake?.();
}

async function waitForFallbackPoll(delayMs) {
  await new Promise(resolve => {
    let timer = null;
    const finish = () => {
      if (timer) clearTimeout(timer);
      if (fallbackWake === finish) fallbackWake = null;
      resolve();
    };
    fallbackWake = finish;
    timer = setTimeout(finish, Math.max(250, delayMs));
  });
}

function requestCurrentProviderRefresh(providerId, force = false) {
  if (!providerId || stopped) return Promise.resolve();
  const active = balanceRefreshes.get(providerId);
  if (active) {
    active.trailing ||= force;
    return active.promise;
  }

  const refresh = { trailing: false };
  const run = async () => {
    do {
      refresh.trailing = false;
      try {
        const provider = hubService.findProvider(providerId);
        if (provider?.id !== providerId || stopped) return;
        const signature = providerRefreshSignature(provider);
        const item = await hubService.refreshProvider(provider.id);
        if (stopped) return;
        const current = hubService.findProvider(providerId);
        if (!item || providerRefreshSignature(current) !== signature) continue;
        balanceRetryAt.delete(providerId);
        const payload = hubItemToUsagePayload(provider, item);
        if (payload.status === 'ok' && defaultProvider?.id === providerId) {
          writeUsageCache(payload, signature);
          // Hub owns the live cache now. The startup fallback is a single migration read.
          cachedUsage = null;
        }
      } catch (error) {
        balanceRetryAt.set(providerId, Date.now() + 60_000);
        writeStatus({ error: safeMessage(error) });
      }
    } while (refresh.trailing);
  };

  refresh.promise = Promise.resolve().then(run).finally(() => {
    balanceRefreshes.delete(providerId);
    if (stopped) return;
    requestTargetSync({ audit: true });
    scheduleCurrentProviderRefresh();
  });
  balanceRefreshes.set(providerId, refresh);
  return refresh.promise;
}

function scheduleCurrentProviderRefresh() {
  clearTimeout(currentProviderRefreshTimer);
  currentProviderRefreshTimer = null;
  if (stopped) return;

  const selectedIds = new Set();
  if (routes) {
    for (const page of pageStates.values()) {
      for (const model of page.selections.values()) selectedIds.add(resolveProviderId(model));
    }
  } else if (defaultProvider) selectedIds.add(defaultProvider.id);
  const now = Date.now();
  let nextDue = Infinity;
  for (const id of selectedIds) {
    const provider = hubService.findProvider(id);
    if (!provider || provider.id !== id || balanceRefreshes.has(id)) continue;
    const timestamp = Date.parse(footerBalance(id)?.lastAttemptAt || '');
    const lastAttempt = Number.isFinite(timestamp) ? Math.min(now, timestamp) : 0;
    const interval = currentProviderRefreshIntervalMs(provider, CURRENT_PROVIDER_REFRESH_MS);
    const dueAt = Math.max(lastAttempt + interval, balanceRetryAt.get(id) || 0);
    if (dueAt <= now) void requestCurrentProviderRefresh(id);
    else nextDue = Math.min(nextDue, dueAt);
  }
  if (Number.isFinite(nextDue)) currentProviderRefreshTimer = setTimeout(scheduleCurrentProviderRefresh, Math.max(1_000, nextDue - now));
}

function openHubFromAction() {
  try {
    hubServer.open();
    lastHubError = null;
  } catch (error) {
    lastHubError = safeMessage(error);
    writeStatus({ hubError: lastHubError });
  }
}

async function ensureHubServer(force = false) {
  if (hubServer.boundPort) return true;
  const now = Date.now();
  if (!force && now - lastHubStartAttemptAt < HUB_RETRY_MS) return false;
  lastHubStartAttemptAt = now;
  const previousError = lastHubError;
  try {
    await hubServer.start();
    lastHubError = null;
    if (previousError) writeStatus({ hubError: null });
    return true;
  } catch (error) {
    lastHubError = safeMessage(error);
    if (lastHubError !== previousError) writeStatus({ hubError: lastHubError });
    return false;
  }
}

function actionSignature(action, targetId = '') {
  return action ? `${targetId}:${action.action}:${action.token}:${action.requestedAt}` : '';
}

function acceptAction(action, targetId = '') {
  const signature = actionSignature(action, targetId);
  if (!signature || recentActionSignatures.has(signature)) return false;
  recentActionSignatures.add(signature);
  recentActionSignatureOrder.push(signature);
  while (recentActionSignatureOrder.length > 64) {
    recentActionSignatures.delete(recentActionSignatureOrder.shift());
  }
  return true;
}

function releasePage(targetId) {
  const page = pageStates.get(targetId);
  if (page) cancelRecentRequestsRefresh(page);
  pageStates.delete(targetId);
  recentRequestInterest.close(targetId);
}

function acceptPageState(targetId, snapshot) {
  if (!snapshot) return false;
  let page = pageStates.get(targetId);
  if (page?.epoch !== snapshot.epoch) {
    releasePage(targetId);
    page = { id: targetId, epoch: snapshot.epoch, completedRefreshes: new Map(), recent: null };
    pageStates.set(targetId, page);
  }
  page.selections = snapshot.selections;
  for (const id of page.completedRefreshes.keys()) {
    if (!page.selections.has(id)) page.completedRefreshes.delete(id);
  }
  const request = snapshot.requests;
  if (!request) recentRequestInterest.close(targetId);
  else if (page.requests?.token !== request.token || page.requests.composerId !== request.composerId
    || page.requests.model !== request.model) recentRequestInterest.open(targetId);
  page.requests = request;
  return syncRecentRequestProvider(page);
}

function refreshPageBalances(page, refreshes) {
  for (const { composerId, model, token } of refreshes) {
    const providerId = resolveProviderId(model);
    void requestCurrentProviderRefresh(providerId, true).then(() => {
      if (pageStates.get(page.id) !== page || !page.selections.has(composerId) || stopped) return;
      page.completedRefreshes.set(composerId, Math.max(token, page.completedRefreshes.get(composerId) || 0));
      requestTargetSync({ audit: true });
    });
  }
}

async function syncTargets({ audit = true } = {}) {
  const allTargets = await listCdpTargets(args.port);
  const targets = allTargets.filter(target => isCodexTargetCandidate(target) && target.webSocketDebuggerUrl);
  const targetIds = new Set(targets.map(target => target.id));
  const targetIdentityChanged = targetIds.size !== mountedTargetIds.size
    || [...targetIds].some(id => !mountedTargetIds.has(id));
  for (const id of pageStates.keys()) {
    if (!targetIds.has(id)) releasePage(id);
  }
  recentRequestInterest.retain(targetIds);
  let recentChanged = false;
  for (const page of pageStates.values()) {
    if (!recentRequestInterest.has(page.id)) recentChanged = cancelRecentRequestsRefresh(page) || recentChanged;
  }

  if (targets.length === 0) {
    mountedPages = 0;
    mountedTargetIds = new Set();
    scheduleCurrentProviderRefresh();
    throw new Error('没有找到 Codex 主页面');
  }

  const markedActions = targets.map(target => ({ target, actions: decodePageActionQueue(target.title) }))
    .filter(item => item.actions.length > 0);
  const acknowledgements = await settleTargetOperations(markedActions,
    ({ target }) => acknowledgePageAction(target, target.title, UPDATE_GLOBAL));
  const acknowledgementFailure = acknowledgements.find(result => result.status === 'rejected');
  let actionAccepted = false;
  markedActions.forEach(({ target, actions }, index) => {
    const result = acknowledgements[index];
    if (result.status !== 'fulfilled' || !result.value) return;
    const snapshot = result.value.pageState;
    recentChanged = acceptPageState(target.id, snapshot) || recentChanged;
    const accepted = actions.filter(action => acceptAction(action, target.id));
    actionAccepted ||= accepted.length > 0;
    for (const action of accepted) {
      if (action.action === 'refresh' && snapshot) refreshPageBalances(pageStates.get(target.id), snapshot.refreshes);
      if (action.action === 'open-hub') openHubFromAction();
    }
  });
  if (actionAccepted) targetInstallBackoff.reset();
  if (markedActions.length) scheduleCurrentProviderRefresh();

  const footerRevision = hubService.revision;
  const cacheChangedForAction = actionAccepted && footerRevision !== lastFooterRevision;
  if (!audit && !targetIdentityChanged && !recentChanged && !cacheChangedForAction) {
    mountedPages = targets.length;
    if (acknowledgementFailure) throw acknowledgementFailure.reason;
    if (actionAccepted) {
      footerSnapshot();
      writeStatus();
    }
    return { installed: false, deferred: false };
  }

  const targetSignature = [...targetIds].sort().join('|');
  if (markedActions.length === 0 && !targetInstallBackoff.isReady(targetSignature)) {
    return { installed: false, deferred: true };
  }

  const commonPayload = footerSnapshot();
  const results = await settleTargetOperations(targets, target => {
    const page = pageStates.get(target.id);
    return installTargetOnce(target, {
      globalName: UPDATE_GLOBAL,
      injectorVersion: INJECTOR_VERSION,
      injectorScript,
      payload: {
        ...commonPayload,
        recentRequests: page?.recent?.payload || null,
        completedRefreshes: page ? [...page.completedRefreshes] : [],
      },
    });
  });
  const failures = results.filter(result => result.status === 'rejected');
  mountedPages = results.length - failures.length;
  mountedTargetIds = new Set();
  lastInjectorAuditAt = Date.now();
  results.forEach((result, index) => {
    if (result.status !== 'fulfilled') return;
    const { id } = targets[index];
    mountedTargetIds.add(id);
    if (acceptPageState(id, result.value.pageState)) requestTargetSync({ audit: true });
  });
  scheduleCurrentProviderRefresh();
  if (failures.length) {
    targetInstallBackoff.fail(targetSignature);
    targetAuditPending = true;
    throw failures[0].reason;
  }
  lastFooterRevision = footerRevision;
  targetInstallBackoff.reset();
  if (acknowledgementFailure) throw acknowledgementFailure.reason;
  writeStatus();
  return { installed: true, deferred: false };
}

function requestTargetSync({ audit = false } = {}) {
  targetSyncPending = true;
  targetAuditPending ||= audit;
  if (targetSyncPromise) return targetSyncPromise;
  targetSyncPromise = (async () => {
    const previousMountedPages = mountedPages;
    const previousConnectionError = lastConnectionError;
    const previousTargetInstallFailures = targetInstallBackoff.failures;
    while (targetSyncPending && !stopped) {
      const currentAudit = targetAuditPending;
      targetSyncPending = false;
      targetAuditPending = false;
      try {
        const outcome = await syncTargets({ audit: currentAudit });
        if (outcome?.deferred) targetAuditPending = true;
        else lastConnectionError = null;
      } catch (error) {
        lastConnectionError = safeMessage(error);
        targetAuditPending ||= currentAudit;
      }
    }
    if (
      mountedPages !== previousMountedPages
      || lastConnectionError !== previousConnectionError
      || targetInstallBackoff.failures !== previousTargetInstallFailures
    ) {
      writeStatus({ connectedPages: mountedPages, connectionError: lastConnectionError });
    }
  })().finally(() => { targetSyncPromise = null; });
  return targetSyncPromise;
}

function syncHubProviders() {
  try {
    const synced = hubService.syncProviders();
    const nextRoutes = repository.getAggregation()?.routes || null;
    const nextDefault = repository.getCurrent();
    const changed = synced.changed || nextRoutes !== routes || nextDefault !== defaultProvider;
    routes = nextRoutes;
    defaultProvider = nextDefault;
    return { succeeded: true, changed, error: null };
  } catch (error) {
    return { succeeded: false, changed: false, error };
  }
}

function startDatabaseWatcher() {
  if (databaseWatcher) return;
  const filesByDirectory = new Map();
  for (const filename of [
    repository.databasePath,
    `${repository.databasePath}-wal`,
    `${repository.databasePath}-shm`,
    repository.liveStatePath,
    repository.settingsPath,
  ]) {
    const directory = path.dirname(filename);
    if (!filesByDirectory.has(directory)) filesByDirectory.set(directory, new Set());
    filesByDirectory.get(directory).add(path.basename(filename).toLowerCase());
  }
  const watchers = [];
  const group = { close: () => { for (const watcher of watchers) watcher.close(); } };
  const scheduleDatabaseSync = () => {
    if (databaseWatchTimer) clearTimeout(databaseWatchTimer);
    databaseWatchTimer = setTimeout(() => {
      databaseWatchTimer = null;
      const nextDatabaseChangeToken = repository.getChangeToken();
      if (nextDatabaseChangeToken === databaseChangeToken) {
        lastDatabaseAuditAt = Date.now();
        return;
      }
      const syncResult = syncHubProviders();
      if (!syncResult.succeeded) {
        lastDatabaseAuditAt = Date.now() - DATABASE_AUDIT_MS + WATCHER_RETRY_MS;
        writeStatus({ error: safeMessage(syncResult.error) });
        wakeFallbackPoll();
        return;
      }
      databaseChangeToken = nextDatabaseChangeToken;
      lastDatabaseAuditAt = Date.now();
      const recentRequestsChanged = syncRecentRequestsAfterDatabaseChange();
      if (syncResult.changed) scheduleCurrentProviderRefresh();
      if (syncResult.changed || recentRequestsChanged) requestTargetSync({ audit: true });
    }, DATABASE_WATCH_DEBOUNCE_MS);
  };
  try {
    for (const [directory, filenames] of filesByDirectory) {
      const watcher = fs.watch(directory, (_eventType, filename) => {
        if (filename && !filenames.has(String(filename).toLowerCase())) return;
        scheduleDatabaseSync();
      });
      watchers.push(watcher);
      watcher.on('error', () => {
        if (databaseWatcher !== group) return;
        group.close();
        databaseWatcher = null;
        wakeFallbackPoll();
      });
    }
    databaseWatcher = group;
  } catch {
    group.close();
    databaseWatcher = null;
  }
}

function startControlWatcher() {
  if (controlWatcher) return;
  const requestName = 'remount.request';
  const requestPath = path.join(args.runtimeDir, requestName);
  const consumeRequest = () => {
    try { fs.rmSync(requestPath, { force: true }); } catch {}
    requestTargetSync({ audit: true });
  };
  try {
    controlWatcher = fs.watch(args.runtimeDir, (_eventType, filename) => {
      if (String(filename || '').toLowerCase() === requestName) consumeRequest();
    });
    controlWatcher.on('error', () => {
      controlWatcher?.close();
      controlWatcher = null;
      wakeFallbackPoll();
    });
    if (fs.existsSync(requestPath)) consumeRequest();
  } catch {
    controlWatcher = null;
  }
}

function nextMaintenanceDelay() {
  const now = Date.now();
  const until = (lastAt, interval) => Math.max(250, interval - (now - lastAt));
  const injectorAuditDelay = targetAuditPending
    ? PAGE_ACTION_POLL_MS
    : until(lastInjectorAuditAt, INJECTOR_AUDIT_MS);
  return Math.min(
    databaseWatcher ? until(lastDatabaseAuditAt, DATABASE_AUDIT_MS) : WATCHER_RETRY_MS,
    controlWatcher ? injectorAuditDelay : WATCHER_RETRY_MS,
    routes ? AGGREGATION_PAGE_ACTION_POLL_MS : PAGE_ACTION_POLL_MS,
    injectorAuditDelay,
    until(lastStatusWriteAt, STATUS_HEARTBEAT_MS),
  );
}

async function loop() {
  const hubReady = await ensureHubServer(true);
  if (!hubReady && /\bEADDRINUSE\b/i.test(String(lastHubError || ''))) {
    throw new Error('Balance Hub 端口已被占用；拒绝启动第二个插件宿主');
  }
  const initialProviders = syncHubProviders();
  if (!initialProviders.succeeded) databaseChangeToken = null;
  await requestTargetSync({ audit: true });
  startDatabaseWatcher();
  startControlWatcher();
  writeStatus({ connectedPages: mountedPages, connectionError: lastConnectionError });
  scheduleCurrentProviderRefresh();
  while (!stopped) {
    await waitForFallbackPoll(nextMaintenanceDelay());
    if (stopped) break;
    const now = Date.now();
    const databaseAuditDue = !databaseWatcher || now - lastDatabaseAuditAt >= DATABASE_AUDIT_MS;
    let providersChanged = false;
    let recentRequestsChanged = false;
    if (databaseAuditDue) {
      const currentDatabaseChangeToken = repository.getChangeToken();
      if (currentDatabaseChangeToken !== databaseChangeToken) {
        const syncResult = syncHubProviders();
        if (syncResult.succeeded) {
          databaseChangeToken = currentDatabaseChangeToken;
          lastDatabaseAuditAt = now;
          providersChanged = syncResult.changed;
          recentRequestsChanged = syncRecentRequestsAfterDatabaseChange();
        } else {
          lastDatabaseAuditAt = now - DATABASE_AUDIT_MS + WATCHER_RETRY_MS;
          writeStatus({ error: safeMessage(syncResult.error) });
        }
      } else {
        lastDatabaseAuditAt = now;
      }
    }
    startDatabaseWatcher();
    startControlWatcher();
    const auditDue = now - lastInjectorAuditAt >= INJECTOR_AUDIT_MS;
    if (providersChanged) scheduleCurrentProviderRefresh();
    await Promise.allSettled([
      ensureHubServer(),
      requestTargetSync({ audit: auditDue || providersChanged || recentRequestsChanged }),
    ]);
    if (Date.now() - lastStatusWriteAt >= STATUS_HEARTBEAT_MS) {
      writeStatus({ connectedPages: mountedPages, connectionError: lastConnectionError });
    }
  }
}

function shutdown(reason = null) {
  if (stopped) return;
  stopReason = reason;
  stopped = true;
  const forceExitTimer = setTimeout(() => process.exit(0), 750);
  wakeFallbackPoll();
  codexProcessMonitor?.close();
  codexProcessMonitor = null;
  databaseWatcher?.close();
  databaseWatcher = null;
  controlWatcher?.close();
  controlWatcher = null;
  closeCdpHttpClient();
  mountedPages = 0;
  mountedTargetIds = new Set();
  const auxiliaryShutdown = Promise.allSettled([
    hubServer.close(),
    providerRequestUsageEngine.close(),
  ]);
  browserBroker.close();
  if (databaseWatchTimer) clearTimeout(databaseWatchTimer);
  for (const id of pageStates.keys()) releasePage(id);
  if (currentProviderRefreshTimer) clearTimeout(currentProviderRefreshTimer);
  repository.close();
  try { fs.rmSync(pidPath, { force: true }); } catch {}
  const stoppedStatus = {
    running: false,
    pid: null,
    databaseWatch: false,
    controlWatch: false,
    connectedPages: 0,
    hubRunning: false,
    hubPort: null,
    browserCompanion: false,
  };
  const writeStoppedStatus = () => {
    try { writeStatus(stoppedStatus); } catch {}
  };
  writeStoppedStatus();
  auxiliaryShutdown.finally(() => {
    writeStoppedStatus();
    clearTimeout(forceExitTimer);
    process.exit(0);
  });
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('uncaughtException', error => {
  shutdown(`uncaughtException: ${safeMessage(error)}`);
});
process.on('unhandledRejection', error => {
  shutdown(`unhandledRejection: ${safeMessage(error)}`);
});

codexProcessMonitor = new ProcessExitMonitor({
  processId: args.codexPid,
  intervalMs: CODEX_PROCESS_POLL_MS,
  onExit: () => shutdown('Codex root process exited'),
});
codexProcessMonitor.start();
if (!stopped) {
  writeStatus({ connectedPages: 0 });
  await loop();
}
