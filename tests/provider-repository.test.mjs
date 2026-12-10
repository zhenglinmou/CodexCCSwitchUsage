import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { ProviderQueryEngine, describeProviderQuery } from '../src/hub-provider-adapters.mjs';
import { parseProviderRow, ProviderRepository } from '../src/provider-repository.mjs';

function liveStateRepository(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-provider-live-state-'));
  const databasePath = path.join(directory, 'cc-switch.db');
  const database = new DatabaseSync(databasePath);
  database.exec(`
    CREATE TABLE providers (
      id TEXT, app_type TEXT, name TEXT, website_url TEXT, is_current INTEGER,
      sort_index INTEGER, category TEXT, settings_config TEXT DEFAULT '{}', meta TEXT DEFAULT '{}',
      PRIMARY KEY (id, app_type)
    );
    INSERT INTO providers (id, app_type, name, is_current, sort_index) VALUES
      ('tyz', 'codex', '允熙官方 -tyz-外网', 1, 0),
      ('zlm', 'codex', '允熙官方-zlm-外网', 0, 1),
      ('claude-only', 'claude', 'Claude', 1, 0);
  `);
  const repository = new ProviderRepository(databasePath, { codexHome: directory });
  t.after(() => {
    repository.close();
    database.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  let revision = 0;
  const writeState = value => {
    fs.writeFileSync(repository.liveStatePath, typeof value === 'string' ? value : JSON.stringify(value));
    const timestamp = new Date(Date.now() + ++revision * 1_000);
    fs.utimesSync(repository.liveStatePath, timestamp, timestamp);
  };
  return { repository, database, writeState };
}

function proxyLiveState(id, overrides = {}) {
  return { version: 1, apps: { codex: { mode: 'proxy', attached: true, proxy_route: id, ...overrides } } };
}

test('aggregation resolves the selected model prefix against enabled Codex members, without changing the global route', t => {
  const { repository, writeState } = liveStateRepository(t);
  writeState(proxyLiveState('tyz', {
    contract: { key: 'private-contract' },
    stack: { enabled: true, members: ['tyz', 'zlm', 'claude-only'], keys: {
      tyz: 'tyz', 'tyz-2': 'zlm', zlm: 'zlm', removed: 'not-member', claude: 'claude-only',
    } },
  }));
  assert.equal(repository.getForModel('ccs-zlm/gpt-6.1-sol').id, 'zlm');
  assert.equal(repository.getForModel('ccs-tyz/gpt-6.1-sol').id, 'tyz');
  assert.equal(repository.getForModel('ccs-tyz-2/gpt-6.1-sol').id, 'zlm');
  assert.equal(repository.getCurrent().id, 'tyz');
  assert.equal(repository.getAll().find(provider => provider.isCurrent).id, 'tyz');
  for (const model of ['', 'ccs-unknown/gpt-6.1-sol', 'ccs-removed/gpt-6.1-sol',
    'ccs-claude/gpt-6.1-sol', 'ccs-zlm/', 'ccs-zlm/model/extra', 'ccs-zlm/model\n']) {
    assert.equal(repository.getForModel(model), null, model);
  }
  assert.equal(repository.getForModel('gpt-6.1-sol').id, 'tyz');
  assert.doesNotMatch(JSON.stringify(repository.aggregationCache), /private-contract/);
  const aggregation = repository.getAggregation();
  assert.equal(repository.getAggregation(), aggregation);
  writeState(proxyLiveState('tyz', { stack: { enabled: true, members: ['tyz'], keys: { zlm: 'tyz' } } }));
  assert.equal(repository.getForModel('ccs-zlm/gpt-6.1-sol').id, 'tyz', 'route changes invalidate the cache');
});

test('direct mode, disabled aggregation, and detached proxy retain ordinary provider selection', t => {
  const { repository, writeState } = liveStateRepository(t);
  for (const overrides of [
    { mode: 'direct' }, { attached: false }, { stack: { enabled: false } }, {},
  ]) {
    writeState(proxyLiveState('tyz', overrides));
    assert.equal(repository.getAggregation(), null);
    assert.equal(repository.getForModel('ccs-zlm/gpt-6.1-sol').id, 'tyz');
  }
  writeState(proxyLiveState('tyz', { stack: { enabled: true, members: 'bad', keys: { zlm: 'zlm' } } }));
  assert.equal(repository.getForModel('ccs-zlm/gpt-6.1-sol'), null);
});

test('the active unbound official route reads the live Codex login without asking a browser', async t => {
  const { repository, database, writeState } = liveStateRepository(t);
  const stored = { tokens: { account_id: 'stale-account', access_token: 'stale-token' } };
  database.prepare("UPDATE providers SET category = 'official', settings_config = ? WHERE id = 'zlm'")
    .run(JSON.stringify({ auth: stored, config: '' }));
  writeState(proxyLiveState('zlm'));
  const writeLogin = (account, token, timestamp) => {
    fs.writeFileSync(repository.codexAuthPath, JSON.stringify({
      auth_mode: 'chatgpt',
      tokens: { account_id: account, access_token: token, refresh_token: 'not-needed' },
    }));
    fs.utimesSync(repository.codexAuthPath, timestamp, timestamp);
  };
  writeLogin('live-account', 'live-token', new Date(1_700_000_000_000));
  const changeToken = repository.getChangeToken();
  const snapshot = repository.getAll();
  const provider = repository.getCurrent();
  assert.deepEqual(snapshot.find(item => item.isCurrent), provider);
  assert.deepEqual(repository.getById(provider.id), provider);
  assert.deepEqual(repository.getByName(provider.name), provider);
  assert.deepEqual(provider.auth, { tokens: { account_id: 'live-account', access_token: 'live-token' } });
  assert.equal(describeProviderQuery(provider).followsCodexLogin, true);
  assert.equal(describeProviderQuery(provider).waf, false);

  let browserCalls = 0;
  const fetched = [];
  const engine = new ProviderQueryEngine(repository, {
    isConnected: () => true,
    hasSession: () => true,
    async queryJson() { browserCalls += 1; throw new Error('unexpected browser request'); },
  }, {
    async fetchImpl(url, { headers }) {
      fetched.push([url, headers.Authorization, headers['ChatGPT-Account-Id']]);
      return new Response(JSON.stringify({
        plan_type: 'plus', rate_limit: { primary_window: { used_percent: 25, limit_window_seconds: 18_000, reset_at: 1_795_050_000 } },
      }));
    },
  });
  const result = await engine.query(provider);
  assert.equal(result.usage.remaining, 75);
  assert.equal(result.source, 'openai_codex_login');
  assert.deepEqual(result.usage.subscriptionQuota, {
    windows: [{ label: '5小时', remaining: 75, resetAt: new Date(1_795_050_000_000).toISOString() }], credits: null,
    resetCards: { count: 0, nextExpiresAt: null, expiryUnavailable: false },
  });
  assert.doesNotMatch(JSON.stringify(result), /live-token|live-account/);
  writeLogin('new-account', 'new-token', new Date(1_700_000_001_000));
  assert.notEqual(repository.getChangeToken(), changeToken);
  assert.notEqual(repository.getAll(), snapshot);
  await engine.query(repository.getCurrent());
  assert.deepEqual(fetched, [
    ['https://chatgpt.com/backend-api/wham/usage', 'Bearer live-token', 'live-account'],
    ['https://chatgpt.com/backend-api/wham/usage', 'Bearer new-token', 'new-account'],
  ]);

  fs.unlinkSync(repository.codexAuthPath);
  const noLogin = await engine.query(repository.getCurrent());
  assert.equal(noLogin.loginRequired, true);
  assert.match(noLogin.message, /在 Codex 中登录/);
  assert.equal(browserCalls, 0);
  assert.equal(fetched.length, 2);

  writeLogin('new-account', 'new-token', new Date(1_700_000_002_000));
  writeState(proxyLiveState('tyz'));
  assert.deepEqual(repository.getById(provider.id).auth, stored, 'inactive cards do not use a different live account');
  writeState(proxyLiveState('zlm'));
  database.prepare("UPDATE providers SET meta = ? WHERE id = 'zlm'").run(JSON.stringify({
    authBinding: { source: 'managed_account', authProvider: 'codex_oauth', accountId: 'managed-id' },
  }));
  assert.equal(repository.getCurrent().followsCodexLogin, undefined);
  assert.deepEqual(repository.getCurrent().auth, stored, 'an explicitly bound account must not use another live login');
});

test('CCSwitch proxy live route overrides the stale SQLite selection across repository views', t => {
  const { repository, database, writeState } = liveStateRepository(t);
  assert.equal(repository.getCurrent().id, 'tyz');
  const legacyAll = repository.getAll();
  assert.equal(repository.getById('tyz').isCurrent, true);
  assert.equal(repository.getByName('允熙官方-zlm-外网').isCurrent, false);

  writeState(proxyLiveState('zlm', { contract: { key: 'never-expose-contract-key' } }));
  const current = repository.getCurrent();
  assert.equal(current.id, 'zlm');
  assert.equal(current.isCurrent, true);
  assert.notEqual(repository.getAll(), legacyAll);
  assert.deepEqual(repository.getAll().filter(item => item.isCurrent).map(item => item.id), ['zlm']);
  assert.equal(repository.getById('tyz').isCurrent, false);
  assert.equal(repository.getById('zlm').isCurrent, true);
  assert.equal(repository.getByName('允熙官方 -tyz-外网').isCurrent, false);
  assert.equal(repository.getByName('允熙官方-zlm-外网').isCurrent, true);
  assert.doesNotMatch(JSON.stringify(current), /never-expose-contract-key/);
  assert.deepEqual(database.prepare("SELECT id FROM providers WHERE app_type = 'codex' AND is_current = 1").all().map(row => row.id), ['tyz']);
});

test('the local CCSwitch selection takes priority in direct mode and only matches Codex rows', t => {
  const { repository, writeState } = liveStateRepository(t);
  const settings = path.join(path.dirname(repository.databasePath), 'settings.json');
  const originalToken = repository.getChangeToken();
  fs.writeFileSync(settings, JSON.stringify({ currentProviderCodex: 'zlm' }));
  assert.notEqual(repository.getChangeToken(), originalToken);
  assert.equal(repository.getCurrent().id, 'zlm');
  assert.equal(repository.getById('tyz').isCurrent, false);
  assert.equal(repository.getByName('允熙官方-zlm-外网').isCurrent, true);
  assert.deepEqual(repository.getAll().filter(p => p.isCurrent).map(p => p.id), ['zlm']);

  writeState(proxyLiveState('tyz'));
  assert.equal(repository.getCurrent().id, 'tyz');
  assert.equal(repository.getCurrent().isProxyRoute, true);
  writeState(proxyLiveState('tyz', { attached: false }));
  assert.equal(repository.getCurrent().id, 'zlm');
  assert.equal(repository.getCurrent().isProxyRoute, undefined);

  fs.writeFileSync(settings, JSON.stringify({ currentProviderCodex: 'claude-only' }));
  assert.equal(repository.getCurrent().id, 'tyz');
  assert.deepEqual(repository.getAll().filter(p => p.isCurrent).map(p => p.id), ['tyz']);
});

test('a relocated CCSwitch database still uses device settings and live routes from the default directory', t => {
  const { repository: original, database } = liveStateRepository(t);
  const root = path.dirname(original.databasePath);
  const home = path.join(root, 'home');
  const device = path.join(home, '.cc-switch');
  const custom = path.join(home, 'data');
  const roaming = path.join(root, 'roaming');
  const applicationData = process.platform === 'win32' ? roaming
    : process.platform === 'darwin' ? path.join(home, 'Library', 'Application Support') : roaming;
  const store = path.join(applicationData, 'com.ccswitch.desktop', 'app_paths.json');
  fs.mkdirSync(path.dirname(store), { recursive: true });
  fs.mkdirSync(device, { recursive: true });
  fs.mkdirSync(custom, { recursive: true });
  const defaultDb = path.join(device, 'cc-switch.db');
  const customDb = path.join(custom, 'cc-switch.db');
  fs.copyFileSync(original.databasePath, defaultDb);
  database.prepare("UPDATE providers SET name = 'relocated provider' WHERE id = 'zlm'").run();
  fs.copyFileSync(original.databasePath, customDb);
  fs.writeFileSync(store, JSON.stringify({ app_config_dir_override: '~/data' }));
  fs.writeFileSync(path.join(device, 'live-state.json'), JSON.stringify(proxyLiveState('zlm')));
  const env = { USERPROFILE: home, HOME: home, APPDATA: roaming, XDG_DATA_HOME: roaming };
  const relocated = new ProviderRepository(defaultDb, { env, codexHome: '' });
  try {
    assert.equal(relocated.databasePath, customDb);
    assert.equal(relocated.liveStatePath, path.join(device, 'live-state.json'));
    assert.equal(relocated.getCurrent().name, 'relocated provider');
    assert.deepEqual(relocated.getAll().filter(p => p.isCurrent).map(p => p.id), ['zlm']);
  } finally {
    relocated.close();
  }
});

test('live-route-only switches invalidate change tokens and cached current flags without changing SQLite', t => {
  const { repository, writeState } = liveStateRepository(t);
  const databaseStat = fs.statSync(repository.databasePath);
  writeState(proxyLiveState('zlm'));
  const token = repository.getChangeToken();
  const snapshot = repository.getAll();
  const current = repository.getCurrent();
  assert.equal(repository.getAll(), snapshot);
  assert.equal(repository.getCurrent(), current);
  writeState(proxyLiveState('zlm', { contract: { version: 1, key: 'changed-contract' } }));
  assert.notEqual(repository.getChangeToken(), token);
  assert.equal(repository.getAll(), snapshot, 'unrelated live-state edits must not rebuild Hub providers');
  assert.equal(repository.getCurrent(), current);

  const nextToken = repository.getChangeToken();
  writeState(proxyLiveState('tyz'));
  assert.notEqual(repository.getChangeToken(), nextToken);
  assert.notEqual(repository.getAll(), snapshot);
  assert.equal(repository.getCurrent().id, 'tyz');
  assert.deepEqual(repository.getAll().filter(item => item.isCurrent).map(item => item.id), ['tyz']);
  assert.equal(fs.statSync(repository.databasePath).mtimeMs, databaseStat.mtimeMs);

  writeState(proxyLiveState('zlm'));
  assert.equal(repository.getCurrent().id, 'zlm');
  fs.rmSync(repository.liveStatePath);
  assert.equal(repository.getCurrent().id, 'tyz');
  assert.deepEqual(repository.getAll().filter(item => item.isCurrent).map(item => item.id), ['tyz']);
});

test('missing, unsupported, detached, invalid and non-Codex live routes retain the legacy selection', t => {
  const { repository, writeState } = liveStateRepository(t);
  const cases = [
    proxyLiveState('zlm', { mode: 'direct' }),
    proxyLiveState('zlm', { attached: false }),
    { ...proxyLiveState('zlm'), version: 2 },
    { version: 1, apps: { claude: proxyLiveState('zlm').apps.codex } },
    proxyLiveState('missing-provider'),
    proxyLiveState('claude-only'),
    proxyLiveState({ id: 'zlm' }),
    proxyLiveState('zlm\n'),
    '{"version":',
    ' '.repeat(65_537),
  ];
  for (const state of cases) {
    writeState(proxyLiveState('zlm'));
    assert.equal(repository.getCurrent().id, 'zlm');
    writeState(state);
    assert.equal(repository.getCurrent().id, 'tyz');
    assert.deepEqual(repository.getAll().filter(item => item.isCurrent).map(item => item.id), ['tyz']);
  }
});

test('repository reopening retains the live route and read-only database access', t => {
  const { repository, database, writeState } = liveStateRepository(t);
  writeState(proxyLiveState('zlm'));
  assert.equal(repository.getCurrent().id, 'zlm');
  repository.close();
  database.prepare("UPDATE providers SET name = 'Updated zlm' WHERE id = 'zlm'").run();
  assert.equal(repository.getCurrent().name, 'Updated zlm');
  assert.throws(() => repository.database.exec("UPDATE providers SET is_current = 0"), /readonly/i);
});

test('provider rows bound public identifiers, URLs, and API keys', () => {
  const item = parseProviderRow({
    id: `provider\0${'x'.repeat(300)}`,
    name: `  Provider\n${'n'.repeat(300)}  `,
    website_url: `https://example.test/${'w'.repeat(3_000)}`,
    is_current: 1,
    settings_config: JSON.stringify({
      config: `base_url = "https://api.example.test/${'b'.repeat(3_000)}"`,
      auth: { OPENAI_API_KEY: 'k'.repeat(20_000) },
    }),
    meta: '{}',
  });

  assert.ok(item.id.length <= 160);
  assert.doesNotMatch(item.id, /\0/);
  assert.ok(item.name.length <= 160);
  assert.doesNotMatch(item.name, /[\r\n]/);
  assert.ok(item.websiteUrl.length <= 2_048);
  assert.ok(item.apiBaseUrl.length <= 2_048);
  assert.equal(item.apiKey.length, 16_384);
});

test('provider database scans cap rows and prefilter exact credential matches', () => {
  const prepared = [];
  const calls = [];
  const database = {
    prepare(sql) {
      prepared.push(sql);
      return {
        all(...args) { calls.push(args); return []; },
      };
    },
    close() {},
  };
  const repository = new ProviderRepository('test.db', {
    databaseFactory: () => database,
    statSync: () => ({ dev: 1, ino: 2, birthtimeMs: 3 }),
  });
  try {
    assert.deepEqual(repository.getAll(), []);
    assert.deepEqual(repository.getCredentialAppTypes('private-key'), []);
    assert.match(prepared[0], /LIMIT 513/);
    assert.match(prepared[0], /length\(settings_config\) <= 65536/);
    assert.equal((prepared[1].match(/instr\(settings_config, \?\) > 0/g) || []).length, 2);
    assert.match(prepared[1], /LIMIT 65/);
    assert.deepEqual(calls, [[], ['private-key', 'private-key']]);
  } finally {
    repository.close();
  }
});

test('provider database scans fail closed when row bounds overflow', () => {
  const database = {
    prepare(sql) {
      if (/WHERE app_type = 'codex'\s+ORDER BY/.test(sql)) {
        return { all: () => Array.from({ length: 513 }, () => ({})) };
      }
      return { all: () => Array.from({ length: 65 }, () => ({})) };
    },
    close() {},
  };
  const repository = new ProviderRepository('test.db', {
    databaseFactory: () => database,
    statSync: () => ({ dev: 1, ino: 2, birthtimeMs: 3 }),
  });
  try {
    assert.throws(() => repository.getAll(), /供应商数量超过安全上限 512/);
    assert.deepEqual(repository.getCredentialAppTypes('private-key'), ['unknown']);
  } finally {
    repository.close();
  }
});

test('recent request lookup lets SQLite choose the best available index', () => {
  const prepared = [];
  const calls = [];
  const database = {
    prepare(sql) {
      prepared.push(sql);
      return {
        all(providerId, limit) {
          calls.push([providerId, limit]);
          return [{
            model: 'gpt-5.6-sol',
            request_model: 'gpt-5.6-sol',
            input_tokens: 10,
            output_tokens: 20,
            cache_read_tokens: 3,
            cache_creation_tokens: 0,
            total_cost_usd: '0.01',
            latency_ms: 1200,
            first_token_ms: 200,
            status_code: 200,
            created_at: 1_785_196_800,
          }];
        },
      };
    },
    close() {},
  };
  const repository = new ProviderRepository('test.db', {
    databaseFactory: () => database,
    statSync: () => ({ dev: 1, ino: 2, birthtimeMs: 3 }),
  });

  try {
    const rows = repository.getRecentRequests('provider-one', 500);
    assert.equal(prepared.length, 1);
    assert.doesNotMatch(prepared[0], /INDEXED\s+BY/i);
    assert.match(prepared[0], /ORDER BY created_at DESC, request_id DESC/);
    assert.deepEqual(calls, [['provider-one', 50]]);
    assert.equal(rows[0].statusCode, 200);
  } finally {
    repository.close();
  }
});
