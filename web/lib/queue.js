// @ts-check
// 后台回顾任务队列与左下角/右侧栏进度条渲染。

import {
  CANCELED_HIDE_MS,
  HINT_HIDE_MS,
  NON_RETRYABLE_KEYS,
  SUCCESS_HIDE_MS,
} from './constants.js';
import { modalStack, nextSeq, warn, why } from './state.js';
import { detailOf, reasonOf, whyText } from './rpc.js';
import { archive, titleOf } from './recap.js';
import { backupBeforeDelete } from './trash-store.js';
import { openView } from './dialogs.js';

/**
 * 正在跑的和排队等着的后台任务占着的会话编号（不含还在等弹框或读默认库的 pendingIds）。
 * @param {any} live
 * @returns {Set<string>}
 */
export function queuedOrRunningIds(live) {
  const set = new Set();
  for (const task of [live.task, ...live.queue]) {
    if (!task) continue;
    for (const id of task.ids) set.add(id);
  }
  return set;
}

/**
 * 现在被占着的会话编号：正在跑的、排队等着的，以及还在等确认框或默认库清单的都算。
 * @param {any} live
 * @returns {Set<string>}
 */
export function activeIds(live) {
  const set = queuedOrRunningIds(live);
  if (live.pendingIds) {
    for (const id of live.pendingIds) set.add(id);
  }
  return set;
}

/** 队列里还有没有没取消的后继任务。 @param {any} live */
export function hasQueuedTasks(live) {
  return live.queue.some((/** @type {any} */ t) => t && !t.canceled);
}

/** 现在是不是停在失败视图等用户处理（重试或关闭）。 @param {any} live */
export function isPausedOnFail(live) {
  return live.paused && live.strip?.view?.state === 'failed';
}

/** 清空当前连续队列批次累计的已完成文章。 @param {any} live */
export function resetBatch(live) {
  live.batch.articles = [];
  live.batch.rounds = [];
  live.batch.labels = [];
}

/** 连续批次里一个任务跑完：先把它的文章、轮次和目标库名记进批次。 @param {any} live @param {any} task */
export function recordBatchDone(live, task) {
  const label = task.choice?.label || task.kb || '';
  if (label && !live.batch.labels.includes(label)) live.batch.labels.push(label);
  live.batch.articles.push(...task.articles);
  live.batch.rounds.push(...task.rounds);
}

/** 当前连续队列排空：把这一批累计的文章和篇数合在一起进「已回顾」，并清空批次缓存。 @param {any} ctx @param {any} live @param {any} task */
export function finishBatchDone(ctx, live, task) {
  const articles = live.batch.articles.length ? [...live.batch.articles] : [...task.articles];
  const rounds = live.batch.rounds.length ? [...live.batch.rounds] : [...task.rounds];
  const label = live.batch.labels.length ? live.batch.labels.join(' / ') : task.choice?.label || task.kb || '';
  resetBatch(live);
  const merged =
    articles.length === task.articles.length && rounds.length === task.rounds.length
      ? task
      : {
          ...task,
          ids: rounds.map((/** @type {any} */ r) => r.id),
          kb: label || task.kb,
          choice: { ...task.choice, label },
          articles,
          rounds,
        };
  showDone(ctx, live, merged);
}

/**
 * 排一个后台任务；小条在任务开始时才接过来，前面那个任务的「已回顾」不会被立刻盖掉。
 * @param {any} ctx @param {any} live
 * @param {{ids: string[], choice: any, run: (finalIds?: string[]) => any, project?: boolean}} opts
 */
export function enqueue(ctx, live, opts) {
  if (live.closed) return;
  const wanted = Array.isArray(opts?.ids) ? [...new Set(opts.ids.filter(Boolean))] : [];
  if (!wanted.length) return;
  const busy = queuedOrRunningIds(live);
  if (opts.project === true) {
    if (wanted.some((/** @type {string} */ id) => busy.has(id))) {
      try {
        hintStrip(ctx, live, ctx.text('archive.strip.busy_hint'));
      } catch (err) {
        warn(ctx, ctx.text('warn.strip_failed', { why: why(err) }));
      }
      return;
    }
  }
  const ids = opts.project === true ? wanted : wanted.filter((/** @type {string} */ id) => !busy.has(id));
  if (ids.length !== wanted.length) {
    try {
      hintStrip(ctx, live, ctx.text('archive.strip.busy_hint'));
    } catch (err) {
      warn(ctx, ctx.text('warn.strip_failed', { why: why(err) }));
    }
  }
  if (!ids.length) return;
  if (!live.running && !isPausedOnFail(live) && !hasQueuedTasks(live)) {
    resetBatch(live);
  } else if (
    isPausedOnFail(live) &&
    Array.isArray(live.strip?.task?.ids) &&
    live.strip.task.ids.length > 0 &&
    live.strip.task.ids.every((/** @type {string} */ id) => ids.includes(id))
  ) {
    // 针对刚才失败的同一批会话重新发起删除回顾：接替旧失败态继续推进
    live.paused = false;
  }
  ensureStrip(ctx, live);
  /** @type {any} */
  const task = {
    ids,
    choice: opts.choice,
    run: opts.run,
    project: opts.project === true,
    canceled: false,
    deleting: false,
    controller: new AbortController(),
    phase: '',
    kb: opts.choice?.mode === 'existing' ? String(opts.choice.kb ?? '') : '',
    articles: [],
    rounds: ids.map((/** @type {string} */ id) => ({
      id,
      title: titleOf(ctx, id) || ctx.text('ask.unknown'),
      state: 'waiting',
    })),
  };
  live.queue.push(task);
  if (live.running || isPausedOnFail(live)) {
    paintStrip(ctx, live);
  }
  void pump(ctx, live);
}

/**
 * 队列往前推：一次只跑一个任务，跑完再跑下一个；遇失败暂停等用户重试或关闭。
 * @param {any} ctx @param {any} live
 */
export async function pump(ctx, live) {
  if (live.running || live.closed || isPausedOnFail(live)) return;
  const task = live.queue.shift();
  if (!task) return;
  if (task.canceled) {
    void pump(ctx, live);
    return;
  }
  live.running = true;
  live.task = task;
  try {
    await runTask(ctx, live, task);
  } catch (err) {
    // 后台任务自己的意外错误：不删，切入失败视图并暂停队列（fail-closed）
    try {
      warn(ctx, ctx.text('warn.strip_failed', { why: why(err) }));
    } catch {
      // warn 出错也不漏掉下面的失败视图兜底
    }
    if (!live.closed) {
      try {
        showFailView(ctx, live, task, { key: 'other', detail: why(err) });
      } catch {
        live.paused = false;
      }
    }
  } finally {
    live.task = null;
    live.running = false;
  }
  if (!live.closed && !isPausedOnFail(live)) void pump(ctx, live);
}

/**
 * 跑一个任务：回顾 → 成功就调原方法删 → 小条变成「已回顾」；取消变「已取消」；失败变红、可重试。
 * 开关关掉的选择不进这个队列（askAndStart 里直接调原方法）；真进来了也只删、不回顾。
 * @param {any} ctx @param {any} live @param {any} task
 */
export async function runTask(ctx, live, task) {
  if (live.closed || task.canceled) return;
  if (task.choice?.review === false) {
    task.deleting = true;
    try {
      await backupBeforeDelete(ctx, live, task.ids);
      await task.run?.(task.ids);
      task.run = null;
    } catch (err) {
      task.deleting = false;
      if (live.closed) return;
      const reason = reasonOf(err);
      const res = reason !== 'other' ? { key: reason, detail: detailOf(err) } : { key: 'other', detail: why(err) };
      warn(ctx, ctx.text('warn.delete_failed', { why: whyText(ctx, res) }));
      showFailView(ctx, live, task, res, 'archive.delete_failed_direct');
      return;
    } finally {
      task.deleting = false;
    }
    if (live.closed) return;
    if (!hasQueuedTasks(live)) {
      if (live.batch.articles.length) finishBatchDone(ctx, live, task);
      else removeStrip(live);
    }
    return;
  }
  task.deleting = false;
  if (!task.controller || task.controller.signal.aborted) {
    task.controller = new AbortController();
  }
  task.phase = '';
  if (live.strip) live.strip.task = task;
  paintBusy(ctx, live, task);
  let res;
  try {
    res = await archive(ctx, task.ids, task.choice, hooksFor(ctx, live, task));
  } catch (err) {
    res = { ok: false, key: 'other', detail: why(err) };
  }
  if (live.closed) return;
  if (task.canceled || res.key === 'canceled') {
    for (const round of task.rounds) {
      if (round.state !== 'done') round.state = 'canceled';
    }
    showCanceled(ctx, live, task);
    return;
  }
  if (!res.ok) {
    warn(ctx, ctx.text('warn.not_deleted', { why: whyText(ctx, res) }));
    showFailView(ctx, live, task, res);
    return;
  }
  task.kb = String(res.kb || task.kb || '');
  task.deleting = true;
  paintBusy(ctx, live, task);
  try {
    await backupBeforeDelete(ctx, live, task.ids);
    await task.run?.(task.ids);
    task.run = null;
  } catch (err) {
    task.deleting = false;
    if (live.closed) return;
    const reason = reasonOf(err);
    const res = reason !== 'other' ? { key: reason, detail: detailOf(err) } : { key: 'other', detail: why(err) };
    warn(ctx, ctx.text('warn.delete_failed', { why: whyText(ctx, res) }));
    showFailView(ctx, live, task, res, 'archive.delete_failed');
    return;
  }
  task.deleting = false;
  if (live.closed) return;
  recordBatchDone(live, task);
  if (hasQueuedTasks(live)) return;
  finishBatchDone(ctx, live, task);
}

/**
 * archive 的进度钩子：改哪一轮的状态就重画小条（取消以后不再画成运行中）。
 * @param {any} ctx @param {any} live @param {any} task
 */
export function hooksFor(ctx, live, task) {
  const roundsById = new Map(task.rounds.map((/** @type {any} */ r) => [r.id, r]));
  return {
    signal: task.controller?.signal ?? null,
    isCanceled: () => task.canceled || live.closed || task.controller?.signal?.aborted === true,
    onStep: () => {},
    /** @param {string} phase @param {string} id */
    onPhase: (phase, id) => {
      if (live.closed || task.canceled) return;
      const round = roundsById.get(id);
      if (round) round.state = phase;
      task.phase = phase;
      paintBusy(ctx, live, task);
    },
    /** @param {{id: string, title: string, kb: string, label?: string, path?: string, text: string}} art */
    onArticle: (art) => {
      if (live.closed) return;
      task.articles.push(art);
      const round = roundsById.get(art.id);
      if (round) round.state = 'done';
      if (!task.canceled) paintBusy(ctx, live, task);
    },
  };
}

/**
 * 用户点「取消」（或扩展卸载）：触发 AbortController 立刻打断在途等待，排队的也一起取消；不写库、不删。
 * 已进入不可逆删除收尾态（`task.deleting`）且扩展未关闭时不再响应针对该任务的取消。
 * @param {any} ctx @param {any} live @param {any} [task]
 */
export function cancelTasks(ctx, live, task) {
  if (task && task.deleting && !live.closed) return;
  const current = task ?? live.task;
  const cancelingCurrent = Boolean(current && (!current.deleting || live.closed));
  if (cancelingCurrent) {
    current.canceled = true;
    try {
      current.controller?.abort();
    } catch {
      // abort 出错不耽误其余清理
    }
  }
  for (const queued of live.queue) {
    queued.canceled = true;
    try {
      queued.controller?.abort();
    } catch {
      // 同上
    }
  }
  live.queue.length = 0;
  if (cancelingCurrent) resetBatch(live);
  if (cancelingCurrent && live.strip && !live.closed) {
    live.paused = false;
    live.strip.view = {
      state: 'busy',
      text: ctx.text('archive.strip.canceling'),
      phase: '',
      why: '',
      buttons: [],
    };
    paintStrip(ctx, live);
  } else if (live.strip && !live.closed) {
    paintStrip(ctx, live);
  }
}

/** 失败以后点「重试」：换上全新的 AbortController，把失败/已取消的轮次复位回等待，放回队首继续推进队列。 @param {any} ctx @param {any} live @param {any} task */
export function retryTask(ctx, live, task) {
  if (live.closed || !task || live.task === task || live.queue.includes(task)) return;
  const ids = Array.isArray(task.ids) ? task.ids.filter(Boolean) : [];
  if (!ids.length) return;
  const busy = activeIds(live);
  if (ids.some((/** @type {string} */ id) => busy.has(id))) {
    try {
      hintStrip(ctx, live, ctx.text('archive.strip.busy_hint'));
    } catch (err) {
      warn(ctx, ctx.text('warn.strip_failed', { why: why(err) }));
    }
    return;
  }
  task.canceled = false;
  task.deleting = false;
  task.controller = new AbortController();
  task.phase = '';
  if (Array.isArray(task.rounds)) {
    for (const round of task.rounds) {
      if (round.state === 'failed' || round.state === 'canceled') round.state = 'waiting';
    }
  }
  live.paused = false;
  live.queue.unshift(task);
  if (live.running) {
    paintBusy(ctx, live, live.task ?? task);
    return;
  }
  void pump(ctx, live);
}

/** 失败态点「关闭」：收起当前错误小条；后面还有排队任务就继续跑，没有就收清批次缓存。 @param {any} ctx @param {any} live */
export function dismissFailStrip(ctx, live) {
  removeStrip(live);
  if (!live.closed && hasQueuedTasks(live)) {
    void pump(ctx, live);
  } else {
    resetBatch(live);
  }
}

/**
 * 失败那一屏：小条变红，写清原因（沿用 whyText），给「重试」「关闭」；暂停自动拉起后继任务，不删。
 * @param {any} ctx @param {any} live @param {any} task @param {{key?: string, detail?: string}} res @param {string} [headlineKey]
 */
export function showFailView(ctx, live, task, res, headlineKey) {
  if (live.closed) return;
  if (Array.isArray(task?.rounds)) {
    const stuck = task.rounds.find((/** @type {any} */ r) => r.state !== 'done' && r.state !== 'canceled');
    if (stuck) stuck.state = 'failed';
  }
  const project = task?.project === true;
  const strip = ensureStrip(ctx, live);
  if (strip.hideTimer) {
    clearTimeout(strip.hideTimer);
    strip.hideTimer = null;
  }
  live.paused = true;
  strip.task = task ?? null;
  const canRetry = Boolean(task) && !NON_RETRYABLE_KEYS.has(String(res?.key ?? ''));
  strip.view = {
    state: 'failed',
    text: ctx.text(headlineKey ?? (project ? 'archive.failed_title_project' : 'archive.failed_title')),
    phase: '',
    why: whyText(ctx, res),
    buttons: canRetry
      ? [
          stripAction('retry', ctx.text('archive.retry'), '', () => retryTask(ctx, live, task)),
          stripAction('close', ctx.text('button.close'), '', () => dismissFailStrip(ctx, live)),
        ]
      : [stripAction('close', ctx.text('button.close'), '', () => dismissFailStrip(ctx, live))],
  };
  paintStrip(ctx, live);
}

/** 成功：小条说写了几篇、写到哪个库，给「查看」「关闭」，60 秒后自动收起。 @param {any} ctx @param {any} live @param {any} task */
export function showDone(ctx, live, task) {
  if (live.closed) return;
  live.paused = false;
  const strip = ensureStrip(ctx, live);
  strip.task = task;
  const label = task.choice?.label || task.kb || '';
  const count = task.articles?.length || task.ids.length;
  strip.view = {
    state: 'done',
    text: ctx.text('archive.strip.done', { count, kb: label }),
    phase: '',
    why: '',
    buttons: [
      stripAction('view', ctx.text('archive.strip.view'), '', () => openView(ctx, live, task)),
      stripAction('close', ctx.text('button.close'), '', () => removeStrip(live)),
    ],
  };
  setHideTimer(ctx, live, SUCCESS_HIDE_MS);
  paintStrip(ctx, live);
}

/** 已取消：会话没删；展开还能看到每一轮停在哪；早一点自动收起。 @param {any} ctx @param {any} live @param {any} [task] */
export function showCanceled(ctx, live, task) {
  if (live.closed) return;
  live.paused = false;
  const strip = ensureStrip(ctx, live);
  strip.task = task ?? null;
  strip.view = {
    state: 'canceled',
    text: ctx.text('archive.strip.canceled'),
    phase: '',
    why: '',
    buttons: [stripAction('close', ctx.text('button.close'), '', () => removeStrip(live))],
  };
  setHideTimer(ctx, live, CANCELED_HIDE_MS);
  paintStrip(ctx, live);
}

// —— 左栏底部那条进度小条 ——

/**
 * 右下角进度卡片多宽：默认比原左栏小条略宽（340px）；
 * 窗口窄时最多占 88%（不盖满屏），最小 220px。
 * @returns {number}
 */
export function stripWidth() {
  const view = Number(globalThis.window?.innerWidth) || 1024;
  const most = Math.max(220, Math.round(view * 0.88));
  return Math.round(Math.min(340, most));
}

/** 量出宽度并在像素实际变化时才写入 style.width，避免相同宽度重复写样式触发回流。 @param {any} strip */
export function syncStripWidth(strip) {
  try {
    if (strip.el?.classList?.contains?.('is-in-side')) {
      if (strip.lastWidth !== 0) {
        strip.lastWidth = 0;
        strip.el.style.width = '';
      }
      return;
    }
    const next = stripWidth();
    if (next === strip.lastWidth) return;
    strip.lastWidth = next;
    strip.el.style.width = `${next}px`;
  } catch {
    // 量不出来就照 CSS 的默认宽度兜着
  }
}

/** 用 requestAnimationFrame 合并同帧多次 resize / ResizeObserver 回调。 @param {any} strip */
export function sizeStrip(strip) {
  if (!strip) return;
  if (typeof requestAnimationFrame !== 'function') {
    syncStripWidth(strip);
    return;
  }
  if (strip.rafId !== null) return;
  strip.rafId = requestAnimationFrame(() => {
    strip.rafId = null;
    if (!strip.el?.isConnected) return;
    syncStripWidth(strip);
  });
}

/** 当前小条是否有可展开明细（轮次列表或排队任务）。 @param {any} live */
export function canExpandStrip(live) {
  const strip = live.strip;
  if (!strip) return false;
  if ((strip.task?.rounds?.length ?? 0) > 0) return true;
  return live.queue.some((/** @type {any} */ t) => t && !t.canceled);
}

/**
 * 小条只留一条：已经有就交回那一条，没有才建。先挂上文档再量宽并注册窗口/左栏尺寸监听。
 * 根节点使用 `role="region"`，仅把 `role="status"` / `aria-live="polite"` 放在主状态文本和提示行上，避免按钮与列表刷屏。
 * @param {any} ctx @param {any} live
 */
export function ensureStrip(ctx, live) {
  if (live) live._setHideTimer = setHideTimer;
  if (live.strip) return live.strip;
  const el = document.createElement('div');
  el.className = 'sc-strip';
  el.setAttribute('role', 'region');
  el.setAttribute('aria-label', ctx.text('page.title'));

  const id = `sc-strip-${nextSeq()}`;
  const row = document.createElement('div');
  row.className = 'sc-strip-row';

  const main = document.createElement('button');
  main.type = 'button';
  main.className = 'sc-strip-main';
  main.setAttribute('aria-expanded', 'false');
  main.setAttribute('aria-controls', `${id}-body`);
  const dot = document.createElement('span');
  dot.className = 'sc-strip-dot';
  dot.setAttribute('aria-hidden', 'true');
  const text = document.createElement('span');
  text.className = 'sc-strip-text';
  text.setAttribute('role', 'status');
  text.setAttribute('aria-live', 'polite');
  main.append(dot, text);

  const phase = document.createElement('span');
  phase.className = 'sc-strip-phase';
  phase.hidden = true;

  const actions = document.createElement('span');
  actions.className = 'sc-strip-actions';
  row.append(main, phase, actions);

  const whyLine = document.createElement('p');
  whyLine.className = 'sc-strip-why sc-note';
  whyLine.hidden = true;

  const hintLine = document.createElement('p');
  hintLine.className = 'sc-strip-hint sc-note';
  hintLine.setAttribute('role', 'status');
  hintLine.setAttribute('aria-live', 'polite');
  hintLine.hidden = true;

  const body = document.createElement('div');
  body.className = 'sc-strip-body';
  body.id = `${id}-body`;
  body.hidden = true;
  const list = document.createElement('ol');
  list.className = 'sc-strip-list';
  const queued = document.createElement('p');
  queued.className = 'sc-note sc-strip-queued';
  queued.hidden = true;
  body.append(list, queued);

  el.append(row, whyLine, hintLine, body);

  /** @type {any} */
  const strip = {
    el,
    main,
    text,
    phase,
    actions,
    whyLine,
    hintLine,
    body,
    list,
    queued,
    expanded: false,
    task: null,
    view: null,
    hideTimer: null,
    hintTimer: null,
    rafId: null,
    lastWidth: 0,
    actionSlots: /** @type {Array<{key: string, el: HTMLButtonElement, onClick: (() => void)|null}>} */ ([]),
    roundNodes: /** @type {Map<string, {li: HTMLLIElement, title: HTMLSpanElement, state: HTMLSpanElement}>} */ (new Map()),
    renderedRoundIds: /** @type {string[]} */ ([]),
    offResize: null,
    offSize: null,
  };

  main.addEventListener('click', () => {
    if (!canExpandStrip(live)) return;
    strip.expanded = !strip.expanded;
    paintStrip(ctx, live);
  });

  live.strip = strip;
  if (live.sideCard) {
    el.classList.add('is-in-side');
    live.sideCard.body(el);
    live.sideCard.show(true);
    live.sideCard.ping?.();
  } else {
    document.body.append(el);
    syncStripWidth(strip);
  }

  /** 窗口变了、左栏拖宽了：合帧跟着重量，别盖住右边的正文 */
  const onResize = () => sizeStrip(strip);
  try {
    globalThis.window?.addEventListener?.('resize', onResize);
    strip.offResize = () => {
      try {
        globalThis.window?.removeEventListener?.('resize', onResize);
      } catch {
        // 摘不掉就算了
      }
    };
  } catch {
    strip.offResize = null;
  }
  try {
    const bar = typeof document.querySelector === 'function' ? document.querySelector('.sidebar') : null;
    if (bar && typeof ResizeObserver === 'function') {
      const ro = new ResizeObserver(onResize);
      ro.observe(bar);
      strip.offSize = () => ro.disconnect();
    }
  } catch {
    strip.offSize = null;
  }

  return strip;
}

/** 拿掉小条：定时器、rAF、监听都摘干净。 @param {any} live */
export function removeStrip(live) {
  live.paused = false;
  const strip = live.strip;
  if (!strip) return;
  live.strip = null;
  if (strip.hideTimer) clearTimeout(strip.hideTimer);
  if (strip.hintTimer) clearTimeout(strip.hintTimer);
  if (strip.rafId !== null) {
    try {
      cancelAnimationFrame(strip.rafId);
    } catch {
      // 无 cancelAnimationFrame 时忽略
    }
    strip.rafId = null;
  }
  try {
    strip.offResize?.();
  } catch {
    // 摘不掉也不影响拿掉
  }
  try {
    strip.offSize?.();
  } catch {
    // 同上
  }
  strip.el.remove();
  live._syncSideCardIdle?.();
}

/** 给「已回顾」「已取消」定个自动收起的时间；预览窗打开期间暂停计时，关窗后再恢复。 @param {any} ctx @param {any} live @param {number} ms */
export function setHideTimer(ctx, live, ms) {
  if (live) live._setHideTimer = setHideTimer;
  const strip = live.strip;
  if (!strip) return;
  if (strip.hideTimer) {
    clearTimeout(strip.hideTimer);
    strip.hideTimer = null;
  }
  if (modalStack.some((m) => m.kind === 'view')) return;
  strip.hideTimer = setTimeout(() => {
    if (live.strip === strip) removeStrip(live);
  }, ms);
}

/**
 * 一句话的临时提示（比如「这个会话正在回顾」）：停 4 秒自己收掉。
 * 无任务态（`!strip.task` 且非失败驻留）仅在主行显示一次，不打开下方 `hintLine` 避免上下重复显示两遍；有任务时才用 `hintLine` 附加提示。
 * @param {any} ctx @param {any} live @param {string} msg
 */
export function hintStrip(ctx, live, msg) {
  if (live.closed) return;
  const strip = ensureStrip(ctx, live);
  if (!strip.task && strip.view?.state !== 'failed') {
    if (strip.hintTimer) {
      clearTimeout(strip.hintTimer);
      strip.hintTimer = null;
    }
    strip.hintLine.hidden = true;
    strip.hintLine.textContent = '';
    strip.view = {
      state: 'idle',
      text: msg,
      phase: '',
      why: '',
      buttons: [stripAction('close', ctx.text('button.close'), '', () => removeStrip(live))],
    };
    setHideTimer(ctx, live, HINT_HIDE_MS);
    paintStrip(ctx, live);
    return;
  }
  strip.hintLine.textContent = msg;
  strip.hintLine.hidden = false;
  if (strip.hintTimer) clearTimeout(strip.hintTimer);
  strip.hintTimer = setTimeout(() => {
    if (live.strip === strip) {
      strip.hintLine.hidden = true;
      strip.hintLine.textContent = '';
    }
  }, HINT_HIDE_MS);
}

/**
 * 小条上的操作按钮描述项：带稳定 `key`，由 `paintStrip` 原地复用同一个 `<button>` 节点，避免高频阶段重绘吞点击或丢焦点。
 * @param {string} key @param {string} label @param {string} cls @param {() => void} onClick
 */
export function stripAction(key, label, cls, onClick) {
  return { key, label, cls, onClick };
}

/** 阶段名：导出 / 总结 / 写库。 @param {any} ctx @param {string} phase */
export function phaseText(ctx, phase) {
  if (phase === 'export' || phase === 'summary' || phase === 'write') return ctx.text(`archive.strip.phase.${phase}`);
  return '';
}

/** 展开以后每一轮后面的状态字。 @param {any} ctx @param {any} round */
export function roundText(ctx, round) {
  const phase = phaseText(ctx, round.state);
  if (phase) return phase;
  if (round.state === 'done') return ctx.text('archive.strip.round.done');
  if (round.state === 'failed') return ctx.text('archive.strip.round.failed');
  if (round.state === 'canceled') return ctx.text('archive.strip.round.canceled');
  return ctx.text('archive.strip.round.waiting');
}

/**
 * 把现在这份 view 和每一轮的状态画到小条上：
 * - 按钮按 `actionKey` 序列原地复用 DOM 节点，不重建；
 * - 折叠态跳过 `strip.list` 更新，并在存在排队任务时于主行末尾带出 ` (+N)`；
 * - 无可展开内容时收起 `.sc-strip-body`；展开态按 `round.id` 用 `Map` 复用 `<li>` 与 `<span>` 节点。
 * @param {any} ctx @param {any} live
 */
export function paintStrip(ctx, live) {
  const strip = live.strip;
  if (!strip) return;
  const view = strip.view ?? { state: 'busy', text: '', phase: '', why: '', buttons: [] };
  const rounds = strip.task?.rounds ?? [];
  const queuedCount = live.queue.filter((/** @type {any} */ t) => t && !t.canceled).length;
  const canExpand = rounds.length > 0 || queuedCount > 0;
  if (!canExpand && strip.expanded) {
    strip.expanded = false;
  }

  if (strip.el.dataset.state !== view.state) strip.el.dataset.state = view.state;
  strip.main.setAttribute('aria-expanded', strip.expanded ? 'true' : 'false');
  const nextTitle = canExpand ? ctx.text(strip.expanded ? 'archive.strip.collapse' : 'archive.strip.expand') : '';
  if (strip.main.title !== nextTitle) strip.main.title = nextTitle;
  strip.main.style.cursor = canExpand ? '' : 'default';

  const mainText = !strip.expanded && queuedCount > 0 && view.text ? `${view.text} (+${queuedCount})` : view.text || '';
  if (strip.text.textContent !== mainText) strip.text.textContent = mainText;

  const phaseStr = view.phase || '';
  if (strip.phase.textContent !== phaseStr) strip.phase.textContent = phaseStr;
  strip.phase.hidden = !phaseStr;

  const specs = Array.isArray(view.buttons) ? view.buttons : [];
  const sameActions =
    specs.length === strip.actionSlots.length &&
    specs.every((/** @type {any} */ s, /** @type {number} */ i) => s.key === strip.actionSlots[i].key);
  if (sameActions) {
    for (let i = 0; i < specs.length; i += 1) {
      const spec = specs[i];
      const slot = strip.actionSlots[i];
      const cls = `sc-btn${spec.cls ? ` ${spec.cls}` : ''}`;
      if (slot.el.className !== cls) slot.el.className = cls;
      if (slot.el.textContent !== spec.label) slot.el.textContent = spec.label;
      slot.onClick = spec.onClick;
    }
  } else {
    const byKey = new Map(strip.actionSlots.map((/** @type {any} */ s) => [s.key, s]));
    const nextSlots = specs.map((/** @type {any} */ spec) => {
      const cls = `sc-btn${spec.cls ? ` ${spec.cls}` : ''}`;
      const had = byKey.get(spec.key);
      if (had) {
        byKey.delete(spec.key);
        if (had.el.className !== cls) had.el.className = cls;
        if (had.el.textContent !== spec.label) had.el.textContent = spec.label;
        had.onClick = spec.onClick;
        return had;
      }
      const button = document.createElement('button');
      button.type = 'button';
      button.className = cls;
      button.textContent = spec.label;
      /** @type {{key: string, el: HTMLButtonElement, onClick: (() => void)|null}} */
      const created = { key: spec.key, el: button, onClick: spec.onClick };
      button.addEventListener('click', () => created.onClick?.());
      return created;
    });
    strip.actionSlots = nextSlots;
    strip.actions.replaceChildren(...nextSlots.map((/** @type {any} */ s) => s.el));
  }

  const whyStr = view.why || '';
  if (strip.whyLine.textContent !== whyStr) strip.whyLine.textContent = whyStr;
  strip.whyLine.hidden = !whyStr;

  strip.body.hidden = !strip.expanded;
  if (!strip.expanded) return;

  for (const round of rounds) {
    let rec = strip.roundNodes.get(round.id);
    if (!rec) {
      const li = document.createElement('li');
      li.className = 'sc-strip-round';
      const titleSpan = document.createElement('span');
      titleSpan.className = 'sc-strip-round-title';
      const stateSpan = document.createElement('span');
      stateSpan.className = 'sc-strip-round-state';
      li.append(titleSpan, stateSpan);
      rec = { li, title: titleSpan, state: stateSpan };
      strip.roundNodes.set(round.id, rec);
    }
    if (rec.li.dataset.state !== round.state) rec.li.dataset.state = round.state;
    if (rec.title.textContent !== round.title) rec.title.textContent = round.title;
    const rText = roundText(ctx, round);
    if (rec.state.textContent !== rText) rec.state.textContent = rText;
  }
  if (strip.roundNodes.size !== rounds.length) {
    const keep = new Set(rounds.map((/** @type {any} */ r) => r.id));
    for (const id of [...strip.roundNodes.keys()]) {
      if (!keep.has(id)) strip.roundNodes.delete(id);
    }
  }
  const sameRounds =
    rounds.length === strip.renderedRoundIds.length &&
    rounds.every((/** @type {any} */ r, /** @type {number} */ i) => r.id === strip.renderedRoundIds[i]);
  if (!sameRounds) {
    strip.renderedRoundIds = rounds.map((/** @type {any} */ r) => r.id);
    strip.list.replaceChildren(...rounds.map((/** @type {any} */ r) => strip.roundNodes.get(r.id).li));
  }
  strip.list.hidden = !rounds.length;
  strip.queued.hidden = queuedCount === 0;
  const qText = queuedCount ? ctx.text('archive.strip.queued', { count: queuedCount }) : '';
  if (strip.queued.textContent !== qText) strip.queued.textContent = qText;
}

/**
 * 运行中那一屏：第几个 / 共几个 · 标题，旁边是当前阶段，给「取消」。
 * 取消以后不再画回运行中（停在「正在取消…」直到任务真的停下）。
 * @param {any} ctx @param {any} live @param {any} task
 */
export function paintBusy(ctx, live, task) {
  if (live.closed) return;
  live.paused = false;
  const strip = ensureStrip(ctx, live);
  strip.task = task;
  if (strip.hideTimer) {
    clearTimeout(strip.hideTimer);
    strip.hideTimer = null;
  }
  if (task.canceled) {
    strip.view = { state: 'busy', text: ctx.text('archive.strip.canceling'), phase: '', why: '', buttons: [] };
    paintStrip(ctx, live);
    return;
  }
  const rounds = task.rounds;
  const at = rounds.findIndex((/** @type {any} */ r) => r.state === 'waiting' || r.state === 'export' || r.state === 'summary' || r.state === 'write');
  const current = at >= 0 ? rounds[at] : rounds[rounds.length - 1];
  const n = at >= 0 ? at + 1 : rounds.length;
  strip.view = {
    state: 'busy',
    text: ctx.text('archive.strip.busy', { n, total: rounds.length, title: current?.title ?? '' }),
    phase: phaseText(ctx, current?.state),
    why: '',
    buttons: task.deleting
      ? []
      : [stripAction('cancel', ctx.text('button.cancel'), 'sc-strip-cancel', () => cancelTasks(ctx, live, task))],
  };
  paintStrip(ctx, live);
}

// —— 「查看」：写好的文章只读预览 ——

