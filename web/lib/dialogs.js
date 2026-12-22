// @ts-check
// 删除确认对话框（openAsk）与文章只读预览弹窗（openView）。

import { AUTO, CANCELED_HIDE_MS, NEW, SUCCESS_HIDE_MS, TIMEOUT } from './constants.js';
import { inertOthers, modalStack, nextSeq, warn, why } from './state.js';
import { listBases, listTimeoutMs, normalizeBases, raceTimeout, reasonOf } from './rpc.js';
import { childNote, localDate, question, suggestedName } from './recap.js';

/**
 * 只读预览：文章标题、正文（纯文本 `<pre>`）、底下一句「已保存到 <库名>」和关闭按钮。
 * 多篇时从第 1 篇开始单篇浏览（显示 `1 / N` 及 `←` / `→` 切换，支持 `ArrowLeft` / `ArrowRight` 快捷键与 `Tab` 焦点陷阱）。
 * 打开期间暂停小条自动隐藏计时，关闭后若小条仍在完成态则恢复计时。
 * Esc、点遮罩、点关闭都能关；停用/卸载时跟着收。
 * @param {any} ctx @param {any} live @param {any} task
 */
export function openView(ctx, live, task) {
  if (live.closed) return;
  // 已有预览（或确认框压在上面）时不再叠一层：忽略这次打开
  if (modalStack.length) return;
  const articles = Array.isArray(task?.articles) ? task.articles.filter(Boolean) : [];
  if (!articles.length) return;

  if (live.strip?.hideTimer) {
    clearTimeout(live.strip.hideTimer);
    live.strip.hideTimer = null;
  }

  const total = articles.length;
  const multi = total > 1;
  let idx = 0;

  const back = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const layer = document.createElement('div');
  layer.className = 'sc-view';
  const card = document.createElement('div');
  card.className = 'sc-view-card';
  card.setAttribute('role', 'dialog');
  card.setAttribute('aria-modal', 'true');
  const tag = `sc-view-${nextSeq()}`;
  const titleId = `${tag}-title`;
  const noteId = `${tag}-note`;
  card.setAttribute('aria-labelledby', titleId);
  card.setAttribute('aria-describedby', noteId);

  const head = document.createElement('div');
  head.className = 'sc-view-head';
  const title = document.createElement('p');
  title.className = 'sc-text sc-view-title';
  title.id = titleId;
  head.append(title);

  /** @type {HTMLSpanElement|null} */
  let pager = null;
  /** @type {HTMLButtonElement|null} */
  let prevBtn = null;
  /** @type {HTMLButtonElement|null} */
  let nextBtn = null;
  if (multi) {
    const nav = document.createElement('div');
    nav.className = 'sc-view-nav';
    pager = document.createElement('span');
    pager.className = 'sc-note sc-view-pager';
    prevBtn = document.createElement('button');
    prevBtn.type = 'button';
    prevBtn.className = 'sc-btn';
    prevBtn.textContent = '←';
    nextBtn = document.createElement('button');
    nextBtn.type = 'button';
    nextBtn.className = 'sc-btn';
    nextBtn.textContent = '→';
    prevBtn.addEventListener('click', () => go(idx - 1));
    nextBtn.addEventListener('click', () => go(idx + 1));
    nav.append(pager, prevBtn, nextBtn);
    head.append(nav);
  }

  const body = document.createElement('pre');
  body.className = 'sc-pre';
  body.tabIndex = 0;

  const foot = document.createElement('div');
  foot.className = 'sc-view-foot';
  const noteLine = document.createElement('p');
  noteLine.className = 'sc-note';
  noteLine.id = noteId;
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'sc-btn';
  close.textContent = ctx.text('button.close');
  foot.append(noteLine, close);

  const renderPage = () => {
    const cur = articles[idx] ?? articles[0];
    title.textContent = cur.title || ctx.text('ask.unknown');
    body.textContent = String(cur.text ?? '');
    body.scrollTop = 0;
    const baseKb =
      cur.label ||
      (cur.kb && task?.choice?.kb === cur.kb && task?.choice?.label ? task.choice.label : '') ||
      cur.kb ||
      task?.choice?.label ||
      task?.kb ||
      '';
    const where = cur.path ? (baseKb ? `${baseKb} · ${cur.path}` : cur.path) : baseKb;
    noteLine.textContent = ctx.text('archive.saved_to', { kb: where });
    if (multi && pager && prevBtn && nextBtn) {
      const active = document.activeElement;
      pager.textContent = `${idx + 1} / ${total}`;
      prevBtn.disabled = idx <= 0;
      nextBtn.disabled = idx >= total - 1;
      if (active === prevBtn && prevBtn.disabled) {
        (!nextBtn.disabled ? nextBtn : close).focus({ preventScroll: true });
      } else if (active === nextBtn && nextBtn.disabled) {
        (!prevBtn.disabled ? prevBtn : close).focus({ preventScroll: true });
      }
    }
  };

  /** @param {number} next */
  function go(next) {
    if (!multi || next < 0 || next >= total || next === idx) return;
    idx = next;
    renderPage();
  }

  renderPage();
  card.append(head, body, foot);
  layer.append(card);

  let closed = false;
  let restoreInert = () => {};
  const entry = { kind: 'view' };
  /** 关掉预览：监听摘掉，节点拿掉，背景还原，焦点还回去，按需恢复完成态小条自动隐藏 */
  const shut = () => {
    if (closed) return;
    closed = true;
    live.dialogs.delete(shut);
    document.removeEventListener('keydown', onKey, true);
    const at = modalStack.indexOf(entry);
    if (at !== -1) modalStack.splice(at, 1);
    restoreInert();
    restoreInert = () => {};
    layer.remove();
    if (!live.closed && live.strip && !live.strip.hideTimer) {
      const st = live.strip.view?.state;
      if (st === 'done') live._setHideTimer?.(ctx, live, SUCCESS_HIDE_MS);
      else if (st === 'canceled') live._setHideTimer?.(ctx, live, CANCELED_HIDE_MS);
    }
    try {
      if (back?.isConnected) back.focus({ preventScroll: true });
    } catch {
      // 焦点还不回去就算了
    }
  };

  function focusables() {
    return /** @type {HTMLElement[]} */ (
      [prevBtn, nextBtn, body, close].filter((el) => el && !el.hidden && !/** @type {any} */ (el).disabled)
    );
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
    if (multi && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
      if (event.key === 'ArrowLeft') {
        event.preventDefault();
        go(idx - 1);
        return;
      }
      if (event.key === 'ArrowRight') {
        event.preventDefault();
        go(idx + 1);
        return;
      }
    }
    if (event.key !== 'Escape') return;
    // 捕获阶段先拿到，拦下左栏在冒泡阶段关菜单的 Esc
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
  close.addEventListener('click', shut);
  document.addEventListener('keydown', onKey, true);
  live.dialogs.add(shut);
  modalStack.push(entry);
  document.body.append(layer);
  try {
    restoreInert = inertOthers(layer);
  } catch {
    restoreInert = () => {};
  }
  close.focus({ preventScroll: true });
}

// —— 确认框：先问「删前回顾」开关，开着再选回顾到哪，点删除就立刻关框 ——

/**
 * 自己画的框：整页一层遮罩、正中一张卡片，第一行是「删除前先回顾」开关（`role="switch"`、`aria-checked` 同步），
 * 开着时下面选回顾目标；关掉就把「回顾到」和新建输入框藏起来，点删除直接调原方法。
 * 点「删除」收下选择、关掉框、交回 choice；点「取消」、`Esc`、点遮罩都交回 null（不删）。
 * 打开时把 body 其余部分 inert，关掉（包括停用、卸载时）还原。
 * @param {any} ctx @param {any} live
 * @param {{ids: string[], project?: boolean, projectName?: string}} opts
 * @returns {Promise<{review: false}|{review: true, mode: 'existing', kb: string, label: string}|{review: true, mode: 'new', name: string, taken: string[]}|null>}
 */
export function openAsk(ctx, live, opts) {
  if (live.closed) return Promise.resolve(null);
  // 已有确认框时不叠第二个：当作取消（null，调用方不删）
  if (modalStack.some((m) => m.kind === 'ask')) {
    try {
      live._hintStrip?.(ctx, live, ctx.text('archive.strip.modal_busy'));
    } catch (err) {
      warn(ctx, ctx.text('warn.strip_failed', { why: why(err) }));
    }
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    const ids = opts.ids;
    const entry = { kind: 'ask' };
    /** 回顾到哪：{review: false} 直删；开着时是 {review: true, mode: 'existing', kb, label} 或 {review: true, mode: 'new', name, taken} */
    /** @type {any} */
    let choice = null;
    let done = false;
    /** 这个阶段能用 Tab 走到的控件（按显示顺序） */
    let focuses = /** @type {HTMLElement[]} */ ([]);
    const back = document.activeElement instanceof HTMLElement ? document.activeElement : null;

    const layer = document.createElement('div');
    layer.className = 'sc-ask';
    const card = document.createElement('div');
    card.className = 'sc-card';
    card.setAttribute('role', 'alertdialog');
    card.setAttribute('aria-modal', 'true');

    const tag = `sc-ask-${nextSeq()}`;
    const titleId = `${tag}-title`;
    card.setAttribute('aria-labelledby', titleId);

    /** 关掉时还原 body 其余部分的 inert */
    let restoreInert = () => {};

    /** 现在的焦点顺序 @param {Array<HTMLElement|null>} list */
    function setFocuses(list) {
      focuses = /** @type {HTMLElement[]} */ (list.filter((el) => el && !el.hidden && !el.disabled));
    }

    /** 画正文（标题必然第一项，id 固定） @param {Node[]} kids */
    function show(...kids) {
      card.replaceChildren(...kids);
    }

    /** 常见的小标题 @param {string} text */
    function heading(text) {
      const el = document.createElement('p');
      el.className = 'sc-text';
      el.id = titleId;
      el.textContent = text;
      return el;
    }

    /** 脚上的一排按钮 @param {Array<[string, string, () => void]>} list label、类名、点击 */
    function footer(list) {
      const foot = document.createElement('div');
      foot.className = 'sc-foot';
      const buttons = list.map(([label, cls, click]) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = cls;
        b.textContent = label;
        b.addEventListener('click', click);
        foot.append(b);
        return b;
      });
      return { foot, buttons };
    }

    /**
     * 收场：先把监听摘掉，再让卡片退场；交回选的回顾目标（取消是 null）。
     * @param {boolean} ok
     */
    function answer(ok) {
      if (done) return;
      done = true;
      live.dialogs.delete(cancelAsk);
      document.removeEventListener('keydown', onKey, true);
      const at = modalStack.indexOf(entry);
      if (at !== -1) modalStack.splice(at, 1);
      restoreInert();
      restoreInert = () => {};
      if (back?.isConnected) back.focus({ preventScroll: true });
      layer.classList.add('is-leaving');
      let gone = false;
      let timer = /** @type {ReturnType<typeof setTimeout>|null} */ (null);
      const drop = () => {
        if (gone) return;
        gone = true;
        if (timer !== null) clearTimeout(timer);
        layer.removeEventListener('animationend', onAnimEnd);
        layer.remove();
      };
      /** @param {AnimationEvent} event */
      const onAnimEnd = (event) => {
        if (event.target !== layer) return;
        drop();
      };
      layer.addEventListener('animationend', onAnimEnd);
      // 动画被关掉（减少动效）、事件没来的兜底
      timer = setTimeout(drop, 400);
      resolve(ok ? choice : null);
    }

    /** 停用、卸载时把正在显示的框当作「取消」。 */
    const cancelAsk = () => answer(false);

    /** @param {KeyboardEvent} event */
    function onKey(event) {
      if (modalStack[modalStack.length - 1] !== entry) return;
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === 'Escape') {
        // 捕获阶段先拿到，拦下左栏在 document 冒泡阶段关菜单、退多选的 Esc
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        answer(false);
        return;
      }
      if (event.key !== 'Tab') return;
      if (!focuses.length) return;
      const first = focuses[0];
      const last = focuses[focuses.length - 1];
      const at = focuses.indexOf(/** @type {HTMLElement} */ (document.activeElement));
      if (!card.contains(document.activeElement) || at === -1) {
        event.preventDefault();
        first.focus({ preventScroll: true });
        return;
      }
      if (event.shiftKey && at === 0) {
        event.preventDefault();
        last.focus({ preventScroll: true });
      } else if (!event.shiftKey && at === focuses.length - 1) {
        event.preventDefault();
        first.focus({ preventScroll: true });
      }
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
      if (ok) answer(false);
    });

    /** @type {HTMLSelectElement|null} */
    let select = null;
    /** @type {HTMLInputElement|null} */
    let nameInput = null;
    /** @type {HTMLElement|null} */
    let errorLine = null;
    /** @type {HTMLElement|null}（「回顾到」整个字段，开关关掉时整块隐藏） */
    let field = null;
    /** @type {HTMLButtonElement|null} */
    let reviewBtn = null;
    /** @type {HTMLElement|null} */
    let reviewNote = null;
    const kbState = {
      bases: /** @type {{id: string, name: string, description?: string}[]} */ ([]),
      // 默认就落在「AI 自动归类（不匹配才新建）」
      current: AUTO,
      loading: true,
      loaded: false,
      touched: false,
      // 默认关：要回顾得自己把开关打开，打开后才出现知识库选择
      review: false,
      // 清单读不出来（kb.list 报错或超时）：开关禁用、默认关，旁边写一句为什么；零现有可写库时不锁死，仍可打开开关新建知识库
      reviewLocked: false,
      listFailed: false,
    };

    /** 开关、下拉、新建框、删除按钮和焦点顺序按现在的状态摆好 */
    function refresh() {
      if (done) return;
      const on = kbState.review;
      if (field) field.hidden = !on;
      if (nameBox) nameBox.hidden = !on || kbState.current !== NEW;
      if (reviewBtn) {
        reviewBtn.classList.toggle('is-on', on);
        reviewBtn.setAttribute('aria-checked', String(on));
        reviewBtn.disabled = kbState.reviewLocked;
        if (reviewNote) {
          reviewNote.hidden = !kbState.reviewLocked;
          if (kbState.reviewLocked) {
            reviewNote.textContent = ctx.text('archive.review.list_failed');
            reviewBtn.setAttribute('aria-describedby', reviewNote.id);
          } else {
            reviewNote.textContent = '';
            reviewBtn.removeAttribute('aria-describedby');
          }
        }
      }
      // 开着回顾就得等清单回来、有个库可写（含「新建一个知识库…」）；关着直接删，不用等
      if (deleteBtn) deleteBtn.disabled = on && (kbState.loading || !kbState.current);
      setFocuses([reviewBtn, on ? select : null, on && nameBox && !nameBox.hidden ? nameInput : null, cancelBtn, deleteBtn]);
      if (document.activeElement && card.contains(document.activeElement) && !focuses.includes(/** @type {HTMLElement} */ (document.activeElement))) {
        cancelBtn?.focus({ preventScroll: true });
      }
    }

    /** 拨开关：关掉不清已经选的库，再打开还是那个库；清单读不出来锁住时拨不动。 @param {boolean} next */
    function setReview(next) {
      if (done || kbState.reviewLocked || kbState.review === next) return;
      kbState.review = next;
      // 打开时按保留的选择重画下拉（切到关时 current 一直没动）
      if (next) drawKb();
      else refresh();
    }

    /** 按现在拿到的库重画下拉：第一项是「AI 自动归类」，第二项是「新建一个知识库…」，已有库排在后面。 */
    function drawKb() {
      if (!select || done) return;
      const idset = new Set(kbState.bases.map((b) => b.id));
      // 人没动过就一直选「自动归类」；动过以后原来选的库不在了（清单变了）也落回「自动归类」
      if (!kbState.touched) kbState.current = AUTO;
      else if (kbState.current !== AUTO && kbState.current !== NEW && !idset.has(kbState.current)) kbState.current = AUTO;
      const auto = document.createElement('option');
      auto.value = AUTO;
      auto.textContent = ctx.text('archive.auto_kb');
      const fresh = document.createElement('option');
      fresh.value = NEW;
      fresh.textContent = ctx.text('archive.new_kb');
      const options = [auto, fresh, ...kbState.bases.map((b) => {
        const o = document.createElement('option');
        o.value = b.id;
        o.textContent = b.name;
        return o;
      })];
      select.replaceChildren(...options);
      select.value = kbState.current;
      refresh();
    }

    /** @type {HTMLElement|null} */
    let nameBox = null;
    /** @type {HTMLButtonElement|null} */
    let deleteBtn = null;
    /** @type {HTMLButtonElement|null} */
    let cancelBtn = null;

    function askPhase() {
      const title = heading(question(ctx, ids, opts.project === true));
      const child = opts.project === true ? null : childNote(ctx, ids);
      const extra = document.createElement('p');
      extra.className = 'sc-note';
      extra.id = `${tag}-note`;
      extra.textContent = child ?? '';
      extra.hidden = !child;
      if (child) card.setAttribute('aria-describedby', extra.id);
      else card.removeAttribute('aria-describedby');

      // 第一行：删除前先回顾（和设置页那个开关同一套样子：button[role=switch]，空格/回车都能拨）
      const reviewRow = document.createElement('div');
      reviewRow.className = 'sc-review';
      reviewBtn = document.createElement('button');
      reviewBtn.type = 'button';
      reviewBtn.className = 'sc-switch';
      reviewBtn.setAttribute('role', 'switch');
      reviewBtn.setAttribute('aria-checked', String(kbState.review));
      reviewBtn.setAttribute('aria-label', ctx.text('archive.review.label'));
      reviewBtn.append(document.createElement('i'));
      const reviewText = document.createElement('span');
      reviewText.className = 'sc-switch-label';
      reviewText.textContent = ctx.text('archive.review.label');
      reviewRow.append(reviewBtn, reviewText);
      reviewBtn.addEventListener('click', () => setReview(!kbState.review));
      reviewText.addEventListener('click', () => setReview(!kbState.review));

      reviewNote = document.createElement('p');
      reviewNote.className = 'sc-note';
      reviewNote.id = `${tag}-review-note`;
      reviewNote.hidden = true;

      field = document.createElement('div');
      field.className = 'sc-field';
      const selectId = `${tag}-kb`;
      const lab = document.createElement('label');
      lab.className = 'sc-label';
      lab.textContent = ctx.text('archive.to');
      lab.htmlFor = selectId;
      select = document.createElement('select');
      select.className = 'sc-select';
      select.id = selectId;
      select.addEventListener('change', () => {
        kbState.current = select?.value ?? '';
        kbState.touched = true;
        refresh();
      });
      field.append(lab, select);

      nameBox = document.createElement('div');
      nameBox.className = 'sc-field';
      nameBox.hidden = true;
      const nameLab = document.createElement('label');
      nameLab.className = 'sc-label';
      nameLab.textContent = ctx.text('archive.new_kb_name');
      nameLab.htmlFor = `${tag}-name`;
      nameInput = document.createElement('input');
      nameInput.type = 'text';
      nameInput.className = 'sc-input';
      nameInput.id = `${tag}-name`;
      nameInput.placeholder = ctx.text('archive.new_kb_hint');
      // 输入框本来就看到左边那个 label；aria-label 是给读屏和只有输入框的窄屏兜底的
      nameInput.setAttribute('aria-label', ctx.text('archive.new_kb_name'));
      // 预填：会话标题、多选取第一个、删项目用项目名，都没有就用当天日期；人还能改
      nameInput.value = suggestedName(ctx, ids, opts.projectName);
      nameBox.append(nameLab, nameInput);

      errorLine = document.createElement('p');
      errorLine.className = 'sc-note sc-error';
      errorLine.hidden = true;
      errorLine.setAttribute('role', 'alert');

      const made = footer([
        [ctx.text('button.cancel'), 'sc-btn', () => answer(false)],
        [ctx.text('button.delete'), 'sc-btn sc-danger', () => submit()],
      ]);
      cancelBtn = made.buttons[0];
      deleteBtn = made.buttons[1];

      show(title, extra, reviewRow, reviewNote, field, nameBox, errorLine, made.foot);
      // 先把下拉画出来（第一项就是「新建」，默认选中），清单回来以后再重画一次
      drawKb();
      cancelBtn.focus({ preventScroll: true });

      // 知识库清单问核心；问不到就锁成关（禁用），只能直接删
      loadBases().catch(() => {});
    }

    async function loadBases() {
      try {
        const got = await raceTimeout(ctx.core.request('kb.list', {}), listTimeoutMs(ctx));
        if (got === TIMEOUT) throw Object.assign(new Error('timeout'), { reason: 'timeout', data: { reason: 'timeout' } });
        kbState.bases = normalizeBases(got);
      } catch (err) {
        kbState.listFailed = true;
        if (done || live.closed) return;
        const reason = reasonOf(err) === 'timeout' ? ctx.text('archive.why.timeout') : why(err);
        warn(ctx, ctx.text('warn.list_failed', { why: reason }));
      } finally {
        if (done || live.closed) return;
        kbState.loading = false;
        kbState.loaded = true;
        // 仅在 kb.list 请求失败/超时时锁死开关；成功返回空列表（零现有可写库）时保持解锁，允许拨开开关新建知识库
        if (kbState.listFailed) {
          kbState.review = false;
          kbState.reviewLocked = true;
        }
        drawKb();
      }
    }

    /** 点「删除」：收下回顾到哪，立刻关框（回顾在后台跑）；开关关着就直接删 */
    function submit() {
      if (done || !select) return;
      if (errorLine) {
        errorLine.hidden = true;
        errorLine.textContent = '';
      }
      if (!kbState.review) {
        // 关着：不挑库、不等清单，直接调原方法（不导出、不调模型、不写库）
        choice = { review: false };
        answer(true);
        return;
      }
      if (kbState.loading) return;
      const picked = select.value || kbState.current;
      kbState.current = picked;
      if (picked === NEW) {
        // 留空不拦：用当天日期兜底（输入框里也写上，人看得到）
        let name = String(nameInput?.value ?? '').trim();
        if (!name) {
          name = localDate();
          if (nameInput) nameInput.value = name;
        }
        choice = { review: true, mode: 'new', name, taken: kbState.bases.map((b) => b.id) };
      } else if (picked === AUTO) {
        const fallbackName = String(nameInput?.value ?? '').trim() || suggestedName(ctx, ids, opts.projectName || '');
        choice = {
          review: true,
          mode: 'auto',
          name: fallbackName,
          bases: kbState.bases.map((b) => ({ id: b.id, name: b.name, description: b.description || '' })),
          taken: kbState.bases.map((b) => b.id),
        };
      } else if (picked) {
        const label = kbState.bases.find((b) => b.id === picked)?.name ?? picked;
        choice = { review: true, mode: 'existing', kb: picked, label };
      } else {
        showError(ctx.text('archive.why.no_kb'));
        return;
      }
      answer(true);
    }

    /** @param {string} text */
    function showError(text) {
      if (!errorLine) return;
      errorLine.textContent = text;
      errorLine.hidden = false;
    }

    live.dialogs.add(cancelAsk);
    modalStack.push(entry);
    layer.append(card);
    document.body.append(layer);
    // inert 是锦上添花：真出问题也不能影响这次确认，逐项兜着
    try {
      restoreInert = inertOthers(layer);
    } catch {
      restoreInert = () => {};
    }
    document.addEventListener('keydown', onKey, true);

    askPhase();
  });
}

