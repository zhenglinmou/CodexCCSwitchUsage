import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import {
  buildInjectorScript,
  calculateExpandedNativeTriggerMaxWidth,
  calculatePopoverPlacement,
  calculateResponsiveMeasurements,
  classifyComposerMutations,
  createInjectorEventController,
  findComposerSurface,
  findMutationObserverTarget,
  findSharedComposerControls,
  measureSharedUsageLane,
  findUsageTooltipTarget,
  getUsageFreshness,
  INJECTOR_VERSION,
  isComposerFooterCandidate,
  isNativeFlowCacheValid,
  isUsageTooltipBoundaryCrossing,
  mutationNeedsComposerSync,
  PAGE_ACTION_SENTINEL,
  resolveNativeFlowPlacement,
  selectResponsiveUsageMode,
  stabilizeResponsiveUsageMode,
  updateElementAttribute,
} from '../src/injector-script.mjs';

function target(matches = {}) {
  return {
    closest(selector) {
      return matches[selector] || null;
    },
  };
}

function sourceSection(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.notEqual(start, -1, `missing source marker: ${startMarker}`);
  assert.notEqual(end, -1, `missing source marker: ${endMarker}`);
  return source.slice(start, end);
}

test('injector script carries an exported version for hot replacement', () => {
  assert.equal(Number.isInteger(INJECTOR_VERSION), true);
  assert.ok(INJECTOR_VERSION >= 91);
  assert.match(buildInjectorScript(), new RegExp(`,${INJECTOR_VERSION}\\)$`));
});

test('official request quota shows day/hour countdowns with safe boundary labels', () => {
  const script = buildInjectorScript();
  const format = sourceSection(script, 'function formatQuotaReset(', 'function renderRequestQuota(');
  const formatReset = new Function(`${format}\nreturn formatQuotaReset;`)();
  const now = Date.parse('2026-11-19T00:00:00Z');
  assert.equal(formatReset('2026-11-21T03:00:00Z', now), '2天3小时后重置');
  assert.equal(formatReset('2026-11-20T00:00:00Z', now), '1天0小时后重置');
  assert.equal(formatReset('2026-11-19T03:30:00Z', now), '3小时后重置');
  assert.equal(formatReset('2026-11-19T00:30:00Z', now), '不足1小时后重置');
  assert.equal(formatReset('2026-11-19T00:00:00Z', now), '等待重置');
  assert.equal(formatReset('2026-11-18T00:00:00Z', now), '等待重置');
  assert.equal(formatReset(null, now), '');
  assert.equal(formatReset('invalid', now), '');
});

test('official quota countdown updates locally only while its request popover is open', () => {
  const script = buildInjectorScript();
  const renderer = sourceSection(script, 'function formatQuotaReset(', 'function render(footers');
  const summary = { textContent: '', attributes: {}, setAttribute(k, v) { this.attributes[k] = v; }, removeAttribute(k) { delete this.attributes[k]; }, getAttribute(k) { return this.attributes[k]; } };
  const portal = { getElementById: () => summary };
  let tick;
  let schedules = 0;
  const timers = [];
  const state = {
    popoverOpen: true, popoverMode: 'requests', popoverShadow: portal, quotaResetTimer: 0,
    payload: { status: 'ok', subscriptionQuota: { windows: [
      { label: '7天', remaining: 81, resetAt: new Date(Date.now() + 185_400_000).toISOString() },
    ], credits: 0 } },
  };
  const render = new Function('state', 'formatNumber', 'updateElementAttribute', 'popoverBalance', 'setTimeout', 'clearTimeout', `${renderer}\nreturn renderRequestQuota;`)(
    state, String, updateElementAttribute, () => state.payload,
    (callback, delay) => { tick = callback; schedules += 1; assert.equal(delay, 60_000); return schedules; },
    timer => timers.push(timer),
  );
  render(portal, state.payload);
  assert.equal(summary.textContent, '7天剩余 81%（2天3小时后重置） · Credits 0');
  assert.equal(schedules, 1);
  tick();
  assert.equal(schedules, 2);
  state.popoverOpen = false;
  tick();
  assert.equal(schedules, 2);
  render(portal, { status: 'ok', subscriptionQuota: { windows: [{ label: '7天', remaining: 81 }], credits: 0 } });
  assert.equal(summary.textContent, '7天剩余 81% · Credits 0');
  render(portal, { status: 'ok', subscriptionQuota: { windows: [{ label: '7天', remaining: 81 }], resetCards: { count: 0, nextExpiresAt: null } } });
  assert.equal(summary.textContent, '7天剩余 81%\n重置卡 0 张');
  state.popoverOpen = true;
  render(portal, { status: 'ok', subscriptionQuota: { windows: [{ label: '7天', remaining: 81 }], resetCards: {
    count: 3, nextExpiresAt: new Date(Date.now() + 185_400_000).toISOString(),
  } } });
  assert.match(summary.textContent, /重置卡 3 张 · 最近1张2天3小时后到期（.+）$/);
  assert.ok(state.quotaResetTimer);
  state.popoverOpen = false;
  render(portal, { status: 'ok', subscriptionQuota: { windows: [{ label: '7天', remaining: 81 }], resetCards: {
    count: 3, nextExpiresAt: null, expiryUnavailable: true,
  } } });
  assert.match(summary.textContent, /重置卡 3 张 · 最近到期时间暂不可用$/);
  render(portal, { status: 'ok', remaining: 5, unit: 'USD' });
  assert.equal(summary.textContent, '');
  assert.equal(summary.attributes.hidden, '');
});

test('footer hides provider details while tooltip and popover retain them', () => {
  const script = buildInjectorScript();
  const title = sourceSection(script, 'function usageTitle(payload) {', 'function popoverRows(payload) {');
  const popover = sourceSection(script, 'function popoverRows(payload) {', 'function formatTokenCount(');
  const footer = sourceSection(script, 'function buildUsageElements(payload, balanceLevel) {', 'function renderInstance(');

  assert.doesNotMatch(footer, /payload\.extra|metric extra/);
  assert.match(title, /if \(payload\.extra\) values\.push\(payload\.extra\)/);
  assert.match(popover, /if \(payload\.extra\)/);
});

test('footer renders used-only costs with currency and preserves real zero balances', () => {
  const script = buildInjectorScript();
  const format = sourceSection(script, 'const formatNumber = value => {', 'const balancePayloadSignature =');
  const renderer = sourceSection(script, 'function dynamicElement(', 'function renderInstance(');
  const document = {
    createElement: () => ({
      dataset: {}, style: {}, children: [], textContent: '',
      appendChild(child) { this.children.push(child); },
      setAttribute(name, value) { this[name] = value; },
    }),
    createTextNode: text => ({ textContent: text }),
  };
  const render = new Function('document', 'numberFormatter', `${format}\n${renderer}\nreturn buildUsageElements;`)(
    document, new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 }),
  );
  const text = element => element.textContent + (element.children || []).map(text).join('');
  const payload = { status: 'ok', used: 12.5, remaining: null, total: null, unit: 'USD' };
  const usedOnly = render(payload, 'normal');
  assert.deepEqual(usedOnly.map(element => element.className), ['metric used']);
  assert.deepEqual(usedOnly.map(text), ['已用 12.5 USD']);
  assert.deepEqual(render({ ...payload, used: 0, remaining: 0 }, 'normal').map(text), ['已用 0', '剩余 0 USD']);
  assert.deepEqual(render({ ...payload, used: null, remaining: 12.5 }, 'normal').map(text), ['剩余 12.5 USD']);
});

test('popover placement stays inside the viewport above or below a top-edge trigger', () => {
  const below = calculatePopoverPlacement({ top: 4, bottom: 28 }, 600, 240);
  assert.deepEqual(below, { placement: 'below', maxHeight: 560, top: 32, bottom: null });
  assert.ok(below.top + below.maxHeight <= 592);

  const above = calculatePopoverPlacement({ top: 560, bottom: 584 }, 600, 240);
  assert.deepEqual(above, { placement: 'above', maxHeight: 548, top: null, bottom: 44 });
  assert.ok(600 - above.bottom - Math.min(240, above.maxHeight) >= 8);

  const constrained = calculatePopoverPlacement({ top: 90, bottom: 114 }, 180, 240);
  assert.equal(constrained.maxHeight, 78);
  assert.equal(constrained.placement, 'above');
  const script = buildInjectorScript();
  assert.match(script, /flex-direction:column;overflow:hidden/);
  assert.match(script, /\.popover-grid\{display:grid;flex:1 1 auto;min-height:0;[\s\S]*overflow-y:auto/);
});

test('custom popovers reuse the native menu surface and action-row styling', () => {
  const script = buildInjectorScript();
  const popoverStyles = sourceSection(script, '.popover{', '.tooltip{');

  assert.match(popoverStyles, /padding:4px;border:0;border-radius:15px/);
  assert.match(popoverStyles, /background:color-mix\(in srgb,var\(--color-token-dropdown-background,rgb\(38,38,38\)\) 90%,transparent\)/);
  assert.match(popoverStyles, /box-shadow:0 0 0 \.5px [^;]+,0 8px 16px -4px rgba\(0,0,0,\.12\)/);
  assert.match(popoverStyles, /backdrop-filter:blur\(8px\)/);
  assert.doesNotMatch(popoverStyles, /transform:translateY|transition:/);
  assert.match(popoverStyles, /\.popover-head\{[^}]*margin:4px 8px 0/);
  assert.match(popoverStyles, /\.hub-open\{[^}]*height:28px;[^}]*padding:4px 8px;border:0;border-radius:\.75rem;background:transparent/);
  assert.match(popoverStyles, /\.hub-open:hover,\.hub-open:focus-visible\{background:var\(--color-token-list-hover-background/);
});

test('viewport changes keep an open popover aligned during native toolbar transitions', () => {
  const script = buildInjectorScript();
  const positioning = sourceSection(script, 'function cancelPopoverPositionBurst() {', 'function hideUsageTooltip()');

  assert.match(positioning, /POPOVER_POSITION_BURST_FRAMES/);
  assert.match(positioning, /requestAnimationFrame/);
  assert.match(script, /function handleViewportChange\(\) \{/);
  assert.match(script, /window\.addEventListener\('resize', handleViewportChange/);
  assert.match(script, /document\.addEventListener\('fullscreenchange', handleViewportChange/);
  assert.match(script, /window\.visualViewport\?\.addEventListener\?\.\('resize', handleViewportChange/);
});

test('every programmatic popover close synchronizes trigger and dialog ARIA state', () => {
  const script = buildInjectorScript();
  const visibility = sourceSection(script, 'function syncPopoverVisibility() {', 'function closePopover(');
  const openHub = sourceSection(script, 'function openHub() {', 'function toggleRequestPopover(');
  const responsive = sourceSection(script, 'function layoutRoot(footer, root) {', 'function layout() {');

  assert.match(visibility, /aria-expanded/);
  assert.match(visibility, /aria-hidden/);
  assert.match(openHub, /closePopover\(false\)/);
  assert.match(responsive, /closePopover\(false, false\)/);
  assert.doesNotMatch(responsive, /state\.popoverOpen = false/);
});

test('composer surface discovery skips inner utility classes that mention composer', () => {
  const surface = { name: 'surface containing the editor and footer' };
  const inputWrapper = { className: 'in-[[data-composer-body]]:h-full p-[var(--composer-editor-padding,0px)]' };
  const editor = {
    closest(selector) {
      // A combined selector would stop at this nearer input-only wrapper.
      return selector.includes('[class*="composer"]') ? inputWrapper : surface;
    },
  };

  assert.equal(findComposerSurface(editor), surface);
});

test('composer surface discovery retains the legacy fallback and handles absent surfaces', () => {
  const legacySurface = { className: 'composer-container' };
  const editor = {
    closest: selector => selector === '[class*="composer"]' ? legacySurface : null,
  };
  assert.equal(findComposerSurface(editor), legacySurface);
  assert.equal(findComposerSurface({ closest: () => null }), null);
  assert.equal(findComposerSurface(null), null);
});

test('composer footer detection accepts the embedded-editor grid and rejects its wrapper', () => {
  const editor = {};
  const actionPart = {
    contains: () => false,
    querySelector: () => ({}),
  };
  const editorPart = {
    contains: node => node === editor,
    querySelector: () => null,
  };
  const decorativePart = {
    contains: () => false,
    querySelector: () => null,
  };
  const embeddedFooter = { children: [actionPart, editorPart, actionPart] };
  const outerWrapper = {
    children: [
      decorativePart,
      { contains: node => node === editor, querySelector: () => ({}) },
      decorativePart,
    ],
  };
  const currentFooterRect = { width: 736, height: 76, top: 920 };
  const currentEditorRect = { bottom: 964 };

  assert.equal(
    isComposerFooterCandidate(embeddedFooter, editor, currentFooterRect, currentEditorRect),
    true,
  );
  assert.equal(
    isComposerFooterCandidate(outerWrapper, editor, { width: 736, height: 98, top: 906 }, currentEditorRect),
    false,
  );
  assert.equal(
    isComposerFooterCandidate(
      { children: [decorativePart, decorativePart, actionPart] },
      editor,
      { width: 736, height: 28, top: 968 },
      currentEditorRect,
    ),
    true,
  );
});

test('two-child responsive footer uses the shared controls row, not the editor grid item', () => {
  const element = (attributes = [], children = [], style = {}) => ({
    children,
    style,
    hasAttribute: name => attributes.includes(name),
    contains: node => children.some(child => child === node || child.contains(node)),
  });
  const editor = element();
  const input = element([], [editor]);
  const left = element(['data-composer-leading-controls'], [], { display: 'contents' });
  const right = element(['data-composer-trailing-controls'], [], { display: 'contents' });
  const row = element([], [left, right], { display: 'flex', flexDirection: 'row' });
  const footer = element(['data-composer-footer-responsive'], [input, row], { display: 'grid' });
  const getStyle = node => node.style;
  const footerRect = { width: 736, height: 76, top: 920 };
  const editorRect = { bottom: 960 };

  assert.equal(isComposerFooterCandidate(footer, editor, footerRect, editorRect), false);
  const expected = { left, middle: row, right, sharedRow: row };
  assert.deepEqual(findSharedComposerControls(footer, getStyle), expected);
  assert.equal(isComposerFooterCandidate(footer, editor, footerRect, editorRect, row), true);
  assert.equal(isComposerFooterCandidate(footer, element(), footerRect, editorRect, row), false);
  row.children.splice(1, 0, element(['data-codex-usage-root']));
  assert.deepEqual(findSharedComposerControls(footer, getStyle), expected, 'the mounted root does not change discovery');
  assert.equal(findSharedComposerControls(element([], [input, row]), getStyle), null, 'unmarked wrapper');
  row.children.splice(1, 1, element(['data-codex-usage-slot']));
  assert.deepEqual(findSharedComposerControls(footer, getStyle), expected, 'the flex slot does not change discovery');
  row.style.flexDirection = 'column';
  assert.equal(findSharedComposerControls(footer, getStyle), null, 'not a horizontal lane');
  row.style.flexDirection = 'row';
  row.children.splice(1, 0, element());
  assert.equal(findSharedComposerControls(footer, getStyle), null, 'does not consume another native item');
});

test('shared lane measures visible controls, not the elastic flex slot', () => {
  const rect = (left, right, top = 100, bottom = 128) => ({ left, right, top, bottom, width: right - left, height: bottom - top });
  const control = (box, visibility = 'visible') => ({ visibility, getBoundingClientRect: () => box });
  const measure = (row, slot, leading, trailing) => measureSharedUsageLane(row, slot, leading, trailing, el => el);
  const row = rect(0, 700);
  const slot = rect(110, 415);
  const leading = [control(rect(0, 28)), control(rect(28, 56.25)), control(rect(120, 150), 'hidden')];
  const trailing = [control(rect(526.5, 542.5)), control(rect(550, 640)), control(rect(672, 700)), control(rect(410, 450, 150, 180))];
  assert.deepEqual(measure(row, slot, leading, trailing), { inset: -53.75, width: 470.25 });
  trailing[0] = control(rect(560, 576));
  assert.deepEqual(measure(row, slot, leading, trailing), { inset: -53.75, width: 493.75 }, 'a new nearest control shifts the lane with an unchanged slot');
  assert.deepEqual(measure(row, slot, [], []), { inset: 0, width: 305 }, 'unrecognized groups fall back to the in-flow slot');
  assert.deepEqual(measure(row, slot, [control(rect(0, 520))], [control(rect(500, 550))]), { inset: 410, width: 0 }, 'never overlap native controls when the lane collapses');
});

test('replacement of a marked composer control group triggers recovery', () => {
  const trailingControls = {
    nodeType: 1,
    matches: selector => selector.includes('[data-composer-trailing-controls]'),
  };
  const mounted = { isConnected: true };
  assert.equal(classifyComposerMutations([{ addedNodes: [trailingControls], removedNodes: [] }], mounted, mounted), 'mount');
});

test('composer discovery supports the Codex 26.730 responsive layout attributes', () => {
  const script = buildInjectorScript();
  const discovery = sourceSection(
    script,
    'function findComposerFooter(surface, editor) {',
    'const usageStyles = `',
  );

  assert.match(script, /\[contenteditable="true"\]\[data-codex-composer="true"\]/);
  assert.match(script, /\[data-composer-surface-variant\]/);
  assert.match(discovery, /findComposerSurface\(editor\)/);
  assert.match(discovery, /\[data-composer-footer-responsive\]/);
  assert.match(discovery, /hasAttribute\('data-composer-footer-responsive'\)/);
});

test('composer discovery avoids scanning every div when a footer selector already matches', () => {
  const script = buildInjectorScript();
  const discovery = sourceSection(
    script,
    'function findComposerFooter(surface, editor) {',
    'const usageStyles = `',
  );

  assert.match(discovery, /const explicitCandidates =/);
  assert.match(discovery, /if \(explicitCandidates\.length\)/);
  assert.match(discovery, /querySelectorAll\('div'\)/);
});

test('injector caches hot-path usage and toolbar DOM references on each root', () => {
  const source = fs.readFileSync(new URL('../src/injector-script.mjs', import.meta.url), 'utf8');

  assert.match(source, /root\.__codexUsageElement/);
  assert.match(source, /root\.__codexUsageHubButton/);
  assert.match(source, /root\.__codexUsageRefreshButton/);
  assert.match(source, /const usage = root\.__codexUsageElement/);
  assert.match(source, /const refresh = root\.__codexUsageRefreshButton/);
});

test('only the remaining numeric value uses the blended purple-pink emphasis', () => {
  const source = fs.readFileSync(new URL('../src/injector-script.mjs', import.meta.url), 'utf8');

  assert.match(source, /\.remaining-value\{color:#c77dff;font-weight:600\}/);
  assert.match(source, /dynamicElement\('span', 'metric remaining'\)/);
  assert.match(source, /createTextNode\(periodLabel \? '剩 ' : '剩余 '\)/);
  assert.match(source, /remainingValue\.className = 'remaining-value'/);
  assert.match(source, /remainingValue\.textContent = remaining/);
  assert.match(source, /createTextNode\(` \$\{unit\}`\)/);
});

test('hot replacement aborts the previous global event listeners before creating new ones', () => {
  let abortCalls = 0;
  const existing = { eventController: { abort: () => { abortCalls += 1; } } };
  class FakeAbortController {
    constructor() {
      this.signal = { name: 'new-signal' };
    }
  }

  const controller = createInjectorEventController(existing, FakeAbortController);

  assert.equal(abortCalls, 1);
  assert.equal(controller instanceof FakeAbortController, true);
  assert.deepEqual(controller.signal, { name: 'new-signal' });
});

test('hot replacement clears a pending tooltip delay', () => {
  const script = buildInjectorScript();
  const teardown = sourceSection(script, 'if (existing) {', 'const state = {');

  assert.match(teardown, /if \(existing\.tooltipTimer\) clearTimeout\(existing\.tooltipTimer\)/);
});

test('refresh button publishes an invisible title action without a Runtime binding', () => {
  const script = buildInjectorScript();
  assert.match(script, new RegExp(PAGE_ACTION_SENTINEL));
  assert.match(script, /publishPageAction\('refresh'/);
  assert.doesNotMatch(script, /window\[refreshBinding\]|Runtime\.addBinding/);
});

test('icon popover exposes a refresh button that refreshes without closing the panel', () => {
  const script = buildInjectorScript();
  const portalSource = sourceSection(script, 'function ensurePopoverPortal() {', 'function usageTitle(');

  assert.match(portalSource, /<button id="popover-refresh" class="popover-refresh" type="button" aria-label="刷新 CCSwitch 用量">/);
  assert.match(portalSource, /getElementById\('popover-refresh'\)\.addEventListener\('click', event => \{/);
  assert.match(portalSource, /requestRefresh\(state\.popoverAnchor, false\)/);
  assert.match(script, /updateElementAttribute\(popoverRefreshButton, 'data-loading', popoverLoading \? 'true' : null\)/);
});

test('the grid control opens recent requests while only the popover footer publishes the Hub action', () => {
  const script = buildInjectorScript();
  const eventSource = sourceSection(script, 'function bindUsageEvents(instance, usage, hubButton, refreshButton) {', 'function ensureUsageElement(instance) {');
  const portalSource = sourceSection(script, 'function ensurePopoverPortal() {', 'function usageTitle(');
  assert.match(script, /publishPageAction\('open-hub'/);
  assert.doesNotMatch(script, /window\[hubBinding\]|Runtime\.addBinding/);
  assert.match(script, /id="open-hub"/);
  assert.match(script, /hubButton\.className = 'toolbar-action hub-trigger'/);
  assert.match(eventSource, /hubButton\.addEventListener\('click'/);
  assert.match(eventSource, /toggleRequestPopover\(instance\)/);
  assert.doesNotMatch(eventSource, /openHub\(\)|publishPageAction\('open-hub'/);
  assert.match(portalSource, /getElementById\('open-hub'\)\.addEventListener\('click', \(\) => openHub\(\)\)/);
  assert.doesNotMatch(eventSource, /usage\.addEventListener\('click'/);
  assert.doesNotMatch(eventSource, /usage\.addEventListener\('keydown'/);
  assert.match(script, /打开 All API Hub/);
});

test('recent request popover renders at most ten current-provider rows with model and token usage', () => {
  const script = buildInjectorScript();
  const renderer = sourceSection(script, 'function renderRecentRequests(portal, payload) {', 'function render(footers = null');

  assert.match(script, /id="recent-requests" class="request-list" role="list"/);
  assert.match(script, /\.popover\[data-mode="requests"\]\{width:min\(420px,calc\(100vw - 16px\)\)\}/);
  assert.match(renderer, /payload\.recentRequests\.slice\(0, 10\)/);
  assert.match(renderer, /const ageMinute = Math\.floor\(Date\.now\(\) \/ 60_000\)/);
  assert.match(renderer, /state\.recentRequestsPayload === payload && state\.recentRequestsAgeMinute === ageMinute/);
  assert.match(renderer, /item\.model \|\| item\.requestModel \|\| '未知模型'/);
  assert.match(renderer, /requestMetadata\(item\)/);
  assert.match(script, /`输入 \$\{formatTokenCount\(item\.inputTokens\)\}`/);
  assert.match(script, /`输出 \$\{formatTokenCount\(item\.outputTokens\)\}`/);
  assert.match(script, /formatRequestCost\(item\.totalCost \?\? item\.totalCostUsd, item\.costUnit \|\| 'USD'\)/);
  assert.match(script, /当前供应商还没有 Codex 请求记录/);
});

test('closing recent requests preserves the outgoing mode throughout the exit transition', () => {
  const script = buildInjectorScript();
  const renderer = sourceSection(script, 'function render(footers = null, shouldScheduleLayout = true) {', 'function findRightToolbar(');

  assert.match(
    renderer,
    /const popoverMode = state\.popoverOpen\s+\? \(state\.popoverMode \|\| 'balance'\)\s+: \(popover\.getAttribute\('data-mode'\) \|\| 'balance'\);/,
    'a closing request panel must not switch to the default balance mode before its fade-out finishes',
  );
});

test('Hub control shares refresh styling and stays inside the responsive content group', () => {
  const source = fs.readFileSync(new URL('../src/injector-script.mjs', import.meta.url), 'utf8');

  assert.match(source, /\.toolbar-action\{[^}]*width:28px[^}]*height:28px/);
  assert.match(source, /\.toolbar-action:hover\{background:var\(--color-token-list-hover-background/);
  assert.match(source, /refreshButton\.className = 'toolbar-action refresh'/);
  assert.match(source, /usage\.append\(dot, hubButton, refreshButton\)/);
  assert.match(source, /usage\.insertBefore\(element, hubButton\)/);
  assert.match(source, /:host\(\[data-mode="icon"\]\)[^{]*\.hub-trigger\{display:none\}/);
});

test('usage tooltips match the native Codex tooltip surface and spacing', () => {
  const script = buildInjectorScript();
  const portalSource = sourceSection(script, 'function ensurePopoverPortal() {', 'function usageTitle(');
  const tooltipSource = sourceSection(script, 'function showUsageTooltip(instance, text, anchorElement = null) {', 'function syncMirrors(');

  assert.match(portalSource, /\.tooltip\{[^}]*width:fit-content[^}]*max-width:min\(20rem,calc\(100vw - 16px\)\)/);
  assert.match(portalSource, /\.tooltip\{[^}]*padding:4px 8px[^}]*border:1px solid var\(--color-token-border,rgba\(127,127,127,\.08\)\)[^}]*border-radius:\.75rem/);
  assert.match(portalSource, /\.tooltip\{[^}]*box-shadow:none[^}]*font-size:var\(--text-sm,13px\)[^}]*font-weight:445/);
  assert.doesNotMatch(portalSource, /\.tooltip\{[^}]*translateY|\.tooltip\{[^}]*box-shadow:0/);
  assert.match(tooltipSource, /innerHeight - anchorRect\.top \+ 4/);
});

test('refresh loading animation follows the counter-clockwise arrow direction', () => {
  const source = fs.readFileSync(new URL('../src/injector-script.mjs', import.meta.url), 'utf8');

  assert.match(source, /@keyframes codex-usage-spin\{to\{transform:rotate\(-360deg\)\}\}/);
  assert.doesNotMatch(source, /@keyframes codex-usage-spin\{to\{transform:rotate\(360deg\)\}\}/);
});

test('hot payload rendering does not replace usage or popover innerHTML', () => {
  const script = buildInjectorScript();
  assert.doesNotMatch(script, /getElementById\('content'\)\.innerHTML\s*=/);
  assert.doesNotMatch(script, /popover\.innerHTML\s*=/);
});

test('injector reuses number formatting and reduced-motion query objects', () => {
  const script = buildInjectorScript();
  assert.equal((script.match(/new Intl\.NumberFormat/g) || []).length, 1);
  assert.doesNotMatch(script, /\.toLocaleString\(/);
  assert.equal((script.match(/matchMedia\(/g) || []).length, 1);
  assert.match(script, /reducedMotionQuery/);
});

test('primary and mirror layouts share one ResizeObserver', () => {
  const layoutObservation = sourceSection(buildInjectorScript(), 'function syncResizeObservation()', 'function resetTransientUiForMissingComposer()');
  assert.equal((layoutObservation.match(/new ResizeObserver/g) || []).length, 1);
  assert.match(layoutObservation, /addInstance\(state\.footer, state\.root\)/);
  assert.match(layoutObservation, /for \(const mirror of state\.mirrors\) addInstance\(mirror\.footer, mirror\.root\)/);
});

test('usage shadows share a stylesheet and keep a style-element fallback', () => {
  const script = buildInjectorScript();
  assert.match(script, /adoptedStyleSheets/);
  assert.match(script, /createElement\('style'\)/);
  assert.equal((script.match(/\.popover\{/g) || []).length, 1, 'popover CSS should only exist in the portal stylesheet');
});

test('mutation observer follows a stable ancestor that survives main replacement', () => {
  const body = { name: 'body' };
  const mainParent = { name: 'main-parent' };
  const main = { name: 'main', parentElement: mainParent };
  const composerParent = { name: 'composer-parent' };
  const documentNode = { body, querySelector: () => main };
  const bodyOnlyDocumentNode = { body, querySelector: () => null };
  const footerInMain = {
    parentElement: { name: 'footer-parent' },
    closest(selector) {
      if (selector.startsWith('main')) return main;
      return null;
    },
  };
  const footerInComposer = {
    parentElement: { name: 'footer-parent' },
    closest(selector) {
      if (selector.includes('composer-surface')) return { parentElement: composerParent };
      return null;
    },
  };

  assert.equal(findMutationObserverTarget(footerInMain, documentNode), mainParent);
  assert.equal(findMutationObserverTarget(footerInComposer, documentNode), composerParent);
  assert.equal(findMutationObserverTarget(null, documentNode), mainParent);
  assert.equal(findMutationObserverTarget(null, bodyOnlyDocumentNode), body);
  const appRoot = { name: 'app-root' };
  assert.equal(findMutationObserverTarget(null, { ...documentNode, getElementById: () => appRoot }), appRoot);
});

test('initial mount waits for lifecycle events without retry polling', () => {
  const script = buildInjectorScript();
  const startup = sourceSection(script, 'window[GLOBAL] = state;', 'return true;\n}');

  assert.match(startup, /mount\(\);/);
  assert.doesNotMatch(script, /function scheduleMountRecovery|const mountRetryDelays/);
});

test('injector coordinates theme, navigation, visibility and activation recovery', () => {
  const source = fs.readFileSync(new URL('../src/injector-script.mjs', import.meta.url), 'utf8');
  assert.match(source, /state\.themeObserver = new MutationObserver/);
  assert.match(source, /attributeFilter: \['class', 'style'\]/);
  assert.doesNotMatch(source, /function scheduleMountRecovery|const mountRetryDelays/);
  assert.match(source, /window\.addEventListener\('pageshow', maintainComposer/);
  assert.match(source, /window\.addEventListener\('focus', maintainComposer/);
  assert.match(source, /window\.addEventListener\('popstate'/);
  assert.match(source, /window\.navigation\?\.addEventListener\?\.\('navigatesuccess'/);
  assert.match(source, /document\.addEventListener\('visibilitychange'/);
  assert.match(source, /new ResizeObserver\(entries =>/);
  assert.match(source, /setInterval\(maintainComposer, COMPOSER_HEALTH_CHECK_MS\)/);
  assert.match(source, /clearInterval\(existing\.composerHealthTimer\)/);
});

test('mutation classifier mounts only for composer lifecycle changes', () => {
  const footer = { isConnected: true, contains: () => false };
  const root = { nodeType: 1, isConnected: true, contains: () => false, matches: () => false, querySelector: () => null };
  const textNode = { nodeType: 3 };
  const unrelatedElement = { nodeType: 1, contains: () => false, matches: () => false, querySelector: () => null };
  const editorElement = { nodeType: 1, contains: () => false, matches: selector => selector.includes('contenteditable'), querySelector: () => null };
  const footerChild = {};
  const footerWithChildren = { isConnected: true, contains: node => node === footerChild };
  const detachedRoot = { ...root, isConnected: false };
  const stableRemovedLeaf = {
    nodeType: 1,
    childElementCount: 0,
    contains: () => { throw new Error('stable mounts must skip detached-root containment checks'); },
    matches: () => false,
    querySelector: () => { throw new Error('leaf mutations must not scan descendants'); },
  };

  assert.equal(classifyComposerMutations([{ addedNodes: [textNode, unrelatedElement], removedNodes: [] }], footer, root), 'ignore');
  assert.equal(classifyComposerMutations([{ addedNodes: [editorElement], removedNodes: [] }], footer, root), 'mount');
  assert.equal(classifyComposerMutations([{ target: footerChild, addedNodes: [unrelatedElement], removedNodes: [] }], footerWithChildren, root), 'ignore');
  assert.equal(classifyComposerMutations([{ addedNodes: [unrelatedElement], removedNodes: [] }], footer, detachedRoot), 'ignore');
  assert.equal(classifyComposerMutations([{ addedNodes: [], removedNodes: [detachedRoot] }], footer, detachedRoot), 'mount');
  assert.equal(classifyComposerMutations([{ addedNodes: [], removedNodes: [stableRemovedLeaf] }], footer, root), 'ignore');
  assert.equal(mutationNeedsComposerSync([{ addedNodes: [textNode, unrelatedElement], removedNodes: [] }], footer, root), false);
  assert.equal(mutationNeedsComposerSync([{ addedNodes: [editorElement], removedNodes: [] }], footer, root), true);
  assert.equal(mutationNeedsComposerSync([{ target: footerChild, addedNodes: [unrelatedElement], removedNodes: [] }], footerWithChildren, root), false);
});

test('every composer lifecycle mutation synchronizes immediately', () => {
  const script = buildInjectorScript();
  const observer = sourceSection(
    script,
    'state.observer = new MutationObserver(records => {',
    'observeRelevantMutations();',
  );

  assert.match(observer, /const mutationAction = classifyComposerMutations\(records, state\.footer, state\.root\);/);
  assert.match(observer, /if \(mutationAction === 'mount'\) recoverComposerNow\(\);/);
  assert.doesNotMatch(observer, /scheduleLayout\(\)/);
  assert.ok(
    observer.indexOf('recoverComposerNow()') < observer.indexOf('});'),
    'composer lifecycle records must enter the immediate recovery path',
  );
});

test('an attribute-only chat handoff mounts and lays out usage in the observer callback', () => {
  const script = buildInjectorScript();
  const observer = sourceSection(script, 'state.observer = new MutationObserver(records => {', 'observeRelevantMutations();');
  const recovery = sourceSection(script, 'function recoverComposerNow(', 'function syncComposerVisibilityObservation(');
  const state = { composerSyncFrame: 10, layoutFrame: 11 };
  const calls = [];
  const mount = (force, deferLayout) => { calls.push(['mount', force, deferLayout]); return true; };
  const attribute = 'data-app-shell-active-page';
  const onMutation = new Function(
    'state', 'MutationObserver', 'ACTIVE_PAGE_ATTRIBUTE', 'classifyComposerMutations', 'mount', 'cancelAnimationFrame', 'renderLayout', 'scheduleSelectionProbe',
    `${recovery}\n${observer}\nreturn state.observer.callback;`,
  )(
    state, class { constructor(callback) { this.callback = callback; } }, attribute,
    () => { throw new Error('The active-page handoff should take precedence over child mutations'); },
    mount, frame => calls.push(['cancel', frame]), () => calls.push(['layout']), () => calls.push(['probe']),
  );

  assert.match(script, /attributeFilter: \[ACTIVE_PAGE_ATTRIBUTE\]/);
  onMutation([{ type: 'childList' }, { type: 'attributes', attributeName: attribute }]);
  assert.deepEqual(calls, [['mount', true, false], ['cancel', 10], ['cancel', 11], ['layout'], ['probe']]);
});

test('a collapsed observed composer enters immediate recovery', () => {
  const script = buildInjectorScript();
  const resizeObserver = sourceSection(
    script,
    'if (!state.resizeObserver) state.resizeObserver = new ResizeObserver(entries => {',
    'state.resizeObservedElements = uniqueElements;',
  );

  assert.match(resizeObserver, /if \(collapsed\) \{[\s\S]*const recovered = recoverComposerNow\(\);[\s\S]*if \(recovered\) scheduleLayout\(\);[\s\S]*return;[\s\S]*\}/);
  assert.ok(
    resizeObserver.indexOf('recoverComposerNow()') < resizeObserver.indexOf('scheduleLayout()'),
    'recovery must run before the next layout frame is requested',
  );
});

test('a retained editor revealed after the previous composer collapses triggers one recovery', () => {
  const helpers = sourceSection(buildInjectorScript(), 'function syncComposerVisibilityObservation(', 'function hasVisibleComposerMount()');
  const previousEditor = {};
  const nextEditor = {};
  const observed = new Map();
  const frames = [];
  let recoveries = 0;
  const state = {
    composerEditorVisibility: new Map(),
    composerSyncFrame: 0,
    composerVisibilityObserver: {
      observe: (editor, options) => observed.set(editor, options),
      unobserve: editor => observed.delete(editor),
    },
  };
  const { syncComposerVisibilityObservation, onComposerVisibilityResize } = new Function(
    'state', 'requestAnimationFrame', 'recoverComposerNow',
    `${helpers}\nreturn { syncComposerVisibilityObservation, onComposerVisibilityResize };`,
  )(state, callback => frames.push(callback), () => { recoveries += 1; });
  const resize = (target, inlineSize, blockSize) => onComposerVisibilityResize([
    { target, borderBoxSize: [{ inlineSize, blockSize }] },
  ]);

  syncComposerVisibilityObservation(new Map([[previousEditor, true], [nextEditor, false]]));
  assert.deepEqual(observed.get(nextEditor), { box: 'border-box' });
  resize(previousEditor, 630, 60);
  resize(previousEditor, 0, 0);
  assert.equal(frames.length, 0);

  resize(nextEditor, 630, 40);
  resize(nextEditor, 630, 60);
  assert.equal(frames.length, 1);
  frames.shift()();
  assert.equal(recoveries, 1);

  syncComposerVisibilityObservation(new Map([[nextEditor, true]]));
  assert.equal(observed.has(previousEditor), false);
  resize(previousEditor, 630, 40);
  assert.equal(frames.length, 0);
});

test('composer health check recovers stale mounts and collapsed lanes without laying out healthy ones', () => {
  const script = buildInjectorScript();
  const visibility = sourceSection(script, 'function isComposerVisible(', 'function findFooters()');
  const recovery = sourceSection(script, 'function hasVisibleComposerMount()', 'state.update = payload =>');
  const box = {
    isConnected: true,
    checkVisibility: () => true,
    getBoundingClientRect: () => ({ width: 600, height: 28 }),
  };
  const calls = [];
  const root = { ...box, __codexUsageElement: {}, hasAttribute: () => false };
  const footer = { ...box, contains: node => node === root };
  const lane = { ...box };
  const before = {};
  const slot = { parentElement: lane, nextElementSibling: before };
  Object.assign(root, { parentElement: slot, __codexUsageNativeFlow: { slot, lane, before } });
  const editor = { ...box };
  const state = { footer, root, mirrors: [] };
  const document = { visibilityState: 'visible', querySelectorAll: () => { calls.push('search'); return [editor]; } };
  let laneRestored = true;
  const maintainComposer = new Function(
    'state', 'document', 'COMPOSER_EDITOR_SELECTOR', 'scheduleComposerSync', 'scheduleLayout', 'syncSharedLane', 'syncSelection',
    `${visibility}\n${recovery}\nreturn maintainComposer;`,
  )(state, document, 'editor', () => calls.push('mount'), () => calls.push('layout'), () => { calls.push('measure'); return laneRestored; }, () => false);

  maintainComposer();
  assert.deepEqual(calls.splice(0), []);
  footer.checkVisibility = () => false;
  maintainComposer();
  assert.deepEqual(calls.splice(0), ['search', 'mount']);
  editor.checkVisibility = () => false;
  maintainComposer();
  assert.deepEqual(calls.splice(0), ['search']);

  footer.checkVisibility = () => true;
  root.hasAttribute = name => name === 'data-lane-collapsed';
  maintainComposer();
  assert.deepEqual(calls.splice(0), ['measure', 'layout']);
  laneRestored = false;
  maintainComposer();
  assert.deepEqual(calls.splice(0), ['measure']);
  document.visibilityState = 'hidden';
  maintainComposer();
  assert.deepEqual(calls, []);
});

test('root resize schedules layout only for a responsive-mode or native-flow change', () => {
  const script = buildInjectorScript();
  const resizeHelpers = sourceSection(
    script,
    'function rootResizeNeedsLayout(root) {',
    'function syncResizeObservation() {',
  );
  const resizeObserver = sourceSection(
    script,
    'if (!state.resizeObserver) state.resizeObserver = new ResizeObserver(entries => {',
    'state.resizeObservedElements = uniqueElements;',
  );

  assert.match(resizeHelpers, /const cached = root\.__codexUsageMeasurements;/);
  assert.match(resizeHelpers, /const width = root\.clientWidth;/);
  assert.match(resizeHelpers, /fits: spare >= -0\.5/);
  assert.match(resizeHelpers, /const selected = selectResponsiveUsageMode\(measurements, previousMode\);/);
  assert.match(resizeHelpers, /return selected !== previousMode;/);
  assert.match(resizeObserver, /const rootChanged = hasMeaningfulRootResize\(entries, roots\);/);
  assert.match(resizeObserver, /const nativeFlowChanged = roots\.some\(root => \{/);
  assert.match(resizeObserver, /const sharedNeedsLayout = syncSharedLanes\(roots\);/);
  assert.match(resizeObserver, /if \(sharedNeedsLayout \|\| nativeFlowChanged \|\| \(rootChanged && roots\.some\(rootResizeNeedsLayout\)\)\) scheduleLayout\(\);/);
  assert.doesNotMatch(resizeObserver, /scheduleRootResizeBurst/);
});

test('initial root observation is seeded and subpixel changes do not start a resize burst', () => {
  const script = buildInjectorScript();
  const resizeHelpers = sourceSection(
    script,
    'function seedRootResizeSizes(roots) {',
    'function rootResizeNeedsLayout(root) {',
  );
  const resizeSync = sourceSection(
    script,
    'function syncResizeObservation() {',
    'function mount(forceScan = false, deferLayout = true) {',
  );

  assert.match(script, /rootResizeSizes: new WeakMap\(\)/);
  assert.match(resizeHelpers, /state\.rootResizeSizes\.set\(root, \{ width: rect\.width, height: rect\.height \}\)/);
  assert.match(resizeHelpers, /Math\.abs\(next\.width - previous\.width\) > 0\.5/);
  assert.match(resizeHelpers, /Math\.abs\(next\.height - previous\.height\) > 0\.5/);
  assert.match(resizeSync, /seedRootResizeSizes\(roots\);\s+for \(const element of uniqueElements\) state\.resizeObserver\.observe\(element\);/);
});

test('mutation observer filter handles DOM node lists without iterator expansion', () => {
  const footer = { isConnected: true };
  const root = { isConnected: true };
  const unrelatedElement = { nodeType: 1, matches: () => false, querySelector: () => null };
  const editorElement = { nodeType: 1, matches: selector => selector.includes('contenteditable'), querySelector: () => null };
  const nodeList = node => ({
    0: node,
    length: 1,
    get [Symbol.iterator]() {
      throw new Error('hot-path filter must not expand DOM NodeLists');
    },
  });
  const emptyNodeList = { length: 0 };

  assert.equal(mutationNeedsComposerSync([{ addedNodes: nodeList(unrelatedElement), removedNodes: emptyNodeList }], footer, root), false);
  assert.equal(mutationNeedsComposerSync([{ addedNodes: emptyNodeList, removedNodes: nodeList(editorElement) }], footer, root), true);
});

test('injector scans footers only once during a forced mount', () => {
  const occurrences = buildInjectorScript().match(/findFooters\(\)/g) || [];
  assert.equal(occurrences.length, 2, 'one function declaration plus one call is expected');
});

test('menu clicks probe only the selected model without forcing composer recovery', () => {
  const script = buildInjectorScript();
  const listener = sourceSection(script, "document.addEventListener('click'", "document.addEventListener('keydown'");
  const probe = sourceSection(script, 'function scheduleSelectionProbe()', 'function composerBalance(');

  assert.match(listener, /closest\?\.\('\[role="menuitem"\]/);
  assert.match(listener, /scheduleSelectionProbe\(\)/);
  assert.match(probe, /performance\.now\(\) < deadline/);
  assert.doesNotMatch(listener + probe, /recoverComposerNow|scheduleComposerSync|scheduleLayout/);
});

test('balance tooltip only targets usage text', () => {
  const metric = { className: 'metric' };
  const meter = { className: 'meter' };
  const message = { className: 'message' };

  assert.equal(findUsageTooltipTarget(target({ '.metric,.meter,.message': metric })), metric);
  assert.equal(findUsageTooltipTarget(target({ '.metric,.meter,.message': meter })), meter);
  assert.equal(findUsageTooltipTarget(target({ '.metric,.meter,.message': message })), message);
  assert.equal(findUsageTooltipTarget(target()), null, 'blank usage area must not trigger the balance tooltip');
  assert.equal(findUsageTooltipTarget(target({ '.refresh,.hub-trigger,.hub-open': {} })), null, 'toolbar buttons must not trigger the balance tooltip');
});

test('moving inside the usage content group does not cross its hover boundary', () => {
  const metric = target({ '.metric,.meter,.message': { className: 'metric' } });
  const meter = target({ '.metric,.meter,.message': { className: 'meter' } });
  const blank = target();

  assert.equal(isUsageTooltipBoundaryCrossing(metric, blank), true);
  assert.equal(isUsageTooltipBoundaryCrossing(meter, metric), false);
  assert.equal(isUsageTooltipBoundaryCrossing(metric, meter), false);
  assert.equal(isUsageTooltipBoundaryCrossing(metric, blank), true);
});

test('usage freshness reflects failures and elapsed refresh intervals', () => {
  const now = Date.parse('2026-07-12T08:00:00.000Z');
  const payload = {
    status: 'ok',
    updatedAt: '2026-07-12T07:55:00.000Z',
    refreshIntervalMinutes: 5,
  };

  assert.equal(getUsageFreshness(payload, now), 'fresh');
  assert.equal(getUsageFreshness({ ...payload, queryError: 'timeout' }, now), 'degraded');
  assert.equal(getUsageFreshness({ ...payload, updatedAt: '2026-07-12T07:45:00.000Z' }, now), 'stale');
  assert.equal(getUsageFreshness({ ...payload, updatedAt: '2026-07-12T07:20:00.000Z' }, now), 'expired');
  assert.equal(getUsageFreshness({ ...payload, updatedAt: '2026-07-12T07:20:00.000Z', queryError: 'timeout' }, now), 'expired');
});

test('responsive layout hides fields by priority and uses hysteresis when expanding', () => {
  const constrained = {
    full: { fits: false, spare: -40 },
    compact: { fits: false, spare: -20 },
    'no-extra': { fits: false, spare: -8 },
    'no-used': { fits: true, spare: 3 },
    'no-meter': { fits: true, spare: 28 },
    'no-dot': { fits: true, spare: 40 },
    icon: { fits: true, spare: 0 },
  };
  assert.equal(selectResponsiveUsageMode(constrained, 'full'), 'no-used');

  const barelyExpanded = { ...constrained, 'no-extra': { fits: true, spare: 5 } };
  assert.equal(selectResponsiveUsageMode(barelyExpanded, 'no-used'), 'no-used');

  const comfortablyExpanded = { ...constrained, 'no-extra': { fits: true, spare: 14 } };
  assert.equal(selectResponsiveUsageMode(comfortablyExpanded, 'no-used'), 'no-extra');
});

test('continuous shrinking never restores fields that were already hidden', () => {
  const steps = [
    { width: 583, selected: 'no-used', expected: 'no-used' },
    { width: 516, selected: 'no-meter', expected: 'no-meter' },
    { width: 490, selected: 'no-used', expected: 'no-meter' },
    { width: 463, selected: 'no-meter', expected: 'no-meter' },
  ];
  let previousMode = 'full';
  let previousWidth = 736;
  let direction = '';

  for (const step of steps) {
    const stabilized = stabilizeResponsiveUsageMode(
      step.selected,
      previousMode,
      step.width,
      previousWidth,
      direction,
    );
    assert.equal(stabilized.mode, step.expected);
    previousMode = stabilized.mode;
    previousWidth = step.width;
    direction = stabilized.direction;
  }

  assert.equal(
    stabilizeResponsiveUsageMode('no-used', 'no-meter', 463, 463, 'settled').mode,
    'no-used',
    'settled layout may restore the most detailed mode that fits',
  );
});

test('continuous expanding never hides fields that were already restored', () => {
  const steps = [
    { width: 463, selected: 'no-meter', expected: 'no-meter' },
    { width: 481, selected: 'no-used', expected: 'no-used' },
    { width: 493, selected: 'no-meter', expected: 'no-used' },
    { width: 532, selected: 'no-used', expected: 'no-used' },
    { width: 598, selected: 'full', expected: 'full' },
  ];
  let previousMode = 'no-meter';
  let previousWidth = 463;
  let direction = 'settled';

  for (const step of steps) {
    const stabilized = stabilizeResponsiveUsageMode(
      step.selected,
      previousMode,
      step.width,
      previousWidth,
      direction,
    );
    assert.equal(stabilized.mode, step.expected);
    previousMode = stabilized.mode;
    previousWidth = step.width;
    direction = stabilized.direction;
  }

  assert.equal(
    stabilizeResponsiveUsageMode('no-meter', 'no-used', 598, 598, 'settled').mode,
    'no-meter',
    'settled layout may fold back to the most detailed mode that actually fits',
  );
});

test('cached mode metrics become live responsive measurements with one geometry snapshot', () => {
  const measurements = calculateResponsiveMeasurements({
    full: { requiredWidth: 120, refreshRightOffset: 60 },
    icon: { requiredWidth: 28, refreshRightOffset: 14 },
  }, {
    rootLeft: 100,
    rootWidth: 100,
    clientWidth: 100,
    nativeLeft: 205,
  });

  assert.deepEqual(measurements.full, { fits: false, spare: -20 });
  assert.deepEqual(measurements.icon, { fits: true, spare: 72 });
});

test('expanded native model triggers yield to the squeezed toolbar without shrinking the balance lane below its icon', () => {
  assert.equal(calculateExpandedNativeTriggerMaxWidth({ laneWidth: 301, naturalWidth: 224, reservedWidth: 20 }), null);
  assert.equal(calculateExpandedNativeTriggerMaxWidth({ laneWidth: 261, naturalWidth: 224, reservedWidth: 20 }), 213);
  assert.equal(calculateExpandedNativeTriggerMaxWidth({ laneWidth: 221, naturalWidth: 224, reservedWidth: 20 }), 173);
  assert.equal(calculateExpandedNativeTriggerMaxWidth({ laneWidth: 181, naturalWidth: 224, reservedWidth: 20 }), 133);
  assert.equal(calculateExpandedNativeTriggerMaxWidth({ laneWidth: 141, naturalWidth: 224, reservedWidth: 20 }), 93);
  assert.equal(calculateExpandedNativeTriggerMaxWidth({ laneWidth: 101, naturalWidth: 33, reservedWidth: 20 }), null);
});

test('injector caches responsive mode measurements and invalidates them for font changes', () => {
  const script = buildInjectorScript();
  assert.match(script, /__codexUsageMeasurements/);
  assert.match(script, /calculateResponsiveMeasurements/);
  assert.match(script, /document\.fonts/);
});

test('render fast path only writes changed element attributes', () => {
  const attributes = new Map([['data-status', 'ok']]);
  let writes = 0;
  const element = {
    getAttribute: name => attributes.get(name) ?? null,
    setAttribute(name, value) {
      writes += 1;
      attributes.set(name, String(value));
    },
    removeAttribute(name) {
      writes += 1;
      attributes.delete(name);
    },
  };

  assert.equal(updateElementAttribute(element, 'data-status', 'ok'), false);
  assert.equal(updateElementAttribute(element, 'data-status', 'error'), true);
  assert.equal(updateElementAttribute(element, 'data-status', null), true);
  assert.equal(writes, 2);
});

test('render coalesces geometry work through one animation frame', () => {
  const script = buildInjectorScript();
  const renderSource = sourceSection(script, 'function render(footers = null, shouldScheduleLayout = true) {', 'function findRightToolbar(');
  const schedulerSource = sourceSection(script, 'function renderLayout() {', 'function observeRelevantMutations() {');

  assert.match(renderSource, /scheduleLayout\(\);/);
  assert.doesNotMatch(renderSource, /\blayout\(\);/);
  assert.match(schedulerSource, /if \(state\.layoutFrame\) return;/);
  assert.match(schedulerSource, /state\.layoutFrame = requestAnimationFrame\(renderLayout\)/);
  assert.match(schedulerSource, /state\.layoutFrame = 0;\s+layout\(\);/);
});

test('refresh loading state skips geometry work unless icon mode toggles the popover', () => {
  const script = buildInjectorScript();
  const refreshHandler = sourceSection(
    script,
    'function requestRefresh(instance, togglePopover = false) {',
    'function ensureUsageElement(instance) {',
  );

  assert.match(refreshHandler, /if \(togglePopover\) \{[\s\S]*state\.popoverMode = state\.popoverOpen \? 'balance' : '';[\s\S]*\}/);
  assert.match(refreshHandler, /render\(null, togglePopover\);/);
  assert.match(refreshHandler, /requestRefresh\(instance, instance\.root\.dataset\.mode === 'icon'\);/);
  assert.doesNotMatch(refreshHandler, /\n\s*render\(\);/);
});

test('request-only payload updates skip balance DOM reconstruction and layout work', () => {
  const script = buildInjectorScript();
  const update = sourceSection(script, 'state.update = payload => {', 'state.mount = mount;');

  assert.match(script, /balancePayloadSignature/);
  assert.match(script, /__codexUsageContentSignature === view\.contentSignature/);
  assert.match(script, /balanceChanged = renderInstance\(instance\) \|\| balanceChanged/);
  assert.match(update, /const balanceChanged = render\(null, false\)/);
  assert.match(update, /if \(state\.popoverOpen && !balanceChanged\) positionPopover\(\)/);
});

test('toolbar flow cache is reused only while its DOM placement remains valid', () => {
  const right = {};
  const before = { isConnected: true };
  const laneParent = {};
  const lane = { isConnected: true, parentElement: laneParent };
  const root = { parentElement: lane, nextElementSibling: before };
  const styles = new Map([
    [lane, { display: 'flex', flexGrow: '1', flexShrink: '1' }],
    [laneParent, { display: 'flex', flexGrow: '0', flexShrink: '1' }],
  ]);
  const getStyle = element => styles.get(element) || { display: 'block', flexGrow: '0', flexShrink: '1' };
  const cache = { right, lane, before, signature: 'flex:1:1|flex:0:1' };

  assert.equal(isNativeFlowCacheValid(cache, root, right, getStyle), true);
  assert.equal(isNativeFlowCacheValid(cache, { ...root, nextElementSibling: null }, right, getStyle), false);
  assert.equal(isNativeFlowCacheValid({ ...cache, before: { isConnected: false } }, root, right, getStyle), false);
  styles.set(laneParent, { display: 'flex', flexGrow: '0', flexShrink: '0' });
  assert.equal(isNativeFlowCacheValid(cache, root, right, getStyle), false);
});

test('toolbar fallback preserves the Codex model lane and unwraps the ChatGPT contents layer', () => {
  const root = {};
  const modelGroup = {};
  const modelLane = {
    children: [modelGroup],
    firstElementChild: modelGroup,
  };
  const fixedActions = {};
  const outerToolbar = {
    children: [root, modelLane, fixedActions],
    firstElementChild: root,
  };
  const right = {
    children: [outerToolbar],
    firstElementChild: outerToolbar,
    contains: element => [outerToolbar, modelLane, modelGroup, fixedActions].includes(element),
  };
  modelGroup.parentElement = modelLane;
  root.nextElementSibling = modelLane;

  const styles = new Map([
    [right, { display: 'block', flexGrow: '0' }],
    [outerToolbar, { display: 'flex', flexGrow: '0' }],
    [modelLane, { display: 'flex', flexGrow: '1' }],
    [fixedActions, { display: 'flex', flexGrow: '0' }],
  ]);
  const getStyle = element => styles.get(element) || { display: 'block', flexGrow: '0' };

  assert.deepEqual(
    resolveNativeFlowPlacement(right, root, null, getStyle),
    { lane: modelLane, before: modelGroup },
  );
  assert.deepEqual(
    resolveNativeFlowPlacement(right, root, modelGroup, getStyle),
    { lane: modelLane, before: modelGroup },
  );

  const chatgptActions = {};
  const chatgptToolbar = {
    children: [chatgptActions],
    firstElementChild: chatgptActions,
  };
  const contents = {
    children: [chatgptToolbar],
    firstElementChild: chatgptToolbar,
  };
  const chatgptRight = {
    children: [contents],
    firstElementChild: contents,
    contains: element => [contents, chatgptToolbar, chatgptActions].includes(element),
  };
  styles.set(chatgptRight, { display: 'block', flexGrow: '0' });
  styles.set(contents, { display: 'contents', flexGrow: '0' });
  styles.set(chatgptToolbar, { display: 'flex', flexGrow: '0' });
  styles.set(chatgptActions, { display: 'flex', flexGrow: '0' });

  assert.deepEqual(
    resolveNativeFlowPlacement(chatgptRight, root, null, getStyle),
    { lane: chatgptToolbar, before: chatgptActions },
  );

  const chatgptModelGroup = { parentElement: chatgptActions };
  chatgptActions.parentElement = chatgptToolbar;
  styles.set(chatgptToolbar, { display: 'flex', flexGrow: '0', flexShrink: '0' });
  assert.deepEqual(
    resolveNativeFlowPlacement(chatgptRight, root, chatgptModelGroup, getStyle),
    { lane: chatgptActions, before: chatgptModelGroup },
    'single-line Chat keeps the accepted inline placement',
  );

  styles.set(chatgptToolbar, { display: 'flex', flexGrow: '0', flexShrink: '1' });
  assert.deepEqual(
    resolveNativeFlowPlacement(chatgptRight, root, chatgptModelGroup, getStyle),
    { lane: chatgptToolbar, before: chatgptActions },
    'multiline Chat promotes the root into the full free lane',
  );
});

test('usage root spans the entire free toolbar lane in every responsive mode', () => {
  const script = buildInjectorScript();
  const placementSource = sourceSection(script, 'function placeInNativeFlow(root, { left, right, sharedRow }) {', 'function responsiveMeasurementSignature(');
  const layoutSource = sourceSection(script, 'function layoutRoot(footer, root) {', 'function layout() {');

  assert.match(placementSource, /\{ lane: sharedRow, before: right \}/);
  assert.match(placementSource, /\? null : root\.nextElementSibling/);
  assert.match(placementSource, /setStyleIfChanged\(root\.style, 'flex', '1 999 399px'\)/);
  assert.match(placementSource, /setStyleIfChanged\(root\.style, 'maxWidth', 'none'\)/);
  assert.match(placementSource, /if \(sharedRow\) \{[\s\S]*slot\.appendChild\(root\);[\s\S]*'position', 'absolute'/);
  assert.match(placementSource, /setStyleIfChanged\(root\.style, 'width', size\)/);
  assert.match(placementSource, /const collapsed = width < 28;/);
  assert.match(placementSource, /root\.toggleAttribute\('data-lane-collapsed', collapsed\)/);
  assert.match(script, /:host\(\[data-lane-collapsed\]\) \.usage\{visibility:hidden\}/);
  assert.match(layoutSource, /syncSharedLane\(root\);/);
  assert.doesNotMatch(placementSource, /'399px'/);
  assert.doesNotMatch(layoutSource, /mode === 'icon'[\s\S]*root\.style\.(?:flex|width|maxWidth)/);
});

test('squeezed model menus constrain only the native transient trigger and restore it on close', () => {
  const script = buildInjectorScript();
  const layoutSource = sourceSection(script, 'function layoutRoot(footer, root) {', 'function layout() {');
  const constraintSource = sourceSection(script, 'function expandedNativeTrigger(native) {', 'function responsiveMeasurementSignature(');
  const teardown = sourceSection(script, 'if (existing) {', 'const state = {');

  assert.match(script, /data-inline-collapse-transient-width/);
  assert.match(layoutSource, /syncNativeTriggerConstraint\(root, native\)/);
  assert.match(constraintSource, /originalMaxWidth/);
  assert.match(constraintSource, /removeProperty\('max-width'\)/);
  assert.match(constraintSource, /calculateExpandedNativeTriggerMaxWidth/);
  assert.match(teardown, /existing\.releaseNativeTriggerConstraints\?\.\(\)/);
  assert.match(teardown, /if \(existing\.nativeTriggerSettleTimer\) clearTimeout\(existing\.nativeTriggerSettleTimer\)/);
  assert.match(script, /function scheduleNativeTriggerSettle\(\) \{[\s\S]*scheduleLayout\(\);[\s\S]*\}, 180\);/);
});

test('responsive mode transitions never translate the centered balance content', () => {
  const script = buildInjectorScript();
  const layoutSource = sourceSection(script, 'function layoutRoot(footer, root) {', 'function layout() {');

  assert.match(layoutSource, /usage\.animate\(\s*\[\{ opacity: 0\.58 \}, \{ opacity: 1 \}\]/);
  assert.doesNotMatch(layoutSource, /usage\.animate\([\s\S]*translateX/);
});

test('closed popover does not eagerly create its portal during render', () => {
  const script = buildInjectorScript();
  assert.match(script, /state\.popoverShadow\s*\|\|\s*\(state\.popoverOpen\s*\?\s*ensurePopoverPortal\(\)\s*:\s*null\)/);
  assert.match(script, /function positionPopover\(\) \{\s+if \(!state\.popoverOpen \|\| !state\.popoverShadow\) return;/);
  assert.match(script, /__codexUsageView/);
});
