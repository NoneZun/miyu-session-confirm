// @ts-check
// 会话回收站 UI：左下角入口按钮、右侧栏常驻卡片与回收站管理弹窗。

import { TRASH_CLEAR_CONFIRM_MS } from './constants.js';
import { inertOthers, modalStack, nextSeq, warn, why } from './state.js';
import {
  browserTrashStore,
  canOpenSession,
  formatBytes,
  formatTrashTime,
  nativeTrashStore,
  openRestoredSession,
  probeNativeTrash,
  trashCardPin,
} from './trash-store.js';
import { hintStrip } from './queue.js';

/** 创建 SVG 元素（兼容浏览器 createElementNS 与离线单测 MockElement）。 @param {string} tag @param {Record<string, string>} [attrs] */
export function svgEl(tag, attrs = {}) {
  const el =
    typeof document.createElementNS === 'function'
      ? document.createElementNS('http://www.w3.org/2000/svg', tag)
      : document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    el.setAttribute(k, v);
  }
  return el;
}

/** 生成 trash-2 风格内联 SVG 图标。 */
export function trashIconSvg() {
  const svg = svgEl('svg', {
    viewBox: '0 0 24 24',
    width: '16',
    height: '16',
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': '2',
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    'aria-hidden': 'true',
  });
  svg.append(
    svgEl('path', { d: 'M3 6h18' }),
    svgEl('path', { d: 'M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6' }),
    svgEl('path', { d: 'M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2' }),
    svgEl('line', { x1: '10', y1: '11', x2: '10', y2: '17' }),
    svgEl('line', { x1: '14', y1: '11', x2: '14', y2: '17' }),
  );
  return svg;
}

/** 更新右侧栏「回收站」卡片在无任务时的状态（常驻显示快捷入口，否则收起）。 @param {any} ctx @param {any} live */
export function syncSideCardIdle(ctx, live) {
  const card = live?.sideCard;
  if (!card || live.strip || live.closed || !ctx) return;
  try {
    if (!trashCardPin(ctx)) {
      card.body?.();
      card.show?.(false);
      return;
    }
    const row = document.createElement('div');
    row.className = 'sc-side-idle';
    const label = document.createElement('span');
    label.className = 'sc-side-idle-label';
    label.textContent = ctx.text(live.trashMode === 'native' ? 'trash.mode.native' : 'trash.mode.browser');
    const openBtn = document.createElement('button');
    openBtn.type = 'button';
    openBtn.className = 'sc-btn sc-side-open-btn';
    openBtn.textContent = ctx.text('trash.open_button');
    openBtn.addEventListener('click', () => openTrash(ctx, live));
    row.append(label, openBtn);
    card.body?.(row);
    card.show?.(true);
  } catch {
    // 右栏卡已卸载时忽略
  }
}

/**
 * 在右侧边栏（`side.cards`，由 `dashboard` 包提供）挂载原生「回收站」卡片。
 * 默认有任务/提示时自动显示并点亮提醒点；开启 `trash_card_pin` 时常驻显示快捷入口；
 * 无右栏环境则自动回退到右下角悬浮圆角卡片。
 * @param {any} ctx @param {any} live
 */
export function mountSideCard(ctx, live) {
  live._syncSideCardIdle = () => syncSideCardIdle(ctx, live);
  live._ctx = ctx;
  if (typeof ctx?.watchConfig === 'function') {
    const stop = ctx.watchConfig(() => {
      if (!live.closed) syncSideCardIdle(ctx, live);
    });
    if (typeof stop === 'function') live.watchers.add(stop);
  }
  if (typeof ctx?.slots?.mount !== 'function') return;
  const unmount = ctx.slots.mount('side.cards', {
    id: 'session-confirm-trash',
    order: 60,
    keep: 3,
    shrink: 2,
    name: ctx.text('trash.card_title'),
    render: (/** @type {any} */ card) => {
      const label = ctx.text('trash.card_title');
      card.title?.(label);
      card.icon?.('trash-2');
      card.fold?.();
      live.sideCard = card;
      if (live.strip) {
        live.strip.el.classList.add('is-in-side');
        live.strip.lastWidth = 0;
        live.strip.el.style.width = '';
        card.body(live.strip.el);
        card.show(true);
      } else {
        syncSideCardIdle(ctx, live);
      }
      return () => {
        if (live.sideCard !== card) return;
        live.sideCard = null;
        if (live.strip && !live.closed) {
          live.strip.el.classList.remove('is-in-side');
          if (!live.strip.el.isConnected) document.body.append(live.strip.el);
          syncStripWidth(live.strip);
        }
      };
    },
  });
  if (typeof unmount === 'function') live.undo.push(unmount);
}

/**
 * 在左下角 `sidebar.actions` 挂载回收站图标按钮（若宿主提供 `slots.mount`），卸载时完整清理。
 * @param {any} ctx @param {any} live
 */
export function mountTrashAction(ctx, live) {
  if (typeof ctx?.slots?.mount !== 'function') return;
  /** @type {Set<{btn: HTMLButtonElement, onClick: () => void}>} */
  const mounted = new Set();
  const unmount = ctx.slots.mount('sidebar.actions', {
    id: 'session-confirm-trash',
    order: -10,
    render: () => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'sc-trash-btn';
      const label = ctx.text('trash.button');
      btn.title = label;
      btn.setAttribute('aria-label', label);
      btn.setAttribute('data-sc-trash-btn', '1');
      btn.append(trashIconSvg());
      const onClick = () => {
        if (!live.closed) openTrash(ctx, live);
      };
      btn.addEventListener('click', onClick);
      mounted.add({ btn, onClick });
      return btn;
    },
  });
  live.undo.push(() => {
    if (typeof unmount === 'function') {
      try {
        unmount();
      } catch {
        // 忽略宿主卸载异常
      }
    }
    for (const item of mounted) {
      try {
        item.btn.removeEventListener('click', item.onClick);
        item.btn.remove();
      } catch {
        // 忽略 DOM 清理异常
      }
    }
    mounted.clear();
  });
}

/**
 * 打开「会话回收站」弹窗（纯浏览器 IndexedDB）：
 * - 复用 `inertOthers`、焦点陷阱、`isComposing` Esc 防误关、遮罩拖选防误关
 * - 支持按标题搜索过滤、恢复并快捷打开、单条彻底删除以及二次确认清空
 * @param {any} ctx @param {any} live
 */
export function openTrash(ctx, live) {
  if (live.closed) return;
  if (modalStack.length) {
    try {
      hintStrip(ctx, live, ctx.text('archive.strip.modal_busy'));
    } catch (err) {
      warn(ctx, ctx.text('warn.strip_failed', { why: why(err) }));
    }
    return;
  }

  /** @type {any[]} */
  let items = [];
  let activeMode = /** @type {'native'|'browser'} */ (live?.trashMode === 'native' ? 'native' : 'browser');
  let nativeKeepDays = Number(live?._probedNativeKeepDays) > 0 ? Number(live._probedNativeKeepDays) : 0;
  let searchQuery = '';
  let loading = false;
  let busy = false;
  let confirmingClear = false;
  /** @type {ReturnType<typeof setTimeout>|null} */
  let clearConfirmTimer = null;
  let confirmingPurgeId = '';
  /** @type {HTMLButtonElement|null} */
  let confirmingPurgeBtn = null;
  /** @type {ReturnType<typeof setTimeout>|null} */
  let purgeConfirmTimer = null;

  const back = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const layer = document.createElement('div');
  layer.className = 'sc-trash';
  const card = document.createElement('div');
  card.className = 'sc-trash-card';
  card.setAttribute('role', 'dialog');
  card.setAttribute('aria-modal', 'true');
  card.tabIndex = -1;
  const tag = `sc-trash-${nextSeq()}`;
  const titleId = `${tag}-title`;
  card.setAttribute('aria-labelledby', titleId);

  const head = document.createElement('div');
  head.className = 'sc-trash-head';
  const titleWrap = document.createElement('div');
  titleWrap.className = 'sc-trash-title-wrap';
  const titleEl = document.createElement('p');
  titleEl.className = 'sc-text sc-trash-title';
  titleEl.id = titleId;
  titleEl.textContent = ctx.text('trash.title');
  const badgeEl = document.createElement('span');
  badgeEl.className = 'sc-trash-badge';
  badgeEl.textContent = ctx.text(activeMode === 'native' ? 'trash.mode.native' : 'trash.mode.browser');
  titleWrap.append(titleEl, badgeEl);

  const headActions = document.createElement('div');
  headActions.className = 'sc-trash-head-actions';
  const refreshBtn = document.createElement('button');
  refreshBtn.type = 'button';
  refreshBtn.className = 'sc-btn';
  refreshBtn.textContent = ctx.text('trash.refresh');
  const clearBtn = document.createElement('button');
  clearBtn.type = 'button';
  clearBtn.className = 'sc-btn sc-danger';
  clearBtn.textContent = ctx.text('trash.clear');
  headActions.append(refreshBtn, clearBtn);
  head.append(titleWrap, headActions);

  const searchWrap = document.createElement('div');
  searchWrap.className = 'sc-trash-search-wrap';
  const searchInput = document.createElement('input');
  searchInput.type = 'search';
  searchInput.className = 'sc-input sc-trash-search';
  searchInput.placeholder = ctx.text('trash.search_placeholder');
  searchInput.setAttribute('aria-label', ctx.text('trash.search_placeholder'));
  searchWrap.append(searchInput);

  const statusBox = document.createElement('div');
  statusBox.className = 'sc-trash-status';
  statusBox.hidden = true;

  const body = document.createElement('div');
  body.className = 'sc-trash-body';

  const foot = document.createElement('div');
  foot.className = 'sc-trash-foot';
  const keepEl = document.createElement('span');
  keepEl.className = 'sc-note sc-trash-keep';
  keepEl.hidden = true;
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'sc-btn';
  closeBtn.textContent = ctx.text('button.close');
  foot.append(keepEl, closeBtn);

  card.append(head, searchWrap, statusBox, body, foot);
  layer.append(card);

  const clearChildren = (/** @type {HTMLElement} */ el) => {
    while (el.children.length) el.children[el.children.length - 1].remove();
    el.textContent = '';
  };

  const resetClearConfirm = () => {
    if (clearConfirmTimer !== null) {
      clearTimeout(clearConfirmTimer);
      clearConfirmTimer = null;
    }
    confirmingClear = false;
    clearBtn.textContent = ctx.text('trash.clear');
    clearBtn.classList.remove('is-confirming');
  };

  const resetPurgeConfirm = () => {
    if (purgeConfirmTimer !== null) {
      clearTimeout(purgeConfirmTimer);
      purgeConfirmTimer = null;
    }
    confirmingPurgeId = '';
    if (confirmingPurgeBtn) {
      confirmingPurgeBtn.textContent = ctx.text('trash.purge');
      confirmingPurgeBtn.classList.remove('is-confirming');
      confirmingPurgeBtn = null;
    }
  };

  const clearStatus = () => {
    clearChildren(statusBox);
    statusBox.hidden = true;
  };

  /** @param {string} msg @param {boolean} [isError] @param {{openSessionId?: string}} [opts] */
  const showStatus = (msg, isError = false, opts = {}) => {
    clearChildren(statusBox);
    const alert = document.createElement('div');
    alert.className = isError ? 'sc-trash-alert is-error' : 'sc-trash-alert';
    const p = document.createElement('p');
    p.className = isError ? 'sc-note sc-error' : 'sc-note';
    p.textContent = msg;
    alert.append(p);
    if (opts.openSessionId && canOpenSession(ctx)) {
      const row = document.createElement('div');
      row.className = 'sc-trash-alert-actions';
      const openBtn = document.createElement('button');
      openBtn.type = 'button';
      openBtn.className = 'sc-btn sc-btn-primary';
      openBtn.textContent = ctx.text('trash.open_session');
      openBtn.addEventListener('click', () => {
        openRestoredSession(ctx, opts.openSessionId || '');
        shut();
      });
      row.append(openBtn);
      alert.append(row);
    }
    statusBox.append(alert);
    statusBox.hidden = false;
  };

  const syncHeader = () => {
    badgeEl.textContent = ctx.text(activeMode === 'native' ? 'trash.mode.native' : 'trash.mode.browser');
    clearBtn.disabled = loading || busy || !items.length;
    refreshBtn.disabled = loading || busy;
    searchInput.disabled = loading || busy;
    if (!items.length && confirmingClear) resetClearConfirm();
    if (activeMode === 'native' && nativeKeepDays > 0) {
      keepEl.textContent = ctx.text('trash.keep_days_hint', { days: nativeKeepDays });
      keepEl.hidden = false;
    } else {
      keepEl.textContent = '';
      keepEl.hidden = true;
    }
  };

  const renderList = () => {
    resetPurgeConfirm();
    clearChildren(body);
    syncHeader();
    if (loading) {
      const p = document.createElement('p');
      p.className = 'sc-note sc-trash-empty';
      p.textContent = ctx.text('trash.loading');
      body.append(p);
      return;
    }
    if (!items.length) {
      const p = document.createElement('p');
      p.className = 'sc-note sc-trash-empty';
      p.textContent = ctx.text('trash.empty');
      body.append(p);
      return;
    }
    const needle = searchQuery.trim().toLowerCase();
    const visible = needle
      ? items.filter((item) => String(item.title || ctx.text('ask.unknown')).toLowerCase().includes(needle))
      : items;
    if (!visible.length) {
      const p = document.createElement('p');
      p.className = 'sc-note sc-trash-empty';
      p.textContent = ctx.text('trash.search_empty');
      body.append(p);
      return;
    }
    const ul = document.createElement('ul');
    ul.className = 'sc-trash-list';
    for (const item of visible) {
      const li = document.createElement('li');
      li.className = 'sc-trash-item';

      const main = document.createElement('div');
      main.className = 'sc-trash-item-main';
      const t = document.createElement('span');
      t.className = 'sc-trash-item-title';
      t.textContent = item.title || ctx.text('ask.unknown');

      const metaParts = [];
      const timeStr = formatTrashTime(item.deletedAt);
      if (timeStr) metaParts.push(timeStr);
      const sizeStr = formatBytes(item.size);
      if (sizeStr) metaParts.push(sizeStr);
      if (item.turns > 0) metaParts.push(ctx.text('trash.meta_turns', { turns: item.turns }));
      if (item.children > 0) metaParts.push(ctx.text('trash.meta_children', { count: item.children }));
      const meta = document.createElement('span');
      meta.className = 'sc-trash-item-meta';
      meta.textContent = metaParts.join(' · ');
      main.append(t, meta);

      const actions = document.createElement('div');
      actions.className = 'sc-trash-item-actions';
      const restoreBtn = document.createElement('button');
      restoreBtn.type = 'button';
      restoreBtn.className = 'sc-btn';
      restoreBtn.textContent = ctx.text('trash.restore');
      const purgeBtn = document.createElement('button');
      purgeBtn.type = 'button';
      purgeBtn.className = 'sc-btn sc-danger';
      purgeBtn.textContent = ctx.text('trash.purge');

      restoreBtn.addEventListener('click', () => handleRestore(item, restoreBtn, purgeBtn));
      purgeBtn.addEventListener('click', () => handlePurge(item, restoreBtn, purgeBtn));
      actions.append(restoreBtn, purgeBtn);

      li.append(main, actions);
      ul.append(li);
    }
    body.append(ul);
  };

  const loadList = async (keepStatus = false, reprobe = false) => {
    if (closed || live.closed) return;
    resetClearConfirm();
    resetPurgeConfirm();
    loading = true;
    if (!keepStatus) clearStatus();
    renderList();
    try {
      const probedFresh = reprobe || !live?.trashMode;
      activeMode = await probeNativeTrash(ctx, live, probedFresh);
      if (activeMode === 'native') {
        if (probedFresh && Array.isArray(live?._probedNativeItems)) {
          items = live._probedNativeItems;
          nativeKeepDays = Number(live._probedNativeKeepDays) > 0 ? Number(live._probedNativeKeepDays) : nativeKeepDays;
          live._probedNativeItems = null;
        } else {
          const listed = await nativeTrashStore.listWithMeta(ctx);
          items = listed.items;
          if (listed.keepDays > 0) nativeKeepDays = listed.keepDays;
        }
      } else if (!browserTrashStore.isAvailable()) {
        items = [];
        showStatus(ctx.text('trash.browser_unsupported'), true);
      } else {
        items = await browserTrashStore.list();
      }
    } catch (err) {
      items = [];
      if (!closed && !live.closed) {
        showStatus(why(err) || ctx.text('trash.unknown_error'), true);
      }
    } finally {
      loading = false;
      if (!closed && !live.closed) renderList();
    }
  };

  /** @param {any} item @param {HTMLButtonElement} restoreBtn @param {HTMLButtonElement} purgeBtn */
  const handleRestore = async (item, restoreBtn, purgeBtn) => {
    if (closed || live.closed || busy) return;
    resetClearConfirm();
    resetPurgeConfirm();
    busy = true;
    restoreBtn.disabled = true;
    purgeBtn.disabled = true;
    restoreBtn.textContent = ctx.text('trash.restoring');
    syncHeader();
    try {
      const title = item.title || ctx.text('ask.unknown');
      if (activeMode === 'native') {
        const restored = await nativeTrashStore.restore(ctx, item.id);
        const gone = new Set(restored.restoredIds || [item.id]);
        items = items.filter((x) => !gone.has(x.id));
        showStatus(ctx.text('trash.restore_ok_native', { title }), false, {
          openSessionId: restored.restoredSessionId || item.sessionId || '',
        });
      } else {
        const restored = await browserTrashStore.restore(ctx, item.id);
        items = items.filter((x) => x.id !== item.id);
        showStatus(ctx.text('trash.restore_ok_browser', { title }), false, {
          openSessionId: restored?.restoredSessionId || item.sessionId || '',
        });
      }
    } catch (err) {
      if (!closed && !live.closed) {
        showStatus(ctx.text('trash.restore_failed', { why: why(err) || ctx.text('trash.unknown_error') }), true);
      }
    } finally {
      busy = false;
      if (!closed && !live.closed) renderList();
    }
  };

  /** @param {any} item @param {HTMLButtonElement} restoreBtn @param {HTMLButtonElement} purgeBtn */
  const handlePurge = async (item, restoreBtn, purgeBtn) => {
    if (closed || live.closed || busy) return;
    resetClearConfirm();
    if (confirmingPurgeId !== item.id) {
      resetPurgeConfirm();
      confirmingPurgeId = item.id;
      confirmingPurgeBtn = purgeBtn;
      purgeBtn.textContent = ctx.text('trash.purge_confirm');
      purgeBtn.classList.add('is-confirming');
      purgeConfirmTimer = setTimeout(() => {
        if (!closed && !live.closed) resetPurgeConfirm();
      }, TRASH_CLEAR_CONFIRM_MS);
      return;
    }
    resetPurgeConfirm();
    busy = true;
    restoreBtn.disabled = true;
    purgeBtn.disabled = true;
    purgeBtn.textContent = ctx.text('trash.purging');
    syncHeader();
    try {
      if (activeMode === 'native') {
        const purged = await nativeTrashStore.remove(ctx, item.id);
        const gone = new Set(purged.removedIds || [item.id]);
        items = items.filter((x) => !gone.has(x.id));
      } else {
        await browserTrashStore.remove(item.id);
        items = items.filter((x) => x.id !== item.id);
      }
    } catch (err) {
      if (!closed && !live.closed) {
        showStatus(ctx.text('trash.purge_failed', { why: why(err) || ctx.text('trash.unknown_error') }), true);
      }
    } finally {
      busy = false;
      if (!closed && !live.closed) renderList();
    }
  };

  const handleClear = async () => {
    if (closed || live.closed || busy || !items.length) return;
    resetPurgeConfirm();
    if (!confirmingClear) {
      confirmingClear = true;
      clearBtn.textContent = ctx.text('trash.clear_confirm');
      clearBtn.classList.add('is-confirming');
      clearConfirmTimer = setTimeout(() => {
        if (!closed && !live.closed) resetClearConfirm();
      }, TRASH_CLEAR_CONFIRM_MS);
      return;
    }
    resetClearConfirm();
    busy = true;
    syncHeader();
    try {
      if (activeMode === 'native') {
        const res = await nativeTrashStore.clear(ctx);
        if (res.failedCount > 0) {
          items = await nativeTrashStore.list(ctx);
          const reason = res.failedDetail || ctx.text('trash.clear_partial', { count: res.failedCount });
          showStatus(ctx.text('trash.clear_failed', { why: reason }), true);
        } else {
          items = [];
          clearStatus();
        }
      } else {
        await browserTrashStore.clear();
        items = [];
        clearStatus();
      }
    } catch (err) {
      if (!closed && !live.closed) {
        showStatus(ctx.text('trash.clear_failed', { why: why(err) || ctx.text('trash.unknown_error') }), true);
      }
    } finally {
      busy = false;
      if (!closed && !live.closed) renderList();
    }
  };

  let closed = false;
  let restoreInert = () => {};
  const entry = { kind: 'trash' };

  const shut = () => {
    if (closed) return;
    closed = true;
    resetClearConfirm();
    resetPurgeConfirm();
    live.dialogs.delete(shut);
    document.removeEventListener('keydown', onKey, true);
    const at = modalStack.indexOf(entry);
    if (at !== -1) modalStack.splice(at, 1);
    restoreInert();
    restoreInert = () => {};
    layer.remove();
    try {
      if (back?.isConnected) back.focus({ preventScroll: true });
    } catch {
      // 忽略焦点还原异常
    }
  };

  function focusables() {
    const list = [];
    for (const el of [refreshBtn, clearBtn, searchInput, ...card.querySelectorAll('button'), closeBtn]) {
      if (el && !list.includes(el) && !el.hidden && !/** @type {any} */ (el).disabled) {
        list.push(/** @type {HTMLElement} */ (el));
      }
    }
    return list;
  }

  /** @param {KeyboardEvent} event */
  function onKey(event) {
    if (modalStack[modalStack.length - 1] !== entry) return;
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Tab') {
      const list = focusables();
      if (!list.length) return;
      event.preventDefault();
      const now = document.activeElement;
      const i = list.indexOf(/** @type {any} */ (now));
      if (!card.contains(now) || i === -1) {
        (event.shiftKey ? list[list.length - 1] : list[0]).focus({ preventScroll: true });
      } else {
        const nextAt = (i + (event.shiftKey ? list.length - 1 : 1)) % list.length;
        list[nextAt].focus({ preventScroll: true });
      }
      return;
    }
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
    shut();
  }

  let downOnLayer = false;
  const markDown = (/** @type {Event} */ event) => {
    downOnLayer = event.target === layer;
  };
  layer.addEventListener('pointerdown', markDown);
  layer.addEventListener('mousedown', markDown);
  layer.addEventListener('click', (event) => {
    const ok = downOnLayer && event.target === layer;
    downOnLayer = false;
    if (ok) shut();
  });

  searchInput.addEventListener('input', () => {
    searchQuery = searchInput.value;
    renderList();
  });
  refreshBtn.addEventListener('click', () => loadList(false, true));
  clearBtn.addEventListener('click', handleClear);
  closeBtn.addEventListener('click', shut);

  document.addEventListener('keydown', onKey, true);
  live.dialogs.add(shut);
  modalStack.push(entry);
  document.body.append(layer);
  try {
    restoreInert = inertOthers(layer);
  } catch {
    restoreInert = () => {};
  }
  closeBtn.focus({ preventScroll: true });
  loadList();
}

