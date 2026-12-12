(() => {
  if (window.__WEB_HIGHLIGHTER_LOADED__) return;
  window.__WEB_HIGHLIGHTER_LOADED__ = true;

  const extApi = typeof browser !== 'undefined' ? browser : chrome;

  // ==================== 常量定义 ====================
  const STORAGE_KEY_PREFIX = 'wh_page_';
  const SETTINGS_KEY = 'wh_settings';

  const COLORS = [
    { key: 'yellow', label: '暖黄', hex: '#facc15' },
    { key: 'green', label: '嫩绿', hex: '#4ade80' },
    { key: 'blue', label: '浅蓝', hex: '#60a5fa' },
    { key: 'pink', label: '柔粉', hex: '#f472b6' },
    { key: 'purple', label: '淡紫', hex: '#c084fc' }
  ];

  const SKIP_TAGS = new Set([
    'SCRIPT',
    'STYLE',
    'NOSCRIPT',
    'TEXTAREA',
    'INPUT',
    'SELECT',
    'OPTION',
    'IFRAME',
    'CANVAS',
    'SVG'
  ]);

  // ==================== 运行状态 ====================
  let isEnabled = true;
  let currentPageKey = getPageKey();
  let toolbarHost = null;
  let shadowRoot = null;
  let toolbarEl = null;
  let mode = 'create'; // 'create' | 'edit'
  let savedRange = null;
  let editingId = null;
  let editingColor = null;
  let editingText = '';
  let mouseUpTimer = null;
  let restoreObserver = null;
  let restoreDebounceTimer = null;
  let restoreTimeoutTimer = null;
  let copyFeedbackTimer = null;

  // ==================== 工具函数 ====================
  function getPageKey(urlStr = location.href) {
    try {
      const u = new URL(urlStr);
      if (u.protocol === 'file:') {
        return urlStr.split('#')[0];
      }
      return u.origin + u.pathname + u.search;
    } catch {
      return String(urlStr || '').split('#')[0];
    }
  }

  function getStorageKey(pageKey = currentPageKey) {
    return STORAGE_KEY_PREFIX + pageKey;
  }

  function generateId() {
    return `wh_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  }

  function isEditableElement(el) {
    if (!el) return false;
    const target = el.nodeType === Node.TEXT_NODE ? el.parentElement : el;
    if (!target || typeof target.closest !== 'function') return false;
    if (target.isContentEditable) return true;
    const tag = target.tagName;
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
  }

  function isInsideExcluded(node) {
    let cur = node.nodeType === Node.TEXT_NODE ? node.parentElement : node;
    while (cur && cur !== document.documentElement) {
      if (cur.id === 'wh-toolbar-host') return true;
      if (SKIP_TAGS.has(cur.tagName)) return true;
      if (cur.isContentEditable) return true;
      cur = cur.parentElement;
    }
    return false;
  }

  function notifyBadgeUpdate() {
    try {
      Promise.resolve(extApi.runtime.sendMessage({ type: 'WH_BADGE_UPDATE' })).catch(() => {});
    } catch {
      // 忽略扩展上下文失效时的异常
    }
  }

  async function loadSettings() {
    try {
      const res = await extApi.storage.local.get(SETTINGS_KEY);
      if (res && res[SETTINGS_KEY] && typeof res[SETTINGS_KEY].enabled === 'boolean') {
        isEnabled = res[SETTINGS_KEY].enabled;
      } else {
        isEnabled = true;
      }
    } catch {
      isEnabled = true;
    }
  }

  async function loadPageHighlights(pageKey = currentPageKey) {
    try {
      const key = getStorageKey(pageKey);
      const res = await extApi.storage.local.get(key);
      return Array.isArray(res[key]) ? res[key] : [];
    } catch {
      return [];
    }
  }

  async function savePageHighlights(list, pageKey = currentPageKey) {
    const key = getStorageKey(pageKey);
    if (!list || list.length === 0) {
      await extApi.storage.local.remove(key);
    } else {
      await extApi.storage.local.set({ [key]: list });
    }
    notifyBadgeUpdate();
  }

  // ==================== 文本流索引与跨节点切片 ====================
  function buildTextIndex(root = document.body) {
    if (!root) return { fullText: '', segments: [] };
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (!node.nodeValue || node.nodeValue.length === 0) {
          return NodeFilter.FILTER_REJECT;
        }
        if (isInsideExcluded(node)) {
          return NodeFilter.FILTER_REJECT;
        }
        return NodeFilter.FILTER_ACCEPT;
      }
    });

    const parts = [];
    const segments = [];
    let offset = 0;
    let node;
    while ((node = walker.nextNode())) {
      const text = node.nodeValue;
      const len = text.length;
      parts.push(text);
      segments.push({ node, start: offset, end: offset + len });
      offset += len;
    }
    return { fullText: parts.join(''), segments };
  }

  function getRangeSlices(range) {
    if (!range || range.collapsed) return [];
    const common = range.commonAncestorContainer;

    if (common.nodeType === Node.TEXT_NODE) {
      if (isInsideExcluded(common)) return [];
      const startOffset = Math.max(0, range.startOffset);
      const endOffset = Math.min(common.nodeValue.length, range.endOffset);
      if (endOffset <= startOffset) return [];
      return [{ node: common, startOffset, endOffset }];
    }

    const slices = [];
    const walker = document.createTreeWalker(common, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (!node.nodeValue || node.nodeValue.length === 0) {
          return NodeFilter.FILTER_REJECT;
        }
        if (isInsideExcluded(node)) {
          return NodeFilter.FILTER_REJECT;
        }
        try {
          if (!range.intersectsNode(node)) {
            return NodeFilter.FILTER_REJECT;
          }
        } catch {
          return NodeFilter.FILTER_REJECT;
        }
        return NodeFilter.FILTER_ACCEPT;
      }
    });

    let node;
    while ((node = walker.nextNode())) {
      const startOffset = node === range.startContainer ? range.startOffset : 0;
      const endOffset = node === range.endContainer ? range.endOffset : node.nodeValue.length;
      if (endOffset > startOffset) {
        slices.push({ node, startOffset, endOffset });
      }
    }
    return slices;
  }

  function computeAnchorFromSlices(slices) {
    if (!slices || slices.length === 0) return null;
    const { fullText, segments } = buildTextIndex();
    if (!fullText) return null;

    const firstSlice = slices[0];
    const lastSlice = slices[slices.length - 1];
    const firstSeg = segments.find((s) => s.node === firstSlice.node);
    const lastSeg = segments.find((s) => s.node === lastSlice.node);
    if (!firstSeg || !lastSeg) return null;

    const startOffset = firstSeg.start + firstSlice.startOffset;
    const endOffset = lastSeg.start + lastSlice.endOffset;
    if (endOffset <= startOffset) return null;

    const text = fullText.slice(startOffset, endOffset);
    if (!text.trim()) return null;

    const prefix = fullText.slice(Math.max(0, startOffset - 32), startOffset);
    const suffix = fullText.slice(endOffset, Math.min(fullText.length, endOffset + 32));
    return { text, prefix, suffix, startOffset };
  }

  function wrapTextSlices(slices, id, color) {
    if (!slices || slices.length === 0) return [];
    const createdMarks = [];
    // 倒序遍历避免同节点存在多切片时偏移错位
    for (let i = slices.length - 1; i >= 0; i--) {
      const { node, startOffset, endOffset } = slices[i];
      if (!node || !node.parentNode || endOffset <= startOffset) continue;
      if (endOffset < node.length) {
        node.splitText(endOffset);
      }
      let target = node;
      if (startOffset > 0) {
        target = node.splitText(startOffset);
      }
      const mark = document.createElement('mark');
      mark.className = 'wh-highlight';
      mark.dataset.whId = id;
      mark.dataset.whColor = color;
      target.parentNode.insertBefore(mark, target);
      mark.appendChild(target);
      createdMarks.push(mark);
    }
    return createdMarks.reverse();
  }

  function unwrapHighlight(id) {
    const marks = document.querySelectorAll(`mark.wh-highlight[data-wh-id="${CSS.escape(id)}"]`);
    if (marks.length === 0) return;
    const parents = new Set();
    marks.forEach((mark) => {
      const parent = mark.parentNode;
      if (!parent) return;
      parents.add(parent);
      while (mark.firstChild) {
        parent.insertBefore(mark.firstChild, mark);
      }
      parent.removeChild(mark);
    });
    parents.forEach((parent) => {
      if (parent.isConnected) {
        parent.normalize();
      }
    });
  }

  function recolorHighlight(id, color) {
    const marks = document.querySelectorAll(`mark.wh-highlight[data-wh-id="${CSS.escape(id)}"]`);
    marks.forEach((mark) => {
      mark.dataset.whColor = color;
    });
  }

  // ==================== 文本定位与页面恢复算法 ====================
  function commonSuffixLen(a, b) {
    const maxLen = Math.min(a.length, b.length);
    let count = 0;
    while (count < maxLen && a[a.length - 1 - count] === b[b.length - 1 - count]) {
      count++;
    }
    return count;
  }

  function commonPrefixLen(a, b) {
    const maxLen = Math.min(a.length, b.length);
    let count = 0;
    while (count < maxLen && a[count] === b[count]) {
      count++;
    }
    return count;
  }

  function findBestMatchOffset(fullText, item) {
    if (!fullText || !item || !item.text) return -1;
    const target = item.text;
    const candidates = [];
    let pos = 0;
    while (pos <= fullText.length) {
      const idx = fullText.indexOf(target, pos);
      if (idx === -1) break;
      candidates.push(idx);
      pos = idx + 1;
    }

    if (candidates.length === 0) return -1;
    if (candidates.length === 1) return candidates[0];

    const prefix = item.prefix || '';
    const suffix = item.suffix || '';
    const expectedOffset = typeof item.startOffset === 'number' ? item.startOffset : 0;

    let bestIdx = candidates[0];
    let bestScore = -1;
    let bestDist = Infinity;

    for (const idx of candidates) {
      const before = fullText.slice(Math.max(0, idx - prefix.length), idx);
      const after = fullText.slice(idx + target.length, idx + target.length + suffix.length);
      const score = commonSuffixLen(before, prefix) + commonPrefixLen(after, suffix);
      const dist = Math.abs(idx - expectedOffset);
      if (score > bestScore || (score === bestScore && dist < bestDist)) {
        bestScore = score;
        bestDist = dist;
        bestIdx = idx;
      }
    }
    return bestIdx;
  }

  function mapGlobalRangeToSlices(segments, matchStart, matchEnd) {
    const slices = [];
    for (const seg of segments) {
      if (seg.end <= matchStart) continue;
      if (seg.start >= matchEnd) break;
      const localStart = Math.max(0, matchStart - seg.start);
      const localEnd = Math.min(seg.end - seg.start, matchEnd - seg.start);
      if (localEnd > localStart) {
        slices.push({ node: seg.node, startOffset: localStart, endOffset: localEnd });
      }
    }
    return slices;
  }

  async function restoreHighlights() {
    if (!document.body) return 0;
    const list = await loadPageHighlights(currentPageKey);
    if (list.length === 0) return 0;

    const pending = list.filter(
      (item) => !document.querySelector(`mark.wh-highlight[data-wh-id="${CSS.escape(item.id)}"]`)
    );
    if (pending.length === 0) return 0;

    let remainingCount = 0;
    let indexCache = buildTextIndex();

    for (const item of pending) {
      const matchStart = findBestMatchOffset(indexCache.fullText, item);
      if (matchStart === -1) {
        remainingCount++;
        continue;
      }
      const slices = mapGlobalRangeToSlices(
        indexCache.segments,
        matchStart,
        matchStart + item.text.length
      );
      if (slices.length === 0) {
        remainingCount++;
        continue;
      }
      wrapTextSlices(slices, item.id, item.color || 'yellow');
      // 包裹会拆分文本节点，刷新索引确保下一条定位准确
      indexCache = buildTextIndex();
    }

    return remainingCount;
  }

  function stopRestoreObserver() {
    if (restoreObserver) {
      restoreObserver.disconnect();
      restoreObserver = null;
    }
    if (restoreDebounceTimer) {
      clearTimeout(restoreDebounceTimer);
      restoreDebounceTimer = null;
    }
    if (restoreTimeoutTimer) {
      clearTimeout(restoreTimeoutTimer);
      restoreTimeoutTimer = null;
    }
  }

  async function scheduleRestoreForCurrentPage() {
    stopRestoreObserver();
    const pendingCount = await restoreHighlights();
    if (pendingCount === 0 || !document.body) return;

    restoreObserver = new MutationObserver(() => {
      if (restoreDebounceTimer) clearTimeout(restoreDebounceTimer);
      restoreDebounceTimer = setTimeout(async () => {
        const left = await restoreHighlights();
        if (left === 0) {
          stopRestoreObserver();
        }
      }, 300);
    });
    restoreObserver.observe(document.body, { childList: true, subtree: true });

    restoreTimeoutTimer = setTimeout(() => {
      stopRestoreObserver();
    }, 10000);
  }

  // ==================== Shadow DOM 悬浮工具条 ====================
  function ensureToolbar() {
    if (toolbarHost && toolbarHost.isConnected) return;
    toolbarHost = document.createElement('div');
    toolbarHost.id = 'wh-toolbar-host';
    toolbarHost.style.cssText =
      'position:fixed;top:0;left:0;width:0;height:0;z-index:2147483647;pointer-events:none;';
    shadowRoot = toolbarHost.attachShadow({ mode: 'open' });

    const style = document.createElement('style');
    style.textContent = `
      .wh-bar {
        position: fixed;
        display: none;
        align-items: center;
        gap: 7px;
        padding: 6px 10px;
        background: rgba(24, 24, 27, 0.94);
        backdrop-filter: blur(10px);
        -webkit-backdrop-filter: blur(10px);
        border: 1px solid rgba(255, 255, 255, 0.12);
        border-radius: 999px;
        box-shadow: 0 8px 24px rgba(0, 0, 0, 0.28);
        pointer-events: auto;
        user-select: none;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
        box-sizing: border-box;
      }
      .wh-bar.visible {
        display: flex;
      }
      .wh-dot {
        width: 18px;
        height: 18px;
        border-radius: 50%;
        border: 1.5px solid rgba(255, 255, 255, 0.25);
        padding: 0;
        cursor: pointer;
        transition: transform 0.14s ease, box-shadow 0.14s ease;
        outline: none;
      }
      .wh-dot:hover {
        transform: scale(1.18);
      }
      .wh-dot.active {
        box-shadow: 0 0 0 2px #18181b, 0 0 0 3.5px #ffffff;
        transform: scale(1.1);
      }
      .wh-divider {
        width: 1px;
        height: 15px;
        background: rgba(255, 255, 255, 0.18);
        margin: 0 2px;
      }
      .wh-action {
        background: transparent;
        border: none;
        color: #e4e4e7;
        font-size: 12px;
        line-height: 1;
        padding: 4px 7px;
        border-radius: 999px;
        cursor: pointer;
        transition: background-color 0.14s ease, color 0.14s ease;
        white-space: nowrap;
      }
      .wh-action:hover {
        background: rgba(255, 255, 255, 0.12);
        color: #ffffff;
      }
      .wh-action.delete:hover {
        background: rgba(239, 68, 68, 0.22);
        color: #fca5a5;
      }
    `;

    toolbarEl = document.createElement('div');
    toolbarEl.className = 'wh-bar';

    // 阻止 mousedown 清除网页当前文本选区
    toolbarEl.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
    });

    COLORS.forEach((c) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'wh-dot';
      btn.dataset.color = c.key;
      btn.title = c.label;
      btn.style.backgroundColor = c.hex;
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        handleColorClick(c.key);
      });
      toolbarEl.appendChild(btn);
    });

    const divider = document.createElement('span');
    divider.className = 'wh-divider';
    toolbarEl.appendChild(divider);

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'wh-action copy';
    copyBtn.textContent = '复制';
    copyBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      handleCopyClick(copyBtn);
    });
    toolbarEl.appendChild(copyBtn);

    const deleteBtn = document.createElement('button');
    deleteBtn.type = 'button';
    deleteBtn.className = 'wh-action delete';
    deleteBtn.textContent = '删除';
    deleteBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      handleDeleteClick();
    });
    toolbarEl.appendChild(deleteBtn);

    shadowRoot.appendChild(style);
    shadowRoot.appendChild(toolbarEl);
    (document.documentElement || document.body).appendChild(toolbarHost);
  }

  function showToolbarAtRect(rect, nextMode, activeColor = null) {
    ensureToolbar();
    mode = nextMode;

    const divider = toolbarEl.querySelector('.wh-divider');
    const copyBtn = toolbarEl.querySelector('.wh-action.copy');
    const deleteBtn = toolbarEl.querySelector('.wh-action.delete');

    const isEdit = nextMode === 'edit';
    divider.style.display = isEdit ? 'block' : 'none';
    copyBtn.style.display = isEdit ? 'inline-block' : 'none';
    deleteBtn.style.display = isEdit ? 'inline-block' : 'none';
    copyBtn.textContent = '复制';

    toolbarEl.querySelectorAll('.wh-dot').forEach((btn) => {
      btn.classList.toggle('active', isEdit && btn.dataset.color === activeColor);
    });

    toolbarEl.classList.add('visible');
    // 先测量尺寸再做视口钳制定位
    const barRect = toolbarEl.getBoundingClientRect();
    const barWidth = barRect.width || 160;
    const barHeight = barRect.height || 34;

    let left = rect.left + rect.width / 2 - barWidth / 2;
    left = Math.max(8, Math.min(left, window.innerWidth - barWidth - 8));

    let top = rect.top - barHeight - 10;
    if (top < 8) {
      top = rect.bottom + 10;
    }
    if (top + barHeight > window.innerHeight - 8) {
      top = Math.max(8, window.innerHeight - barHeight - 8);
    }

    toolbarEl.style.left = `${Math.round(left)}px`;
    toolbarEl.style.top = `${Math.round(top)}px`;
  }

  function hideToolbar() {
    if (toolbarEl) {
      toolbarEl.classList.remove('visible');
    }
    savedRange = null;
    editingId = null;
    editingColor = null;
    editingText = '';
    if (copyFeedbackTimer) {
      clearTimeout(copyFeedbackTimer);
      copyFeedbackTimer = null;
    }
  }

  // ==================== 业务操作：新建 / 改色 / 复制 / 删除 ====================
  async function handleColorClick(color) {
    if (mode === 'create') {
      if (!savedRange) {
        hideToolbar();
        return;
      }
      const slices = getRangeSlices(savedRange);
      const anchor = computeAnchorFromSlices(slices);
      if (!anchor) {
        hideToolbar();
        return;
      }

      const id = generateId();
      wrapTextSlices(slices, id, color);

      const sel = window.getSelection();
      if (sel) sel.removeAllRanges();
      hideToolbar();

      const list = await loadPageHighlights(currentPageKey);
      list.push({
        id,
        text: anchor.text,
        prefix: anchor.prefix,
        suffix: anchor.suffix,
        startOffset: anchor.startOffset,
        color,
        createdAt: Date.now()
      });
      await savePageHighlights(list, currentPageKey);
    } else if (mode === 'edit' && editingId) {
      const targetId = editingId;
      recolorHighlight(targetId, color);
      hideToolbar();

      const list = await loadPageHighlights(currentPageKey);
      const item = list.find((h) => h.id === targetId);
      if (item) {
        item.color = color;
        await savePageHighlights(list, currentPageKey);
      }
    }
  }

  async function copyTextSafe(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch {
        // 降级到 execCommand
      }
    }
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.cssText = 'position:fixed;top:-9999px;left:-9999px;opacity:0;';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch {
      ok = false;
    }
    document.body.removeChild(ta);
    return ok;
  }

  async function handleCopyClick(copyBtn) {
    if (!editingText) return;
    const ok = await copyTextSafe(editingText);
    if (ok) {
      copyBtn.textContent = '已复制';
      if (copyFeedbackTimer) clearTimeout(copyFeedbackTimer);
      copyFeedbackTimer = setTimeout(() => {
        hideToolbar();
      }, 750);
    }
  }

  async function handleDeleteClick() {
    if (!editingId) return;
    const targetId = editingId;
    unwrapHighlight(targetId);
    hideToolbar();

    const list = await loadPageHighlights(currentPageKey);
    const nextList = list.filter((h) => h.id !== targetId);
    await savePageHighlights(nextList, currentPageKey);
  }

  // ==================== 页面交互事件绑定 ====================
  document.addEventListener('mouseup', (e) => {
    if (e.button !== 0) return;
    if (toolbarHost && (e.target === toolbarHost || toolbarHost.contains(e.target))) return;

    if (mouseUpTimer) clearTimeout(mouseUpTimer);
    mouseUpTimer = setTimeout(() => {
      if (!isEnabled) return;
      const sel = window.getSelection();
      if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return;

      const selectedText = sel.toString();
      if (!selectedText || !selectedText.trim()) return;

      const range = sel.getRangeAt(0);
      if (isEditableElement(range.commonAncestorContainer)) return;

      const rect = range.getBoundingClientRect();
      if (!rect || (rect.width === 0 && rect.height === 0)) return;

      savedRange = range.cloneRange();
      editingId = null;
      editingColor = null;
      editingText = '';
      showToolbarAtRect(rect, 'create');
    }, 12);
  });

  document.addEventListener('click', async (e) => {
    if (toolbarHost && (e.target === toolbarHost || toolbarHost.contains(e.target))) return;

    const mark = e.target && e.target.closest ? e.target.closest('mark.wh-highlight') : null;
    if (!mark) return;

    const sel = window.getSelection();
    if (sel && !sel.isCollapsed && sel.toString().trim().length > 0) {
      return;
    }

    const id = mark.dataset.whId;
    if (!id) return;

    const list = await loadPageHighlights(currentPageKey);
    const item = list.find((h) => h.id === id);
    const marks = document.querySelectorAll(`mark.wh-highlight[data-wh-id="${CSS.escape(id)}"]`);
    const fallbackText = Array.from(marks)
      .map((m) => m.textContent)
      .join('');

    savedRange = null;
    editingId = id;
    editingColor = (item && item.color) || mark.dataset.whColor || 'yellow';
    editingText = (item && item.text) || fallbackText;
    showToolbarAtRect(mark.getBoundingClientRect(), 'edit', editingColor);
  });

  document.addEventListener('mousedown', (e) => {
    if (!toolbarEl || !toolbarEl.classList.contains('visible')) return;
    if (toolbarHost && (e.target === toolbarHost || toolbarHost.contains(e.target))) return;
    if (e.target && e.target.closest && e.target.closest('mark.wh-highlight')) return;
    hideToolbar();
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      hideToolbar();
    }
  });

  window.addEventListener(
    'scroll',
    () => {
      if (toolbarEl && toolbarEl.classList.contains('visible')) {
        hideToolbar();
      }
    },
    { passive: true }
  );

  window.addEventListener('resize', hideToolbar, { passive: true });

  // ==================== SPA 路由与消息通信 ====================
  function handleUrlChange() {
    const nextKey = getPageKey();
    if (nextKey !== currentPageKey) {
      currentPageKey = nextKey;
      hideToolbar();
      scheduleRestoreForCurrentPage();
      notifyBadgeUpdate();
    }
  }

  const origPushState = history.pushState;
  history.pushState = function (...args) {
    origPushState.apply(this, args);
    handleUrlChange();
  };

  const origReplaceState = history.replaceState;
  history.replaceState = function (...args) {
    origReplaceState.apply(this, args);
    handleUrlChange();
  };

  window.addEventListener('popstate', handleUrlChange);
  window.addEventListener('hashchange', handleUrlChange);
  // 兼容 Firefox Xray Vision 沙箱无法直接拦截页面 pushState 的场景
  setInterval(handleUrlChange, 1000);

  extApi.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || !msg.type) return false;

    if (msg.type === 'WH_GET_STATE') {
      (async () => {
        const list = await loadPageHighlights(currentPageKey);
        const mountedIds = [];
        list.forEach((item) => {
          if (document.querySelector(`mark.wh-highlight[data-wh-id="${CSS.escape(item.id)}"]`)) {
            mountedIds.push(item.id);
          }
        });
        sendResponse({
          pageKey: currentPageKey,
          enabled: isEnabled,
          highlights: list,
          mountedIds
        });
      })();
      return true;
    }

    if (msg.type === 'WH_SCROLL_TO') {
      const id = msg.id;
      const marks = document.querySelectorAll(`mark.wh-highlight[data-wh-id="${CSS.escape(id)}"]`);
      if (marks.length > 0) {
        marks[0].scrollIntoView({ behavior: 'smooth', block: 'center' });
        marks.forEach((m) => m.classList.add('wh-flash'));
        setTimeout(() => {
          marks.forEach((m) => m.classList.remove('wh-flash'));
        }, 1200);
        sendResponse({ ok: true });
      } else {
        sendResponse({ ok: false });
      }
      return false;
    }

    if (msg.type === 'WH_DELETE_ONE') {
      (async () => {
        const id = msg.id;
        unwrapHighlight(id);
        if (editingId === id) hideToolbar();
        const list = await loadPageHighlights(currentPageKey);
        const nextList = list.filter((h) => h.id !== id);
        await savePageHighlights(nextList, currentPageKey);
        sendResponse({ ok: true, count: nextList.length });
      })();
      return true;
    }

    if (msg.type === 'WH_CLEAR_PAGE') {
      (async () => {
        const list = await loadPageHighlights(currentPageKey);
        list.forEach((item) => unwrapHighlight(item.id));
        hideToolbar();
        await savePageHighlights([], currentPageKey);
        sendResponse({ ok: true });
      })();
      return true;
    }

    if (msg.type === 'WH_SET_ENABLED') {
      isEnabled = Boolean(msg.enabled);
      if (!isEnabled) hideToolbar();
      sendResponse({ ok: true });
      return false;
    }

    if (msg.type === 'WH_OPEN_OBSIDIAN_URI') {
      const uri = msg.uri;
      if (typeof uri === 'string' && uri.startsWith('obsidian://') && document.body) {
        const link = document.createElement('a');
        link.href = uri;
        link.style.display = 'none';
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        sendResponse({ ok: true });
      } else {
        sendResponse({ ok: false });
      }
      return false;
    }

    return false;
  });

  extApi.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== 'local') return;
    if (changes[SETTINGS_KEY] && changes[SETTINGS_KEY].newValue) {
      isEnabled = Boolean(changes[SETTINGS_KEY].newValue.enabled);
      if (!isEnabled) hideToolbar();
    }
  });

  // ==================== 启动初始化 ====================
  (async () => {
    await loadSettings();
    await scheduleRestoreForCurrentPage();
    notifyBadgeUpdate();
  })();
})();
