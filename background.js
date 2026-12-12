// 简彩划线 - 后台服务：负责维护扩展图标上的当前页高亮数量角标

const extApi = typeof browser !== 'undefined' ? browser : chrome;
const STORAGE_KEY_PREFIX = 'wh_page_';

function getPageKey(urlStr) {
  if (!urlStr) return null;
  try {
    const u = new URL(urlStr);
    if (u.protocol === 'file:') {
      return urlStr.split('#')[0];
    }
    if (u.protocol === 'http:' || u.protocol === 'https:') {
      return u.origin + u.pathname + u.search;
    }
    return null;
  } catch {
    return null;
  }
}

async function updateBadge(tabId, url) {
  if (typeof tabId !== 'number' || tabId < 0) return;
  const pageKey = getPageKey(url);
  if (!pageKey) {
    await extApi.action.setBadgeText({ tabId, text: '' }).catch(() => {});
    return;
  }

  try {
    const storageKey = STORAGE_KEY_PREFIX + pageKey;
    const res = await extApi.storage.local.get(storageKey);
    const list = Array.isArray(res[storageKey]) ? res[storageKey] : [];
    const text = list.length > 0 ? String(list.length) : '';
    await extApi.action.setBadgeText({ tabId, text });
    if (text) {
      await extApi.action.setBadgeBackgroundColor({ tabId, color: '#4f46e5' });
      if (typeof extApi.action.setBadgeTextColor === 'function') {
        await extApi.action.setBadgeTextColor({ tabId, color: '#ffffff' }).catch(() => {});
      }
    }
  } catch {
    // 忽略标签页已关闭等异常
  }
}

extApi.tabs.onActivated.addListener(async ({ tabId }) => {
  try {
    const tab = await extApi.tabs.get(tabId);
    await updateBadge(tabId, tab.url);
  } catch {
    // 忽略标签页不存在的情况
  }
});

extApi.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status === 'complete' || changeInfo.url) {
    updateBadge(tabId, changeInfo.url || tab.url);
  }
});

extApi.runtime.onMessage.addListener((msg, sender) => {
  if (msg && msg.type === 'WH_BADGE_UPDATE' && sender.tab) {
    updateBadge(sender.tab.id, sender.tab.url);
  }
});
