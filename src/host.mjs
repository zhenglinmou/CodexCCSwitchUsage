import fs from 'node:fs';
import path from 'node:path';
import { BrowserCallbackBroker } from './browser-callback-broker.mjs';
import { closeCdpHttpClient, isCodexTargetCandidate, listCdpTargets } from './cdp-client.mjs';
import { ProviderRepository } from './provider-repository.mjs';
import { ProviderRequestUsageEngine } from './provider-request-usage.mjs';
import { ProviderTemplateStore } from './provider-templates.mjs';
import { HubServer } from './hub-server.mjs';
import { currentProviderRefreshIntervalMs, RecentRequestInterestTracker } from './host-scheduling.mjs';
import { ProviderQueryEngine } from './hub-provider-adapters.mjs';
import { hubItemToUsagePayload, HubService, safeHubMessage } from './hub-service.mjs';
import { buildInjectorScript, INJECTOR_VERSION, UPDATE_GLOBAL } from './injector-script.mjs';
import { KeyedBackoff } from './keyed-backoff.mjs';
import { decodePageActionQueue } from './page-action-channel.mjs';
import { isProcessAlive, ProcessExitMonitor } from './process-lifecycle.mjs';
import { getDefaultDatabasePath } from './platform.mjs';
import { secureAtomicWriteFileSync, secureMkdirSync, secureWriteFileSync } from './secure-files.mjs';
import { acknowledgePageAction, installTargetOnce, readTargetSelection, settleTargetOperations } from './target-session.mjs';

const DATABASE_WATCH_DEBOUNCE_MS = 100;
const CURRENT_PROVIDER_REFRESH_MS = 300_000;
const WATCHER_RETRY_MS = 1_000;
const PAGE_ACTION_POLL_MS = 1_000;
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
if (cachedUsage) delete cachedUsage.providerSignature;
let lastPayload = cachedUsage || { status: 'loading', providerName: 'CCSwitch', message: '读取中…' };
let selectedModel = '';
let selectedConversationId = '';
let selectedProviderId = '';
let displaySelectionRevision = 0;
let currentProviderRefreshRevision = 0;
const cachedQueryAt = Date.parse(String(lastPayload.updatedAt || ''));
let lastProviderId = lastPayload.providerId || '';
let lastProviderSignature = cachedProviderSignature;
let lastQueryAt = Number.isFinite(cachedQueryAt) ? Math.min(Date.now(), cachedQueryAt) : 0;
let stopped = false;
let stopReason = null;
let lastStatusWriteAt = 0;
let lastConnectionError = null;
let lastHubError = null;
let mountedPages = 0;
let mountedTargetIds = new Set();
let lastInjectorAuditAt = 0;
const recentActionSignatures = new Set();
const recentActionSignatureOrder = [];
let databaseWatcher = null;
let databaseWatchTimer = null;
let databaseChangeToken = repository.getChangeToken();
let lastDatabaseAuditAt = Date.now();
let controlWatcher = null;
let currentProviderRefreshTimer = null;
let currentProviderRefreshPromise = null;
let currentProviderRefreshPending = false;
let currentProviderRefreshForcePending = false;
let currentProviderRefreshInjectPending = false;
let currentProviderQueryActive = false;
let targetSyncPromise = null;
let targetSyncPending = false;
let targetAuditPending = false;
let fallbackWake = null;
let lastHubStartAttemptAt = 0;
let recentRequestProviderId = '';
let recentRequests = [];
let recentRequestsSignature = '';
let recentRequestsLoading = false;
let recentRequestsSource = 'ccswitch_local';
let recentRequestsPreciseCost = false;
let recentRequestsFetchedAt = '';
let recentRequestsMessage = '';
let recentRequestsRefreshPromise = null;
let recentRequestsRefreshPending = false;
let recentRequestsRefreshController = null;
let remoteRecentRequestsRefreshTimer = null;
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
    eventDrivenTargets: false,
    databaseWatch: stopping ? false : Boolean(databaseWatcher),
    controlWatch: stopping ? false : Boolean(controlWatcher),
    fallbackPollMs: WATCHER_RETRY_MS,
    databaseAuditMs: DATABASE_AUDIT_MS,
    targetAuditMs: INJECTOR_AUDIT_MS,
    pageActionPollMs: PAGE_ACTION_POLL_MS,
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

function getDisplayProvider() {
  return repository.getForModel(selectedModel);
}

function displayPayload() {
  const aggregationEnabled = Boolean(repository.getAggregation());
  const provider = getDisplayProvider();
  const matches = provider && lastPayload.providerId === provider.id;
  return {
    ...(matches || !aggregationEnabled ? lastPayload : {
      status: provider ? 'loading' : 'error',
      providerId: provider?.id || '',
      providerName: provider?.name || '聚合模式',
      message: provider ? '读取中…' : selectedModel ? '当前模型未匹配到聚合供应商' : '正在识别当前对话供应商…',
      recentRequests: [],
    }),
    aggregationEnabled,
    selectionModel: aggregationEnabled ? selectedModel : '',
  };
}

function acceptSelection(selection) {
  const model = selection?.model || '';
  const conversationId = selection?.conversationId || '';
  const provider = repository.getForModel(model);
  const providerId = provider?.id || '';
  if (model === selectedModel && conversationId === selectedConversationId && providerId === selectedProviderId) return false;
  const providerChanged = providerId !== selectedProviderId;
  selectedModel = model;
  selectedConversationId = conversationId;
  selectedProviderId = providerId;
  if (providerChanged) {
    displaySelectionRevision += 1;
    cancelRecentRequestsRefresh();
    updateRecentRequestsState(null, []);
    if (lastPayload.providerId !== providerId) {
      lastPayload = {
        status: provider ? 'loading' : 'error', providerId, providerName: provider?.name || '聚合模式',
        message: provider ? '读取中…' : '当前模型未匹配到聚合供应商',
      };
    }
  }
  if (providerChanged || !currentProviderQueryActive) requestCurrentProviderRefresh(false, true);
  if (recentRequestInterest.active()) requestRecentRequestsRefresh();
  requestTargetSync({ audit: true });
  return true;
}

function payloadWithRecentRequests(payload) {
  const providerId = String(payload?.providerId || '');
  const matches = Boolean(providerId && providerId === recentRequestProviderId);
  return {
    ...payload,
    recentRequests: matches ? recentRequests : [],
    recentRequestsLoading: matches ? recentRequestsLoading : false,
    recentRequestsSource: matches ? recentRequestsSource : '',
    recentRequestsPreciseCost: matches ? recentRequestsPreciseCost : false,
    recentRequestsFetchedAt: matches ? recentRequestsFetchedAt : '',
    recentRequestsMessage: matches ? recentRequestsMessage : '',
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

function updateRecentRequestsState(provider, items, options = {}) {
  const providerId = String(provider?.id || '');
  const nextRequests = providerId
    ? (Array.isArray(items) ? items : []).slice(0, RECENT_REQUEST_LIMIT).map(item => normalizedRecentRequest(item, options))
    : [];
  const nextState = {
    providerId,
    requests: nextRequests,
    loading: options.loading === true,
    source: String(options.source || (providerId ? 'ccswitch_local' : '')),
    preciseCost: options.preciseCost === true,
    fetchedAt: String(options.fetchedAt || ''),
    message: options.message ? safeMessage(options.message) : '',
  };
  const nextSignature = JSON.stringify(nextState);
  if (nextSignature === recentRequestsSignature) return false;
  recentRequestProviderId = providerId;
  recentRequests = nextRequests;
  recentRequestsLoading = nextState.loading;
  recentRequestsSource = nextState.source;
  recentRequestsPreciseCost = nextState.preciseCost;
  recentRequestsFetchedAt = nextState.fetchedAt;
  recentRequestsMessage = nextState.message;
  recentRequestsSignature = nextSignature;

  if (providerId && String(lastPayload?.providerId || '') === providerId) {
    lastPayload = payloadWithRecentRequests(lastPayload);
    return true;
  }
  if (providerId && !lastPayload?.providerId && lastPayload?.status === 'loading') {
    lastPayload = payloadWithRecentRequests({
      ...lastPayload,
      providerId,
      providerName: provider.name,
      websiteUrl: provider.websiteUrl,
    });
    return true;
  }
  return false;
}

function syncRecentRequests(providerOverride = undefined, options = {}) {
  try {
    const provider = providerOverride === undefined ? getDisplayProvider() : providerOverride;
    const providerId = String(provider?.id || '');
    if (
      options.force !== true
      && providerId
      && providerId === recentRequestProviderId
      && REMOTE_RECENT_REQUEST_SOURCES.has(recentRequestsSource)
    ) return false;
    const followsCodexLogin = provider?.followsCodexLogin === true;
    const nextRequests = providerId && !followsCodexLogin ? repository.getRecentRequests(providerId, RECENT_REQUEST_LIMIT) : [];
    return updateRecentRequestsState(provider, nextRequests, {
      source: followsCodexLogin ? 'openai_codex_session' : 'ccswitch_local',
      preciseCost: false,
      costExact: false,
      costSource: 'ccswitch_local',
      costUnit: 'USD',
      loading: providerId === recentRequestProviderId && recentRequestsLoading,
      fetchedAt: String(nextRequests[0]?.createdAt || ''),
      message: '',
    });
  } catch {
    return false;
  }
}

function shouldRefreshRemoteRecentRequests() {
  return Boolean(
    recentRequestInterest.active()
    && recentRequestProviderId
    && REMOTE_RECENT_REQUEST_SOURCES.has(recentRequestsSource)
  );
}

function cancelRemoteRecentRequestsRefresh() {
  if (!remoteRecentRequestsRefreshTimer) return;
  clearTimeout(remoteRecentRequestsRefreshTimer);
  remoteRecentRequestsRefreshTimer = null;
}

function cancelRecentRequestsRefresh() {
  cancelRemoteRecentRequestsRefresh();
  recentRequestsRefreshPending = false;
  if (recentRequestsRefreshController && !recentRequestsRefreshController.signal.aborted) {
    recentRequestsRefreshController.abort(new Error('最近请求面板已关闭'));
  }
}

function scheduleRemoteRecentRequestsRefresh() {
  if (!shouldRefreshRemoteRecentRequests() || stopped) return;
  cancelRemoteRecentRequestsRefresh();
  remoteRecentRequestsRefreshTimer = setTimeout(() => {
    remoteRecentRequestsRefreshTimer = null;
    requestRecentRequestsRefresh();
  }, REMOTE_RECENT_REQUEST_REFRESH_DEBOUNCE_MS);
}

async function refreshRecentRequests() {
  let provider;
  const selectionRevision = displaySelectionRevision;
  try {
    provider = getDisplayProvider();
  } catch (error) {
    const payloadProvider = lastPayload?.providerId ? {
      id: lastPayload.providerId,
      name: lastPayload.providerName,
      websiteUrl: lastPayload.websiteUrl,
    } : null;
    updateRecentRequestsState(payloadProvider, recentRequests, {
      source: recentRequestsSource,
      preciseCost: recentRequestsPreciseCost,
      loading: false,
      fetchedAt: recentRequestsFetchedAt,
      message: safeMessage(error),
    });
    requestTargetSync({ audit: true });
    return;
  }
  if (!provider) {
    updateRecentRequestsState(null, [], { message: '没有找到当前 Codex 供应商' });
    lastPayload = payloadWithRecentRequests(lastPayload);
    requestTargetSync({ audit: true });
    return;
  }

  if (String(provider.id) !== recentRequestProviderId) syncRecentRequests(provider, { force: true });
  updateRecentRequestsState(provider, recentRequests, {
    source: recentRequestsSource,
    preciseCost: recentRequestsPreciseCost,
    loading: true,
    fetchedAt: recentRequestsFetchedAt,
    message: '',
  });
  requestTargetSync({ audit: true });

  const controller = new AbortController();
  recentRequestsRefreshController = controller;
  try {
    const syncResult = syncHubProviders();
    if (!syncResult.succeeded) throw syncResult.error;
    const result = await hubService.queryRequestUsage(provider.id, { limit: RECENT_REQUEST_LIMIT, signal: controller.signal });
    const currentProvider = getDisplayProvider();
    if (selectionRevision !== displaySelectionRevision || controller.signal.aborted
      || !currentProvider || String(currentProvider.id) !== String(provider.id)) return;
    if (provider.followsCodexLogin && (
      !currentProvider.followsCodexLogin
      || currentProvider.isProxyRoute !== provider.isProxyRoute
      || currentProvider.auth?.tokens?.account_id !== provider.auth?.tokens?.account_id
    )) return;
    updateRecentRequestsState(provider, result?.items, {
      source: String(result?.source || 'ccswitch_local'),
      preciseCost: result?.preciseCostAvailable === true,
      loading: false,
      fetchedAt: String(result?.fetchedAt || new Date().toISOString()),
      message: String(result?.message || ''),
    });
  } catch (error) {
    if (controller.signal.aborted || selectionRevision !== displaySelectionRevision) return;
    if (provider.followsCodexLogin) {
      updateRecentRequestsState(provider, [], {
        source: 'openai_codex_session',
        message: `无法读取 Codex 官方会话：${safeMessage(error)}`,
      });
      return;
    }
    try {
      const fallbackRows = repository.getRecentRequests(provider.id, RECENT_REQUEST_LIMIT);
      updateRecentRequestsState(provider, fallbackRows, {
        source: 'ccswitch_local',
        preciseCost: false,
        costExact: false,
        costSource: 'ccswitch_local',
        costUnit: 'USD',
        loading: false,
        fetchedAt: String(fallbackRows[0]?.createdAt || ''),
        message: `第三方逐请求用量查询失败，显示 CCSwitch 本地估算：${safeMessage(error)}`,
      });
    } catch (fallbackError) {
      updateRecentRequestsState(provider, recentRequests, {
        source: recentRequestsSource,
        preciseCost: recentRequestsPreciseCost,
        loading: false,
        fetchedAt: recentRequestsFetchedAt,
        message: `逐请求用量查询失败：${safeMessage(fallbackError || error)}`,
      });
    }
  } finally {
    if (recentRequestsRefreshController === controller) recentRequestsRefreshController = null;
    if (selectionRevision === displaySelectionRevision && String(provider.id) === recentRequestProviderId && recentRequestsLoading) {
      updateRecentRequestsState(provider, recentRequests, {
        source: recentRequestsSource,
        preciseCost: recentRequestsPreciseCost,
        loading: false,
        fetchedAt: recentRequestsFetchedAt,
        message: recentRequestsMessage,
      });
    }
    requestTargetSync({ audit: true });
  }
}

function requestRecentRequestsRefresh() {
  if (remoteRecentRequestsRefreshTimer) {
    clearTimeout(remoteRecentRequestsRefreshTimer);
    remoteRecentRequestsRefreshTimer = null;
  }
  recentRequestsRefreshPending = true;
  if (recentRequestsRefreshPromise) return recentRequestsRefreshPromise;
  recentRequestsRefreshPromise = (async () => {
    while (recentRequestsRefreshPending && !stopped) {
      recentRequestsRefreshPending = false;
      await refreshRecentRequests();
    }
  })().finally(() => { recentRequestsRefreshPromise = null; });
  return recentRequestsRefreshPromise;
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

function scheduleCurrentProviderRefresh(delayMs) {
  if (currentProviderRefreshTimer) clearTimeout(currentProviderRefreshTimer);
  if (stopped) return;
  currentProviderRefreshTimer = setTimeout(() => {
    currentProviderRefreshTimer = null;
    requestCurrentProviderRefresh(false, true);
  }, Math.max(1_000, delayMs));
}

async function refreshCurrentProvider(force = false) {
  let provider;
  const selectionRevision = displaySelectionRevision;
  try {
    provider = getDisplayProvider();
  } catch (error) {
    lastPayload = { status: 'error', providerName: 'CCSwitch', message: safeMessage(error) };
    writeStatus({ error: lastPayload.message });
    scheduleCurrentProviderRefresh(60_000);
    return true;
  }

  if (!provider) {
    if (recentRequestInterest.active()) syncRecentRequests(null);
    lastProviderId = '';
    lastProviderSignature = '';
    lastPayload = payloadWithRecentRequests({ status: 'error', providerName: 'CCSwitch', message: repository.getAggregation()
      ? '当前模型未匹配到聚合供应商' : '没有找到当前 Codex 供应商' });
    writeStatus({ error: lastPayload.message });
    scheduleCurrentProviderRefresh(60_000);
    return true;
  }

  if (recentRequestInterest.active()) syncRecentRequests(provider);

  const providerChanged = provider.id !== lastProviderId;
  const providerSignature = providerRefreshSignature(provider);
  const providerConfigurationChanged = providerSignature !== lastProviderSignature;
  const intervalMs = currentProviderRefreshIntervalMs(provider, CURRENT_PROVIDER_REFRESH_MS);
  const elapsedMs = Date.now() - lastQueryAt;
  const due = elapsedMs >= intervalMs;
  if (!force && !providerChanged && !providerConfigurationChanged && !due
    && lastPayload.status === 'ok' && lastPayload.providerId === provider.id) {
    scheduleCurrentProviderRefresh(intervalMs - elapsedMs);
    return false;
  }

  let configurationReady = false;
  try {
    const syncResult = syncHubProviders();
    if (!syncResult.succeeded) throw syncResult.error;
    const hubProvider = hubService.findProvider(provider.id);
    if (!hubProvider) throw new Error('当前供应商尚未同步到 Balance Hub');
    if (providerRefreshSignature(hubProvider) !== providerSignature) {
      throw new Error('当前供应商配置与 Balance Hub 快照不一致');
    }
    configurationReady = true;
    lastProviderId = provider.id;
    lastProviderSignature = providerSignature;
    const item = await hubService.refreshProvider(provider.id);
    const currentProvider = getDisplayProvider();
    if (selectionRevision !== displaySelectionRevision || currentProvider?.id !== provider.id
      || providerRefreshSignature(currentProvider) !== providerSignature) return false;
    if (!item) throw new Error('当前供应商在额度刷新期间已变更');
    lastPayload = payloadWithRecentRequests(hubItemToUsagePayload(provider, item));
    if (lastPayload.status === 'ok') writeUsageCache(lastPayload, providerSignature);
    lastQueryAt = Date.now();
    const failed = ['error', 'login-required'].includes(item.status);
    writeStatus({ error: failed ? item.message : null });
    scheduleCurrentProviderRefresh(intervalMs);
    return true;
  } catch (error) {
    if (selectionRevision !== displaySelectionRevision || getDisplayProvider()?.id !== provider.id) return false;
    lastQueryAt = Date.now();
    const message = safeMessage(error);
    if (lastPayload.status === 'ok' && lastPayload.providerId === provider.id) {
      lastPayload = { ...lastPayload, queryError: message };
    } else {
      lastPayload = payloadWithRecentRequests(hubItemToUsagePayload(provider, {
        status: 'error',
        message,
        updatedAt: new Date().toISOString(),
      }));
    }
    writeStatus({ error: message });
    scheduleCurrentProviderRefresh(configurationReady ? intervalMs : 60_000);
    return true;
  }
}

function requestCurrentProviderRefresh(force = false, inject = false) {
  currentProviderRefreshPending = true;
  currentProviderRefreshForcePending ||= force;
  currentProviderRefreshInjectPending ||= inject;
  if (currentProviderRefreshPromise && currentProviderRefreshRevision === displaySelectionRevision) return currentProviderRefreshPromise;
  const selectionRevision = displaySelectionRevision;
  currentProviderRefreshRevision = selectionRevision;
  const promise = (async () => {
    while (currentProviderRefreshPending && !stopped && selectionRevision === displaySelectionRevision) {
      const currentForce = currentProviderRefreshForcePending;
      const currentInject = currentProviderRefreshInjectPending;
      currentProviderRefreshPending = false;
      currentProviderRefreshForcePending = false;
      currentProviderRefreshInjectPending = false;
      try {
        currentProviderQueryActive = true;
        const changed = await refreshCurrentProvider(currentForce).finally(() => {
          if (selectionRevision === displaySelectionRevision) currentProviderQueryActive = false;
        });
        if (selectionRevision !== displaySelectionRevision) return;
        if (currentInject && changed) {
          if (currentProviderRefreshPending) currentProviderRefreshInjectPending = true;
          else await requestTargetSync({ audit: true });
        }
      } catch (error) {
        if (selectionRevision === displaySelectionRevision) writeStatus({ error: safeMessage(error) });
      }
    }
  })().finally(() => { if (currentProviderRefreshPromise === promise) currentProviderRefreshPromise = null; });
  currentProviderRefreshPromise = promise;
  return currentProviderRefreshPromise;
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

async function syncTargets({ audit = true } = {}) {
  const allTargets = await listCdpTargets(args.port);
  const targets = allTargets.filter(target => isCodexTargetCandidate(target) && target.webSocketDebuggerUrl);
  if (targets.length === 0) {
    mountedPages = 0;
    mountedTargetIds = new Set();
    recentRequestInterest.clear();
    cancelRecentRequestsRefresh();
    throw new Error('没有找到 Codex 主页面');
  }

  const targetActions = targets.map(target => ({ target, actions: decodePageActionQueue(target.title) }));
  const markedActions = targetActions.filter(item => item.actions.length > 0);
  const targetIds = new Set(targets.map(target => target.id));
  if (!recentRequestInterest.retain(targetIds)) cancelRecentRequestsRefresh();
  const targetSignature = [...targetIds].sort().join('|');
  const targetIdentityChanged = targetIds.size !== mountedTargetIds.size
    || [...targetIds].some(id => !mountedTargetIds.has(id));
  const shouldInstall = audit || targetIdentityChanged || markedActions.length > 0;

  if (!shouldInstall) {
    mountedPages = targets.length;
    return { installed: false, deferred: false };
  }
  if (markedActions.length === 0 && !targetInstallBackoff.isReady(targetSignature)) {
    targetAuditPending = true;
    return { installed: false, deferred: true };
  }
  if (markedActions.length > 0) {
    const acknowledgements = await settleTargetOperations(
      markedActions,
      ({ target }) => acknowledgePageAction(target, target.title),
    );
    const failures = acknowledgements.filter(result => result.status === 'rejected');
    let refreshRequested = false;
    let recentRequestsRequested = false;
    let actionAccepted = false;
    // Read committed selection before dispatching a queued refresh/open action.
    // Only a signal travels in the title; provider identifiers stay out of it.
    for (let index = 0; index < markedActions.length; index += 1) {
      if (acknowledgements[index]?.status !== 'fulfilled' || acknowledgements[index].value !== true) continue;
      const item = markedActions[index];
      if (repository.getAggregation() || item.actions.some(action => action.action === 'selection-change')) {
        const selection = await readTargetSelection(item.target, UPDATE_GLOBAL);
        refreshRequested = acceptSelection(selection) || refreshRequested;
      }
    }
    markedActions.forEach((item, index) => {
      if (acknowledgements[index]?.status !== 'fulfilled' || acknowledgements[index].value !== true) return;
      for (const action of item.actions) {
        if (!acceptAction(action, item.target.id)) continue;
        actionAccepted = true;
        if (action.action === 'refresh') {
          refreshRequested = true;
          requestCurrentProviderRefresh(true, true);
        }
        if (action.action === 'refresh-requests' || action.action === 'requests-open') {
          recentRequestInterest.open(item.target.id);
          recentRequestsRequested = true;
          requestRecentRequestsRefresh();
        }
        if (action.action === 'requests-close') {
          recentRequestInterest.close(item.target.id);
          if (!recentRequestInterest.active()) cancelRecentRequestsRefresh();
        }
        if (action.action === 'open-hub') openHubFromAction();
      }
    });
    mountedPages = targets.length;
    if (actionAccepted) targetInstallBackoff.reset();
    if (failures.length) throw failures[0].reason;
    return {
      installed: false,
      deferred: !refreshRequested && !recentRequestsRequested && actionAccepted && (audit || targetIdentityChanged),
    };
  }

  if (currentProviderQueryActive && !repository.getAggregation()) return { installed: false, deferred: audit || targetIdentityChanged };

  const installTargets = targets.map(target => ({ target }));
  const results = await settleTargetOperations(installTargets, ({ target }) => installTargetOnce(target, {
    globalName: UPDATE_GLOBAL,
    injectorVersion: INJECTOR_VERSION,
    injectorScript,
    payload: displayPayload(),
  }));
  const failures = results.filter(result => result.status === 'rejected');
  mountedPages = results.length - failures.length;
  mountedTargetIds = new Set(
    installTargets
      .filter((_item, index) => results[index]?.status === 'fulfilled')
      .map(item => item.target.id),
  );
  lastInjectorAuditAt = Date.now();
  for (let index = 0; index < installTargets.length; index += 1) {
    if (results[index]?.status !== 'fulfilled' || (!results[index].value.injected && selectedModel)) continue;
    acceptSelection(await readTargetSelection(installTargets[index].target, UPDATE_GLOBAL));
  }
  if (failures.length) {
    targetInstallBackoff.fail(targetSignature);
    targetAuditPending = true;
    throw failures[0].reason;
  }
  targetInstallBackoff.reset();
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
    return { succeeded: true, changed: hubService.syncProviders().changed, error: null };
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
      acceptSelection({ model: selectedModel, conversationId: selectedConversationId });
      const recentRequestsChanged = recentRequestInterest.active() ? syncRecentRequests() : false;
      if (shouldRefreshRemoteRecentRequests()) scheduleRemoteRecentRequestsRefresh();
      if (syncResult.changed) requestCurrentProviderRefresh(false, true);
      else if (recentRequestsChanged) requestTargetSync({ audit: true });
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
    PAGE_ACTION_POLL_MS,
    injectorAuditDelay,
    until(lastStatusWriteAt, STATUS_HEARTBEAT_MS),
  );
}

async function loop() {
  const hubReady = await ensureHubServer(true);
  if (!hubReady && /\bEADDRINUSE\b/i.test(String(lastHubError || ''))) {
    throw new Error('Balance Hub 端口已被占用；拒绝启动第二个插件宿主');
  }
  await requestTargetSync({ audit: true });
  startDatabaseWatcher();
  startControlWatcher();
  writeStatus({ connectedPages: mountedPages, connectionError: lastConnectionError });
  requestCurrentProviderRefresh(false, true);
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
          acceptSelection({ model: selectedModel, conversationId: selectedConversationId });
          providersChanged = syncResult.changed;
          recentRequestsChanged = recentRequestInterest.active() ? syncRecentRequests() : false;
          if (shouldRefreshRemoteRecentRequests()) scheduleRemoteRecentRequestsRefresh();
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
    await Promise.allSettled([
      ensureHubServer(),
      providersChanged ? requestCurrentProviderRefresh(false, true) : Promise.resolve(),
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
  cancelRecentRequestsRefresh();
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
