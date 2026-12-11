import { enqueuePageActionTitle, PAGE_ACTION_SENTINEL } from './page-action-channel.mjs';
import { resolveComposerProviderId } from './host-scheduling.mjs';

export function findUsageTooltipTarget(target) {
  if (!target?.closest || target.closest('.refresh,.hub-trigger,.hub-open')) return null;
  return target.closest('.metric,.meter,.message');
}

export function isUsageTooltipBoundaryCrossing(target, relatedTarget, findTarget = findUsageTooltipTarget) {
  return Boolean(findTarget(target) && !findTarget(relatedTarget));
}

export function getUsageFreshness(payload, now = Date.now()) {
  if (payload?.status !== 'ok') return 'unknown';
  const updatedAt = Date.parse(payload.updatedAt || '');
  if (!Number.isFinite(updatedAt)) return payload.queryError ? 'degraded' : 'unknown';
  const intervalMinutes = Math.max(1, Number(payload.refreshIntervalMinutes) || 5);
  const age = Math.max(0, now - updatedAt);
  if (age >= Math.max(30, intervalMinutes * 6) * 60_000) return 'expired';
  if (payload.queryError) return 'degraded';
  if (age >= Math.max(10, intervalMinutes * 2) * 60_000) return 'stale';
  return 'fresh';
}

export function formatUsageAge(updatedAt, now = Date.now()) {
  const timestamp = Date.parse(updatedAt || '');
  if (!Number.isFinite(timestamp)) return '未知';
  const minutes = Math.max(0, Math.floor((now - timestamp) / 60_000));
  if (minutes < 1) return '刚刚';
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  return `${Math.floor(hours / 24)} 天前`;
}

export function formatRequestTime(value) {
  if (value == null || value === '') return '--';
  const milliseconds = Number(value);
  if (!Number.isFinite(milliseconds) || milliseconds < 0) return '--';
  return `${(milliseconds / 1_000).toFixed(1)}s`;
}

export function calculatePopoverPlacement(buttonRect, viewportHeight, desiredHeight, gap = 4, margin = 8) {
  const height = Math.max(0, Number(viewportHeight) || 0);
  const top = Math.max(0, Number(buttonRect?.top) || 0);
  const bottom = Math.max(top, Number(buttonRect?.bottom) || top);
  const availableAbove = Math.max(0, top - gap - margin);
  const availableBelow = Math.max(0, height - bottom - gap - margin);
  const boundedDesiredHeight = Math.max(1, Math.min(Number(desiredHeight) || 1, Math.max(0, height - margin * 2)));
  const placement = availableAbove >= boundedDesiredHeight || availableAbove >= availableBelow ? 'above' : 'below';
  return {
    placement,
    maxHeight: Math.floor(placement === 'above' ? availableAbove : availableBelow),
    top: placement === 'below' ? Math.round(bottom + gap) : null,
    bottom: placement === 'above' ? Math.round(height - top + gap) : null,
  };
}

export function selectResponsiveUsageMode(measurements, previousMode = '', upgradeMargin = 12) {
  const modes = ['full', 'compact', 'no-extra', 'no-used', 'no-meter', 'no-dot', 'icon'];
  const selected = modes.find(mode => measurements?.[mode]?.fits) || 'icon';
  const previousIndex = modes.indexOf(previousMode);
  const selectedIndex = modes.indexOf(selected);
  if (previousIndex > selectedIndex && measurements?.[previousMode]?.fits && measurements?.[selected]?.spare < upgradeMargin) {
    return previousMode;
  }
  return selected;
}

export function calculateResponsiveMeasurements(modeMetrics, {
  rootLeft = 0,
  rootWidth = 0,
  usageLeft = rootLeft,
  usageWidth = rootWidth,
  clientWidth = rootWidth,
  nativeLeft = null,
} = {}) {
  const usageCenter = usageLeft + usageWidth / 2;
  return Object.fromEntries(Object.entries(modeMetrics || {}).map(([mode, metric]) => {
    const contentSpare = clientWidth - Number(metric.requiredWidth || 0);
    const refreshRightOffset = Number(metric.refreshRightOffset);
    const controlsSpare = nativeLeft == null || !Number.isFinite(refreshRightOffset)
      ? Number.POSITIVE_INFINITY
      : nativeLeft - (usageCenter + refreshRightOffset);
    return [mode, {
      fits: contentSpare >= -0.5 && controlsSpare >= -0.5,
      spare: contentSpare,
    }];
  }));
}

export function calculateExpandedNativeTriggerMaxWidth({
  laneWidth = 0,
  naturalWidth = 0,
  reservedWidth = 0,
  rootMinimumWidth = 28,
  triggerMinimumWidth = 28,
} = {}) {
  const lane = Math.max(0, Number(laneWidth) || 0);
  const natural = Math.max(0, Number(naturalWidth) || 0);
  const reserved = Math.max(0, Number(reservedWidth) || 0);
  const rootMinimum = Math.max(0, Number(rootMinimumWidth) || 0);
  const triggerMinimum = Math.max(0, Number(triggerMinimumWidth) || 0);
  const available = Math.max(triggerMinimum, lane - rootMinimum - reserved);
  return natural > available + 0.5 ? available : null;
}

export function stabilizeResponsiveUsageMode(
  selectedMode,
  previousMode,
  currentConstraintWidth,
  previousConstraintWidth,
  previousDirection = '',
) {
  const modes = ['full', 'compact', 'no-extra', 'no-used', 'no-meter', 'no-dot', 'icon'];
  let direction = previousDirection;
  if (Number.isFinite(currentConstraintWidth) && Number.isFinite(previousConstraintWidth)) {
    if (currentConstraintWidth < previousConstraintWidth - 0.5) direction = 'shrinking';
    else if (currentConstraintWidth > previousConstraintWidth + 0.5) direction = 'expanding';
  }
  const selectedIndex = modes.indexOf(selectedMode);
  const previousIndex = modes.indexOf(previousMode);
  if (direction === 'shrinking' && selectedIndex >= 0 && previousIndex >= 0 && selectedIndex < previousIndex) {
    return { mode: previousMode, direction };
  }
  if (direction === 'expanding' && selectedIndex >= 0 && previousIndex >= 0 && selectedIndex > previousIndex) {
    return { mode: previousMode, direction };
  }
  return { mode: selectedMode, direction };
}

export function findMutationObserverTarget(footer, documentNode = globalThis.document) {
  const mainSelector = 'main,[role="main"],[data-codex-main]';
  const composerSelector = '.composer-surface-chrome,[data-composer-surface],[data-composer-surface-variant],[class*="composer"]';
  const appRoot = footer?.closest?.('#root') || documentNode?.getElementById?.('root');
  if (appRoot) return appRoot;
  const main = footer?.closest?.(mainSelector);
  if (main?.parentElement) return main.parentElement;
  const composer = footer?.closest?.(composerSelector);
  if (composer?.parentElement) return composer.parentElement;
  if (footer?.parentElement) return footer.parentElement;
  const fallbackMain = documentNode?.querySelector?.(mainSelector);
  return fallbackMain?.parentElement || fallbackMain || documentNode?.body || null;
}

export function classifyComposerMutations(records, footer, root) {
  const selector = '.ProseMirror[contenteditable="true"],[contenteditable="true"].ProseMirror,[contenteditable="true"][role="textbox"],[contenteditable="true"][data-lexical-editor="true"],[contenteditable="true"][data-codex-composer="true"],.composer-surface-chrome,[data-composer-surface],[data-composer-surface-variant],[data-composer-footer],[data-composer-footer-responsive],[data-composer-leading-controls],[data-composer-trailing-controls],[class*="_footer_"]';
  const stableMount = Boolean(footer?.isConnected && root?.isConnected);
  for (let recordIndex = 0; recordIndex < records.length; recordIndex += 1) {
    const record = records[recordIndex];
    for (let listIndex = 0; listIndex < 2; listIndex += 1) {
      const nodes = listIndex === 0 ? record.addedNodes : record.removedNodes;
      for (let nodeIndex = 0; nodeIndex < nodes.length; nodeIndex += 1) {
        const node = nodes[nodeIndex];
        if (node?.nodeType !== 1) continue;
        if (
          (listIndex === 1 && !stableMount && (
            node === footer
            || node === root
            || node.contains?.(footer)
            || node.contains?.(root)
          ))
          || node.matches?.(selector)
          || (node.childElementCount !== 0 && node.querySelector?.(selector))
        ) return 'mount';
      }
    }
  }
  return 'ignore';
}

export function mutationNeedsComposerSync(records, footer, root) {
  return classifyComposerMutations(records, footer, root) === 'mount';
}

export function createInjectorEventController(existing, AbortControllerType = globalThis.AbortController) {
  existing?.eventController?.abort();
  return new AbortControllerType();
}

export function updateElementAttribute(element, name, value) {
  if (!element) return false;
  const normalized = value == null ? null : String(value);
  if (element.getAttribute(name) === normalized) return false;
  if (normalized == null) element.removeAttribute(name);
  else element.setAttribute(name, normalized);
  return true;
}

export function findComposerSurface(editor) {
  // Utility classes inside the editor can mention composer CSS variables/selectors.
  // Prefer the actual surface marker before the legacy class-name fallback.
  return editor?.closest?.('.composer-surface-chrome, [data-composer-surface], [data-composer-surface-variant]')
    || editor?.closest?.('[class*="composer"]')
    || null;
}

export function findSharedComposerControls(footer, getStyle = globalThis.getComputedStyle) {
  if (!footer?.hasAttribute?.('data-composer-footer-responsive') && !footer?.hasAttribute?.('data-composer-footer')) return null;
  // Codex can put both control groups in one flex row below the input grid item.
  // Use the semantic groups, not generated CSS class names or button labels.
  for (const row of [footer, ...footer.children]) {
    const controls = Array.from(row.children).filter(child => (
      !child.hasAttribute('data-codex-usage-root') && !child.hasAttribute('data-codex-usage-slot')
    ));
    if (controls.length !== 2) continue;
    const [left, right] = controls;
    if (!left.hasAttribute('data-composer-leading-controls') || !right.hasAttribute('data-composer-trailing-controls')) continue;
    const style = getStyle(row);
    if (style.display === 'flex' && style.flexDirection === 'row') {
      return { left, middle: row, right, sharedRow: row };
    }
  }
  return null;
}

export function findSharedLaneControls(group) {
  // Include Context usage (role=img) as well as the interactive controls.
  return [...group.querySelectorAll('button, a[href], [role="button"], [role="img"], [data-composer-navigation-target]')];
}

export function measureSharedUsageLane(row, slot, leading, trailing, getStyle = globalThis.getComputedStyle) {
  const edge = (elements, isLeading) => {
    let result = null;
    for (const element of elements) {
      const rect = element.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0 || rect.top >= row.bottom || rect.bottom <= row.top) continue;
      if (getStyle(element).visibility !== 'visible') continue;
      const value = isLeading ? rect.right : rect.left;
      result = result == null ? value : (isLeading ? Math.max(result, value) : Math.min(result, value));
    }
    return result;
  };
  const left = Math.max(row.left, Math.min(edge(leading, true) ?? slot.left, row.right));
  const right = Math.max(left, Math.min(edge(trailing, false) ?? slot.right, row.right));
  return { inset: left - slot.left, width: right - left };
}

export function isComposerFooterCandidate(element, editor, rect, editorRect, sharedRow = null) {
  if (!editor || !rect || !editorRect || rect.width <= 0 || rect.height < 20) return false;
  if (sharedRow) {
    return !sharedRow.contains(editor) && (element.contains(editor) || (
      sharedRow === element && rect.height <= 52 && rect.top >= editorRect.bottom - 24
    ));
  }
  const children = Array.from(element?.children || []);
  if (children.length < 3) return false;
  const editorPart = children.find(child => child === editor || child.contains?.(editor));
  const embeddedEditorLayout = Boolean(editorPart && children.filter(child => (
    child !== editorPart
    && child.querySelector?.('button,[role="button"],[aria-label]')
  )).length >= 2);

  if (embeddedEditorLayout) return true;
  return rect.height <= 52 && rect.top >= editorRect.bottom - 24;
}

export function isNativeFlowCacheValid(cache, root, right, getStyle = globalThis.getComputedStyle) {
  const flowSignature = lane => {
    const signature = element => {
      if (!element) return '';
      const style = getStyle(element);
      return [style.display || '', style.flexGrow || '', style.flexShrink || ''].join(':');
    };
    return `${signature(lane)}|${signature(lane?.parentElement)}`;
  };
  return Boolean(
    cache
    && cache.right === right
    && cache.lane?.isConnected
    && (cache.before == null || cache.before.isConnected)
    && (cache.slot || root)?.parentElement === cache.lane
    && (cache.slot || root)?.nextElementSibling === cache.before
    && (!cache.slot || root?.parentElement === cache.slot)
    && cache.signature === flowSignature(cache.lane)
  );
}

export function resolveNativeFlowPlacement(right, root, toolbar, getStyle = globalThis.getComputedStyle) {
  const toolbarParent = toolbar?.parentElement;
  if (toolbarParent && right?.contains?.(toolbarParent) && getStyle(toolbarParent).display === 'flex') {
    const outerToolbar = toolbarParent.parentElement;
    const toolbarParentStyle = getStyle(toolbarParent);
    const outerToolbarStyle = outerToolbar ? getStyle(outerToolbar) : null;
    if (
      Number.parseFloat(toolbarParentStyle.flexGrow) <= 0
      && outerToolbar
      && outerToolbar !== right
      && right.contains?.(outerToolbar)
      && outerToolbarStyle?.display === 'flex'
      && Number.parseFloat(outerToolbarStyle.flexShrink) > 0
    ) {
      return { lane: outerToolbar, before: toolbarParent };
    }
    return { lane: toolbarParent, before: toolbar };
  }

  const findFlexContainer = container => {
    for (const element of Array.from(container?.children || [])) {
      if (element === root) continue;
      const display = getStyle(element).display;
      if (display === 'flex') return element;
      if (display === 'contents') {
        const nested = findFlexContainer(element);
        if (nested) return nested;
      }
    }
    return null;
  };
  const outerToolbar = findFlexContainer(right) || right;
  const flexibleLane = Array.from(outerToolbar?.children || []).find(element => (
    element !== root
    && getStyle(element).display === 'flex'
    && Number.parseFloat(getStyle(element).flexGrow) > 0
  ));
  const lane = flexibleLane || (getStyle(outerToolbar).display === 'flex' ? outerToolbar : right);
  const candidateBefore = lane?.firstElementChild || null;
  return { lane, before: candidateBefore === root ? root.nextElementSibling : candidateBefore };
}

export { PAGE_ACTION_SENTINEL };
// Read only the committed model-picker props. Labels omit aggregation prefixes
// and can be identical across suppliers; no message or editor content is read.
export function readComposerModelSelection(footer) {
  const trigger = footer?.querySelector?.('[data-codex-intelligence-trigger="true"], [data-composer-navigation-target="reasoning"]');
  if (!trigger || trigger.getAttribute?.('aria-busy') === 'true'
    || trigger.getAttribute?.('aria-label') === 'Loading model…') return { model: '', conversationId: '' };
  const valid = (value, maximum) => typeof value === 'string' && value.length <= maximum
    && !/[\u0000-\u0020\u007f]/.test(value) ? value : '';
  let model = valid(trigger.getAttribute?.('data-selected-model'), 256)
    || valid(trigger.getAttribute?.('data-model-slug'), 256);
  let conversationId = '';
  const fiberKey = Object.keys(trigger).find(key => key.startsWith('__reactFiber$'));
  let fiber = fiberKey ? trigger[fiberKey] : null;
  let root = fiber;
  for (let index = 0; root?.return && index < 256; index += 1) root = root.return;
  if (root?.stateNode?.current && root.stateNode.current === root.alternate && fiber?.alternate) fiber = fiber.alternate;
  for (let index = 0; fiber && index < 96; index += 1, fiber = fiber.return) {
    const props = fiber.memoizedProps;
    if (!props || typeof props !== 'object') continue;
    if (!model && Array.isArray(props.models) && typeof props.onSelectModel === 'function') {
      model = valid(props.model, 256);
    }
    if (!conversationId) conversationId = valid(props.conversationId, 160);
    if (model && conversationId) break;
  }
  return { model, conversationId };
}

export const INJECTOR_VERSION = 109;

function installCodexUsageExtension(findUsageTooltipTarget, isUsageTooltipBoundaryCrossing, getUsageFreshness, formatUsageAge, formatRequestTime, calculatePopoverPlacement, selectResponsiveUsageMode, calculateResponsiveMeasurements, calculateExpandedNativeTriggerMaxWidth, stabilizeResponsiveUsageMode, findMutationObserverTarget, classifyComposerMutations, createInjectorEventController, updateElementAttribute, findComposerSurface, findSharedComposerControls, findSharedLaneControls, measureSharedUsageLane, isComposerFooterCandidate, isNativeFlowCacheValid, resolveNativeFlowPlacement, readComposerModelSelection, resolveComposerProviderId, enqueuePageActionTitle, pageActionSentinel, version) {
  const VERSION = version;
  const GLOBAL = '__CODEX_CCSWITCH_USAGE__';
  const ROOT_ID = 'codex-ccswitch-usage-root';
  const ACTIVE_PAGE_ATTRIBUTE = 'data-app-shell-active-page';
  const COMPOSER_EDITOR_SELECTOR = '.ProseMirror[contenteditable="true"],[contenteditable="true"][role="textbox"],[contenteditable="true"][data-lexical-editor="true"],[contenteditable="true"][data-codex-composer="true"]';
  const COMPOSER_HEALTH_CHECK_MS = 1000;
  const POPOVER_ID = 'codex-ccswitch-usage-popover';
  const POPOVER_POSITION_BURST_FRAMES = 30;
  const NATIVE_MODEL_TRIGGER_SELECTOR = '[data-codex-intelligence-trigger="true"], [data-composer-navigation-target="reasoning"]';
  const NATIVE_MODEL_TRANSIENT_ATTRIBUTE = 'data-inline-collapse-transient-width';
  const REFRESH_LOADING_TIMEOUT_MS = 95_000;
  const existing = window[GLOBAL];
  if (existing?.version === VERSION) {
    return existing.mount() === true;
  }
  const eventController = createInjectorEventController(existing);
  if (existing) {
    existing.popoverOpen = false;
    existing.releaseNativeTriggerConstraints?.();
    existing.observer?.disconnect();
    existing.themeObserver?.disconnect();
    existing.resizeObserver?.disconnect();
    existing.composerVisibilityObserver?.disconnect();
    existing.sharedControlsObserver?.disconnect();
    existing.selectionObserver?.disconnect();
    existing.titleObserver?.disconnect();
    if (existing.selectionFrame) cancelAnimationFrame(existing.selectionFrame);
    if (existing.primary) clearTimeout(existing.primary.refreshTimer);
    for (const mirror of existing.mirrors || []) {
      clearTimeout(mirror.refreshTimer);
      removeUsageRoot(mirror.root);
    }
    for (const timer of existing.layoutTimers || []) clearTimeout(timer);
    if (existing.tooltipTimer) clearTimeout(existing.tooltipTimer);
    if (existing.refreshLoadingTimer) clearTimeout(existing.refreshLoadingTimer);
    if (existing.requestLoadingTimer) clearTimeout(existing.requestLoadingTimer);
    if (existing.quotaResetTimer) clearTimeout(existing.quotaResetTimer);
    if (existing.mountTimer) clearTimeout(existing.mountTimer);
    if (existing.resizeSettleTimer) clearTimeout(existing.resizeSettleTimer);
    if (existing.nativeTriggerSettleTimer) clearTimeout(existing.nativeTriggerSettleTimer);
    if (existing.rootResizeSettleTimer) clearTimeout(existing.rootResizeSettleTimer);
    if (existing.composerHealthTimer) clearInterval(existing.composerHealthTimer);
    if (existing.layoutFrame) cancelAnimationFrame(existing.layoutFrame);
    if (existing.popoverPositionFrame) cancelAnimationFrame(existing.popoverPositionFrame);
    if (existing.composerSyncFrame) cancelAnimationFrame(existing.composerSyncFrame);
    if (existing.sharedLaneFrame) cancelAnimationFrame(existing.sharedLaneFrame);
    removeUsageRoot(existing.root);
    existing.popoverRoot?.remove();
    existing.root = null;
    existing.shadow = null;
    existing.footer = null;
  }

  const state = {
    version: VERSION,
    epoch: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
    payload: null,
    routes: null,
    defaultProviderId: '',
    balances: new Map(),
    recentRequests: null,
    pendingRefreshes: new Map(),
    pageActionMarker: '',
    titleObserver: null,
    primary: null,
    root: null,
    shadow: null,
    footer: null,
    refreshToken: 0,
    refreshRequestedAt: 0,
    actionToken: 0,
    observer: null,
    observerTarget: null,
    themeObserver: null,
    resizeObserver: null,
    resizeObservedElements: [],
    composerVisibilityObserver: null,
    composerEditorVisibility: new Map(),
    composerHealthTimer: 0,
    sharedControlsObserver: null,
    sharedObservedElements: [],
    sharedControlListDirty: false,
    sharedPositionTransitions: new Set(),
    sharedLaneFrame: 0,
    layoutFrame: 0,
    composerSyncFrame: 0,
    popoverOpen: false,
    popoverMode: '',
    popoverTrigger: null,
    requestRefreshToken: 0,
    requestLoading: false,
    requestLoadingTimer: 0,
    quotaResetTimer: 0,
    popoverRoot: null,
    popoverShadow: null,
    layoutTimers: [],
    mirrors: [],
    nextRootId: 1,
    popoverAnchor: null,
    popoverProviderId: '',
    tooltipAnchor: null,
    tooltipTimer: 0,
    popoverPayload: null,
    popoverBalanceView: null,
    recentRequestsPayload: null,
    recentRequestsLoadingRendered: false,
    recentRequestsAgeMinute: -1,
    eventController,
    usageStyleSheet: null,
    resizeSettleTimer: 0,
    nativeTriggerSettleTimer: 0,
    popoverPositionFrame: 0,
    rootResizeSizes: new WeakMap(),
    selectionObserver: null,
    selectionTriggers: [],
    selectionFrame: 0,
  };

  const loadingBalance = { status: 'loading', providerName: 'CCSwitch', message: '读取中…' };
  const missingSelection = { status: 'loading', providerName: '聚合模式', message: '正在识别当前对话供应商…' };
  const unknownSelection = { status: 'error', providerName: '聚合模式', message: '当前模型未匹配到聚合供应商' };
  const noProvider = { status: 'error', providerName: 'CCSwitch', message: '没有找到当前 Codex 供应商' };

  const numberFormatter = new Intl.NumberFormat(undefined, {
    maximumFractionDigits: 2,
    minimumFractionDigits: 0,
  });
  const reducedMotionQuery = matchMedia('(prefers-reduced-motion: reduce)');
  const responsiveModes = ['full', 'compact', 'no-extra', 'no-used', 'no-meter', 'no-dot', 'icon'];

  const formatNumber = value => {
    if (value == null || value === '') return '';
    const number = Number(value);
    if (!Number.isFinite(number)) return '';
    return numberFormatter.format(number);
  };

  const balancePayloadSignature = payload => JSON.stringify([
    payload?.status,
    payload?.providerId,
    payload?.providerDisplayName,
    payload?.providerName,
    payload?.accountBrowser,
    payload?.websiteUrl,
    payload?.message,
    payload?.extra,
    payload?.periodLabel,
    payload?.hideTotal,
    payload?.refreshIntervalMinutes,
    payload?.used,
    payload?.remaining,
    payload?.total,
    payload?.unit,
    payload?.updatedAt,
    payload?.queryError,
    payload?.subscriptionQuota,
  ]);

  function footerParts(footer) {
    const sharedControls = findSharedComposerControls(footer);
    if (sharedControls) return sharedControls;
    const children = footer?.children;
    if (!children || children.length < 3) return null;
    return { left: children[0], middle: children[1], right: children[children.length - 1] };
  }

  function findComposerFooter(surface, editor) {
    const editorRect = editor.getBoundingClientRect();
    const surfaceRect = surface.getBoundingClientRect();
    const explicitCandidates = [...new Set([
      ...surface.querySelectorAll('[data-composer-footer], [data-composer-footer-responsive], [class*="_footer_"], [class*="grid-cols-"]'),
    ])];
    let best = null;
    let bestScore = -Infinity;
    const evaluate = candidates => {
      for (const element of candidates) {
        const parts = footerParts(element);
        if (!parts) continue;
        const rect = element.getBoundingClientRect();
        if (!isComposerFooterCandidate(element, editor, rect, editorRect, parts.sharedRow)) continue;
        const className = String(element.className || '');
        let score = 0;
        if (element.hasAttribute('data-composer-footer')) score += 8;
        if (element.hasAttribute('data-composer-footer-responsive')) score += 8;
        if (className.includes('_footer_')) score += 6;
        if (className.includes('grid-cols-')) score += 4;
        if (element.children.length === 3) score += 2;
        if (rect.bottom >= surfaceRect.bottom - 48) score += 2;
        if (element.querySelector('button,[role="button"],[aria-label]')) score += 2;
        if (score > bestScore) {
          best = element;
          bestScore = score;
        }
      }
    };
    if (explicitCandidates.length) evaluate(explicitCandidates);
    else evaluate([...surface.querySelectorAll('div')]);
    if (bestScore < 2 && explicitCandidates.length) {
      evaluate([...surface.querySelectorAll('div')].filter(element => !explicitCandidates.includes(element)));
    }
    return bestScore >= 2 ? best : null;
  }

  function isComposerVisible(element) {
    if (!element?.isConnected || element.checkVisibility?.({ visibilityProperty: true, contentVisibilityAuto: true }) === false) return false;
    const { width, height } = element.getBoundingClientRect();
    return width > 0 && height > 0;
  }

  function findFooters() {
    const editors = document.querySelectorAll(COMPOSER_EDITOR_SELECTOR);
    const footers = [];
    const editorVisibility = new Map();
    for (const editor of editors) {
      const visible = isComposerVisible(editor);
      editorVisibility.set(editor, visible);
      if (!visible) continue;
      const surface = findComposerSurface(editor);
      if (!surface) continue;
      const footer = findComposerFooter(surface, editor);
      if (footer && !footers.includes(footer)) footers.push(footer);
    }
    syncComposerVisibilityObservation(editorVisibility);
    return footers;
  }

  const usageStyles = `
    :host{font:inherit;color:inherit;min-width:0;transition:opacity .15s cubic-bezier(.4,0,.2,1);}
    *{box-sizing:border-box}
    .usage{height:28px;display:flex;align-items:center;justify-content:center;gap:var(--spacing-token-button-composer-gap,4px);min-width:0;overflow:hidden;white-space:nowrap;color:var(--color-token-text-tertiary,var(--color-text-foreground-tertiary,currentColor));font-family:inherit;font-size:var(--text-sm,13px);font-weight:inherit;line-height:18px;letter-spacing:normal}
    .status-dot{width:6px;height:6px;border-radius:9999px;background:var(--color-text-success,#40c977);flex:0 0 auto}
    .usage[data-status="error"] .status-dot{background:var(--color-text-warning,#ff8549)}
    .usage[data-query-error="true"] .status-dot{background:var(--color-text-warning,#ff8549)}
    .usage[data-freshness="degraded"] .status-dot{background:var(--color-text-warning,#ff8549)}
    .usage[data-freshness="stale"] .status-dot{background:#e7ad23}
    .usage[data-freshness="expired"] .status-dot{background:currentColor;opacity:.55}
    .usage[data-status="unsupported"] .status-dot{background:var(--color-token-text-tertiary,currentColor)}
    .metric{flex:0 0 auto;color:inherit;font:inherit;letter-spacing:inherit}
    .remaining-value{color:#c77dff;font-weight:600}
    .metric strong{font:inherit;color:inherit}
    .meter{width:44px;height:4px;border-radius:999px;background:color-mix(in srgb,currentColor 13%,transparent);overflow:hidden;flex:0 0 auto}
    .meter>i{height:100%;display:block;background:#168bd2;border-radius:inherit}
    .meter[data-balance-level="warning"]>i{background:var(--color-text-warning,#ff9f43)}
    .meter[data-balance-level="critical"]>i{background:var(--color-text-danger,#ef4444)}
    .usage[data-balance-level="warning"] .remaining-value{color:var(--color-text-warning,#ff9f43)}
    .usage[data-balance-level="critical"] .remaining-value{color:var(--color-text-danger,#ef4444)}
    .toolbar-action{appearance:none;border:0;background:transparent;color:inherit;width:28px;height:28px;padding:6px;display:grid;place-items:center;border-radius:9999px;cursor:pointer;flex:0 0 auto;font:inherit;line-height:18px}
    .toolbar-action:hover{background:var(--color-token-list-hover-background,var(--color-background-button-tertiary-hover,rgba(127,127,127,.053)))}
    .toolbar-action:active{background:color-mix(in srgb,var(--color-token-text-primary,currentColor) 15%,transparent)}
    .toolbar-action svg{display:block;width:16px;height:16px;fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}
    .refresh[data-loading="true"] svg{animation:codex-usage-spin .8s linear infinite}
    .message{overflow:hidden;text-overflow:ellipsis;color:inherit;font:inherit}
    @keyframes codex-usage-spin{to{transform:rotate(-360deg)}}
    @media (prefers-reduced-motion:reduce){:host{transition:none}.refresh svg{animation:none!important}}
    :host([data-mode="compact"]) .extra-secondary{display:none}
    :host([data-mode="no-extra"]) .extra{display:none}
    :host([data-mode="no-used"]) .extra,:host([data-mode="no-used"]) .used{display:none}
    :host([data-mode="no-meter"]) .extra,:host([data-mode="no-meter"]) .used,:host([data-mode="no-meter"]) .meter{display:none}
    :host([data-mode="no-dot"]) .extra,:host([data-mode="no-dot"]) .used,:host([data-mode="no-dot"]) .meter,:host([data-mode="no-dot"]) .status-dot{display:none}
    :host([data-mode="icon"]) .status-dot,:host([data-mode="icon"]) .metric,:host([data-mode="icon"]) .meter,:host([data-mode="icon"]) .message,:host([data-mode="icon"]) .hub-trigger{display:none}
    :host([data-mode="icon"]) .usage{justify-content:center;gap:0}
    :host([data-lane-collapsed]) .usage{visibility:hidden}
    :host([data-mode="hidden"]){opacity:0!important;visibility:hidden!important;pointer-events:none!important}
  `;

  function installUsageStyles(shadow) {
    if (!state.usageStyleSheet && typeof CSSStyleSheet === 'function' && 'replaceSync' in CSSStyleSheet.prototype && 'adoptedStyleSheets' in shadow) {
      try {
        state.usageStyleSheet = new CSSStyleSheet();
        state.usageStyleSheet.replaceSync(usageStyles);
      } catch {
        state.usageStyleSheet = null;
      }
    }
    if (state.usageStyleSheet && 'adoptedStyleSheets' in shadow) {
      try {
        shadow.adoptedStyleSheets = [...shadow.adoptedStyleSheets, state.usageStyleSheet];
        return;
      } catch {}
    }
    const style = document.createElement('style');
    style.textContent = usageStyles;
    shadow.appendChild(style);
  }

  function createRoot() {
    const root = document.createElement('div');
    root.id = ROOT_ID;
    root.dataset.codexUsageRoot = 'primary';
    root.style.cssText = 'display:block;position:absolute;left:0;top:0;min-width:0;height:28px;overflow:hidden;pointer-events:auto;z-index:2;';
    const shadow = root.attachShadow({ mode: 'open' });
    installUsageStyles(shadow);
    const content = document.createElement('div');
    content.id = 'content';
    shadow.appendChild(content);
    state.root = root;
    state.shadow = shadow;
    state.primary = { root, shadow };
    return root;
  }

  function createMirror(footer) {
    const root = document.createElement('div');
    const id = state.nextRootId++;
    root.id = `${ROOT_ID}-${id}`;
    root.dataset.codexUsageRoot = 'mirror';
    root.style.cssText = 'display:block;position:absolute;left:0;top:0;min-width:0;height:28px;overflow:hidden;pointer-events:auto;z-index:2;';
    const shadow = root.attachShadow({ mode: 'open' });
    installUsageStyles(shadow);
    const content = document.createElement('div');
    content.id = 'content';
    shadow.appendChild(content);
    const mirror = { id, footer, root, shadow };
    state.mirrors.push(mirror);
    return mirror;
  }

  function removeUsageRoot(root) {
    root?.remove();
    root?.__codexUsageSlot?.remove();
  }

  function removeMirror(mirror) {
    if (state.popoverAnchor === mirror) closePopover(false, false);
    clearComposerRefresh(mirror);
    state.pendingRefreshes.delete(mirror.id);
    releaseNativeTriggerConstraint(mirror.root);
    removeUsageRoot(mirror.root);
    state.mirrors = state.mirrors.filter(item => item !== mirror);
    if (state.tooltipAnchor === mirror) hideUsageTooltip();
  }

  function ensurePopoverPortal() {
    let host = document.getElementById(POPOVER_ID);
    if (!host) {
      host = document.createElement('div');
      host.id = POPOVER_ID;
      host.style.cssText = 'position:fixed;left:0;top:0;width:0;height:0;overflow:visible;pointer-events:none;z-index:2147483000;';
      document.body.appendChild(host);
      const shadow = host.attachShadow({ mode: 'open' });
      shadow.innerHTML = `<style>
        *{box-sizing:border-box}
        .popover{position:fixed;box-sizing:border-box;z-index:2147483000;width:min(236px,calc(100vw - 16px));max-height:calc(100vh - 16px);padding:4px;border:0;border-radius:15px;background:var(--color-token-dropdown-background,rgb(38,38,38));background:color-mix(in srgb,var(--color-token-dropdown-background,rgb(38,38,38)) 90%,transparent);box-shadow:0 0 0 .5px var(--color-token-border,rgba(127,127,127,.08)),0 8px 16px -4px rgba(0,0,0,.12);backdrop-filter:blur(8px);-webkit-backdrop-filter:blur(8px);color:var(--color-token-text-primary,currentColor);font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;font-size:var(--text-sm,13px);font-weight:445;line-height:18px;letter-spacing:normal;display:flex;flex-direction:column;overflow:hidden;opacity:0;visibility:hidden;pointer-events:none}
        .popover.open{opacity:1;visibility:visible;pointer-events:auto}
        .popover[data-mode="requests"]{width:min(420px,calc(100vw - 16px))}
        .popover-head{display:flex;flex:0 0 auto;align-items:center;justify-content:space-between;height:24px;margin:4px 8px 0;color:var(--color-token-text-tertiary,currentColor)}
        .popover-head-title{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font:inherit}
        .popover-refresh{appearance:none;display:grid;place-items:center;width:28px;height:28px;margin:-2px -6px -2px 0;padding:0;border:0;border-radius:7px;background:transparent;color:var(--color-token-text-tertiary,currentColor);cursor:pointer}
        .popover-refresh:hover{background:var(--color-token-list-hover-background,rgba(127,127,127,.08));color:var(--color-token-text-primary,currentColor)}
        .popover-refresh:focus-visible{outline:2px solid var(--color-token-text-primary,currentColor);outline-offset:1px}
        .popover-refresh svg{width:16px;height:16px;fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}
        .popover-refresh[data-loading="true"] svg{animation:popover-refresh-spin .9s linear infinite}
        .popover-grid{display:grid;flex:1 1 auto;min-height:0;gap:6px;margin:8px 8px 0;overflow-y:auto;overscroll-behavior:contain}
        .popover[data-mode="requests"] .popover-grid{display:none}
        .request-quota{display:none;flex:0 0 auto;margin:5px 8px 0;padding:4px 8px;border-radius:8px;background:var(--color-background-button-tertiary,rgba(127,127,127,.06));color:var(--color-token-text-primary,currentColor);font-size:12px;line-height:18px;white-space:pre-line;overflow-wrap:anywhere}
        .popover[data-mode="requests"] .request-quota:not([hidden]){display:block}
        .popover-row{display:flex;align-items:center;justify-content:space-between;gap:12px;min-width:0;min-height:30px;padding:6px 9px;border-radius:8px;background:var(--color-background-button-tertiary,rgba(127,127,127,.04))}
        .popover-label{flex:0 0 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--color-token-text-tertiary,currentColor)}
        .popover-value{flex:1 1 auto;min-width:0;max-width:100%;overflow-wrap:anywhere;text-align:right;color:var(--color-token-text-primary,currentColor);font:inherit}
        .request-list{display:none;flex:1 1 auto;min-height:0;margin:8px 8px 0;overflow-y:auto;overscroll-behavior:contain;scrollbar-gutter:stable}
        .popover[data-mode="requests"] .request-list{display:block}
        .request-item{padding:9px 4px;border-bottom:1px solid var(--color-token-border,rgba(127,127,127,.12))}
        .request-item:last-child{border-bottom:0}
        .request-main{display:grid;grid-template-columns:minmax(0,1fr) auto minmax(0,1fr);align-items:center;gap:10px;min-width:0}
        .request-model{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--color-token-text-primary,currentColor);font-weight:600}
        .request-timing{justify-self:center;color:var(--color-token-text-tertiary,currentColor);font-size:12px;font-weight:inherit;line-height:17px;font-variant-numeric:tabular-nums;white-space:nowrap}
        .request-age{min-width:0;justify-self:end;overflow:hidden;text-overflow:ellipsis;color:var(--color-token-text-tertiary,currentColor);font-size:12px;white-space:nowrap}
        .request-meta{display:flex;align-items:center;flex-wrap:wrap;gap:2px 8px;min-width:0;margin-top:3px;color:var(--color-token-text-tertiary,currentColor);font-size:12px;line-height:17px}
        .request-meta>span:not(.request-cost):not(.request-error){min-width:0;overflow-wrap:anywhere}
        .request-cost{margin-left:auto;color:var(--color-token-text-primary,currentColor);white-space:nowrap}
        .request-error{color:var(--color-text-warning,#ff9f43);white-space:nowrap}
        .request-empty{padding:22px 4px;text-align:center;color:var(--color-token-text-tertiary,currentColor)}
        .hub-open{appearance:none;position:relative;flex:0 0 auto;width:auto;height:28px;margin:9px 4px 0;padding:4px 8px;border:0;border-radius:.75rem;background:transparent;color:var(--color-token-text-primary,currentColor);font:inherit;cursor:pointer;display:flex;align-items:center;justify-content:center;gap:8px}
        .hub-open::before{content:"";position:absolute;left:0;right:0;top:-5px;border-top:1px solid var(--color-token-border,rgba(127,127,127,.08));pointer-events:none}
        .hub-open:hover,.hub-open:focus-visible{background:var(--color-token-list-hover-background,rgba(127,127,127,.08));outline:0}
        .hub-open svg{width:14px;height:14px;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}
        .hub-open span{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
        .hub-open .external-icon{width:12px;height:12px}
        .tooltip{position:fixed;z-index:2147483001;width:fit-content;max-width:min(20rem,calc(100vw - 16px));padding:4px 8px;border:1px solid var(--color-token-border,rgba(127,127,127,.08));border-radius:.75rem;background:var(--color-token-dropdown-background,rgb(38,38,38));box-shadow:none;color:var(--color-token-foreground,var(--color-token-text-primary,#fff));font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;font-size:var(--text-sm,13px);font-weight:445;line-height:1.4286;letter-spacing:normal;white-space:normal;overflow-wrap:break-word;user-select:none;opacity:0;visibility:hidden;pointer-events:none}
        .tooltip.open{opacity:1;visibility:visible}
        @keyframes popover-refresh-spin{to{transform:rotate(-360deg)}}
        @media (prefers-reduced-motion:reduce){.popover-refresh[data-loading="true"] svg{animation:none}}
      </style><div id="popover" class="popover" data-mode="balance" role="dialog" aria-labelledby="popover-title" aria-hidden="true" tabindex="-1">
        <div class="popover-head"><span id="popover-title" class="popover-head-title">额度</span><button id="popover-refresh" class="popover-refresh" type="button" aria-label="刷新 CCSwitch 用量"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 12a9 9 0 0 0-15.22-6.49L3 8"></path><path d="M3 3v5h5"></path><path d="M3 12a9 9 0 0 0 15.22 6.49L21 16"></path><path d="M16 16h5v5"></path></svg></button></div>
        <div id="popover-grid" class="popover-grid"></div><div id="request-quota" class="request-quota" hidden></div><div id="recent-requests" class="request-list" role="list"></div><button id="open-hub" class="hub-open" type="button"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="4" width="6" height="6" rx="1.25"></rect><rect x="14" y="4" width="6" height="6" rx="1.25"></rect><rect x="4" y="14" width="6" height="6" rx="1.25"></rect><rect x="14" y="14" width="6" height="6" rx="1.25"></rect></svg><span>打开 All API Hub</span><svg class="external-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M14 4h6v6"></path><path d="M20 4 11 13"></path><path d="M20 13v6a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h6"></path></svg></button>
      </div><div id="tooltip" class="tooltip" role="tooltip"></div>`;
      shadow.getElementById('open-hub').addEventListener('click', () => openHub());
      shadow.getElementById('popover-refresh').addEventListener('click', event => {
        event.preventDefault();
        event.stopPropagation();
        if (state.popoverMode === 'requests') requestRecentRequests(state.popoverAnchor);
        else requestRefresh(state.popoverAnchor, false);
      });
    }
    state.popoverRoot = host;
    state.popoverShadow = host.shadowRoot;
    return state.popoverShadow;
  }

  function usageTitle(payload) {
    const values = [];
    if (payload.extra) values.push(payload.extra);
    const prefix = payload.periodLabel ? `${payload.periodLabel} ` : '';
    if (payload.used != null) values.push(`${prefix}已用 ${formatNumber(payload.used)} ${payload.unit || ''}`.trim());
    if (payload.remaining != null) values.push(`${prefix}剩余 ${formatNumber(payload.remaining)} ${payload.unit || ''}`.trim());
    if (payload.message) values.push(payload.message);
    if (payload.updatedAt) values.push(`更新于 ${formatUsageAge(payload.updatedAt)}`);
    if (payload.queryError) values.push('最近刷新失败，当前显示缓存数据');
    return values.filter(Boolean).join(' · ');
  }

  function popoverRows(payload) {
    const rows = [];
    if (payload.status === 'ok') {
      if (payload.extra) {
        const parts = String(payload.extra).split(/[，,；;|]+/).map(part => part.trim()).filter(Boolean);
        for (const part of parts) {
          const match = part.match(/^([^:：]+)[:：]\s*(.*)$/);
          rows.push(match ? [match[1], match[2]] : ['额度', part]);
        }
      }
      const prefix = payload.periodLabel ? `${payload.periodLabel} ` : '';
      if (payload.used != null) rows.push([`${prefix}已用`, `${formatNumber(payload.used)}${payload.unit ? ` ${payload.unit}` : ''}`]);
      if (payload.remaining != null) rows.push([`${prefix}剩余`, `${formatNumber(payload.remaining)}${payload.unit ? ` ${payload.unit}` : ''}`]);
      if (payload.updatedAt) rows.push(['更新于', formatUsageAge(payload.updatedAt)]);
      if (payload.queryError) rows.push(['查询状态', '最近刷新失败，当前为缓存数据']);
    } else {
      rows.push(['状态', payload.message || (payload.status === 'unsupported' ? '未配置用量' : '读取中…')]);
    }
    return rows;
  }

  function formatTokenCount(value) {
    const number = Math.max(0, Number(value) || 0);
    const compact = (divisor, suffix) => {
      const scaled = number / divisor;
      const digits = scaled >= 100 ? 0 : 1;
      return `${scaled.toFixed(digits).replace(/\.0$/, '')}${suffix}`;
    };
    if (number >= 1_000_000) return compact(1_000_000, 'M');
    if (number >= 1_000) return compact(1_000, 'k');
    return String(Math.trunc(number));
  }

  function formatRequestCost(value, unit = 'USD') {
    if (value == null || value === '') return '--';
    const number = Math.max(0, Number(value) || 0);
    const normalizedUnit = String(unit || 'USD').trim().toUpperCase();
    const symbol = normalizedUnit === 'CNY' ? '¥' : normalizedUnit === 'USD' ? '$' : '';
    if (normalizedUnit === 'TOKENS') return `${formatTokenCount(number)} tokens`;
    if (number > 0 && number < 0.0001) return `<${symbol || ''}0.0001${symbol ? '' : ` ${unit}`}`.trim();
    const amount = number === 0 ? '0' : number.toFixed(number < 1 ? 4 : 2);
    return `${symbol}${amount}${symbol ? '' : ` ${unit}`}`.trim();
  }

  function requestMetadata(item) {
    const values = [
      `输入 ${formatTokenCount(item.inputTokens)}`,
      `输出 ${formatTokenCount(item.outputTokens)}`,
    ];
    if (Number(item.cacheReadTokens) > 0) values.push(`缓存 ${formatTokenCount(item.cacheReadTokens)}`);
    if (Number(item.cacheCreationTokens) > 0) values.push(`写缓存 ${formatTokenCount(item.cacheCreationTokens)}`);
    return values;
  }

  function positionPopover() {
    if (!state.popoverOpen || !state.popoverShadow) return;
    const anchor = state.popoverAnchor?.root?.isConnected
      ? state.popoverAnchor
      : { root: state.root, shadow: state.shadow };
    const button = state.popoverMode === 'requests'
      ? anchor.root?.__codexUsageHubButton
      : anchor.root?.__codexUsageRefreshButton;
    const popover = state.popoverShadow.querySelector('.popover');
    if (!button || !popover) return;
    const buttonRect = button.getBoundingClientRect();
    popover.style.maxHeight = `${Math.max(0, window.innerHeight - 16)}px`;
    const popoverRect = popover.getBoundingClientRect();
    const left = Math.max(8, Math.min(window.innerWidth - popoverRect.width - 8, buttonRect.left + buttonRect.width / 2 - popoverRect.width / 2));
    popover.style.left = `${Math.round(left)}px`;
    const placement = calculatePopoverPlacement(
      buttonRect,
      window.innerHeight,
      Math.max(popover.scrollHeight || 0, popoverRect.height || 0),
    );
    popover.style.maxHeight = `${placement.maxHeight}px`;
    if (placement.placement === 'above') {
      popover.style.removeProperty('top');
      popover.style.bottom = `${placement.bottom}px`;
    } else {
      popover.style.removeProperty('bottom');
      popover.style.top = `${placement.top}px`;
    }
  }

  function cancelPopoverPositionBurst() {
    if (!state.popoverPositionFrame) return;
    cancelAnimationFrame(state.popoverPositionFrame);
    state.popoverPositionFrame = 0;
  }

  function schedulePopoverPositionBurst() {
    if (!state.popoverOpen || state.popoverPositionFrame) return;
    let framesRemaining = POPOVER_POSITION_BURST_FRAMES;
    const run = () => {
      state.popoverPositionFrame = requestAnimationFrame(() => {
        state.popoverPositionFrame = 0;
        if (!state.popoverOpen) return;
        positionPopover();
        framesRemaining -= 1;
        if (framesRemaining > 0) run();
      });
    };
    run();
  }

  function handleViewportChange() {
    scheduleLayout();
    if (!state.popoverOpen) return;
    positionPopover();
    schedulePopoverPositionBurst();
  }

  function hideUsageTooltip() {
    if (state.tooltipTimer) clearTimeout(state.tooltipTimer);
    state.tooltipTimer = 0;
    state.popoverShadow?.getElementById('tooltip')?.classList.remove('open');
    state.tooltipAnchor = null;
  }

  function showUsageTooltip(instance, text, anchorElement = null) {
    if (!text || !instance?.root?.isConnected) return;
    const tooltip = ensurePopoverPortal().getElementById('tooltip');
    const usage = instance.root?.__codexUsageElement;
    if (!tooltip || !usage) return;
    state.tooltipAnchor = instance;
    tooltip.textContent = text;
    tooltip.classList.add('open');
    const contentRects = anchorElement ? [] : [...usage.querySelectorAll('.metric,.meter,.message')]
      .filter(element => getComputedStyle(element).display !== 'none')
      .map(element => element.getBoundingClientRect())
      .filter(rect => rect.width > 0 && rect.height > 0);
    const anchorRect = anchorElement?.getBoundingClientRect() || (contentRects.length ? (() => {
      const left = Math.min(...contentRects.map(rect => rect.left));
      const right = Math.max(...contentRects.map(rect => rect.right));
      return { left, right, width: right - left, top: Math.min(...contentRects.map(rect => rect.top)) };
    })() : usage.getBoundingClientRect());
    const tooltipRect = tooltip.getBoundingClientRect();
    const left = Math.max(8, Math.min(innerWidth - tooltipRect.width - 8, anchorRect.left + anchorRect.width / 2 - tooltipRect.width / 2));
    tooltip.style.left = `${Math.round(left)}px`;
    tooltip.style.bottom = `${Math.round(innerHeight - anchorRect.top + 4)}px`;
  }
  function syncMirrors(footers = null) {
    if (!state.shadow || !state.footer) return;
    const desiredFooters = footers?.filter(footer => footer !== state.footer) || state.mirrors.map(mirror => mirror.footer).filter(footer => footer?.isConnected);
    for (const mirror of [...state.mirrors]) {
      if (!mirror.footer?.isConnected || !desiredFooters.includes(mirror.footer)) removeMirror(mirror);
    }
    for (const footer of desiredFooters) {
      let mirror = state.mirrors.find(item => item.footer === footer);
      const parts = footerParts(footer);
      if (!parts) {
        if (mirror) removeMirror(mirror);
        continue;
      }
      if (!mirror) mirror = createMirror(footer);
      placeInNativeFlow(mirror.root, parts);
    }
    syncResizeObservation();
  }

  function createRefreshIcon() {
    const namespace = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(namespace, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    for (const pathData of ['M21 12a9 9 0 0 0-15.22-6.49L3 8', 'M3 3v5h5', 'M3 12a9 9 0 0 0 15.22 6.49L21 16', 'M16 16h5v5']) {
      const path = document.createElementNS(namespace, 'path');
      path.setAttribute('d', pathData);
      svg.appendChild(path);
    }
    return svg;
  }

  function createHubIcon() {
    const namespace = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(namespace, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    for (const [x, y] of [[4, 4], [14, 4], [4, 14], [14, 14]]) {
      const rect = document.createElementNS(namespace, 'rect');
      rect.setAttribute('x', x);
      rect.setAttribute('y', y);
      rect.setAttribute('width', '6');
      rect.setAttribute('height', '6');
      rect.setAttribute('rx', '1.25');
      svg.appendChild(rect);
    }
    return svg;
  }

  function publishPageAction(action) {
    state.actionToken += 1;
    const title = document.title;
    const markerIndex = title.lastIndexOf(pageActionSentinel);
    const baseTitle = markerIndex < 0 ? title : title.slice(0, markerIndex);
    const pendingTitle = state.pageActionMarker ? baseTitle + state.pageActionMarker : title;
    document.title = enqueuePageActionTitle(pendingTitle, {
      action,
      token: state.actionToken,
      requestedAt: Date.now(),
    }, pageActionSentinel);
    const nextMarkerIndex = document.title.lastIndexOf(pageActionSentinel);
    state.pageActionMarker = nextMarkerIndex < 0 ? '' : document.title.slice(nextMarkerIndex);
  }

  function composerInstances() {
    return state.primary ? [state.primary, ...state.mirrors] : state.mirrors;
  }

  function syncSelection() {
    const instances = composerInstances().filter(instance => instance.root.isConnected);
    const triggers = instances.map(({ footer }) => footer?.querySelector(NATIVE_MODEL_TRIGGER_SELECTOR)).filter(Boolean);
    let changed = false;
    if (triggers.length !== state.selectionTriggers.length
      || triggers.some((trigger, index) => trigger !== state.selectionTriggers[index])) {
      changed = true;
      state.selectionObserver.disconnect();
      state.selectionTriggers = triggers;
      for (const trigger of triggers) {
        state.selectionObserver.observe(trigger, {
          childList: true, characterData: true, subtree: true, attributes: true,
          attributeFilter: ['data-selected-model', 'data-model-slug', 'aria-busy', 'aria-label'],
        });
      }
    }
    for (const instance of instances) {
      const selection = readComposerModelSelection(instance.footer);
      if (selection.model === instance.selection?.model
        && selection.conversationId === instance.selection?.conversationId) continue;
      instance.selection = selection;
      changed = true;
    }
    if (changed && state.routes) publishPageAction('selection-change');
    return changed;
  }

  function scheduleSelectionProbe() {
    if (!state.routes || state.selectionFrame) return;
    const deadline = performance.now() + 200;
    const check = () => {
      state.selectionFrame = 0;
      if (syncSelection()) render(null, false);
      if (performance.now() < deadline) state.selectionFrame = requestAnimationFrame(check);
    };
    state.selectionFrame = requestAnimationFrame(check);
  }

  function composerBalance(instance) {
    const model = instance?.selection?.model || '';
    const id = resolveComposerProviderId(model, state.routes, state.defaultProviderId);
    return state.balances.get(id) || (state.routes
      ? (model ? unknownSelection : missingSelection)
      : state.payload ? noProvider : loadingBalance);
  }

  function popoverBalance() {
    const anchor = state.popoverAnchor || state.primary;
    const balance = composerBalance(anchor);
    const recent = state.recentRequests;
    if (state.popoverMode !== 'requests' || !recent || recent.composerId !== anchor?.id
      || recent.token !== state.requestRefreshToken || recent.providerId !== (balance.providerId || '')) return balance;
    if (state.popoverBalanceView?.balance === balance && state.popoverBalanceView.recent === recent) return state.popoverBalanceView.value;
    const value = { ...balance, ...recent };
    state.popoverBalanceView = { balance, recent, value };
    return value;
  }

  function focusPopover() {
    if (!state.popoverOpen || !state.popoverShadow) return;
    const target = state.popoverMode === 'requests'
      ? state.popoverShadow.getElementById('open-hub')
      : state.popoverShadow.getElementById('popover-refresh');
    (target || state.popoverShadow.getElementById('popover'))?.focus?.({ preventScroll: true });
  }

  function syncPopoverVisibility() {
    const instances = [{ root: state.root }, ...state.mirrors];
    for (const instance of instances) {
      const ownsPopover = state.popoverAnchor?.root === instance.root;
      updateElementAttribute(instance.root?.__codexUsageHubButton, 'aria-expanded', ownsPopover && state.popoverOpen && state.popoverMode === 'requests' ? 'true' : 'false');
      updateElementAttribute(instance.root?.__codexUsageRefreshButton, 'aria-expanded', ownsPopover && state.popoverOpen && state.popoverMode === 'balance' ? 'true' : 'false');
    }
    const popover = state.popoverShadow?.querySelector('.popover');
    popover?.classList.toggle('open', state.popoverOpen);
    updateElementAttribute(popover, 'aria-hidden', state.popoverOpen ? 'false' : 'true');
  }

  function closePopover(returnFocus = false, renderNow = true) {
    const trigger = state.popoverTrigger;
    const closingRequests = state.popoverOpen && state.popoverMode === 'requests';
    cancelPopoverPositionBurst();
    if (state.quotaResetTimer) clearTimeout(state.quotaResetTimer);
    state.quotaResetTimer = 0;
    state.popoverOpen = false;
    state.popoverMode = '';
    state.popoverTrigger = null;
    state.popoverAnchor = null;
    state.popoverProviderId = '';
    clearRequestLoading();
    if (closingRequests) publishPageAction('requests-close');
    if (renderNow) render();
    else syncPopoverVisibility();
    if (returnFocus && trigger?.isConnected) trigger.focus?.({ preventScroll: true });
  }

  function openHub() {
    hideUsageTooltip();
    closePopover(false);
    publishPageAction('open-hub');
  }

  function toggleRequestPopover(instance) {
    hideUsageTooltip();
    const samePopover = state.popoverOpen
      && state.popoverMode === 'requests'
      && state.popoverAnchor?.root === instance?.root;
    if (instance?.root?.isConnected) state.popoverAnchor = instance;
    if (samePopover) {
      closePopover(true);
      return;
    }
    state.popoverOpen = true;
    state.popoverMode = 'requests';
    state.popoverTrigger = instance?.root?.__codexUsageHubButton || null;
    requestRecentRequests(instance);
    render(null, true);
    focusPopover();
  }

  function requestRecentRequests(instance) {
    hideUsageTooltip();
    state.popoverProviderId = composerBalance(instance).providerId || '';
    state.requestRefreshToken += 1;
    publishPageAction('requests-open');
    state.requestLoading = true;
    if (state.requestLoadingTimer) clearTimeout(state.requestLoadingTimer);
    const requestToken = state.requestRefreshToken;
    state.requestLoadingTimer = setTimeout(() => {
      if (state.requestRefreshToken !== requestToken) return;
      state.requestLoadingTimer = 0;
      state.requestLoading = false;
      render(null, false);
    }, REFRESH_LOADING_TIMEOUT_MS);
    if (instance?.root?.isConnected) state.popoverAnchor = instance;
    render(null, false);
  }

  function clearRequestLoading() {
    state.requestLoading = false;
    clearTimeout(state.requestLoadingTimer);
    state.requestLoadingTimer = 0;
  }

  function clearComposerRefresh(instance) {
    clearTimeout(instance.refreshTimer);
    instance.refreshTimer = 0;
    instance.refreshRequest = null;
  }

  function requestRefresh(instance, togglePopover = false) {
    if (!instance?.root?.isConnected) return;
    hideUsageTooltip();
    if (state.popoverOpen && state.popoverMode === 'requests') closePopover(false, false);
    syncSelection();
    state.refreshToken += 1;
    state.refreshRequestedAt = Date.now();
    clearComposerRefresh(instance);
    const providerId = composerBalance(instance).providerId;
    if (providerId) {
      const request = { composerId: instance.id, model: instance.selection?.model || '', token: state.refreshToken };
      state.pendingRefreshes.set(instance.id, request);
      instance.refreshRequest = { token: request.token, providerId };
      instance.refreshTimer = setTimeout(() => {
        clearComposerRefresh(instance);
        render(null, false);
      }, REFRESH_LOADING_TIMEOUT_MS);
      publishPageAction('refresh');
    }
    if (togglePopover) {
      const samePopover = state.popoverOpen && state.popoverMode === 'balance' && state.popoverAnchor === instance;
      state.popoverOpen = !samePopover;
      state.popoverMode = state.popoverOpen ? 'balance' : '';
      state.popoverAnchor = state.popoverOpen ? instance : null;
      state.popoverTrigger = state.popoverOpen ? (instance.root.__codexUsageRefreshButton || null) : null;
    }
    render(null, togglePopover);
    if (togglePopover && state.popoverOpen) focusPopover();
  }

  function bindUsageEvents(instance, usage, hubButton, refreshButton) {
    usage.addEventListener('pointerover', event => {
      const tooltipTarget = findUsageTooltipTarget(event.target);
      if (!tooltipTarget || !isUsageTooltipBoundaryCrossing(event.target, event.relatedTarget, findUsageTooltipTarget)) return;
      if (state.tooltipTimer) clearTimeout(state.tooltipTimer);
      state.tooltipTimer = setTimeout(() => {
        state.tooltipTimer = 0;
        showUsageTooltip(instance, usage.getAttribute('aria-label') || '');
      }, 700);
    });
    usage.addEventListener('pointerout', event => {
      const tooltipTarget = findUsageTooltipTarget(event.target);
      if (!tooltipTarget || !isUsageTooltipBoundaryCrossing(event.target, event.relatedTarget, findUsageTooltipTarget)) return;
      hideUsageTooltip();
    });
    usage.addEventListener('focusin', event => {
      const tooltipTarget = findUsageTooltipTarget(event.target);
      if (tooltipTarget) showUsageTooltip(instance, usage.getAttribute('aria-label') || '', tooltipTarget);
    });
    usage.addEventListener('focusout', hideUsageTooltip);
    hubButton.addEventListener('pointerenter', () => {
      if (state.tooltipTimer) clearTimeout(state.tooltipTimer);
      state.tooltipTimer = setTimeout(() => {
        state.tooltipTimer = 0;
        showUsageTooltip(instance, '查看当前供应商最近请求', hubButton);
      }, 700);
    });
    hubButton.addEventListener('pointerleave', hideUsageTooltip);
    hubButton.addEventListener('focus', () => showUsageTooltip(instance, '查看当前供应商最近请求', hubButton));
    hubButton.addEventListener('blur', hideUsageTooltip);
    hubButton.addEventListener('click', event => {
      event.preventDefault();
      event.stopPropagation();
      toggleRequestPopover(instance);
    });
    refreshButton.addEventListener('pointerenter', () => {
      if (state.tooltipTimer) clearTimeout(state.tooltipTimer);
      state.tooltipTimer = setTimeout(() => {
        state.tooltipTimer = 0;
        showUsageTooltip(instance, '刷新用量', refreshButton);
      }, 700);
    });
    refreshButton.addEventListener('pointerleave', hideUsageTooltip);
    refreshButton.addEventListener('focus', () => showUsageTooltip(instance, '刷新用量', refreshButton));
    refreshButton.addEventListener('blur', hideUsageTooltip);
    refreshButton.addEventListener('click', event => {
      event.preventDefault();
      event.stopPropagation();
      requestRefresh(instance, instance.root.dataset.mode === 'icon');
    });
  }

  function ensureUsageElement(instance) {
    let usage = instance.root.__codexUsageElement;
    if (usage && usage.getRootNode() !== instance.shadow) usage = null;
    if (!usage) usage = instance.shadow.querySelector('.usage');
    if (usage) {
      if (!usage.__codexUsageHubButton) usage.__codexUsageHubButton = usage.querySelector('.hub-trigger');
      if (!usage.__codexUsageRefreshButton) usage.__codexUsageRefreshButton = usage.querySelector('.refresh');
      instance.root.__codexUsageElement = usage;
      instance.root.__codexUsageHubButton = usage.__codexUsageHubButton;
      instance.root.__codexUsageRefreshButton = usage.__codexUsageRefreshButton;
      return usage;
    }
    usage = document.createElement('div');
    usage.className = 'usage';
    const dot = document.createElement('span');
    dot.className = 'status-dot';
    dot.setAttribute('aria-hidden', 'true');
    const hubButton = document.createElement('button');
    hubButton.className = 'toolbar-action hub-trigger';
    hubButton.type = 'button';
    hubButton.setAttribute('aria-label', '查看当前供应商最近请求');
    hubButton.setAttribute('aria-haspopup', 'dialog');
    hubButton.setAttribute('aria-expanded', 'false');
    hubButton.appendChild(createHubIcon());
    const refreshButton = document.createElement('button');
    refreshButton.className = 'toolbar-action refresh';
    refreshButton.type = 'button';
    refreshButton.setAttribute('aria-label', '刷新 CCSwitch 用量');
    refreshButton.setAttribute('aria-haspopup', 'dialog');
    refreshButton.setAttribute('aria-expanded', 'false');
    refreshButton.appendChild(createRefreshIcon());
    usage.append(dot, hubButton, refreshButton);
    usage.__codexUsageHubButton = hubButton;
    usage.__codexUsageRefreshButton = refreshButton;
    instance.root.__codexUsageElement = usage;
    instance.root.__codexUsageHubButton = hubButton;
    instance.root.__codexUsageRefreshButton = refreshButton;
    instance.shadow.getElementById('content').replaceChildren(usage);
    bindUsageEvents(instance, usage, hubButton, refreshButton);
    return usage;
  }

  function dynamicElement(tagName, className, text = '') {
    const element = document.createElement(tagName);
    element.dataset.usageDynamic = 'true';
    element.className = className;
    element.textContent = text;
    return element;
  }

  function buildUsageElements(payload, balanceLevel) {
    const elements = [];
    if (payload.status !== 'ok') {
      const name = payload.providerDisplayName || payload.providerName;
      const message = payload.message || (payload.status === 'unsupported' ? '未配置用量' : '读取中…');
      elements.push(dynamicElement('span', 'message', payload.status === 'loading' && payload.providerId ? `${name} · ${message}` : message));
      return elements;
    }
    const used = formatNumber(payload.used);
    const remaining = formatNumber(payload.remaining);
    const unit = String(payload.unit || '');
    const periodLabel = String(payload.periodLabel || '');
    const percent = payload.total > 0 && payload.used != null ? Math.max(0, Math.min(100, payload.used / payload.total * 100)) : 0;
    if (used) elements.push(dynamicElement('span', 'metric used', `${periodLabel ? `${periodLabel}已用 ` : '已用 '}${used}${!remaining && unit ? ` ${unit}` : ''}`));
    if (payload.total > 0 && payload.used != null) {
      const meter = dynamicElement('span', 'meter');
      meter.setAttribute('role', 'progressbar');
      meter.setAttribute('aria-label', `${payload.providerName || '额度'}${periodLabel ? ` ${periodLabel}` : ''}用量`);
      meter.setAttribute('aria-valuemin', '0');
      meter.setAttribute('aria-valuemax', '100');
      meter.setAttribute('aria-valuenow', percent.toFixed(1));
      meter.setAttribute('aria-valuetext', `已用 ${percent.toFixed(1)}%，剩余 ${remaining || '未知'}${unit ? ` ${unit}` : ''}`);
      meter.dataset.balanceLevel = balanceLevel;
      const fill = document.createElement('i');
      fill.style.width = `${percent.toFixed(1)}%`;
      meter.appendChild(fill);
      elements.push(meter);
    }
    if (remaining) {
      const remainingElement = dynamicElement('span', 'metric remaining');
      remainingElement.appendChild(document.createTextNode(periodLabel ? '剩 ' : '剩余 '));
      const remainingValue = document.createElement('span');
      remainingValue.className = 'remaining-value';
      remainingValue.textContent = remaining;
      remainingElement.appendChild(remainingValue);
      if (unit) remainingElement.appendChild(document.createTextNode(` ${unit}`));
      elements.push(remainingElement);
    }
    return elements;
  }

  function renderInstance(instance) {
    if (!instance?.root.isConnected) return false;
    const payload = composerBalance(instance);
    let view = instance.__codexUsageView;
    if (!view || view.payload !== payload) {
      if (view?.payload.providerId !== payload.providerId && state.tooltipAnchor === instance) hideUsageTooltip();
      const remainingPercent = payload.status === 'ok' && payload.total > 0 && payload.remaining != null
        ? Math.max(0, Math.min(100, payload.remaining / payload.total * 100))
        : null;
      const balanceLevel = remainingPercent == null ? 'normal' : remainingPercent < 10 ? 'critical' : remainingPercent <= 20 ? 'warning' : 'normal';
      view = { payload, balanceLevel, contentSignature: balancePayloadSignature(payload) };
      instance.__codexUsageView = view;
    }
    if (instance.refreshRequest && instance.refreshRequest.providerId !== payload.providerId) clearComposerRefresh(instance);
    const usage = ensureUsageElement(instance);
    updateElementAttribute(usage, 'data-status', payload.status || 'loading');
    updateElementAttribute(usage, 'data-query-error', payload.queryError ? 'true' : 'false');
    updateElementAttribute(usage, 'data-freshness', getUsageFreshness(payload));
    updateElementAttribute(usage, 'data-balance-level', view.balanceLevel);
    updateElementAttribute(usage, 'aria-label', usageTitle(payload));
    const refreshButton = usage.__codexUsageRefreshButton;
    const hubButton = usage.__codexUsageHubButton;
    updateElementAttribute(refreshButton, 'data-loading', instance.refreshRequest ? 'true' : null);
    const ownsPopover = state.popoverAnchor?.root === instance.root;
    updateElementAttribute(hubButton, 'aria-expanded', ownsPopover && state.popoverOpen && state.popoverMode === 'requests' ? 'true' : 'false');
    updateElementAttribute(refreshButton, 'aria-expanded', ownsPopover && state.popoverOpen && state.popoverMode === 'balance' ? 'true' : 'false');
    if (instance.root.__codexUsageContentSignature === view.contentSignature) return false;
    instance.root.__codexUsageMeasurements = null;
    for (const child of [...usage.children]) {
      if (child.dataset.usageDynamic === 'true') child.remove();
    }
    for (const element of buildUsageElements(payload, view.balanceLevel)) usage.insertBefore(element, hubButton);
    instance.root.__codexUsageContentSignature = view.contentSignature;
    return true;
  }

  function renderPopoverRows(portal, payload) {
    if (state.popoverPayload === payload) return;
    const grid = portal.getElementById('popover-grid');
    const elements = popoverRows(payload).map(([label, value]) => {
      const row = document.createElement('div');
      row.className = 'popover-row';
      const labelElement = document.createElement('span');
      labelElement.className = 'popover-label';
      labelElement.textContent = label;
      const valueElement = document.createElement('span');
      valueElement.className = 'popover-value';
      valueElement.textContent = value;
      row.append(labelElement, valueElement);
      return row;
    });
    grid.replaceChildren(...elements);
    state.popoverPayload = payload;
  }

  function renderRecentRequests(portal, payload) {
    const ageMinute = Math.floor(Date.now() / 60_000);
    if (state.recentRequestsPayload === payload && state.recentRequestsAgeMinute === ageMinute
      && state.recentRequestsLoadingRendered === state.requestLoading) return;
    state.recentRequestsLoadingRendered = state.requestLoading;
    const list = portal.getElementById('recent-requests');
    const requests = Array.isArray(payload.recentRequests) ? payload.recentRequests.slice(0, 10) : [];
    if (requests.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'request-empty';
      empty.textContent = state.requestLoading || payload.recentRequestsLoading
        ? '正在读取最新 10 条调用记录…'
        : payload.recentRequestsMessage || '当前供应商还没有 Codex 请求记录';
      list.replaceChildren(empty);
      state.recentRequestsPayload = payload;
      state.recentRequestsAgeMinute = ageMinute;
      return;
    }

    const rows = requests.map(item => {
      const row = document.createElement('div');
      row.className = 'request-item';
      row.setAttribute('role', 'listitem');
      const main = document.createElement('div');
      main.className = 'request-main';
      const model = document.createElement('span');
      model.className = 'request-model';
      model.textContent = item.model || item.requestModel || '未知模型';
      const timing = document.createElement('span');
      timing.className = 'request-timing';
      const totalTime = formatRequestTime(item.latencyMs);
      const firstTokenTime = formatRequestTime(item.firstTokenMs);
      timing.textContent = totalTime === '--' && firstTokenTime === '--' ? '未记录' : `${totalTime}/${firstTokenTime}`;
      timing.title = `总耗时：${totalTime === '--' ? '未记录' : totalTime}；首字耗时：${firstTokenTime === '--' ? '未记录' : firstTokenTime}`;
      const age = document.createElement('span');
      age.className = 'request-age';
      age.textContent = formatUsageAge(item.createdAt);
      main.append(model, timing, age);

      const metadata = document.createElement('div');
      metadata.className = 'request-meta';
      for (const value of requestMetadata(item)) {
        const part = document.createElement('span');
        part.textContent = value;
        metadata.appendChild(part);
      }
      const hasStatusCode = item.statusCode != null && item.statusCode !== '' && Number.isFinite(Number(item.statusCode));
      const statusCode = hasStatusCode ? Number(item.statusCode) : 0;
      if (item.success === false || (hasStatusCode && (statusCode < 200 || statusCode >= 400))) {
        const status = document.createElement('span');
        status.className = 'request-error';
        status.textContent = statusCode ? `HTTP ${statusCode}` : '请求失败';
        metadata.appendChild(status);
      }
      const cost = document.createElement('span');
      cost.className = 'request-cost';
      const subscription = item.costUnit === 'subscription';
      cost.textContent = subscription ? '订阅' : formatRequestCost(item.totalCost ?? item.totalCostUsd, item.costUnit || 'USD');
      cost.title = subscription ? 'ChatGPT 订阅未提供本次扣费金额' : item.costExact === true
        ? '第三方实际扣费'
        : item.costSource === 'ccswitch_local' ? 'CCSwitch 本地估算' : '第三方未返回可换算费用';
      metadata.appendChild(cost);
      row.append(main, metadata);
      return row;
    });
    list.replaceChildren(...rows);
    state.recentRequestsPayload = payload;
    state.recentRequestsAgeMinute = ageMinute;
  }

  function formatQuotaReset(resetAt, now = Date.now()) {
    const timestamp = typeof resetAt === 'string' ? Date.parse(resetAt) : NaN;
    if (!Number.isFinite(timestamp)) return '';
    const remaining = timestamp - now;
    if (remaining <= 0) return '等待重置';
    if (remaining < 3_600_000) return '不足1小时后重置';
    const totalHours = Math.floor(remaining / 3_600_000);
    const days = Math.floor(totalHours / 24);
    const hours = totalHours % 24;
    return `${days ? `${days}天` : ''}${hours}小时后重置`;
  }

  function renderRequestQuota(portal, payload) {
    if (state.quotaResetTimer) clearTimeout(state.quotaResetTimer);
    state.quotaResetTimer = 0;
    const summary = portal.getElementById('request-quota');
    const quota = payload.status === 'ok' ? payload.subscriptionQuota : null;
    const parts = quota?.windows?.map(window => {
      const reset = formatQuotaReset(window.resetAt);
      return `${window.label}剩余 ${formatNumber(window.remaining)}%${reset ? `（${reset}）` : ''}`;
    }) || [];
    if (quota?.credits != null) parts.push(`Credits ${formatNumber(quota.credits)}`);
    let text = parts.join(' · ');
    const cards = quota?.resetCards;
    if (cards) {
      let cardText = `重置卡 ${formatNumber(cards.count)} 张`;
      if (cards.count > 0) {
        const expiry = formatQuotaReset(cards.nextExpiresAt);
        if (expiry && cards.expiryUnavailable !== true) {
          const date = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(cards.nextExpiresAt));
          const duration = expiry === '等待重置' ? '已到期' : expiry.replace('后重置', '后到期');
          cardText += ` · 最近1张${duration}（${date}）`;
        } else cardText += ' · 最近到期时间暂不可用';
      }
      text += `${text ? '\n' : ''}${cardText}`;
    }
    if (summary.textContent !== text) summary.textContent = text;
    updateElementAttribute(summary, 'hidden', text ? null : '');
    updateElementAttribute(summary, 'title', text && payload.queryError ? '最近刷新失败，显示上次查到的额度' : null);
    if (state.popoverOpen && state.popoverMode === 'requests'
      && (quota?.windows?.some(window => Date.parse(window.resetAt) > Date.now()) || Date.parse(cards?.nextExpiresAt) > Date.now())) {
      state.quotaResetTimer = setTimeout(() => {
        state.quotaResetTimer = 0;
        if (state.popoverOpen && state.popoverMode === 'requests' && state.popoverShadow) {
          renderRequestQuota(state.popoverShadow, popoverBalance());
        }
      }, 60_000);
    }
  }

  function render(footers = null, shouldScheduleLayout = true) {
    if (!state.shadow) return false;
    if (footers) {
      syncMirrors(footers);
      if (syncSelection() && state.tooltipAnchor) hideUsageTooltip();
    }
    if (state.popoverOpen && state.popoverMode === 'requests') {
      const id = composerBalance(state.popoverAnchor).providerId || '';
      if (id !== state.popoverProviderId) {
        state.popoverProviderId = id;
        state.requestRefreshToken += 1;
        clearRequestLoading();
        publishPageAction('requests-open');
      }
    }
    let balanceChanged = false;
    for (const instance of composerInstances()) balanceChanged = renderInstance(instance) || balanceChanged;
    const portal = state.popoverShadow || (state.popoverOpen ? ensurePopoverPortal() : null);
    if (portal) {
      const payload = popoverBalance();
      const popover = portal.getElementById('popover');
      const popoverMode = state.popoverOpen
        ? (state.popoverMode || 'balance')
        : (popover.getAttribute('data-mode') || 'balance');
      popover.classList.toggle('open', state.popoverOpen);
      updateElementAttribute(popover, 'aria-hidden', state.popoverOpen ? 'false' : 'true');
      updateElementAttribute(popover, 'data-mode', popoverMode);
      updateElementAttribute(popover, 'aria-label', popoverMode === 'requests' ? '当前供应商最近请求' : '完整额度');
      const requestProviderName = payload.providerDisplayName || payload.providerName || '当前供应商';
      const requestProviderLabel = payload.accountBrowser
        ? `${requestProviderName}（${payload.accountBrowser}）`
        : requestProviderName;
      portal.querySelector('.popover-head-title').textContent = popoverMode === 'requests'
        ? `${requestProviderLabel} · 最近 10 条 Codex 调用`
        : '额度';
      const popoverRefreshButton = portal.getElementById('popover-refresh');
      const popoverLoading = popoverMode === 'requests'
        ? (state.requestLoading || payload.recentRequestsLoading === true)
        : Boolean(state.popoverAnchor?.refreshRequest);
      updateElementAttribute(popoverRefreshButton, 'data-loading', popoverLoading ? 'true' : null);
      updateElementAttribute(popoverRefreshButton, 'aria-busy', popoverLoading ? 'true' : null);
      updateElementAttribute(popoverRefreshButton, 'aria-label', popoverMode === 'requests' ? '刷新最近 10 条 Codex 调用' : '刷新 CCSwitch 用量');
      renderPopoverRows(portal, payload);
      renderRequestQuota(portal, payload);
      renderRecentRequests(portal, payload);
    }
    if (shouldScheduleLayout || (!footers && balanceChanged)) scheduleLayout();
    return balanceChanged;
  }

  function findRightToolbar(right) {
    const anchor = right.querySelector('[aria-label^="上下文用量"], [data-codex-intelligence-trigger="true"], [data-composer-navigation-target="reasoning"]');
    let current = anchor;
    while (current?.parentElement && current.parentElement !== right) {
      current = current.parentElement;
      if (current.tagName === 'DIV' && getComputedStyle(current).display === 'flex') return current;
    }
    return null;
  }

  function setStyleIfChanged(style, property, value) {
    if (style[property] !== value) style[property] = value;
  }

  function invalidateNativeFlowCaches() {
    if (state.root) state.root.__codexUsageNativeFlow = null;
    for (const mirror of state.mirrors) mirror.root.__codexUsageNativeFlow = null;
  }

  function placeInNativeFlow(root, { left, right, sharedRow }) {
    let slot = root.__codexUsageSlot;
    if (sharedRow && !slot) {
      slot = document.createElement('div');
      slot.dataset.codexUsageSlot = '';
      // Preserve Codex's flex budget without using its elastic spacers as the
      // visual edges. The absolute usage root does not feed back into sizing.
      slot.style.cssText = 'position:relative;flex:1 999 399px;min-width:28px;height:28px;';
      root.__codexUsageSlot = slot;
    }
    let flow = root.__codexUsageNativeFlow;
    if (flow?.sharedRow !== sharedRow || flow?.left !== left || !isNativeFlowCacheValid(flow, root, right, getComputedStyle)) {
      const { lane, before } = sharedRow
        ? { lane: sharedRow, before: right }
        : resolveNativeFlowPlacement(right, root, findRightToolbar(right), getComputedStyle);
      const signature = element => {
        if (!element) return '';
        const style = getComputedStyle(element);
        return [style.display || '', style.flexGrow || '', style.flexShrink || ''].join(':');
      };
      flow = { left, right, lane, before, sharedRow, slot: sharedRow ? slot : null, signature: `${signature(lane)}|${signature(lane?.parentElement)}` };
      root.__codexUsageNativeFlow = flow;
    }
    const { lane, before } = flow;
    if (sharedRow) {
      if (slot.parentElement !== lane || slot.nextElementSibling !== before) lane.insertBefore(slot, before);
      if (root.parentElement !== slot) slot.appendChild(root);
      setStyleIfChanged(root.style, 'position', 'absolute');
      setStyleIfChanged(root.style, 'minWidth', '0px');
    } else {
      if (root.parentElement !== lane || root.nextElementSibling !== before) lane.insertBefore(root, before || null);
      slot?.remove();
      setStyleIfChanged(lane.style, 'minWidth', '0px');
      root.removeAttribute('data-lane-collapsed');
      setStyleIfChanged(root.style, 'position', 'relative');
      setStyleIfChanged(root.style, 'left', '0px');
      setStyleIfChanged(root.style, 'flex', '1 999 399px');
      setStyleIfChanged(root.style, 'width', 'auto');
      setStyleIfChanged(root.style, 'minWidth', '28px');
      setStyleIfChanged(root.style, 'marginRight', '0px');
    }
    setStyleIfChanged(root.style, 'top', '0px');
    setStyleIfChanged(root.style, 'maxWidth', 'none');
    return lane;
  }

  function getSharedLaneControls(flow) {
    return flow.controls ||= [findSharedLaneControls(flow.left), findSharedLaneControls(flow.right)];
  }

  function syncSharedLane(root) {
    const flow = root?.__codexUsageNativeFlow;
    if (!flow?.slot?.isConnected || !root.isConnected) return false;
    const row = flow.lane.getBoundingClientRect();
    if (row.width <= 0 || row.height <= 0) return false;
    const [leading, trailing] = getSharedLaneControls(flow);
    const { inset, width } = measureSharedUsageLane(row, flow.slot.getBoundingClientRect(), leading, trailing);
    const collapsed = width < 28;
    const collapseChanged = root.hasAttribute('data-lane-collapsed') !== collapsed;
    if (collapseChanged) root.toggleAttribute('data-lane-collapsed', collapsed);
    const left = `${Math.round(inset * 100) / 100}px`;
    const size = `${Math.round(width * 100) / 100}px`;
    if (root.style.left === left && root.style.width === size) return collapseChanged;
    setStyleIfChanged(root.style, 'left', left);
    setStyleIfChanged(root.style, 'width', size);
    return true;
  }

  function nativeControlsAfterUsage(root) {
    // In the shared flex row the root already takes only the space between
    // the native groups. The trailing marker may be display:contents, so it
    // is neither a geometry boundary nor a native trigger constraint box.
    return root.__codexUsageNativeFlow?.sharedRow ? null : root.nextElementSibling;
  }

  function expandedNativeTrigger(native) {
    const trigger = native?.querySelector?.(NATIVE_MODEL_TRIGGER_SELECTOR);
    return trigger?.getAttribute('data-state') === 'open'
      && trigger.hasAttribute(NATIVE_MODEL_TRANSIENT_ATTRIBUTE)
      ? trigger
      : null;
  }

  function releaseNativeTriggerConstraint(root) {
    const constraint = root?.__codexUsageNativeTriggerConstraint;
    if (!constraint) return false;
    const { trigger, originalMaxWidth } = constraint;
    if (trigger?.style) {
      if (originalMaxWidth) trigger.style.maxWidth = originalMaxWidth;
      else trigger.style.removeProperty('max-width');
    }
    root.__codexUsageNativeTriggerConstraint = null;
    return true;
  }

  function releaseNativeTriggerConstraints() {
    releaseNativeTriggerConstraint(state.root);
    for (const mirror of state.mirrors) releaseNativeTriggerConstraint(mirror.root);
  }

  function nativeTriggerConstraintMeasurement(root, native, trigger) {
    const constraint = root.__codexUsageNativeTriggerConstraint;
    const triggerRect = trigger.getBoundingClientRect();
    const naturalWidth = Math.max(
      Number(constraint?.naturalWidth) || 0,
      trigger.scrollWidth,
      triggerRect.width,
    );
    const reservedWidth = constraint?.trigger === trigger
      ? constraint.reservedWidth
      : Math.max(0, native.scrollWidth - naturalWidth);
    const laneWidth = root.parentElement?.getBoundingClientRect().width || 0;
    const maxWidth = calculateExpandedNativeTriggerMaxWidth({
      laneWidth,
      naturalWidth,
      reservedWidth,
    });
    return { naturalWidth, reservedWidth, laneWidth, maxWidth };
  }

  function nativeTriggerConstraintNeedsSync(root) {
    if (!root?.isConnected) return false;
    const constraint = root.__codexUsageNativeTriggerConstraint;
    const native = nativeControlsAfterUsage(root);
    const trigger = expandedNativeTrigger(native);
    if (!trigger || (constraint && constraint.trigger !== trigger)) return Boolean(constraint);
    const measurement = nativeTriggerConstraintMeasurement(root, native, trigger);
    if (measurement.maxWidth == null) return Boolean(constraint);
    if (!constraint) return true;
    return Math.abs((Number.parseFloat(trigger.style.maxWidth) || 0) - measurement.maxWidth) > 0.5;
  }

  function syncNativeTriggerConstraint(root, native) {
    let constraint = root.__codexUsageNativeTriggerConstraint;
    const trigger = expandedNativeTrigger(native);
    if (!trigger || (constraint && constraint.trigger !== trigger)) {
      releaseNativeTriggerConstraint(root);
      constraint = null;
    }
    if (!trigger) return;
    const measurement = nativeTriggerConstraintMeasurement(root, native, trigger);
    if (measurement.maxWidth == null) {
      releaseNativeTriggerConstraint(root);
      return;
    }
    if (!constraint) {
      constraint = {
        trigger,
        originalMaxWidth: trigger.style.maxWidth,
        naturalWidth: measurement.naturalWidth,
        reservedWidth: measurement.reservedWidth,
      };
      root.__codexUsageNativeTriggerConstraint = constraint;
    } else {
      constraint.naturalWidth = measurement.naturalWidth;
    }
    const maxWidth = Math.floor(measurement.maxWidth * 1_000) / 1_000;
    setStyleIfChanged(trigger.style, 'maxWidth', `${maxWidth}px`);
  }

  function responsiveMeasurementSignature(root) {
    const style = getComputedStyle(root);
    return [
      style.fontFamily,
      style.fontSize,
      style.fontStyle,
      style.fontWeight,
      style.letterSpacing,
      style.lineHeight,
      style.getPropertyValue('--spacing-token-button-composer-gap'),
      window.devicePixelRatio,
    ].join('|');
  }

  function measureResponsiveModes(root, usage, refresh, signature) {
    const previousMode = root.dataset.mode || 'full';
    const modeMetrics = {};
    try {
      for (const candidate of responsiveModes) {
        root.dataset.mode = candidate;
        const usageRect = usage.getBoundingClientRect();
        const refreshRect = refresh?.getBoundingClientRect();
        const visibleChildren = [...usage.children].filter(element => getComputedStyle(element).display !== 'none');
        const usageStyle = getComputedStyle(usage);
        const gap = Number.parseFloat(usageStyle.columnGap || usageStyle.gap) || 0;
        const requiredWidth = visibleChildren.reduce(
          (total, element) => total + Math.max(element.scrollWidth, element.getBoundingClientRect().width),
          0,
        ) + Math.max(0, visibleChildren.length - 1) * gap;
        modeMetrics[candidate] = {
          requiredWidth,
          refreshRightOffset: refreshRect
            ? refreshRect.right - (usageRect.left + usageRect.width / 2)
            : null,
        };
      }
    } finally {
      root.dataset.mode = previousMode;
    }
    const measurements = { signature, modeMetrics };
    root.__codexUsageMeasurements = measurements;
    root.__codexUsageMeasurementRuns = (root.__codexUsageMeasurementRuns || 0) + 1;
    return measurements;
  }

  function invalidateResponsiveMeasurements() {
    if (state.root) state.root.__codexUsageMeasurements = null;
    for (const mirror of state.mirrors) mirror.root.__codexUsageMeasurements = null;
    scheduleLayout();
  }

  function scheduleResponsiveSettle() {
    if (state.resizeSettleTimer) clearTimeout(state.resizeSettleTimer);
    state.resizeSettleTimer = setTimeout(() => {
      state.resizeSettleTimer = 0;
      if (state.root?.__codexUsageResizeState) state.root.__codexUsageResizeState.direction = 'settled';
      for (const mirror of state.mirrors) {
        if (mirror.root.__codexUsageResizeState) mirror.root.__codexUsageResizeState.direction = 'settled';
      }
      scheduleLayout();
    }, 180);
  }

  function scheduleNativeTriggerSettle() {
    if (state.nativeTriggerSettleTimer) clearTimeout(state.nativeTriggerSettleTimer);
    state.nativeTriggerSettleTimer = setTimeout(() => {
      state.nativeTriggerSettleTimer = 0;
      scheduleLayout();
    }, 180);
  }

  function invalidateResponsiveDirections() {
    if (state.root) state.root.__codexUsageResizeState = null;
    for (const mirror of state.mirrors) mirror.root.__codexUsageResizeState = null;
  }

  function layoutRoot(footer, root) {
    const parts = footerParts(footer);
    if (!footer?.isConnected || !root?.isConnected || !parts) return;
    placeInNativeFlow(root, parts);
    syncSharedLane(root);
    const usage = root.__codexUsageElement;
    const previousMode = root.dataset.mode;
    const refresh = root.__codexUsageRefreshButton;
    const native = nativeControlsAfterUsage(root);
    if (!usage) return;
    syncNativeTriggerConstraint(root, native);
    const signature = responsiveMeasurementSignature(root);
    let cached = root.__codexUsageMeasurements;
    if (!cached || cached.signature !== signature) cached = measureResponsiveModes(root, usage, refresh, signature);
    const usageRect = usage.getBoundingClientRect();
    const nativeRect = native?.getBoundingClientRect();
    const measurements = calculateResponsiveMeasurements(cached.modeMetrics, {
      usageLeft: usageRect.left,
      usageWidth: usageRect.width,
      clientWidth: root.clientWidth,
      nativeLeft: nativeRect?.left ?? null,
    });
    const selectedMode = selectResponsiveUsageMode(measurements, previousMode);
    const constraintWidth = footer.getBoundingClientRect().width;
    const resizeState = root.__codexUsageResizeState || {
      width: constraintWidth,
      direction: 'settled',
    };
    const stabilized = stabilizeResponsiveUsageMode(
      selectedMode,
      previousMode,
      constraintWidth,
      resizeState.width,
      resizeState.direction,
    );
    if (Math.abs(constraintWidth - resizeState.width) > 0.5) scheduleResponsiveSettle();
    root.__codexUsageResizeState = { width: constraintWidth, direction: stabilized.direction };
    const mode = stabilized.mode;
    root.dataset.mode = mode;
    if (previousMode && previousMode !== mode && usage && !reducedMotionQuery.matches) {
      for (const animation of usage.getAnimations()) animation.cancel();
      usage.animate(
        [{ opacity: 0.58 }, { opacity: 1 }],
        { duration: 120, easing: 'cubic-bezier(.2,.8,.2,1)' },
      );
    }
    const popoverAnchorUnavailable = state.popoverOpen
      && state.popoverAnchor?.root === root
      && (
        root.hasAttribute('data-lane-collapsed')
        || (state.popoverMode === 'balance' && mode !== 'icon')
        || (state.popoverMode === 'requests' && mode === 'icon')
      );
    if (popoverAnchorUnavailable) {
      closePopover(false, false);
    }
  }

  function layout() {
    layoutRoot(state.footer, state.root);
    for (const mirror of state.mirrors) layoutRoot(mirror.footer, mirror.root);
  }

  function renderLayout() {
    state.layoutFrame = 0;
    layout();
    positionPopover();
  }

  function scheduleLayout() {
    if (state.layoutFrame) return;
    state.layoutFrame = requestAnimationFrame(renderLayout);
  }

  function observeRelevantMutations() {
    if (!state.observer) return;
    const target = findMutationObserverTarget(state.footer, document);
    if (!target || target === state.observerTarget) return;
    state.observer.disconnect();
    state.observerTarget = target;
    state.observer.observe(target, {
      childList: true, subtree: true, attributes: true, attributeFilter: [ACTIVE_PAGE_ATTRIBUTE],
    });
  }

  function seedRootResizeSizes(roots) {
    for (const root of roots) {
      const rect = root.getBoundingClientRect();
      state.rootResizeSizes.set(root, { width: rect.width, height: rect.height });
    }
  }

  function hasMeaningfulRootResize(entries, roots) {
    let changed = false;
    for (const entry of entries) {
      if (!roots.includes(entry.target)) continue;
      const next = { width: entry.contentRect.width, height: entry.contentRect.height };
      const previous = state.rootResizeSizes.get(entry.target);
      if (
        !previous
        || Math.abs(next.width - previous.width) > 0.5
        || Math.abs(next.height - previous.height) > 0.5
      ) {
        state.rootResizeSizes.set(entry.target, next);
        changed = true;
      }
    }
    return changed;
  }

  function rootResizeNeedsLayout(root) {
    if (!root?.isConnected) return false;
    if (nativeTriggerConstraintNeedsSync(root)) return true;
    if (state.popoverOpen && state.popoverAnchor?.root === root) return true;
    const cached = root.__codexUsageMeasurements;
    const previousMode = root.dataset.mode;
    if (!cached?.modeMetrics || !previousMode) return true;
    const width = root.clientWidth;
    const measurements = Object.fromEntries(Object.entries(cached.modeMetrics).map(([mode, metric]) => {
      const spare = width - Number(metric.requiredWidth || 0);
      return [mode, { fits: spare >= -0.5, spare }];
    }));
    const selected = selectResponsiveUsageMode(measurements, previousMode);
    return selected !== previousMode;
  }

  function syncSharedLanes(roots) {
    let needsLayout = false;
    for (const root of roots) {
      if (syncSharedLane(root) && rootResizeNeedsLayout(root)) needsLayout = true;
    }
    return needsLayout;
  }

  function syncResizeObservation() {
    const elements = [];
    const sharedRows = [];
    const addInstance = (footer, root) => {
      const parts = footerParts(footer);
      if (!footer?.isConnected || !root?.isConnected || !parts) return;
      const flow = root.__codexUsageNativeFlow;
      if (!flow?.slot) {
        elements.push(footer, parts.left, parts.middle, parts.right, root);
        return;
      }
      sharedRows.push(flow);
      elements.push(footer, flow.lane, flow.slot);
      // Watch the actual native controls (and their box ancestors), not the
      // absolute root we update inside the observer.
      const groups = [flow.left, flow.right];
      getSharedLaneControls(flow).forEach((controls, index) => {
        for (const control of controls) {
          for (let element = control; element && element !== groups[index]; element = element.parentElement) {
            elements.push(element);
          }
        }
      });
    };
    addInstance(state.footer, state.root);
    for (const mirror of state.mirrors) addInstance(mirror.footer, mirror.root);
    const sharedElements = sharedRows.flatMap(({ lane, left, right }) => [lane, left, right]);
    if (sharedElements.length !== state.sharedObservedElements.length
      || sharedElements.some((element, index) => element !== state.sharedObservedElements[index])) {
      const observer = state.sharedControlsObserver;
      observer.disconnect();
      for (const { lane, left, right } of sharedRows) {
        observer.observe(lane, { attributes: true, attributeFilter: ['class', 'style', 'hidden'] });
        for (const group of [left, right]) observer.observe(group, {
          childList: true, subtree: true, attributes: true,
          attributeFilter: ['class', 'style', 'hidden', 'role', 'href', 'data-composer-navigation-target'],
        });
      }
      state.sharedObservedElements = sharedElements;
    }
    const uniqueElements = [...new Set(elements)];
    const roots = [state.root, ...state.mirrors.map(mirror => mirror.root)].filter(Boolean);
    const unchanged = state.resizeObserver
      && uniqueElements.length === state.resizeObservedElements.length
      && uniqueElements.every((element, index) => element === state.resizeObservedElements[index] && element?.isConnected);
    if (unchanged) return;
    state.resizeObserver?.disconnect();
    if (!state.resizeObserver) state.resizeObserver = new ResizeObserver(entries => {
      const roots = [state.root, ...state.mirrors.map(mirror => mirror.root)].filter(Boolean);
      const rootChanged = hasMeaningfulRootResize(entries, roots);
      const nativeFlowChanged = roots.some(root => {
        const flow = root.__codexUsageNativeFlow;
        return flow && !isNativeFlowCacheValid(flow, root, flow.right, getComputedStyle);
      });
      const collapsed = entries.some(entry => (
        (entry.target === state.footer || roots.includes(entry.target)
          || roots.some(root => entry.target === root.__codexUsageNativeFlow?.slot)
          || state.mirrors.some(mirror => entry.target === mirror.footer))
        && (entry.contentRect.width <= 0 || entry.contentRect.height <= 0)
      ));
      if (collapsed) {
        const recovered = recoverComposerNow();
        if (recovered) scheduleLayout();
        return;
      }
      const sharedNeedsLayout = syncSharedLanes(roots);
      if (sharedNeedsLayout || nativeFlowChanged || (rootChanged && roots.some(rootResizeNeedsLayout))) scheduleLayout();
    });
    state.resizeObservedElements = uniqueElements;
    seedRootResizeSizes(roots);
    for (const element of uniqueElements) state.resizeObserver.observe(element);
  }

  function resetTransientUiForMissingComposer() {
    hideUsageTooltip();
    closePopover(false, false);
    for (const mirror of [...state.mirrors]) removeMirror(mirror);
    if (state.primary) {
      clearComposerRefresh(state.primary);
      state.pendingRefreshes.delete(state.primary.id);
      state.primary.footer = null;
    }
    if (state.root) releaseNativeTriggerConstraint(state.root);
    removeUsageRoot(state.root);
    state.footer = null;
    syncSelection();
  }

  function mount(forceScan = false, deferLayout = true) {
    if (!forceScan && hasVisibleComposerMount()) {
      render();
      return true;
    }
    const footers = findFooters();
    const footer = state.footer?.isConnected && footers.includes(state.footer)
      ? state.footer
      : [...footers].sort((left, right) => right.getBoundingClientRect().width - left.getBoundingClientRect().width)[0];
    const parts = footerParts(footer);
    if (!footer || !parts) {
      resetTransientUiForMissingComposer();
      return false;
    }
    if (forceScan) {
      invalidateNativeFlowCaches();
      invalidateResponsiveDirections();
    }
    const root = state.root || createRoot();
    if (state.primary.footer !== footer) {
      if (state.popoverAnchor === state.primary) closePopover(false, false);
      clearComposerRefresh(state.primary);
      state.pendingRefreshes.delete(state.primary.id);
      state.primary.id = state.nextRootId++;
      state.primary.footer = footer;
      state.primary.selection = null;
    }
    placeInNativeFlow(root, parts);
    state.footer = footer;
    observeRelevantMutations();
    render(footers, deferLayout);
    return true;
  }

  function recoverComposerNow(immediateLayout = false) {
    const mounted = mount(true, !immediateLayout);
    if (mounted && state.composerSyncFrame) {
      cancelAnimationFrame(state.composerSyncFrame);
      state.composerSyncFrame = 0;
    }
    if (mounted && immediateLayout) {
      if (state.layoutFrame) cancelAnimationFrame(state.layoutFrame);
      renderLayout();
    }
    return mounted;
  }

  function syncComposerVisibilityObservation(editorVisibility) {
    for (const editor of state.composerEditorVisibility.keys()) {
      if (!editorVisibility.has(editor)) state.composerVisibilityObserver.unobserve(editor);
    }
    for (const editor of editorVisibility.keys()) {
      if (!state.composerEditorVisibility.has(editor)) state.composerVisibilityObserver.observe(editor, { box: 'border-box' });
    }
    state.composerEditorVisibility = editorVisibility;
  }

  function onComposerVisibilityResize(entries) {
    // Codex can reveal a retained chat after the previous footer has already collapsed.
    // An editor going from zero to positive size still needs discovery in that case.
    let revealed = false;
    for (const { target, borderBoxSize: [size] } of entries) {
      const previous = state.composerEditorVisibility.get(target);
      if (previous === undefined) continue;
      const visible = size.inlineSize > 0 && size.blockSize > 0;
      state.composerEditorVisibility.set(target, visible);
      if (visible && !previous) revealed = true;
    }
    if (revealed) scheduleComposerSync();
  }

  function scheduleComposerSync() {
    if (state.composerSyncFrame) return;
    state.composerSyncFrame = requestAnimationFrame(() => {
      state.composerSyncFrame = 0;
      recoverComposerNow();
    });
  }

  function hasVisibleComposerMount() {
    const { footer, root } = state;
    const flow = root?.__codexUsageNativeFlow;
    const mountPoint = flow?.slot || root;
    return Boolean(footer?.contains(root) && flow && mountPoint.parentElement === flow.lane
      && mountPoint.nextElementSibling === flow.before && (!flow.slot || root.parentElement === flow.slot)
      && isComposerVisible(footer) && isComposerVisible(flow.lane));
  }

  function maintainComposer() {
    if (document.visibilityState !== 'visible') return;
    // Cover commits that reuse the picker DOM and leave its label unchanged.
    if (syncSelection()) render(null, false);
    if (!hasVisibleComposerMount() || !state.root.__codexUsageElement) {
      // Keep the check idle on surfaces with no visible input.
      if ([...document.querySelectorAll(COMPOSER_EDITOR_SELECTOR)].some(isComposerVisible)) scheduleComposerSync();
      return;
    }
    // Control positions can change without a resize or a footer mutation.
    // Recheck collapsed lanes so a missed transition cannot leave the UI hidden.
    for (const root of [state.root, ...state.mirrors.map(mirror => mirror.root)]) {
      if (root.hasAttribute('data-lane-collapsed') && syncSharedLane(root)) scheduleLayout();
    }
  }

  state.update = payload => {
    state.payload = payload;
    state.routes = payload.routes ? new Map(payload.routes) : null;
    state.defaultProviderId = payload.defaultProviderId;
    state.balances = new Map(payload.balances);
    state.recentRequests = payload.recentRequests;
    syncSelection();
    const completed = new Map(payload.completedRefreshes);
    for (const instance of composerInstances()) {
      if (instance.refreshRequest && completed.get(instance.id) === instance.refreshRequest.token) clearComposerRefresh(instance);
    }
    const requests = popoverBalance();
    if (requests.token === state.requestRefreshToken && requests.recentRequestsLoading !== true) clearRequestLoading();
    if (hasVisibleComposerMount()) {
      const balanceChanged = render(null, false);
      if (state.popoverOpen && !balanceChanged) positionPopover();
    } else {
      mount();
    }
    return true;
  };
  state.mount = mount;
  state.getSelection = () => readComposerModelSelection(state.footer);
  state.getPageState = (acknowledge = false) => {
    const selections = composerInstances().filter(instance => isComposerVisible(instance.footer) && instance.root.isConnected)
      .map(({ id, footer }) => ({ composerId: id, model: readComposerModelSelection(footer).model }));
    const anchor = state.popoverOpen && state.popoverMode === 'requests'
      ? selections.find(({ composerId }) => composerId === state.popoverAnchor?.id)
      : null;
    const refreshes = acknowledge ? [...state.pendingRefreshes.values()] : [];
    if (acknowledge) {
      state.pageActionMarker = '';
      state.pendingRefreshes.clear();
    }
    return { epoch: state.epoch, selections, refreshes, requests: anchor ? { ...anchor, token: state.requestRefreshToken } : null };
  };
  state.getRefreshToken = () => state.refreshToken;
  state.getRefreshRequest = () => ({ token: state.refreshToken, requestedAt: state.refreshRequestedAt });
  state.setPopoverOpen = open => {
    if (!open) {
      closePopover();
      return false;
    }
    state.popoverOpen = true;
    state.popoverMode ||= 'balance';
    state.popoverAnchor ||= state.primary;
    render();
    return state.popoverOpen;
  };
  state.releaseNativeTriggerConstraints = releaseNativeTriggerConstraints;
  function scheduleSharedLaneSync() {
    if (state.sharedLaneFrame) return;
    state.sharedLaneFrame = requestAnimationFrame(() => {
      state.sharedLaneFrame = 0;
      const roots = [state.root, ...state.mirrors.map(mirror => mirror.root)].filter(Boolean);
      if (state.sharedControlListDirty) {
        state.sharedControlListDirty = false;
        for (const root of roots) {
          const flow = root.__codexUsageNativeFlow;
          if (flow?.slot) flow.controls = null;
        }
        syncResizeObservation();
      }
      if (syncSharedLanes(roots)) scheduleLayout();
      if (state.sharedPositionTransitions.size) scheduleSharedLaneSync();
    });
  }

  function trackSharedPositionTransition(event) {
    // A native control can move without resizing. Only follow positional CSS
    // transitions on its box or a box ancestor, and stop when they finish.
    if (event.pseudoElement || !/^(?:transform|translate|left|right|inset.*|margin.*|gap|column-gap)$/.test(event.propertyName)) return;
    const element = event.target;
    if (!state.resizeObservedElements.includes(element) && !state.sharedObservedElements.includes(element)) return;
    if (!state.sharedObservedElements.some(group => group.contains(element))) return;
    const transition = element.getAnimations().find(animation => animation.transitionProperty === event.propertyName);
    if (!transition || state.sharedPositionTransitions.has(transition)) return;
    state.sharedPositionTransitions.add(transition);
    const done = () => state.sharedPositionTransitions.delete(transition);
    transition.finished.then(done, done);
    scheduleSharedLaneSync();
  }

  state.composerVisibilityObserver = new ResizeObserver(onComposerVisibilityResize);
  state.sharedControlsObserver = new MutationObserver(records => {
    // Ignore text-only updates; ResizeObserver catches any resulting resize.
    for (const record of records) {
      if (record.type === 'childList' && ![...record.addedNodes, ...record.removedNodes].some(node => node.nodeType === 1)) continue;
      if (record.type === 'childList' || !['class', 'style', 'hidden'].includes(record.attributeName)) {
        state.sharedControlListDirty = true;
      }
      scheduleSharedLaneSync();
    }
  });
  state.observer = new MutationObserver(records => {
    // A cached chat can become visible by an attribute-only page handoff.
    // Place and size the usage bar in the same turn as the native composer.
    if (records.some(record => record.attributeName === ACTIVE_PAGE_ATTRIBUTE)) {
      recoverComposerNow(true);
      scheduleSelectionProbe();
      return;
    }
    const mutationAction = classifyComposerMutations(records, state.footer, state.root);
    if (mutationAction === 'mount') recoverComposerNow();
  });
  observeRelevantMutations();
  state.selectionObserver = new MutationObserver(() => {
    if (syncSelection()) render(null, false);
  });
  state.titleObserver = new MutationObserver(() => {
    // Navigating can replace the native title before the host reads the marker.
    if (state.pageActionMarker && !document.title.endsWith(state.pageActionMarker)) {
      const index = document.title.lastIndexOf(pageActionSentinel);
      const title = index < 0 ? document.title : document.title.slice(0, index);
      document.title = title + state.pageActionMarker;
    }
  });
  if (document.head) state.titleObserver.observe(document.head, { childList: true, characterData: true, subtree: true });
  state.themeObserver = new MutationObserver(() => {
    invalidateResponsiveMeasurements();
  });
  state.themeObserver.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['class', 'style'],
  });
  document.addEventListener('transitionstart', trackSharedPositionTransition, { capture: true, signal: state.eventController.signal });
  document.addEventListener('pointerdown', event => {
    const path = event.composedPath();
    const nativeModelInteraction = path.some(element => element?.matches?.(NATIVE_MODEL_TRIGGER_SELECTOR));
    const constrainedNativeModel = Boolean(
      state.root?.__codexUsageNativeTriggerConstraint
      || state.mirrors.some(mirror => mirror.root?.__codexUsageNativeTriggerConstraint),
    );
    if (nativeModelInteraction || constrainedNativeModel) {
      scheduleLayout();
      scheduleNativeTriggerSettle();
    }
    const insideUsage = path.includes(state.root) || state.mirrors.some(mirror => path.includes(mirror.root));
    if (!state.popoverOpen || insideUsage || path.includes(state.popoverRoot)) return;
    closePopover(false);
  }, { capture: true, signal: state.eventController.signal });
  document.addEventListener('click', event => {
    // A picker can commit a different provider and keep the same visible label.
    if (event.target?.closest?.('[role="menuitem"],[role="menuitemradio"],[role="option"],[data-app-action-sidebar-thread-row],[aria-label="New chat"]')) scheduleSelectionProbe();
  }, { capture: true, signal: state.eventController.signal });
  document.addEventListener('keydown', event => {
    const path = event.composedPath();
    const nativeModelInteraction = path.some(element => element?.matches?.(NATIVE_MODEL_TRIGGER_SELECTOR));
    const constrainedNativeModel = Boolean(
      state.root?.__codexUsageNativeTriggerConstraint
      || state.mirrors.some(mirror => mirror.root?.__codexUsageNativeTriggerConstraint),
    );
    if (
      (nativeModelInteraction && ['Enter', ' ', 'ArrowDown', 'ArrowUp'].includes(event.key))
      || (constrainedNativeModel && ['Enter', ' ', 'Escape'].includes(event.key))
    ) {
      scheduleLayout();
      scheduleNativeTriggerSettle();
    }
    if (['Enter', ' '].includes(event.key)
      && event.target?.closest?.('[role="menu"],[role="listbox"],[role="option"]')) scheduleSelectionProbe();
    if (event.key !== 'Escape' || !state.popoverOpen) return;
    closePopover(true);
  }, { signal: state.eventController.signal });
  document.fonts?.addEventListener?.('loadingdone', invalidateResponsiveMeasurements, { signal: state.eventController.signal });
  document.fonts?.ready?.then(() => {
    if (!state.eventController.signal.aborted) invalidateResponsiveMeasurements();
  });
  window.addEventListener('resize', handleViewportChange, { passive: true, signal: state.eventController.signal });
  document.addEventListener('fullscreenchange', handleViewportChange, { signal: state.eventController.signal });
  window.visualViewport?.addEventListener?.('resize', handleViewportChange, { passive: true, signal: state.eventController.signal });
  window.addEventListener('pageshow', maintainComposer, { signal: state.eventController.signal });
  window.addEventListener('focus', maintainComposer, { signal: state.eventController.signal });
  window.addEventListener('popstate', maintainComposer, { signal: state.eventController.signal });
  window.addEventListener('hashchange', maintainComposer, { signal: state.eventController.signal });
  window.navigation?.addEventListener?.('navigate', scheduleSelectionProbe, { signal: state.eventController.signal });
  window.navigation?.addEventListener?.('navigatesuccess', maintainComposer, { signal: state.eventController.signal });
  document.addEventListener('visibilitychange', maintainComposer, { signal: state.eventController.signal });
  state.composerHealthTimer = setInterval(maintainComposer, COMPOSER_HEALTH_CHECK_MS);
  window[GLOBAL] = state;
  return mount();
}

export function buildInjectorScript() {
  return `(${installCodexUsageExtension.toString()})(${findUsageTooltipTarget.toString()},${isUsageTooltipBoundaryCrossing.toString()},${getUsageFreshness.toString()},${formatUsageAge.toString()},${formatRequestTime.toString()},${calculatePopoverPlacement.toString()},${selectResponsiveUsageMode.toString()},${calculateResponsiveMeasurements.toString()},${calculateExpandedNativeTriggerMaxWidth.toString()},${stabilizeResponsiveUsageMode.toString()},${findMutationObserverTarget.toString()},${classifyComposerMutations.toString()},${createInjectorEventController.toString()},${updateElementAttribute.toString()},${findComposerSurface.toString()},${findSharedComposerControls.toString()},${findSharedLaneControls.toString()},${measureSharedUsageLane.toString()},${isComposerFooterCandidate.toString()},${isNativeFlowCacheValid.toString()},${resolveNativeFlowPlacement.toString()},${readComposerModelSelection.toString()},${resolveComposerProviderId.toString()},${enqueuePageActionTitle.toString()},${JSON.stringify(PAGE_ACTION_SENTINEL)},${INJECTOR_VERSION})`;
}

export const UPDATE_GLOBAL = '__CODEX_CCSWITCH_USAGE__';
