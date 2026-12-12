(() => {
  const extApi = typeof browser !== 'undefined' ? browser : chrome;
  const STORAGE_KEY_PREFIX = 'wh_page_';
  const SETTINGS_KEY = 'wh_settings';
  const OBSIDIAN_CONFIG_KEY = 'wh_obsidian_config';

  const COLOR_BADGES = {
    yellow: '🟡',
    green: '🟢',
    blue: '🔵',
    pink: '🩷',
    purple: '🟣'
  };

  const toggleEnabled = document.getElementById('toggle-enabled');
  const toolbar = document.getElementById('toolbar');
  const countText = document.getElementById('count-text');
  const btnCopyAll = document.getElementById('btn-copy-all');
  const btnClearAll = document.getElementById('btn-clear-all');
  const obsidianBar = document.getElementById('obsidian-bar');
  const btnSendObsidian = document.getElementById('btn-send-obsidian');
  const btnExportMd = document.getElementById('btn-export-md');
  const btnObsidianSettings = document.getElementById('btn-obsidian-settings');
  const obsidianSettings = document.getElementById('obsidian-settings');
  const inputVault = document.getElementById('input-obsidian-vault');
  const inputFolder = document.getElementById('input-obsidian-folder');
  const btnSaveObsidianCfg = document.getElementById('btn-save-obsidian-cfg');
  const obsidianStatus = document.getElementById('obsidian-status');
  const obsidianStatusText = document.getElementById('obsidian-status-text');
  const linkManualObsidian = document.getElementById('link-manual-obsidian');
  const permissionHint = document.getElementById('permission-hint');
  const btnGrantPerm = document.getElementById('btn-grant-perm');
  const refreshHint = document.getElementById('refresh-hint');
  const listContainer = document.getElementById('list-container');
  const emptyState = document.getElementById('empty-state');
  const unsupportedState = document.getElementById('unsupported-state');

  let activeTab = null;
  let currentPageKey = null;
  let currentList = [];
  let contentReady = false;
  let needsHostPermission = false;
  let clearConfirmTimer = null;
  let copyTimer = null;
  let obsidianTimer = null;
  let exportTimer = null;
  let saveCfgTimer = null;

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

  function formatDate(ts = Date.now()) {
    const d = new Date(ts);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }

  function escapeYamlString(str) {
    return String(str || '')
      .replace(/\\/g, '\\\\')
      .replace(/"/g, '\\"')
      .replace(/\r?\n/g, ' ')
      .trim();
  }

  function sanitizeFilename(title, dateStr = formatDate()) {
    const cleaned = String(title || '')
      .replace(/[\\/:*?"<>|#^\[\]]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 80)
      .trim();
    return cleaned || `网页划线-${dateStr}`;
  }

  function buildObsidianMarkdown(tab, list) {
    const dateStr = formatDate();
    const rawTitle = tab && tab.title ? tab.title.trim() : '网页划线笔记';
    const sourceUrl = (tab && tab.url) || currentPageKey || '';

    const quoteBlocks = list.map((item) => {
      const badge = COLOR_BADGES[item.color] || '🟡';
      const lines = String(item.text || '').trim().split(/\r?\n/);
      if (lines.length === 0) return `> ${badge}`;
      return lines
        .map((line, idx) => (idx === 0 ? `> ${badge} ${line}` : `> ${line}`))
        .join('\n');
    });

    return [
      '---',
      `title: "${escapeYamlString(rawTitle)}"`,
      `source: "${escapeYamlString(sourceUrl)}"`,
      `created: ${dateStr}`,
      'tags:',
      '  - 网页划线',
      '---',
      '',
      `# ${rawTitle}`,
      '',
      `> 来源：[${rawTitle}](${sourceUrl})`,
      '',
      `## 划线摘录（${list.length} 条）`,
      '',
      quoteBlocks.join('\n\n'),
      ''
    ].join('\n');
  }

  function buildObsidianUri({ vault, folder, fileName, markdown, useClipboard }) {
    const cleanFolder = String(folder || '')
      .trim()
      .replace(/\\/g, '/')
      .replace(/^\/+|\/+$/g, '');
    const filePath = cleanFolder ? `${cleanFolder}/${fileName}` : fileName;

    const params = [`file=${encodeURIComponent(filePath)}`];
    const cleanVault = String(vault || '').trim();
    if (cleanVault) {
      params.push(`vault=${encodeURIComponent(cleanVault)}`);
    }
    if (useClipboard) {
      params.push('clipboard=true');
    } else {
      params.push(`content=${encodeURIComponent(markdown || '')}`);
    }
    return `obsidian://new?${params.join('&')}`;
  }

  async function triggerObsidianUri(uri) {
    linkManualObsidian.href = uri;
    obsidianStatus.classList.remove('hidden');

    if (contentReady && activeTab) {
      try {
        const res = await extApi.tabs.sendMessage(activeTab.id, {
          type: 'WH_OPEN_OBSIDIAN_URI',
          uri
        });
        if (res && res.ok) return true;
      } catch {
        // 网页上下文唤起失败时降级到弹窗内链接点击
      }
    }

    const link = document.createElement('a');
    link.href = uri;
    link.style.display = 'none';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    return false;
  }

  function resetClearButton() {
    if (clearConfirmTimer) {
      clearTimeout(clearConfirmTimer);
      clearConfirmTimer = null;
    }
    btnClearAll.classList.remove('confirming');
    btnClearAll.textContent = '清空本页';
  }

  function render() {
    if (!currentPageKey) {
      toolbar.classList.add('hidden');
      obsidianBar.classList.add('hidden');
      obsidianSettings.classList.add('hidden');
      obsidianStatus.classList.add('hidden');
      permissionHint.classList.add('hidden');
      refreshHint.classList.add('hidden');
      listContainer.replaceChildren();
      emptyState.classList.add('hidden');
      unsupportedState.classList.remove('hidden');
      return;
    }

    toolbar.classList.remove('hidden');
    obsidianBar.classList.remove('hidden');
    unsupportedState.classList.add('hidden');
    permissionHint.classList.toggle('hidden', !needsHostPermission);
    refreshHint.classList.toggle('hidden', needsHostPermission || contentReady);

    const count = currentList.length;
    countText.textContent = `本页共 ${count} 条高亮`;
    btnCopyAll.disabled = count === 0;
    btnClearAll.disabled = count === 0;
    btnSendObsidian.disabled = count === 0;
    btnExportMd.disabled = count === 0;
    resetClearButton();

    listContainer.replaceChildren();
    if (count === 0) {
      emptyState.classList.remove('hidden');
      return;
    }

    emptyState.classList.add('hidden');

    currentList.forEach((item) => {
      const card = document.createElement('div');
      card.className = 'card';

      const bar = document.createElement('div');
      bar.className = `card-bar color-${item.color || 'yellow'}`;

      const body = document.createElement('div');
      body.className = 'card-body';
      body.title = contentReady ? '点击定位到网页原文' : item.text;

      const textEl = document.createElement('div');
      textEl.className = 'card-text';
      textEl.textContent = item.text || '';
      body.appendChild(textEl);

      body.addEventListener('click', () => {
        if (!activeTab || !contentReady) return;
        Promise.resolve(
          extApi.tabs.sendMessage(activeTab.id, { type: 'WH_SCROLL_TO', id: item.id })
        ).catch(() => {});
      });

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'card-del';
      delBtn.title = '删除此条高亮';
      delBtn.textContent = '×';
      delBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        await deleteOne(item.id);
      });

      card.appendChild(bar);
      card.appendChild(body);
      card.appendChild(delBtn);
      listContainer.appendChild(card);
    });
  }

  async function deleteOne(id) {
    if (contentReady && activeTab) {
      try {
        await extApi.tabs.sendMessage(activeTab.id, { type: 'WH_DELETE_ONE', id });
        currentList = currentList.filter((item) => item.id !== id);
        render();
        return;
      } catch {
        // 降级为直接修改 storage
      }
    }
    if (!currentPageKey) return;
    const storageKey = STORAGE_KEY_PREFIX + currentPageKey;
    currentList = currentList.filter((item) => item.id !== id);
    if (currentList.length === 0) {
      await extApi.storage.local.remove(storageKey);
    } else {
      await extApi.storage.local.set({ [storageKey]: currentList });
    }
    render();
  }

  async function clearAll() {
    if (contentReady && activeTab) {
      try {
        await extApi.tabs.sendMessage(activeTab.id, { type: 'WH_CLEAR_PAGE' });
        currentList = [];
        render();
        return;
      } catch {
        // 降级为直接清理 storage
      }
    }
    if (!currentPageKey) return;
    await extApi.storage.local.remove(STORAGE_KEY_PREFIX + currentPageKey);
    currentList = [];
    render();
  }

  toggleEnabled.addEventListener('change', async () => {
    const enabled = toggleEnabled.checked;
    await extApi.storage.local.set({ [SETTINGS_KEY]: { enabled } });
    if (activeTab && contentReady) {
      Promise.resolve(
        extApi.tabs.sendMessage(activeTab.id, { type: 'WH_SET_ENABLED', enabled })
      ).catch(() => {});
    }
  });

  btnCopyAll.addEventListener('click', async () => {
    if (currentList.length === 0) return;
    const md = currentList.map((item) => `> ${String(item.text || '').trim()}`).join('\n\n');
    try {
      await navigator.clipboard.writeText(md);
      btnCopyAll.textContent = '已复制';
      if (copyTimer) clearTimeout(copyTimer);
      copyTimer = setTimeout(() => {
        btnCopyAll.textContent = '复制';
      }, 1200);
    } catch {
      // 忽略剪贴板权限错误
    }
  });

  btnObsidianSettings.addEventListener('click', () => {
    obsidianSettings.classList.toggle('hidden');
  });

  async function saveObsidianConfig() {
    await extApi.storage.local.set({
      [OBSIDIAN_CONFIG_KEY]: {
        vault: inputVault.value.trim(),
        folder: inputFolder.value.trim()
      }
    });
  }

  inputVault.addEventListener('input', saveObsidianConfig);
  inputVault.addEventListener('change', saveObsidianConfig);
  inputFolder.addEventListener('input', saveObsidianConfig);
  inputFolder.addEventListener('change', saveObsidianConfig);

  btnSaveObsidianCfg.addEventListener('click', async () => {
    await saveObsidianConfig();
    btnSaveObsidianCfg.classList.add('btn-saved');
    btnSaveObsidianCfg.textContent = '已保存 ✓';
    if (saveCfgTimer) clearTimeout(saveCfgTimer);
    saveCfgTimer = setTimeout(() => {
      btnSaveObsidianCfg.classList.remove('btn-saved');
      btnSaveObsidianCfg.textContent = '保存设置';
    }, 1500);
  });

  btnSendObsidian.addEventListener('click', async () => {
    if (currentList.length === 0) return;
    await saveObsidianConfig();

    const markdown = buildObsidianMarkdown(activeTab, currentList);
    const fileName = sanitizeFilename(activeTab && activeTab.title);
    const vault = inputVault.value.trim();
    const folder = inputFolder.value.trim();

    let uri = buildObsidianUri({
      vault,
      folder,
      fileName,
      markdown,
      useClipboard: false
    });

    let usedClipboard = false;
    // 超长内容改走剪贴板传递，避免超出系统 URI 长度限制
    if (uri.length > 2000) {
      try {
        await navigator.clipboard.writeText(markdown);
        uri = buildObsidianUri({
          vault,
          folder,
          fileName,
          markdown,
          useClipboard: true
        });
        usedClipboard = true;
      } catch {
        // 剪贴板写入失败时继续尝试直接 URI
      }
    }

    if (/^[a-zA-Z]:/.test(folder)) {
      obsidianStatusText.textContent = '目录需填仓库内相对路径（非盘符），若未弹出请点：';
    } else if (usedClipboard) {
      obsidianStatusText.textContent = '内容较长已写入剪贴板，若未弹出请点：';
    } else {
      obsidianStatusText.textContent = '已尝试唤起 Obsidian，若未弹出请点：';
    }

    await triggerObsidianUri(uri);
    btnSendObsidian.textContent = '已唤起';
    if (obsidianTimer) clearTimeout(obsidianTimer);
    obsidianTimer = setTimeout(() => {
      btnSendObsidian.textContent = '发送到 Obsidian';
    }, 1400);
  });

  btnExportMd.addEventListener('click', () => {
    if (currentList.length === 0) return;
    const markdown = buildObsidianMarkdown(activeTab, currentList);
    const fileName = sanitizeFilename(activeTab && activeTab.title);
    const blob = new Blob([markdown], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${fileName}.md`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1000);

    btnExportMd.textContent = '已导出';
    if (exportTimer) clearTimeout(exportTimer);
    exportTimer = setTimeout(() => {
      btnExportMd.textContent = '导出 .md';
    }, 1400);
  });

  btnClearAll.addEventListener('click', async () => {
    if (currentList.length === 0) return;
    if (!btnClearAll.classList.contains('confirming')) {
      btnClearAll.classList.add('confirming');
      btnClearAll.textContent = '确认清空？';
      clearConfirmTimer = setTimeout(resetClearButton, 3000);
      return;
    }
    await clearAll();
  });

  btnGrantPerm.addEventListener('click', async () => {
    if (!extApi.permissions || typeof extApi.permissions.request !== 'function') return;
    try {
      const granted = await extApi.permissions.request({
        origins: ['http://*/*', 'https://*/*']
      });
      if (granted) {
        needsHostPermission = false;
        if (activeTab) {
          try {
            const state = await extApi.tabs.sendMessage(activeTab.id, { type: 'WH_GET_STATE' });
            if (state && Array.isArray(state.highlights)) {
              contentReady = true;
              currentList = state.highlights;
            }
          } catch {
            contentReady = false;
          }
        }
        render();
      }
    } catch {
      // 忽略权限请求异常
    }
  });

  async function init() {
    const configRes = await extApi.storage.local.get([SETTINGS_KEY, OBSIDIAN_CONFIG_KEY]);
    const enabled =
      configRes && configRes[SETTINGS_KEY] && typeof configRes[SETTINGS_KEY].enabled === 'boolean'
        ? configRes[SETTINGS_KEY].enabled
        : true;
    toggleEnabled.checked = enabled;

    const obsidianCfg = configRes && configRes[OBSIDIAN_CONFIG_KEY];
    if (obsidianCfg) {
      inputVault.value = obsidianCfg.vault || '';
      inputFolder.value = obsidianCfg.folder || '';
    }

    const tabs = await extApi.tabs.query({ active: true, currentWindow: true });
    activeTab = tabs[0] || null;
    currentPageKey = activeTab ? getPageKey(activeTab.url) : null;

    if (!currentPageKey) {
      render();
      return;
    }

    if (
      activeTab &&
      /^https?:\/\//i.test(activeTab.url || '') &&
      extApi.permissions &&
      typeof extApi.permissions.contains === 'function'
    ) {
      try {
        const hasPerm = await extApi.permissions.contains({
          origins: ['http://*/*', 'https://*/*']
        });
        needsHostPermission = !hasPerm;
      } catch {
        needsHostPermission = false;
      }
    }

    try {
      const state = await extApi.tabs.sendMessage(activeTab.id, { type: 'WH_GET_STATE' });
      if (state && Array.isArray(state.highlights)) {
        contentReady = true;
        needsHostPermission = false;
        currentPageKey = state.pageKey || currentPageKey;
        currentList = state.highlights;
        if (typeof state.enabled === 'boolean') {
          toggleEnabled.checked = state.enabled;
        }
        render();
        return;
      }
    } catch {
      contentReady = false;
    }

    const storageKey = STORAGE_KEY_PREFIX + currentPageKey;
    const res = await extApi.storage.local.get(storageKey);
    currentList = Array.isArray(res[storageKey]) ? res[storageKey] : [];
    render();
  }

  init();
})();
