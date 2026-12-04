/**
 * P0 最小接口探针 (浏览器控制台或扩展初始化时运行)
 * 采集真实 SillyTavern / TavernHelper / MVU 环境信息，用于核对兼容矩阵。
 */
export function runStmpProbe(root = globalThis) {
  const result = {
    timestamp: new Date().toISOString(),
    userAgent: root.navigator?.userAgent ?? 'node',
    sillyTavern: {
      present: false,
      contextKeys: [],
      hasGenerate: false,
      hasAddOneMessage: false,
      hasSaveChat: false,
      hasEventSource: false,
      eventTypesCount: 0,
      hasSendTextarea: false,
      hasSendButton: false,
    },
    tavernHelper: {
      present: false,
      version: null,
      apiKeys: [],
    },
    mvu: {
      present: false,
      globalKeys: [],
    },
  };

  try {
    const st = root.SillyTavern;
    if (st && typeof st.getContext === 'function') {
      const ctx = st.getContext();
      result.sillyTavern.present = true;
      result.sillyTavern.contextKeys = Object.keys(ctx ?? {}).sort();
      result.sillyTavern.hasGenerate = typeof ctx?.generate === 'function';
      result.sillyTavern.hasAddOneMessage = typeof ctx?.addOneMessage === 'function';
      result.sillyTavern.hasSaveChat = typeof ctx?.saveChat === 'function';
      result.sillyTavern.hasEventSource = Boolean(ctx?.eventSource);
      result.sillyTavern.eventTypesCount = Object.keys(ctx?.eventTypes ?? ctx?.event_types ?? {}).length;
    }
    if (root.document) {
      result.sillyTavern.hasSendTextarea = Boolean(root.document.querySelector('#send_textarea'));
      result.sillyTavern.hasSendButton = Boolean(root.document.querySelector('#send_but'));
    }
  } catch (err) {
    result.sillyTavern.error = String(err);
  }

  try {
    const th = root.TavernHelper;
    if (th) {
      result.tavernHelper.present = true;
      result.tavernHelper.version = th.getTavernHelperVersion?.() ?? th.version ?? th.VERSION ?? null;
      result.tavernHelper.apiKeys = Object.keys(th).sort();
    }
  } catch (err) {
    result.tavernHelper.error = String(err);
  }

  try {
    const mvuKeys = Object.keys(root).filter((k) => /mvu|magvar/i.test(k));
    result.mvu.globalKeys = mvuKeys;
    result.mvu.present = mvuKeys.length > 0;
    result.mvu.hasParseMessage = typeof root.Mvu?.parseMessage === 'function';
    result.mvu.hasReplaceMvuData = typeof root.Mvu?.replaceMvuData === 'function';
  } catch (err) {
    result.mvu.error = String(err);
  }

  return result;
}
