// @ts-check
// 设置页与软件包配置块挂载、持久化。

import {
  ARCHIVE_TIMEOUT_MAX_MS,
  ARCHIVE_TIMEOUT_MIN_MS,
  ARCHIVE_TIMEOUT_MS,
  AUTO,
  NEW,
  TRASH_DEFAULT_MAX_ITEMS,
  TRASH_MAX_ITEMS_LIMIT,
} from './constants.js';
import { warn, why } from './state.js';
import { listBases } from './rpc.js';
import { trashCardPin, trashMaxItems } from './trash-store.js';
import { syncSideCardIdle } from './trash-ui.js';

/**
 * 设置：本包的设置项自己画控件，挂两处：
 * - `settings.section`（多一页，页名叫「删除会话」）：真正在设置页左侧列表里显示、能点进去的那一页。
 *   带 `[web] dir` 的包会被「软件包」列表排除，也不会走 `settings.package` 那个挂载位，所以交互必须靠这一页。
 * - `settings.package`（`keys: ['ask','kb','model']`）：留着不依赖；真页面上它不显示，不重复渲染同一组控件。
 * 两处用同一个 `settingsBlock`，控件形状一致：总开关、默认知识库下拉（`kb.list` 排掉只读库）、模型档位下拉 + 自定义输入。
 * @param {any} ctx @param {any} live
 */
export function mountSettings(ctx, live) {
  /** @type {Set<() => void>} 每次重画设置块时顺手清理已脱离文档的旧订阅 */
  const sweep = new Set();

  const settingsBlock = (/** @type {any} */ kit) => {
    for (const check of [...sweep]) check();

    const ask = askSetting(ctx, kit, live);
    const askRow = kit.row({ name: ctx.text('setting.name'), desc: ctx.text('setting.desc'), control: ask.el });

    // 知识库的选项要问核心（kb.list），render 是同步的：先放一行占位，问到了再换成下拉
    const kb = settingKb(ctx, kit, live);
    const kbRow = kit.row({ name: ctx.text('setting.kb.name'), desc: ctx.text('setting.kb.desc'), control: kb.el });

    const model = modelPicker(ctx, kit, live);
    const modelRow = kit.row({ name: ctx.text('setting.model.name'), desc: ctx.text('setting.model.desc'), control: model.el });

    const archiveTimeoutCtrl = archiveTimeoutSetting(ctx, kit, live);
    const archiveTimeoutRow = kit.row({
      name: ctx.text('setting.archive_timeout_ms.name'),
      desc: ctx.text('setting.archive_timeout_ms.desc'),
      control: archiveTimeoutCtrl.el,
    });

    const trashMaxCtrl = trashMaxItemsSetting(ctx, kit, live);
    const trashMaxRow = kit.row({
      name: ctx.text('setting.trash_max_items.name'),
      desc: ctx.text('setting.trash_max_items.desc'),
      control: trashMaxCtrl.el,
    });

    const trashPinCtrl = trashCardPinSetting(ctx, kit, live);
    const trashPinRow = kit.row({
      name: ctx.text('setting.trash_card_pin.name'),
      desc: ctx.text('setting.trash_card_pin.desc'),
      control: trashPinCtrl.el,
    });

    const root = kit.group(
      ctx.text('page.title'),
      askRow,
      kbRow,
      modelRow,
      archiveTimeoutRow,
      trashMaxRow,
      trashPinRow,
    );

    if (typeof ctx.watchConfig === 'function') {
      let stopped = false;
      let registering = true;
      /** @type {(() => void)|null} */
      let rawStop = null;
      const stopWatch = () => {
        if (stopped) return;
        stopped = true;
        sweep.delete(checkDetached);
        live.watchers.delete(stopWatch);
        try {
          rawStop?.();
        } catch {
          // 退订出错不耽误别的
        }
      };
      const checkDetached = () => {
        if (live.closed || !root?.isConnected) stopWatch();
      };
      rawStop = ctx.watchConfig((/** @type {any} */ next) => {
        if (registering) return;
        if (live.closed || !root?.isConnected) {
          stopWatch();
          return;
        }
        const cfg = next && typeof next === 'object' ? { ...(ctx.config ?? {}), ...next } : (ctx.config ?? {});
        ask.sync(cfg.ask);
        kb.sync(cfg.kb);
        model.sync(cfg.model);
        archiveTimeoutCtrl.sync(cfg.archive_timeout_ms);
        trashMaxCtrl.sync(cfg.trash_max_items);
        trashPinCtrl.sync(cfg.trash_card_pin);
      });
      registering = false;
      if (!stopped && !live.closed) {
        sweep.add(checkDetached);
        live.watchers.add(stopWatch);
      } else {
        stopWatch();
      }
    }

    return root;
  };

  ctx.slots.mount('settings.section', {
    id: 'session-confirm',
    name: ctx.text('page.title'),
    render: settingsBlock,
  });
  ctx.slots.mount('settings.package', {
    id: 'session-confirm',
    key: ctx.id,
    keys: ['ask', 'kb', 'model', 'archive_timeout_ms', 'trash_max_items', 'trash_card_pin'],
    render: settingsBlock,
  });
}

/** 一行提示字。 @param {string} text */
export function note(text) {
  const el = document.createElement('span');
  el.className = 'sc-note';
  el.textContent = text;
  return el;
}

/**
 * 设置页的总开关：带单调保存序号，慢失败回包晚于更新一次操作时不覆盖新状态，并支持外部配置热同步。
 * @param {any} ctx @param {any} kit @param {any} live
 */
export function askSetting(ctx, kit, live) {
  let current = askOn(ctx);
  let seen = current;
  let saveSeq = 0;
  let savePending = 0;
  let saveTarget = current;

  /** @param {boolean} on */
  const paint = (on) => {
    el.classList?.toggle?.('is-on', on);
    el.setAttribute?.('aria-checked', String(on));
    if ('checked' in el && typeof (/** @type {any} */ (el)).checked === 'boolean') {
      /** @type {any} */ (el).checked = on;
    }
  };

  const el = kit.toggle(current, async (/** @type {boolean} */ next) => {
    const want = Boolean(next);
    const mySeq = ++saveSeq;
    savePending += 1;
    saveTarget = want;
    let ok = false;
    try {
      ok = await saveSetting(ctx, kit, { ask: want }, live, () => mySeq !== saveSeq);
    } finally {
      savePending -= 1;
    }
    if (live.closed || !el?.isConnected || mySeq !== saveSeq) {
      if (!live.closed && el?.isConnected) paint(current);
      return true;
    }
    if (ok || current === want) {
      current = want;
      seen = want;
      paint(current);
      return true;
    }
    paint(current);
    return false;
  });

  return {
    el,
    /** @param {any} raw */
    sync(raw) {
      const nextAsk = raw !== false;
      if (nextAsk === seen) return;
      seen = nextAsk;
      if (savePending === 0 || (savePending === 1 && nextAsk !== saveTarget)) {
        saveSeq += 1;
        current = nextAsk;
        paint(current);
      } else if (savePending === 1) {
        current = nextAsk;
      }
    },
  };
}

/**
 * 设置页的知识库下拉：选项来自 kb.list，排掉随包的（package）和挂载的（mount）只读库。
 * 清单加载失败时附带「重试」按钮；设置里存的库不在能写的清单里时保留原值作为下拉当前值，
 * 让用户点选「新建一个知识库…」或其它库即可落盘清除警告，底部说明按优先级只展示一条。
 * @param {any} ctx @param {any} kit @param {any} live
 */
export function settingKb(ctx, kit, live) {
  const box = document.createElement('div');
  box.className = 'sc-pick';
  const initial = String(ctx.config?.kb ?? '').trim();
  const state = {
    saved: initial,
    seen: initial,
    bases: /** @type {{id: string, name: string}[]} */ ([]),
    status: /** @type {'loading'|'ready'|'failed'} */ ('loading'),
    loadSeq: 0,
    saveSeq: 0,
    savePending: 0,
    saveTarget: '',
  };

  /** 下拉换了一项以后重画一次按钮上的字（设置页的下拉是按钮，不是原生 select） */
  const paintReady = () => {
    if (live.closed || state.status !== 'ready') return;
    const writable = new Set(state.bases.map((b) => b.id));
    const isMissing = state.saved !== '' && state.saved !== AUTO && state.saved !== NEW && !writable.has(state.saved);
    const shown = state.saved === '' || state.saved === AUTO || isMissing ? AUTO : state.saved;
    const select = kit.select(
      [
        { value: AUTO, name: ctx.text('archive.auto_kb') },
        { value: NEW, name: ctx.text('archive.new_kb') },
        ...state.bases.map((b) => ({ value: b.id, name: b.name })),
      ],
      isMissing ? state.saved : shown,
      async (/** @type {string} */ picked) => {
        const mySeq = ++state.saveSeq;
        state.savePending += 1;
        state.saveTarget = picked;
        let ok = false;
        try {
          ok = await saveSetting(ctx, kit, { kb: picked }, live, () => mySeq !== state.saveSeq);
        } finally {
          state.savePending -= 1;
        }
        if (live.closed || !box.isConnected || mySeq !== state.saveSeq) return ok;
        if (ok) {
          state.saved = picked;
          state.seen = picked;
        }
        paintReady();
        return ok;
      },
    );
    box.replaceChildren(select);
    if (isMissing) box.append(note(ctx.text('setting.kb.missing', { kb: state.saved })));
    else if (!state.bases.length) box.append(note(ctx.text('setting.kb.none')));
    else if (shown === AUTO) box.append(note(ctx.text('setting.kb.auto_note')));
    else if (shown === NEW) box.append(note(ctx.text('setting.kb.new_note')));
  };

  const paintFailed = () => {
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.className = 'sc-btn';
    retry.textContent = ctx.text('archive.retry');
    retry.addEventListener('click', () => {
      if (live.closed) return;
      fillSettingKb(ctx, box, state, live, paintReady, paintFailed).catch((err) => {
        warn(ctx, ctx.text('warn.settings_failed', { why: why(err) }));
      });
    });
    box.replaceChildren(note(ctx.text('setting.kb.load_failed')), retry);
  };

  fillSettingKb(ctx, box, state, live, paintReady, paintFailed).catch((err) => {
    warn(ctx, ctx.text('warn.settings_failed', { why: why(err) }));
  });

  return {
    el: box,
    /** @param {any} raw */
    sync(raw) {
      const nextKb = String(raw ?? '').trim();
      if (nextKb === state.seen) return;
      state.seen = nextKb;
      if (state.savePending === 0 || (state.savePending === 1 && nextKb !== state.saveTarget)) {
        state.saveSeq += 1;
        state.saved = nextKb;
        if (state.status === 'ready') paintReady();
      } else if (state.savePending === 1) {
        state.saved = nextKb;
      }
    },
  };
}

/**
 * 拉取设置页知识库清单并渲染；返回后若扩展已关闭、容器已脱离文档或已有更新一次请求则丢弃。
 * @param {any} ctx @param {HTMLElement} box @param {any} state @param {any} live
 * @param {() => void} paintReady @param {() => void} paintFailed
 */
export async function fillSettingKb(ctx, box, state, live, paintReady, paintFailed) {
  const myLoad = ++state.loadSeq;
  state.status = 'loading';
  box.replaceChildren(note(ctx.text('setting.kb.loading')));
  let bases = [];
  try {
    bases = await listBases(ctx);
  } catch (err) {
    if (live.closed || !box.isConnected || myLoad !== state.loadSeq) return;
    state.status = 'failed';
    warn(ctx, ctx.text('warn.list_failed', { why: why(err) }));
    paintFailed();
    return;
  }
  if (live.closed || !box.isConnected || myLoad !== state.loadSeq) return;
  try {
    state.bases = bases;
    state.status = 'ready';
    paintReady();
  } catch (err) {
    state.status = 'failed';
    warn(ctx, ctx.text('warn.list_failed', { why: why(err) }));
    paintFailed();
  }
}

/**
 * 模型档位：下拉（留空 = 对话模型、三档、自定义…）加一个自定义输入框。
 * 宿主 kit.text 在构造时用闭包永久捕获初始值，因此每次重绘都按当前最新有效自定义基线重建 kit.text；
 * 拦截保留字 '__custom__'，且在预设档位下点「自定义…」未输入有效内容即失焦时自动还原回原预设。
 * @param {any} ctx @param {any} kit @param {any} live
 */
export function modelPicker(ctx, kit, live) {
  const box = document.createElement('div');
  box.className = 'sc-pick';
  const custom = '__custom__';
  const isTier = (/** @type {string} */ value) => value === '@lite' || value === '@normal' || value === '@flagship';
  const isPreset = (/** @type {string} */ value) => value === '' || isTier(value);
  const cleanModel = (/** @type {any} */ raw) => {
    const val = String(raw ?? '').trim();
    return val === custom ? '' : val;
  };
  let current = cleanModel(ctx.config?.model);
  let seen = current;
  let shown = current;
  let saveSeq = 0;
  let savePending = 0;
  let saveTarget = current;
  let painting = false;
  /** @type {HTMLInputElement|null} */
  let activeInput = null;

  /** @param {string} text */
  async function commitCustom(text) {
    const model = String(text ?? '').trim();
    if (model === custom || (model === '' && isPreset(current))) {
      shown = current;
      paint();
      return false;
    }
    if (model === current && savePending === 0) {
      shown = current;
      paint();
      return true;
    }
    const mySeq = ++saveSeq;
    savePending += 1;
    saveTarget = model;
    let ok = false;
    try {
      ok = await saveSetting(ctx, kit, { model }, live, () => mySeq !== saveSeq);
    } finally {
      savePending -= 1;
    }
    if (live.closed || !box.isConnected || mySeq !== saveSeq) return ok;
    if (ok) {
      current = model;
      seen = model;
      shown = model;
    } else {
      shown = current;
    }
    paint();
    return ok;
  }

  /** @param {string} base */
  function makeInput(base) {
    let handled = false;
    const input = kit.text(base, ctx.text('setting.model.custom_hint'), (/** @type {string} */ text) => {
      handled = true;
      return commitCustom(text);
    });
    input.addEventListener('blur', () => {
      if (painting || input !== activeInput || handled) return;
      if (shown === custom && isPreset(current)) {
        shown = current;
        paint();
      }
    });
    return input;
  }

  /** 下拉选了一项：自定义只露出输入框，档位和留空写进设置；无论哪种都重画下拉的按钮字 */
  async function pick(/** @type {string} */ picked) {
    if (picked === custom) {
      shown = isPreset(current) ? custom : current;
      paint();
      try {
        activeInput?.focus({ preventScroll: true });
      } catch {
        // 聚焦不了也不耽误选自定义
      }
      return false;
    }
    if (picked === current && savePending === 0) {
      shown = current;
      paint();
      return true;
    }
    const mySeq = ++saveSeq;
    savePending += 1;
    saveTarget = picked;
    let ok = false;
    try {
      ok = await saveSetting(ctx, kit, { model: picked }, live, () => mySeq !== saveSeq);
    } finally {
      savePending -= 1;
    }
    if (live.closed || !box.isConnected || mySeq !== saveSeq) return ok;
    if (ok) {
      current = picked;
      seen = picked;
      shown = picked;
    } else {
      shown = current;
    }
    paint();
    return ok;
  }

  const paint = () => {
    const isCustom = shown !== '' && !isTier(shown);
    const hadFocus = Boolean(activeInput && document.activeElement === activeInput);
    const select = kit.select(
      [
        { value: '', name: ctx.text('setting.model.chat') },
        { value: '@lite', name: ctx.text('setting.model.lite') },
        { value: '@normal', name: ctx.text('setting.model.normal') },
        { value: '@flagship', name: ctx.text('setting.model.flagship') },
        { value: custom, name: ctx.text('setting.model.custom') },
      ],
      isTier(shown) ? shown : isCustom ? custom : '',
      (/** @type {string} */ picked) => pick(picked),
    );
    const base = isCustom && !isPreset(current) ? current : '';
    const nextInput = makeInput(base);
    nextInput.hidden = !isCustom;
    painting = true;
    try {
      activeInput = nextInput;
      box.replaceChildren(select, nextInput);
      if (hadFocus && isCustom) {
        try {
          nextInput.focus({ preventScroll: true });
        } catch {
          // 聚焦不了也不耽误重绘
        }
      }
    } finally {
      painting = false;
    }
  };

  paint();
  return {
    el: box,
    /** @param {any} raw */
    sync(raw) {
      const nextModel = cleanModel(raw);
      if (nextModel === seen) return;
      seen = nextModel;
      if (savePending === 0 || (savePending === 1 && nextModel !== saveTarget)) {
        saveSeq += 1;
        current = nextModel;
        shown = nextModel;
        paint();
      } else if (savePending === 1) {
        current = nextModel;
      }
    },
  };
}

/**
 * 存一项设置（只发改了这一项，别的项由 packages.set 按项合）。
 * 若已被更新一次的并发操作取代（`isStale()` 为真），失败时不再弹过期错误提示。
 * @param {any} ctx @param {any} kit @param {Record<string, any>} patch @param {any} live
 * @param {() => boolean} [isStale]
 * @returns {Promise<boolean>}
 */
export async function saveSetting(ctx, kit, patch, live, isStale = () => false) {
  if (live.closed) return false;
  try {
    await ctx.packages.set(ctx.id, { config: patch });
    return true;
  } catch (err) {
    if (live.closed || isStale()) return false;
    warn(ctx, ctx.text('warn.save_failed', { why: why(err) }));
    try {
      kit.toast?.(ctx.text('setting.save_failed'));
    } catch {
      // 提示发不出去也不影响开关本身
    }
    return false;
  }
}

/** 开关开着没有：读配置出错的照开着算（宁可多问一次，也不悄悄直删）。 @param {any} ctx */
export function askOn(ctx) {
  try {
    return ctx.config?.ask !== false;
  } catch {
    return true;
  }
}


/** 设置页：回顾超时时间（毫秒），钳位到 [10000, 600000]。 @param {any} ctx @param {any} kit @param {any} live */
export function archiveTimeoutSetting(ctx, kit, live) {
  const clampVal = (/** @type {any} */ v) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return ARCHIVE_TIMEOUT_MS;
    return Math.max(ARCHIVE_TIMEOUT_MIN_MS, Math.min(ARCHIVE_TIMEOUT_MAX_MS, Math.trunc(n)));
  };
  let current = clampVal(ctx?.config?.archive_timeout_ms ?? ctx?.config?.archiveTimeoutMs);
  let saveSeq = 0;
  const input = document.createElement('input');
  input.type = 'number';
  input.min = String(ARCHIVE_TIMEOUT_MIN_MS);
  input.max = String(ARCHIVE_TIMEOUT_MAX_MS);
  input.step = '5000';
  input.className = 'sc-input';
  input.setAttribute('aria-label', ctx.text('setting.archive_timeout_ms.name'));
  input.value = String(current);
  input.addEventListener('change', async () => {
    const next = clampVal(input.value);
    input.value = String(next);
    const prev = current;
    current = next;
    const mySeq = ++saveSeq;
    const ok = await saveSetting(ctx, kit, { archive_timeout_ms: next }, live, () => saveSeq !== mySeq);
    if (!ok && saveSeq === mySeq && !live.closed) {
      current = prev;
      input.value = String(prev);
    }
  });
  return {
    el: input,
    sync(/** @type {any} */ val) {
      const next = clampVal(val);
      if (next === current) return;
      current = next;
      input.value = String(next);
    },
  };
}

/** 设置页：右侧栏常驻回收站卡片开关。 @param {any} ctx @param {any} kit @param {any} live */
export function trashCardPinSetting(ctx, kit, live) {
  let current = trashCardPin(ctx);
  let saveSeq = 0;
  const el = kit.toggle(current, async (/** @type {boolean} */ next) => {
    const prev = current;
    current = Boolean(next);
    const mySeq = ++saveSeq;
    const ok = await saveSetting(ctx, kit, { trash_card_pin: current }, live, () => saveSeq !== mySeq);
    if (!ok && saveSeq === mySeq && !live.closed) {
      current = prev;
      el.checked = prev;
    } else {
      syncSideCardIdle(ctx, live);
    }
  });
  el.setAttribute('aria-label', ctx.text('setting.trash_card_pin.name'));
  return {
    el,
    sync(/** @type {any} */ v) {
      current = v === true;
      el.checked = current;
      syncSideCardIdle(ctx, live);
    },
  };
}



/** 设置页：浏览器回收站最大保留条数。 @param {any} ctx @param {any} kit @param {any} live */
export function trashMaxItemsSetting(ctx, kit, live) {
  let current = trashMaxItems(ctx);
  let saveSeq = 0;
  const input = document.createElement('input');
  input.type = 'number';
  input.min = '1';
  input.max = String(TRASH_MAX_ITEMS_LIMIT);
  input.className = 'sc-input';
  input.setAttribute('aria-label', ctx.text('setting.trash_max_items.name'));
  input.value = String(current);
  const clampVal = (/** @type {any} */ v) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return TRASH_DEFAULT_MAX_ITEMS;
    return Math.max(1, Math.min(TRASH_MAX_ITEMS_LIMIT, Math.trunc(n)));
  };
  input.addEventListener('change', async () => {
    const next = clampVal(input.value);
    input.value = String(next);
    const prev = current;
    current = next;
    const mySeq = ++saveSeq;
    const ok = await saveSetting(ctx, kit, { trash_max_items: next }, live, () => saveSeq !== mySeq);
    if (!ok && saveSeq === mySeq && !live.closed) {
      current = prev;
      input.value = String(prev);
    }
  });
  return {
    el: input,
    sync(/** @type {any} */ val) {
      const next = clampVal(val);
      if (next === current) return;
      current = next;
      input.value = String(next);
    },
  };
}
