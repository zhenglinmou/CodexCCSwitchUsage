import { CdpClient, CODEX_MAIN_DOCUMENT_URL } from './cdp-client.mjs';
import { stripPageActionMarker } from './page-action-channel.mjs';

export function settleTargetOperations(targets, operation) {
  return Promise.allSettled(targets.map(operation));
}

async function assertCanonicalMainDocument(client) {
  const matches = await client.evaluate(
    `location.href === ${JSON.stringify(CODEX_MAIN_DOCUMENT_URL)} && window === window.top`,
  );
  if (matches !== true) throw new Error('Codex 主页面身份校验失败');
}

const MAX_COMPOSERS = 16;

function normalizePageState(value) {
  if (typeof value?.epoch !== 'string' || !/^[0-9]{1,16}-[a-z0-9]{1,20}$/.test(value.epoch)) return null;
  const positiveInteger = number => Number.isSafeInteger(number) && number > 0;
  const validModel = model => typeof model === 'string' && model.length <= 256 && !/[\u0000-\u0020\u007f]/.test(model);
  const selections = new Map();
  for (const selection of (Array.isArray(value.selections) ? value.selections : []).slice(0, MAX_COMPOSERS)) {
    if (positiveInteger(selection?.composerId) && validModel(selection.model)) selections.set(selection.composerId, selection.model);
  }
  const refreshes = new Map();
  for (const entry of (Array.isArray(value.refreshes) ? value.refreshes : []).slice(0, MAX_COMPOSERS)) {
    if (!selections.has(entry?.composerId) || !positiveInteger(entry.token) || !validModel(entry.model)) continue;
    refreshes.set(entry.composerId, { composerId: entry.composerId, token: entry.token, model: entry.model });
  }
  const { composerId, token } = value.requests || {};
  return {
    epoch: value.epoch,
    selections,
    refreshes: [...refreshes.values()],
    requests: selections.has(composerId) && positiveInteger(token) ? { composerId, token, model: selections.get(composerId) } : null,
  };
}

export async function acknowledgePageAction(target, acknowledgedTitle, globalName, connect = CdpClient.connect) {
  if (!acknowledgedTitle) return null;
  const client = await connect(target.webSocketDebuggerUrl);
  const cleanTitle = stripPageActionMarker(acknowledgedTitle);
  try {
    await assertCanonicalMainDocument(client);
    const result = await client.evaluate(`(() => {
      if (document.title !== ${JSON.stringify(acknowledgedTitle)}) return null;
      const pageState = window[${JSON.stringify(globalName)}]?.getPageState?.(true);
      document.title = ${JSON.stringify(cleanTitle)};
      return { pageState };
    })()`);
    return result ? { pageState: normalizePageState(result.pageState) } : null;
  } finally {
    client.close();
  }
}

export async function installTargetOnce(target, {
  globalName,
  injectorVersion,
  injectorScript,
  payload,
  acknowledgedTitle = '',
}, connect = CdpClient.connect) {
  const client = await connect(target.webSocketDebuggerUrl);
  const globalReference = `window[${JSON.stringify(globalName)}]`;
  let injected = false;
  let mounted = false;
  try {
    await assertCanonicalMainDocument(client);
    const inspection = await client.evaluate(
      `({ version: ${globalReference}?.version || 0, mounted: Boolean(${globalReference}?.root?.isConnected && ${globalReference}?.footer?.isConnected) })`,
    );
    if (Number(inspection?.version || 0) !== injectorVersion) {
      mounted = await client.evaluate(injectorScript) === true;
      injected = true;
    } else if (!inspection?.mounted) {
      mounted = await client.evaluate(`${globalReference}?.mount?.() === true`) === true;
    } else {
      mounted = true;
    }

    const signature = JSON.stringify(payload) ?? 'null';
    const updated = await client.evaluate(`${globalReference}?.update(${signature}) === true`);
    if (updated !== true) throw new Error('Codex 用量脚本尚未注入');
    if (!mounted) mounted = await client.evaluate(`${globalReference}?.mount?.() === true`) === true;
    if (!mounted) {
      const editorSelector = '.ProseMirror[contenteditable="true"],[contenteditable="true"].ProseMirror,[contenteditable="true"][role="textbox"],[contenteditable="true"][data-lexical-editor="true"]';
      const hasVisibleComposer = await client.evaluate(
        `Array.from(document.querySelectorAll(${JSON.stringify(editorSelector)})).some(element => { const rect = element.getBoundingClientRect(); return element.isConnected && rect.width > 0 && rect.height > 0; })`,
      ) === true;
      if (hasVisibleComposer) throw new Error('Codex 用量界面找不到可挂载的输入框页脚');
    }

    if (acknowledgedTitle) {
      const cleanTitle = stripPageActionMarker(acknowledgedTitle);
      await client.evaluate(
        `if (document.title === ${JSON.stringify(acknowledgedTitle)}) document.title = ${JSON.stringify(cleanTitle)}; true`,
      );
    }
    const pageState = normalizePageState(await client.evaluate(`${globalReference}?.getPageState?.()`));
    return { injected, mounted, pageState };
  } finally {
    client.close();
  }
}
