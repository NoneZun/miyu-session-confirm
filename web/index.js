// @ts-check
// 这个文件干什么：给网页界面里删会话的四处入口套一层「确认 + 后台回顾」。
// 左栏 Sidebar.removeAll、「全部会话」那一页 SessionsPage.remove、删项目 App.deleteProject、聊天框 /delete（App.deleteCurrent）被包住：
// 开关开着，会话先弹一个自己画的框：框里第一行是「删除前先回顾」开关，默认关着，
// 打开后下面选回顾写进哪个知识库（项目本身已有内置确认，有可写库时不再弹）。关掉开关就隐藏「回顾到」，点删除直接删，
// 不导出、不调模型、不写库，也不建后台任务；关掉时选好的库留着，再打开还是那个库。
// 知识库清单读不出来时开关禁用、默认关，旁边写一句为什么；零现有可写库时仍可拨开开关新建知识库，删项目也会退化成同一个确认框。
// 点「删除」以后大框立刻关掉，回顾放到后台任务里顺序跑：模型把会话总结成文章写进知识库，
// 写成功了才调用原来的方法把会话删掉；回顾失败、取消、超时、任何一步报错都不删（fail-closed）。
// 后台任务的进度是一条贴在左下角（照着左栏的宽度）的小条：运行中、可展开、可取消，失败变红并可重试，
// 成功后变成「已回顾 N 篇到 <库名>」+「查看」只读预览。
// 开关关着、或者类/方法/import 找不到，就原样调用，删除行为和没装这个包一样。
// 页面刷新、关闭时后台任务丢了不算错：会话没删、文章可能写了也可能没写，代码里绝不因此调原方法。
// 停用、卸载时把原型方法、按键监听、还挂着的框、小条和预览都收回。
// 设置（开关、默认库、模型档位）挂在「设置 → 软件包 → 本包」那一页，也有独立的一页，用自己画的下拉顶掉清单自动画的行。

/** 四个删除入口（网页里的类、方法）；只动态 import 这些文件，不改网页自己的模块和 DOM。
 * 浏览器 HTTP(S) 环境下由 `urlOf` 基于 `document.baseURI` 解析（同宿主 `index.html` / `app.js`，与包挂载层级深度无关，兼容子路径反代）；
 * 离线 Node 单测环境自动回退基于 `import.meta.url` 退三层。 */
const ENTRIES = [
  { path: 'src/ui/sidebar.js', name: 'Sidebar', method: 'removeAll' },
  { path: 'src/ui/sessions-page.js', name: 'SessionsPage', method: 'remove' },
  // 删项目会自己算要删哪些会话、直接调 sidebar.on.removeMany，绕过上面两处；项目本身已经有内置确认，这里只回顾、不再弹确认框
  { path: 'src/ui/app.js', name: 'App', method: 'deleteProject', project: true },
  // 聊天输入框 `/delete` 命令会调 App.deleteCurrent，直接发 session.delete、不经过 Sidebar 或 SessionsPage
  { path: 'src/ui/app.js', name: 'App', method: 'deleteCurrent', current: true },
];

/** 宿主皮肤样张的虚拟会话编号（只存在前端预览里，核心没有这个会话） */
const GALLERY = 'gallery:skin';

/** 原型方法上打的记号：同一个页面里万一加载两次，不叠第二层 */
const MARK = Symbol.for('miyu.session-confirm.wrapped');

/** 回顾等模型最多等多久（毫秒）。核心的 model.call 不设超时，包自己控；测试可以用 ctx.config.archive_timeout_ms 调小 */
const ARCHIVE_TIMEOUT_MS = 120000;

/** 读知识库清单最多等多久（毫秒）；读不出来就只让当场新建 */
const LIST_TIMEOUT_MS = 8000;

/** 其余核心 RPC 的默认超时（毫秒）；测试可以用 ctx.config.rpcTimeoutMs 统一调小 */
const KB_CREATE_TIMEOUT_MS = 15000;
const BLOB_PUT_TIMEOUT_MS = 30000;
const KB_ADD_TIMEOUT_MS = 20000;

/** setTimeout 安全上限（32 位有符号整数最大值，超出会溢出成立即触发） */
const MAX_TIMEOUT_MS = 0x7fffffff;

/** 瞬时错误（cooling、429/502/503/504）自动短退避重试的默认等待毫秒数；测试可用 ctx.config.retryDelayMs 覆写 */
const RETRY_DELAY_MS = 1200;

/** 一次回顾写出来的文档放在库里这一层下面 */
const FOLDER = 'summaries';

/** 下拉里「新建一个知识库…」的值；设置里的默认库也可以存它 */
const NEW = '__new__';

/** 下拉里「AI 自动归类（不匹配才新建）」的值；也是默认选项 */
const AUTO = '__auto__';

/** 新建知识库时预填的名字最多几个字（按字符数，不切坏多字节字符） */
const PREFILL_MAX = 40;

/** 新建知识库撞名时最多远程尝试几次（本地已知占用的直接跳过不计入预算，耗尽后时间戳后缀兜底再试 1 次） */
const KB_TRIES = 5;

/** 成功以后小条停多久自动收起（毫秒）；取消的早一点收 */
const SUCCESS_HIDE_MS = 60000;
const CANCELED_HIDE_MS = 8000;

/** 「这个会话正在回顾」这类提示停多久（毫秒） */
const HINT_HIDE_MS = 4000;

/** 入口动态 import 失败后诊断 fetch 的默认超时（毫秒） */
const DIAG_FETCH_TIMEOUT_MS = 4000;

/** 回顾超时设置范围（毫秒） */
const ARCHIVE_TIMEOUT_MIN_MS = 10000;
const ARCHIVE_TIMEOUT_MAX_MS = 600000;

/** 会话回收站（纯浏览器 IndexedDB）：库名、表名与保留条数上限 */
const TRASH_DB_NAME = 'miyu-session-confirm-trash';
const TRASH_DB_VERSION = 1;
const TRASH_STORE_NAME = 'sessions';
const TRASH_DEFAULT_MAX_ITEMS = 20;
const TRASH_MAX_ITEMS_LIMIT = 200;
const TRASH_CHUNK_BYTES = 64 * 1024;
const TRASH_EXPORT_TIMEOUT_MS = 10000;
const TRASH_CLEAR_CONFIRM_MS = 4000;

/** raceTimeout 超时与中止记号：和正常回应区分开 */
const TIMEOUT = Symbol('session-confirm.timeout');
const CANCELED = Symbol('session-confirm.canceled');

/** 明确不可靠原样点「重试」恢复的永久错误：失败小条只留「关闭」 */
const NON_RETRYABLE_KEYS = new Set(['export_empty', 'kb_read_only', 'kb_packaged']);

/** 可自动短退避重试 1 次的瞬时 HTTP 状态码 */
const TRANSIENT_STATUSES = new Set([429, 502, 503, 504]);

/** 复用模块级 UTF-8 编解码器单例，避免高频分配 */
const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder();

/** 弹框、小条、预览各一个 id，同一页开两次也不撞 */
let seq = 0;
/** 打开中的弹窗栈（栈顶最后）：Esc / Tab 只给栈顶处理；每项 {kind: 'ask'|'view'} */
/** @type {Array<{kind: string}>} */
const modalStack = [];
/** inert 引用计数：多个弹窗叠加时，第一个设 true（不支持 inert 的旧环境回退为 aria-hidden="true"）、最后一个才还原成最初的值 */
/** @type {WeakMap<Element, {count: number, mode: 'inert'|'aria-hidden', was: boolean|string|null}>} */
const inertRefs = new WeakMap();

/** 出错原因写成一句给人看的字。 @param {any} err */
const why = (err) => (err instanceof Error ? err.message : String(err));

/**
 * 解析宿主模块地址：浏览器 HTTP(S) 环境优先基于 `document.baseURI`（与宿主 `index.html`、`app.js` 保持一致，
 * 消除对 `/t/<票据>/<包id>/` 3 层路径深度的硬编码耦合，兼容根路径与子路径反代）；
 * 无 HTTP `baseURI` 的离线 Node 单测环境自动回退 `new URL(rel, import.meta.url).href`。
 * @param {string} path
 */
function urlOf(path) {
  const raw = String(path ?? '');
  const clean = raw.replace(/^(?:\.\.\/)+/, '').replace(/^\/+/, '');
  const rel = raw.startsWith('../') ? raw : `../../../${clean}`;
  if (typeof document !== 'undefined' && typeof document.baseURI === 'string' && /^https?:/i.test(document.baseURI)) {
    try {
      return new URL(clean, document.baseURI).href;
    } catch {
      // baseURI 异常时回退按模块相对路径解析
    }
  }
  try {
    return new URL(rel, import.meta.url).href;
  } catch {
    return raw;
  }
}

/**
 * 控制台诊断告警。用户看得到的字全部在清单 text 里（`warn.prefix` 是统一前缀）。
 * @param {any} ctx @param {string} reason
 */
function warn(ctx, reason) {
  console.warn(ctx.text('warn.prefix', { reason }));
}

/**
 * 在输入框上方气泡提示用户一句：优先读取官方懒注入服务 `ctx.composer?.say`，不可用时再回退宿主实例 `target?.composer?.say`。
 * @param {any} ctx @param {string} text @param {any} [target]
 * @returns {boolean}
 */
function sayComposer(ctx, text, target = null) {
  /** @type {((msg: string) => void)|null} */
  let say = null;
  try {
    const composer = ctx?.composer;
    if (typeof composer?.say === 'function') say = (msg) => composer.say(msg);
  } catch {
    // 自定义或旧单测 Proxy 未放行 composer 时安全回退实例引用
  }
  if (!say && typeof target?.composer?.say === 'function') {
    say = (msg) => target.composer.say(msg);
  }
  if (!say) return false;
  try {
    say(text);
    return true;
  } catch {
    return false;
  }
}

/**
 * 包的入口。
 * @param {any} ctx
 */
export function apply(ctx) {
  /** 这一次加载留下的东西：正在显示的框和预览（关掉函数）、包过的原型方法（撤回函数）、小条和后台任务 */
  const live = {
    dialogs: /** @type {Set<() => void>} */ (new Set()),
    watchers: /** @type {Set<() => void>} */ (new Set()),
    undo: /** @type {(() => void)[]} */ ([]),
    closed: false,
    strip: /** @type {any} */ (null),
    sideCard: /** @type {any} */ (null),
    trashMode: /** @type {'native'|'browser'|null} */ (null),
    trashProbe: /** @type {Promise<'native'|'browser'>|null} */ (null),
    task: /** @type {any} */ (null),
    queue: /** @type {any[]} */ ([]),
    pendingIds: /** @type {Set<string>} */ (new Set()),
    running: false,
    paused: false,
    batch: {
      articles: /** @type {any[]} */ ([]),
      rounds: /** @type {any[]} */ ([]),
      labels: /** @type {string[]} */ ([]),
    },
  };
  // 停用、卸载：还挂着的框当作「取消」，后台任务停下（不删），小条和预览拿掉，配置监听、原型方法和按键监听都收回
  ctx.effect(() => () => {
    live.closed = true;
    for (const stop of [...live.watchers]) {
      try {
        stop();
      } catch {
        // 单个退订出错不耽误别的
      }
    }
    live.watchers.clear();
    for (const cancel of [...live.dialogs]) {
      try {
        cancel();
      } catch {
        // 单个框收不回去不耽误别的
      }
    }
    live.dialogs.clear();
    live.pendingIds.clear();
    cancelTasks(ctx, live);
    removeStrip(live);
    for (const undo of live.undo.splice(0)) {
      try {
        undo();
      } catch (err) {
        warn(ctx, ctx.text('warn.undo_failed', { why: why(err) }));
      }
    }
  });
  try {
    mountSettings(ctx, live);
  } catch (err) {
    warn(ctx, ctx.text('warn.settings_failed', { why: why(err) }));
  }
  try {
    mountTrashAction(ctx, live);
  } catch (err) {
    warn(ctx, ctx.text('warn.trash_mount_failed', { why: why(err) }));
  }
  try {
    mountSideCard(ctx, live);
  } catch (err) {
    warn(ctx, ctx.text('warn.trash_mount_failed', { why: why(err) }));
  }
  probeNativeTrash(ctx, live).catch(() => {});
  wrapEntries(ctx, live).catch((err) => warn(ctx, ctx.text('warn.entries_failed', { why: why(err) })));
}

/**
 * 设置：本包的设置项自己画控件，挂两处：
 * - `settings.section`（多一页，页名叫「删除会话」）：真正在设置页左侧列表里显示、能点进去的那一页。
 *   带 `[web] dir` 的包会被「软件包」列表排除，也不会走 `settings.package` 那个挂载位，所以交互必须靠这一页。
 * - `settings.package`（`keys: ['ask','kb','model']`）：留着不依赖；真页面上它不显示，不重复渲染同一组控件。
 * 两处用同一个 `settingsBlock`，控件形状一致：总开关、默认知识库下拉（`kb.list` 排掉只读库）、模型档位下拉 + 自定义输入。
 * @param {any} ctx @param {any} live
 */
function mountSettings(ctx, live) {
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
function note(text) {
  const el = document.createElement('span');
  el.className = 'sc-note';
  el.textContent = text;
  return el;
}

/**
 * 设置页的总开关：带单调保存序号，慢失败回包晚于更新一次操作时不覆盖新状态，并支持外部配置热同步。
 * @param {any} ctx @param {any} kit @param {any} live
 */
function askSetting(ctx, kit, live) {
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
function settingKb(ctx, kit, live) {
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
async function fillSettingKb(ctx, box, state, live, paintReady, paintFailed) {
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
function modelPicker(ctx, kit, live) {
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
async function saveSetting(ctx, kit, patch, live, isStale = () => false) {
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

/**
 * import 失败以后再说清楚一点：文件取不取得到、是 404 还是别的。多问一次只在失败时，带 AbortController 超时与卸载中断防止诊断挂死。
 * @param {any} ctx @param {string} url @param {any} err @param {AbortController|null} [extController]
 */
async function importReason(ctx, url, err, extController = null) {
  let detail = '';
  const controller = extController ?? (typeof AbortController === 'function' ? new AbortController() : null);
  const signal = controller?.signal ?? null;
  const ms = clampTimeout(ctx.config?.diagFetchTimeoutMs ?? ctx.config?.diag_fetch_timeout_ms, DIAG_FETCH_TIMEOUT_MS);
  try {
    if (typeof fetch !== 'function') throw new Error(ctx.text('warn.no_fetch'));
    const got = await raceTimeout(
      fetch(url, { cache: 'no-store', ...(signal ? { signal } : {}) }),
      ms,
      signal,
    );
    if (got === TIMEOUT || got === CANCELED) {
      try {
        controller?.abort();
      } catch {
        // abort 失败不影响报超时
      }
      throw new Error(ctx.text('archive.why.timeout'));
    }
    detail = got.ok
      ? ctx.text('warn.fetch_ok', { status: got.status })
      : ctx.text(got.status === 404 ? 'warn.fetch_404' : 'warn.fetch_status', { status: got.status });
  } catch (again) {
    detail = ctx.text('warn.fetch_again', { why: why(again) });
  }
  return ctx.text('warn.import_failed', { url, why: why(err), detail });
}

/** 开关开着没有：读配置出错的照开着算（宁可多问一次，也不悄悄直删）。 @param {any} ctx */
function askOn(ctx) {
  try {
    return ctx.config?.ask !== false;
  } catch {
    return true;
  }
}

/**
 * 包装单个删除入口：失败只记诊断并交回 `{ok: false, shortWhy}`，不阻塞兄弟入口；扩展卸载时立即中断在途诊断 fetch。
 * @param {any} ctx @param {any} live @param {{path: string, name: string, method: string, project?: boolean, current?: boolean}} entry
 * @returns {Promise<{ok: boolean, shortWhy?: string}>}
 */
async function wrapOneEntry(ctx, live, entry) {
  const url = urlOf(entry.path);
  /** @type {any} */
  let mod;
  try {
    mod = await import(url);
  } catch (err) {
    if (live.closed) return { ok: false };
    const diagController = typeof AbortController === 'function' ? new AbortController() : null;
    const stopDiag = () => {
      try {
        diagController?.abort();
      } catch {
        // 忽略卸载时的 abort 异常
      }
    };
    if (diagController) live.watchers.add(stopDiag);
    let reason = '';
    try {
      reason = await importReason(ctx, url, err, diagController);
    } finally {
      live.watchers.delete(stopDiag);
    }
    if (live.closed) return { ok: false };
    warn(ctx, reason);
    return { ok: false, shortWhy: `${entry.name}.${entry.method}: ${why(err)}` };
  }
  // import 还没回来这个包就停了：别再包上去
  if (live.closed) return { ok: false };
  try {
    const proto = mod?.[entry.name]?.prototype;
    const original = proto?.[entry.method];
    if (typeof original !== 'function') {
      if (live.closed) return { ok: false };
      const msg = ctx.text('warn.missing_method', { name: entry.name, method: entry.method, url });
      warn(ctx, msg);
      return { ok: false, shortWhy: `${entry.name}.${entry.method}` };
    }
    if (original[MARK]) return { ok: true };
    const wrapped = async function (/** @type {any[]} */ ...args) {
      // 已经收回了、开关关着：原样调用，一点都不介入
      if (live.closed) return original.apply(this, args);
      if (!askOn(ctx)) {
        if (entry.project) {
          const pIds = projectIds(ctx, this, args[0]);
          if (Array.isArray(pIds) && pIds.length) await backupBeforeDelete(ctx, live, pIds);
        } else if (entry.current) {
          const curId = typeof this?.current === 'string' ? this.current : '';
          if (curId && curId !== GALLERY && !this?.store?.sessions?.get?.(curId)?.gone) {
            await backupBeforeDelete(ctx, live, [curId]);
          }
        } else {
          const raw = Array.isArray(args[0]) ? args[0] : null;
          const wanted = raw ? [...new Set(raw.filter(Boolean))] : [];
          if (wanted.length) await backupBeforeDelete(ctx, live, wanted);
        }
        if (!entry.project && !entry.current && typeof this?.on?.removeMany === 'function') {
          const raw = Array.isArray(args[0]) ? args[0] : null;
          const wanted = raw ? [...new Set(raw.filter(Boolean))] : [];
          const origRemoveMany = this.on.removeMany;
          /** @type {string[]} */
          let missing = [];
          this.on.removeMany = async (/** @type {any[]} */ reqIds) => {
            const done = await origRemoveMany.call(this.on, reqIds);
            if (Array.isArray(done)) {
              const doneSet = new Set(done);
              missing = (Array.isArray(reqIds) ? reqIds : wanted).filter((id) => !doneSet.has(id));
            }
            return done;
          };
          try {
            return await original.apply(this, args);
          } finally {
            this.on.removeMany = origRemoveMany;
            if (missing.length) {
              const detail = missing.join(', ');
              const msg = ctx.text('archive.why.delete_incomplete');
              warn(ctx, ctx.text('warn.delete_failed', { why: `${msg}（${detail}）` }));
              try {
                hintStrip(ctx, live, msg);
              } catch (err) {
                warn(ctx, ctx.text('warn.strip_failed', { why: why(err) }));
              }
            }
          }
        }
        return original.apply(this, args);
      }
      if (entry.project) {
        const ids = projectIds(ctx, this, args[0]);
        // 读不到索引（null）不等于没有会话：按失败处理，不删；界面也说一句，别让用户以为点了没反应
        if (ids === null) {
          const msg = ctx.text('warn.project_unknown');
          warn(ctx, msg);
          sayComposer(ctx, msg, this);
          return undefined;
        }
        // 项目里真的没有要删的会话：没有可回顾的，照原样删项目
        if (!ids.length) return original.apply(this, args);
        // 项目里有一个会话正在别的任务里回顾：不起第二个任务（否则会删两遍），提示一句
        if (ids.some((/** @type {string} */ id) => activeIds(live).has(id))) {
          try {
            hintStrip(ctx, live, ctx.text('archive.strip.busy_hint'));
          } catch (err) {
            warn(ctx, ctx.text('warn.strip_failed', { why: why(err) }));
          }
          return undefined;
        }
        return startProject(ctx, live, ids, this, args, original);
      }
      if (entry.current) {
        const id = typeof this?.current === 'string' ? this.current : '';
        // 还没开的新会话、皮肤样张或已经消失的会话：直接透传原方法，保留宿主 nothing_to_delete 提示或静默返回
        if (!id || id === GALLERY || this?.store?.sessions?.get?.(id)?.gone) {
          return original.apply(this, args);
        }
        // 正在排队/等待确认/后台回顾中：提示不要重复删
        if (activeIds(live).has(id)) {
          try {
            hintStrip(ctx, live, ctx.text('archive.strip.busy_hint'));
          } catch (err) {
            warn(ctx, ctx.text('warn.strip_failed', { why: why(err) }));
          }
          return undefined;
        }
        const runCurrent = async () => {
          if (this?.current === id || typeof this?.store?.conn?.request !== 'function') {
            return original.apply(this, args);
          }
          // 回顾期间用户切到别的会话了：定点删当初那个 id，避免原 deleteCurrent 误删新切到的会话
          if (this.store?.sessions?.get?.(id)?.gone) return undefined;
          const kids = typeof this.descendants === 'function' ? this.descendants(id) : [];
          for (const kid of [id, ...kids]) this.store.leaving?.(kid);
          try {
            await this.store.conn.request('session.delete', { session: id });
          } catch (err) {
            for (const kid of [id, ...kids]) this.store.leaving?.(kid, false);
            throw err;
          }
          for (const kid of kids) this.store.drop?.(kid);
          this.store.drop?.(id);
          if (this.current === id || kids.includes(this.current ?? '')) this.newSession?.();
          for (const gone of [id, ...kids]) this.desks?.drop?.(gone);
          return undefined;
        };
        return askAndStart(ctx, live, [id], runCurrent);
      }
      const raw = Array.isArray(args[0]) ? args[0] : null;
      if (!raw || !raw.length) return original.apply(this, args);
      const wanted = [...new Set(raw.filter(Boolean))];
      if (!wanted.length) return original.apply(this, args);
      // 已经在回顾的会话跳过：同一个会话不能起两个任务，也不能被删两次
      const busy = activeIds(live);
      const ids = wanted.filter((/** @type {string} */ id) => !busy.has(id));
      if (ids.length !== wanted.length) {
        try {
          hintStrip(ctx, live, ctx.text('archive.strip.busy_hint'));
        } catch (err) {
          warn(ctx, ctx.text('warn.strip_failed', { why: why(err) }));
        }
      }
      if (!ids.length) return undefined;
      return askAndStart(ctx, live, ids, async (finalIds = ids) => {
        const callArgs =
          finalIds.length === raw.length && finalIds.every((/** @type {string} */ id, /** @type {number} */ i) => id === raw[i])
            ? args
            : [finalIds, ...args.slice(1)];
        if (typeof this?.on?.removeMany !== 'function') {
          return original.apply(this, callArgs);
        }
        const origRemoveMany = this.on.removeMany;
        /** @type {string[]} */
        let missing = [];
        this.on.removeMany = async (/** @type {any[]} */ reqIds) => {
          const done = await origRemoveMany.call(this.on, reqIds);
          if (Array.isArray(done)) {
            const doneSet = new Set(done);
            missing = (Array.isArray(reqIds) ? reqIds : finalIds).filter((id) => !doneSet.has(id));
          }
          return done;
        };
        let ret;
        try {
          ret = await original.apply(this, callArgs);
        } finally {
          this.on.removeMany = origRemoveMany;
        }
        if (missing.length) {
          throw Object.assign(new Error(missing.join(', ')), { data: { reason: 'delete_incomplete' } });
        }
        return ret;
      });
    };
    wrapped[MARK] = true;
    proto[entry.method] = wrapped;
    live.undo.push(() => {
      // 只有最上面那层还是自己的才还原（别把后面别人包的盖掉）
      if (proto[entry.method] === wrapped) proto[entry.method] = original;
    });
    return { ok: true };
  } catch (err) {
    if (live.closed) return { ok: false };
    warn(ctx, ctx.text('warn.wrap_failed', { url, why: why(err) }));
    return { ok: false, shortWhy: `${entry.name}.${entry.method}: ${why(err)}` };
  }
}

/**
 * 并发导入并包装四个删除入口：单处慢或挂不影响其余入口；若全部入口都挂载失败，显式告警提醒用户一次。
 * @param {any} ctx @param {any} live
 */
async function wrapEntries(ctx, live) {
  const settled = await Promise.allSettled(ENTRIES.map((entry) => wrapOneEntry(ctx, live, entry)));
  if (live.closed) return;
  let okCount = 0;
  /** @type {string[]} */
  const reasons = [];
  for (const item of settled) {
    if (item.status === 'fulfilled') {
      if (item.value?.ok) okCount += 1;
      else if (item.value?.shortWhy) reasons.push(item.value.shortWhy);
    } else {
      reasons.push(why(item.reason));
    }
  }
  if (okCount === 0 && ENTRIES.length > 0 && !live.closed) {
    const msg = ctx.text('warn.entries_failed', { why: reasons.join('; ') || `0/${ENTRIES.length}` });
    warn(ctx, msg);
    if (!sayComposer(ctx, msg)) {
      try {
        hintStrip(ctx, live, msg);
      } catch {
        // 无可用 DOM 时控制台 warn 已记录
      }
    }
  }
}

/**
 * 删项目时它会删哪些会话（和 App.deleteProject 里的算法一样：项目里的顶层、非一次性会话）。
 * 优先读取官方注入服务 `ctx.sessions.index`，不可用时再回退 `app.store.index`。
 * 索引读不出来时交回 `null`（不知道有没有），调用方按失败处理；真的一个都没有才交回 `[]`。
 * @param {any} ctx @param {any} app @param {any} project
 * @returns {string[]|null}
 */
function projectIds(ctx, app, project) {
  /** @type {any[]|null} */
  let all = null;
  try {
    const fromCtx = ctx?.sessions?.index?.all?.();
    if (Array.isArray(fromCtx)) all = fromCtx;
  } catch {
    // ctx.sessions 不可用时继续回退 app.store
  }
  if (!all) {
    try {
      const fromApp = app?.store?.index?.all?.();
      if (Array.isArray(fromApp)) all = fromApp;
    } catch {
      return null;
    }
  }
  if (!Array.isArray(all)) return null;
  try {
    return [
      ...new Set(
        all
          .filter(
            (/** @type {any} */ e) =>
              e && e.project === project && !e.parent && !e.oneshot && typeof e.session === 'string' && e.session,
          )
          .map((/** @type {any} */ e) => e.session),
      ),
    ];
  } catch {
    return null;
  }
}

/**
 * 在等确认框或读默认知识库清单的异步窗口里先占住这批会话，防连点或跨入口重入；交回幂等的释放函数。
 * @param {any} live @param {string[]} ids
 * @returns {() => void}
 */
function holdPending(live, ids) {
  /** @type {string[]} */
  const held = [];
  for (const id of ids) {
    if (!live.pendingIds.has(id)) {
      live.pendingIds.add(id);
      held.push(id);
    }
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    for (const id of held) live.pendingIds.delete(id);
  };
}

/**
 * 问一句（选好回顾到哪），确认以后立刻关框、把回顾放进后台任务；框画不出来就当作取消（fail-closed）。
 * 开关关掉时（`choice.review === false`）不建任务、不出小条，直接调原方法。
 * @param {any} ctx @param {any} live @param {string[]} ids @param {(finalIds?: string[]) => any} run
 * @param {boolean} [project] 删项目退化出来的确认框：文案按「项目」说
 * @param {string} [projectName]
 * @param {(finalIds?: string[]) => any} [runDirect] 不回顾直删时调的原方法（默认同 run）
 */
async function askAndStart(ctx, live, ids, run, project = false, projectName = '', runDirect = run) {
  const release = holdPending(live, ids);
  try {
    let choice = null;
    try {
      choice = await openAsk(ctx, live, { ids, project, projectName });
    } catch (err) {
      if (live.closed) return undefined;
      warn(ctx, ctx.text('warn.dialog_failed', { why: why(err) }));
      return undefined;
    }
    if (!choice || live.closed) return undefined;
    if (choice.review === false) {
      const busy = queuedOrRunningIds(live);
      if (project) {
        if (ids.some((/** @type {string} */ id) => busy.has(id))) {
          try {
            hintStrip(ctx, live, ctx.text('archive.strip.busy_hint'));
          } catch (err) {
            warn(ctx, ctx.text('warn.strip_failed', { why: why(err) }));
          }
          return undefined;
        }
        release();
        await backupBeforeDelete(ctx, live, ids);
        return runDirect();
      }
      const rest = ids.filter((/** @type {string} */ id) => !busy.has(id));
      if (rest.length !== ids.length) {
        try {
          hintStrip(ctx, live, ctx.text('archive.strip.busy_hint'));
        } catch (err) {
          warn(ctx, ctx.text('warn.strip_failed', { why: why(err) }));
        }
      }
      if (!rest.length) return undefined;
      release();
      await backupBeforeDelete(ctx, live, rest);
      try {
        return await runDirect(rest);
      } catch (err) {
        if (live.closed) return undefined;
        const reason = reasonOf(err);
        const res = reason !== 'other' ? { key: reason, detail: detailOf(err) } : { key: 'other', detail: why(err) };
        const msg = whyText(ctx, res);
        warn(ctx, ctx.text('warn.delete_failed', { why: msg }));
        try {
          hintStrip(ctx, live, msg);
        } catch (stripErr) {
          warn(ctx, ctx.text('warn.strip_failed', { why: why(stripErr) }));
        }
        return undefined;
      }
    }
    try {
      enqueue(ctx, live, { ids, choice, run, project });
    } catch (err) {
      // 小条画不出来就不回顾（也不删）：宁可什么都没发生，也不让删除脱离用户的视线
      warn(ctx, ctx.text('warn.strip_failed', { why: why(err) }));
    }
    return undefined;
  } finally {
    release();
  }
}

/**
 * 删项目：项目那边已经有内置确认，有可写的库时这里不再弹框，用默认库回顾，成功才调用原方法（它自己删会话和项目）。
 * 一个能写的库都没有（清单读不出来也算）时退化成同一个确认框：开关默认关（没有可写库），能当场新建库的话打开就能回顾。
 * 后台回顾收尾真正删项目前再核一遍项目下的最新会话：有不在当初已确认/已回顾快照里的新会话就立刻停手（fail-closed），防止误删。
 * 框画不出来、或者小条画不出来，就停下，项目不删（fail-closed）。
 * @param {any} ctx @param {any} live @param {string[]} ids @param {any} app @param {any[]} args @param {any} original
 */
async function startProject(ctx, live, ids, app, args, original) {
  const reviewedSet = new Set(ids);
  const runDirect = () => original.apply(app, args);
  const runReviewed = () => {
    const current = projectIds(ctx, app, args[0]);
    if (current === null) throw new Error(ctx.text('warn.project_unknown'));
    if (current.some((/** @type {string} */ id) => !reviewedSet.has(id))) {
      throw new Error('project_sessions_changed');
    }
    return original.apply(app, args);
  };
  const release = holdPending(live, ids);
  try {
    const projectName = projectNameOf(ctx, app, args[0]);
    let choice = null;
    try {
      choice = await defaultChoice(ctx, projectName);
    } catch (err) {
      warn(ctx, ctx.text('warn.list_failed', { why: why(err) }));
    }
    if (live.closed) return undefined;
    if (!choice) {
      // 没有可写的库：退化成同一个确认框，开关默认关（没有可写库），能新建库的话打开开关就能回顾
      release();
      return askAndStart(ctx, live, ids, runReviewed, true, projectName, runDirect);
    }
    try {
      enqueue(ctx, live, { ids, choice, run: runReviewed, project: true });
    } catch (err) {
      const reason = why(err);
      warn(ctx, ctx.text('warn.strip_failed', { why: reason }));
      sayComposer(ctx, ctx.text('warn.not_deleted', { why: reason }), app);
    }
    return undefined;
  } finally {
    release();
  }
}

/**
 * 删项目时默认写进哪个库：设置里选的是具体库、又还能写，就照那个库；
 * 设置是空的、`__auto__`，默认走 AI 自动归类（不匹配才新建）；`__new__` 则每次新建；选的库不在能写的清单里时也回退到自动归类。
 * @param {any} ctx @param {string} [projectName]
 * @returns {Promise<{review: true, mode: 'existing', kb: string, label: string}|{review: true, mode: 'new', name: string, taken: string[]}|{review: true, mode: 'auto', name: string, bases: {id: string, name: string, description?: string}[], taken: string[]}|null>}
 */
async function defaultChoice(ctx, projectName = '') {
  const bases = await listBases(ctx);
  const want = String(ctx.config?.kb ?? '').trim();
  if (!want || want === AUTO) {
    if (!bases.length) return null;
    return { review: true, mode: 'auto', name: suggestedName(ctx, [], projectName), bases, taken: bases.map((b) => b.id) };
  }
  if (want === NEW) {
    if (!bases.length) return null;
    return { review: true, mode: 'new', name: suggestedName(ctx, [], projectName), taken: bases.map((b) => b.id) };
  }
  const pick = bases.find((b) => b.id === want);
  if (pick) return { review: true, mode: 'existing', kb: pick.id, label: pick.name };
  // 设置里选的库已删除或不可写：不能悄悄写进清单里别的库，照「新建」处理；没有可写库时交回 null
  if (!bases.length) return null;
  return { review: true, mode: 'new', name: suggestedName(ctx, [], projectName), taken: bases.map((b) => b.id) };
}

/**
 * 项目叫什么（拿不到交回空串）。优先读取官方注入 `ctx.sessions.projects`，不可用时再回退 `app.store.projects`。
 * @param {any} ctx @param {any} app @param {any} id
 */
function projectNameOf(ctx, app, id) {
  /** @type {any[]} */
  const sources = [];
  try {
    if (ctx?.sessions?.projects) sources.push(ctx.sessions.projects);
  } catch {
    // ctx.sessions 不可用时忽略
  }
  if (app?.store?.projects) sources.push(app.store.projects);
  for (const projects of sources) {
    try {
      const project =
        typeof projects?.get === 'function'
          ? projects.get(id)
          : Array.isArray(projects?.list)
            ? projects.list.find((/** @type {any} */ p) => p?.project === id)
            : null;
      const name = typeof project?.name === 'string' ? project.name.trim() : '';
      if (name) return name;
    } catch {
      // 当前来源失败时继续试回退源
    }
  }
  return '';
}

/**
 * 知识库清单：只要写得了的（随包的 package、挂载进来的 mount 都是只读，排掉）。
 * 核心不回答时最多等 LIST_TIMEOUT_MS：超时按失败抛出去，调用方显示「读不出来」或退化成确认框，不静默挂起。
 * @param {any} ctx
 * @returns {Promise<{id: string, name: string}[]>}
 */
async function listBases(ctx) {
  const got = await raceTimeout(ctx.core.request('kb.list', {}), listTimeoutMs(ctx));
  if (got === TIMEOUT) throw Object.assign(new Error('timeout'), { reason: 'timeout', data: { reason: 'timeout' } });
  return normalizeBases(got);
}

/**
 * kb.list 的回应 → 能写的库（排掉 package、mount）。
 * @param {any} got
 * @returns {{id: string, name: string, description?: string}[]}
 */
function normalizeBases(got) {
  const bases = Array.isArray(got?.bases) ? got.bases : [];
  return bases
    .filter((/** @type {any} */ b) => b && typeof b.id === 'string' && b.id && !b.package && !b.mount)
    .map((/** @type {any} */ b) => ({
      id: b.id,
      name: typeof b.name === 'string' && b.name.trim() ? b.name.trim() : b.id,
      description: typeof b.description === 'string' ? b.description.trim() : '',
    }));
}

// —— 后台任务：一个接一个跑，成功才调原方法删除；取消/失败都不删 ——

/**
 * 正在跑的和排队等着的后台任务占着的会话编号（不含还在等弹框或读默认库的 pendingIds）。
 * @param {any} live
 * @returns {Set<string>}
 */
function queuedOrRunningIds(live) {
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
function activeIds(live) {
  const set = queuedOrRunningIds(live);
  if (live.pendingIds) {
    for (const id of live.pendingIds) set.add(id);
  }
  return set;
}

/** 队列里还有没有没取消的后继任务。 @param {any} live */
function hasQueuedTasks(live) {
  return live.queue.some((/** @type {any} */ t) => t && !t.canceled);
}

/** 现在是不是停在失败视图等用户处理（重试或关闭）。 @param {any} live */
function isPausedOnFail(live) {
  return live.paused && live.strip?.view?.state === 'failed';
}

/** 清空当前连续队列批次累计的已完成文章。 @param {any} live */
function resetBatch(live) {
  live.batch.articles = [];
  live.batch.rounds = [];
  live.batch.labels = [];
}

/** 连续批次里一个任务跑完：先把它的文章、轮次和目标库名记进批次。 @param {any} live @param {any} task */
function recordBatchDone(live, task) {
  const label = task.choice?.label || task.kb || '';
  if (label && !live.batch.labels.includes(label)) live.batch.labels.push(label);
  live.batch.articles.push(...task.articles);
  live.batch.rounds.push(...task.rounds);
}

/** 当前连续队列排空：把这一批累计的文章和篇数合在一起进「已回顾」，并清空批次缓存。 @param {any} ctx @param {any} live @param {any} task */
function finishBatchDone(ctx, live, task) {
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
function enqueue(ctx, live, opts) {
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
async function pump(ctx, live) {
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
async function runTask(ctx, live, task) {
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
function hooksFor(ctx, live, task) {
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
function cancelTasks(ctx, live, task) {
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
function retryTask(ctx, live, task) {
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
function dismissFailStrip(ctx, live) {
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
function showFailView(ctx, live, task, res, headlineKey) {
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
function showDone(ctx, live, task) {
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
function showCanceled(ctx, live, task) {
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
function stripWidth() {
  const view = Number(globalThis.window?.innerWidth) || 1024;
  const most = Math.max(220, Math.round(view * 0.88));
  return Math.round(Math.min(340, most));
}

/** 量出宽度并在像素实际变化时才写入 style.width，避免相同宽度重复写样式触发回流。 @param {any} strip */
function syncStripWidth(strip) {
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
function sizeStrip(strip) {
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
function canExpandStrip(live) {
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
function ensureStrip(ctx, live) {
  if (live.strip) return live.strip;
  const el = document.createElement('div');
  el.className = 'sc-strip';
  el.setAttribute('role', 'region');
  el.setAttribute('aria-label', ctx.text('page.title'));

  const id = `sc-strip-${++seq}`;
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
function removeStrip(live) {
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
  syncSideCardIdle(live._ctx, live);
}

/** 给「已回顾」「已取消」定个自动收起的时间；预览窗打开期间暂停计时，关窗后再恢复。 @param {any} ctx @param {any} live @param {number} ms */
function setHideTimer(ctx, live, ms) {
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
function hintStrip(ctx, live, msg) {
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
function stripAction(key, label, cls, onClick) {
  return { key, label, cls, onClick };
}

/** 阶段名：导出 / 总结 / 写库。 @param {any} ctx @param {string} phase */
function phaseText(ctx, phase) {
  if (phase === 'export' || phase === 'summary' || phase === 'write') return ctx.text(`archive.strip.phase.${phase}`);
  return '';
}

/** 展开以后每一轮后面的状态字。 @param {any} ctx @param {any} round */
function roundText(ctx, round) {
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
function paintStrip(ctx, live) {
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
function paintBusy(ctx, live, task) {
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

/**
 * 只读预览：文章标题、正文（纯文本 `<pre>`）、底下一句「已保存到 <库名>」和关闭按钮。
 * 多篇时从第 1 篇开始单篇浏览（显示 `1 / N` 及 `←` / `→` 切换，支持 `ArrowLeft` / `ArrowRight` 快捷键与 `Tab` 焦点陷阱）。
 * 打开期间暂停小条自动隐藏计时，关闭后若小条仍在完成态则恢复计时。
 * Esc、点遮罩、点关闭都能关；停用/卸载时跟着收。
 * @param {any} ctx @param {any} live @param {any} task
 */
function openView(ctx, live, task) {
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
  const tag = `sc-view-${++seq}`;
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
      if (st === 'done') setHideTimer(ctx, live, SUCCESS_HIDE_MS);
      else if (st === 'canceled') setHideTimer(ctx, live, CANCELED_HIDE_MS);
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
function openAsk(ctx, live, opts) {
  if (live.closed) return Promise.resolve(null);
  // 已有确认框时不叠第二个：当作取消（null，调用方不删）
  if (modalStack.some((m) => m.kind === 'ask')) {
    try {
      hintStrip(ctx, live, ctx.text('archive.strip.modal_busy'));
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

    const tag = `sc-ask-${++seq}`;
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

/**
 * 回顾一遍：导出、总结、写库。任何一步出错都交回 {ok: false, key}，绝不抛出（调用方只 warn）。
 * `hooks.signal` 与 `hooks.isCanceled()` 在每个阶段和在途 RPC 中即时响应取消；取消以后马上停，不再往库里写。
 * 新建知识库模式下将 `createKb` 延迟到第一篇文档导出与总结都成功后再按需创建，杜绝失败/取消留下孤儿空库。
 * 已经写完的会话记在 `choice.done` 里，重试时跳过，不重复 export / model.call / blob.put / kb.add。
 * @param {any} ctx @param {string[]} ids @param {any} choice
 * @param {{signal?: AbortSignal|null, isCanceled?: () => boolean, onStep?: (n: number, total: number) => void,
 *   onPhase?: (phase: 'export'|'summary'|'write', id: string) => void,
 *   onArticle?: (art: {id: string, title: string, kb: string, text: string}) => void}} [hooks]
 * @returns {Promise<{ok: boolean, kb?: string, key?: string, detail?: string}>}
 */
async function archive(ctx, ids, choice, hooks = {}) {
  const signal = hooks.signal ?? null;
  /** 取消过没有；判断本身出错也当作取消（fail-closed） */
  const canceled = () => {
    try {
      return Boolean(signal?.aborted) || hooks.isCanceled?.() === true;
    } catch {
      return true;
    }
  };
  try {
    if (canceled()) return { ok: false, key: 'canceled' };
    const isNew = choice?.mode === 'new';
    const isExisting = choice?.mode === 'existing';
    const isAuto = choice?.mode === 'auto';
    if (!isNew && !isExisting && !isAuto) return { ok: false, key: 'no_kb' };
    let kb = String(choice.kb ?? '');
    const newKbName = isNew || isAuto ? String(choice.name ?? '').trim() : '';
    const autoBases = isAuto && Array.isArray(choice.bases) ? choice.bases : [];
    if (isExisting && !kb) return { ok: false, key: 'no_kb' };
    if (isNew && !kb && !newKbName) return { ok: false, key: 'kb_name_empty' };
    if (!Array.isArray(ids) || !ids.length) return { ok: true, kb };

    const doneIds = choice.done instanceof Set ? choice.done : (choice.done = new Set());
    const rawTier = String(ctx.config?.model ?? '').trim();
    const tier = rawTier === '__custom__' ? '' : rawTier;
    let finished = ids.filter((id) => doneIds.has(id)).length;
    for (const id of ids) {
      if (doneIds.has(id)) continue;
      if (canceled()) return { ok: false, key: 'canceled' };
      try {
        hooks.onStep?.(Math.min(finished + 1, ids.length), ids.length);
      } catch {
        // 进度画不出来不耽误回顾
      }
      try {
        hooks.onPhase?.('summary', id);
      } catch {
        // 同上
      }
      const recapped = await recapSession(ctx, id, signal);
      if (canceled()) return { ok: false, key: 'canceled' };
      if (!recapped.ok) return recapped;
      /** @type {{ok: true, text: string, title: string, partial: boolean, route?: {action: 'existing'|'new', kbId?: string, kbName?: string, kbDesc?: string}}} */
      let made = {
        ok: true,
        text: formatRecapNote(recapped.title, recapped.text),
        title: recapped.title,
        partial: false,
      };
      if (isAuto) {
        const classified = await classifyKb(ctx, recapped.title, recapped.text, autoBases, tier, signal);
        if (canceled()) return { ok: false, key: 'canceled' };
        made = {
          ok: true,
          title: classified.title || recapped.title,
          text: formatRecapNote(classified.title || recapped.title, recapped.text),
          partial: false,
          route: classified.route,
        };
      }
      const record = { partial: false };
      try {
        hooks.onPhase?.('write', id);
      } catch {
        // 同上
      }
      let targetKb = kb;
      let targetLabel = String(choice?.label || targetKb);
      if (isAuto) {
        const route = made.route;
        const matched = route?.action === 'existing' ? autoBases.find((b) => b.id === route.kbId) : null;
        if (matched) {
          targetKb = matched.id;
          targetLabel = matched.name || matched.id;
          choice.label = targetLabel;
        } else {
          const proposedName = (route?.kbName || newKbName || made.title || localDate()).trim();
          const proposedDesc = (route?.kbDesc || '').trim();
          targetKb = await createKb(ctx, proposedName, choice, canceled, signal, proposedDesc);
          if (canceled()) return { ok: false, key: 'canceled' };
          if (!targetKb) return { ok: false, key: 'no_kb' };
          targetLabel = proposedName;
          choice.label = targetLabel;
          autoBases.push({ id: targetKb, name: proposedName, description: proposedDesc });
        }
        kb = targetKb;
      } else if (isNew && !kb) {
        choice.kb = await createKb(ctx, newKbName, choice, canceled, signal);
        kb = String(choice.kb ?? '');
        if (canceled()) return { ok: false, key: 'canceled' };
        if (!kb) return { ok: false, key: 'no_kb' };
        targetKb = kb;
        targetLabel = String(choice?.label || kb);
      }
      const body = article(ctx, record, made);
      /** @type {string|null} */
      let wrotePath = null;
      try {
        wrotePath = await addDocument(ctx, targetKb, id, made.title, body, canceled, signal);
      } catch (err) {
        if (isNew && reasonOf(err) === 'unknown_kb') {
          choice.kb = '';
          kb = '';
        }
        throw err;
      }
      if (!wrotePath || canceled()) return { ok: false, key: 'canceled' };
      doneIds.add(id);
      finished += 1;
      try {
        hooks.onArticle?.({
          id,
          title: made.title,
          kb: targetKb,
          label: targetLabel,
          path: wrotePath,
          text: body,
        });
      } catch {
        // 预览画不出来不影响已经写好的文章
      }
    }
    return { ok: true, kb };
  } catch (err) {
    if (canceled() || reasonOf(err) === 'canceled') return { ok: false, key: 'canceled' };
    if (choice?.mode === 'new' && reasonOf(err) === 'unknown_kb') choice.kb = '';
    return { ok: false, key: reasonOf(err), detail: detailOf(err) };
  }
}

/**
 * 直接复用 Miyu 核心自带的 `session.recap` 获取精简回顾（1–3 句，核心自带缓存）。
 * @param {any} ctx @param {string} id @param {AbortSignal|null} [signal]
 * @returns {Promise<{ok: true, text: string, title: string, cached: boolean}|{ok: false, key: string}>}
 */
async function recapSession(ctx, id, signal = null) {
  const title = titleOf(ctx, id);
  const got = await callCore(ctx, 'session.recap', { session: id }, timeoutMs(ctx), signal);
  const text = typeof (/** @type {any} */ (got))?.text === 'string' ? /** @type {any} */ (got).text.trim() : '';
  if (!text) return { ok: false, key: 'empty_summary' };
  return { ok: true, text, title, cached: Boolean((/** @type {any} */ (got))?.cached) };
}

/**
 * 把原生 `session.recap` 短文本整理为干净的 Markdown 笔记。
 * @param {string} title @param {string} text
 */
function formatRecapNote(title, text) {
  const heading = String(title ?? '').trim();
  const body = String(text ?? '').trim();
  return heading ? `# ${heading}\n\n${body}` : body;
}

/**
 * AI 自动归类模式下的轻量路由请求：仅发送简短回顾文本和可写库清单，决定归入已有库还是新建主题库。
 * 分类调用失败或输出无法解析时安全回退为 `{ action: 'new' }`，不阻断回顾写库。
 * @param {any} ctx @param {string} title @param {string} recap @param {{id: string, name: string, description?: string}[]} bases
 * @param {string} tier @param {AbortSignal|null} [signal]
 * @returns {Promise<{title: string, route: {action: 'existing'|'new', kbId?: string, kbName?: string, kbDesc?: string}}>}
 */
async function classifyKb(ctx, title, recap, bases, tier, signal = null) {
  const userText = ctx.text('archive.route_user', {
    bases: bases.length
      ? bases.map((b) => `- id: ${b.id} | name: ${b.name}${b.description ? ` | desc: ${b.description}` : ''}`).join('\n')
      : ctx.text('archive.kb_list_empty'),
    title: title || ctx.text('ask.unknown'),
    recap,
  });
  /** @type {any} */
  const params = {
    purpose: 'session-archive',
    messages: [
      { role: 'system', text: ctx.text('archive.route_system') },
      { role: 'user', text: userText },
    ],
  };
  if (tier) params.model = tier;
  else params.use = 'chat';
  try {
    const answer = await callCore(ctx, 'model.call', params, timeoutMs(ctx), signal);
    const raw = typeof (/** @type {any} */ (answer))?.text === 'string' ? /** @type {any} */ (answer).text.trim() : '';
    const cleaned = raw ? stripOuterMarkdownFence(raw) : '';
    if (!cleaned) return { title, route: { action: 'new' } };
    const parsed = parseAutoRoute(`${cleaned}\n---\n`, bases, title);
    return { title: parsed.title || title, route: parsed.route };
  } catch (err) {
    if (signal?.aborted || reasonOf(err) === 'canceled') throw err;
    return { title, route: { action: 'new' } };
  }
}

/**
 * 解析 AI 自动归类输出开头的路由头（以 `---` 分隔正文）。
 * 若模型未按格式输出路由头，则安全回退为新建库并原样保留正文。
 * @param {string} rawBody
 * @param {{id: string, name: string, description?: string}[]} bases
 * @param {string} fallbackTitle
 * @returns {{text: string, title: string, route: {action: 'existing'|'new', kbId?: string, kbName?: string, kbDesc?: string}}}
 */
function parseAutoRoute(rawBody, bases, fallbackTitle) {
  const normalized = String(rawBody ?? '').replace(/\r\n/g, '\n');
  const sep = normalized.match(/^---\s*$/m);
  if (!sep || sep.index === undefined) {
    return { text: normalized.trim(), title: fallbackTitle, route: { action: 'new' } };
  }
  const head = normalized.slice(0, sep.index).trim();
  if (!/^KB_ACTION\s*:/im.test(head)) {
    return { text: normalized.trim(), title: fallbackTitle, route: { action: 'new' } };
  }
  const rest = normalized.slice(sep.index + sep[0].length).trim();
  const get = (/** @type {string} */ key) => {
    const m = head.match(new RegExp(`^${key}\\s*:\\s*(.*)$`, 'im'));
    return m ? m[1].trim() : '';
  };
  const action = get('KB_ACTION').toLowerCase() === 'existing' ? 'existing' : 'new';
  const kbId = get('KB_ID');
  const kbName = get('KB_NAME');
  const kbDesc = get('KB_DESC');
  const docTitle = get('DOC_TITLE') || fallbackTitle;
  const validExisting = action === 'existing' && bases.some((b) => b.id === kbId);
  return {
    text: rest,
    title: docTitle,
    route: validExisting
      ? { action: 'existing', kbId }
      : { action: 'new', kbName, kbDesc },
  };
}

/**
 * 若模型输出整篇严格被单层最外围 ```(?:markdown|md)?\n...\n``` 包裹（且内部无提前闭合最外层的独立围栏行），剥掉最外层围栏。
 * 正文内部带语言标记的正常代码块（如 ```js ... ```）予以保留。
 * @param {string} text
 */
function stripOuterMarkdownFence(text) {
  const trimmed = text.trim();
  const lines = trimmed.split(/\r?\n/);
  if (lines.length < 2) return trimmed;
  const open = /^(`{3,})(?:markdown|md)?[ \t]*$/i.exec(lines[0]);
  if (!open) return trimmed;
  const fenceLen = open[1].length;
  const closeRe = new RegExp(`^[ \\t]*\`{${fenceLen}}[ \\t]*$`);
  if (!closeRe.test(lines[lines.length - 1])) return trimmed;
  /** @type {number[]} 栈内各层围栏的反引号个数 */
  const stack = [fenceLen];
  for (let i = 1; i < lines.length - 1; i += 1) {
    const m = /^[ \t]*(`{3,})(.*)$/.exec(lines[i]);
    if (!m) continue;
    const ticks = m[1].length;
    const rest = m[2].trim();
    const top = stack[stack.length - 1];
    if (!rest && ticks >= top) {
      stack.pop();
      if (stack.length === 0) return trimmed;
    } else if (rest && !rest.includes('`') && stack.length === 1) {
      stack.push(ticks);
    }
  }
  if (stack.length !== 1) return trimmed;
  return lines.slice(1, -1).join('\n').trim();
}

/** 钳位超时毫秒数：非法或非正数退回默认，上限钳到 0x7fffffff 防 setTimeout 溢出。 @param {any} raw @param {number} fallback */
function clampTimeout(raw, fallback) {
  const set = Number(raw);
  const ms = Number.isFinite(set) && set > 0 ? set : fallback;
  return Math.min(ms, MAX_TIMEOUT_MS);
}

/** 回顾最多等多久（毫秒）：默认 120 秒，测试用 ctx.config.archive_timeout_ms 调小。 @param {any} ctx */
function timeoutMs(ctx) {
  return clampTimeout(ctx.config?.archive_timeout_ms ?? ctx.config?.archiveTimeoutMs, ARCHIVE_TIMEOUT_MS);
}

/** 读知识库清单最多等多久（毫秒）：默认 8 秒，测试用 ctx.config.list_timeout_ms 调小。 @param {any} ctx */
function listTimeoutMs(ctx) {
  return clampTimeout(ctx.config?.list_timeout_ms ?? ctx.config?.listTimeoutMs, LIST_TIMEOUT_MS);
}

/** 常规核心 RPC 最多等多久（毫秒）：支持 ctx.config.rpcTimeoutMs 统一覆写以便单测。 @param {any} ctx @param {number} fallback */
function rpcTimeoutMs(ctx, fallback) {
  return clampTimeout(ctx.config?.rpcTimeoutMs ?? ctx.config?.rpc_timeout_ms, fallback);
}

/** 瞬时错误退避重试等待时长（毫秒）：默认 1200ms，支持 ctx.config.retryDelayMs（含 0）覆写。 @param {any} ctx */
function retryDelayMs(ctx) {
  const raw = ctx.config?.retryDelayMs ?? ctx.config?.retry_delay_ms;
  if (raw === undefined || raw === null || raw === '') return RETRY_DELAY_MS;
  const set = Number(raw);
  return Number.isFinite(set) && set >= 0 ? Math.min(set, MAX_TIMEOUT_MS) : RETRY_DELAY_MS;
}

/** 构造超时与取消内部错误（空 message 免得污染 detailOf）。 */
function timeoutError() {
  return Object.assign(new Error(''), { reason: 'timeout', data: { reason: 'timeout' } });
}
function canceledError() {
  return Object.assign(new Error(''), { reason: 'canceled', data: { reason: 'canceled' } });
}

/**
 * 判断是否属于可短退避重试 1 次的明确瞬时错误（cooling、rate_limited、429/502/503/504）；超时与取消绝不自动重试。
 * @param {any} err
 */
function isTransientError(err) {
  const reason = reasonOf(err);
  if (reason === 'timeout' || reason === 'canceled') return false;
  const data = err && typeof err === 'object' ? err.data : null;
  const errClass = data?.class ?? data?.error?.class;
  if (errClass === 'quota' || reason === 'quota') return false;
  if (reason === 'cooling' || reason === 'rate_limited' || errClass === 'cooling' || errClass === 'rate_limited') {
    return true;
  }
  const status = Number(data?.status ?? err?.status ?? data?.http_status ?? data?.error?.status);
  if (TRANSIENT_STATUSES.has(status)) return true;
  if (reason === 'model_failed' || reason === 'other') {
    const msg = detailOf(err);
    if (/(?:^|\D)(429|502|503|504)(?:$|\D)/.test(msg)) return true;
  }
  return false;
}

/**
 * 可被 AbortSignal 立即打断的短退避等待：交回 `true` 表示等到点，`false` 表示中途取消。
 * @param {number} ms @param {AbortSignal|null} [signal]
 * @returns {Promise<boolean>}
 */
function waitBackoff(ms, signal = null) {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    let done = false;
    /** @type {any} */
    let timer = null;
    const onAbort = () => {
      if (done) return;
      done = true;
      if (timer !== null) clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve(false);
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => {
      if (done) return;
      done = true;
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
  });
}

/**
 * Promise 与超时、取消信号竞速：到点交回 `TIMEOUT`，`signal` 触发时立即清定时器并交回 `CANCELED`；
 * 底层原 promise 事后才拒绝也静默吞掉，不会变成 unhandled rejection。
 * @template T @param {Promise<T>} promise @param {number} ms @param {AbortSignal|null} [signal]
 * @returns {Promise<T | typeof TIMEOUT | typeof CANCELED>}
 */
function raceTimeout(promise, ms, signal = null) {
  const safe = Promise.resolve(promise);
  safe.catch(() => {});
  if (signal?.aborted) return Promise.resolve(CANCELED);
  return new Promise((resolve, reject) => {
    let settled = false;
    /** @type {any} */
    let timer = null;
    const cleanup = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(CANCELED);
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(TIMEOUT);
    }, ms);
    safe.then(
      (val) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(val);
      },
      (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      },
    );
  });
}

/**
 * 调宿主 `ctx.core.request(method, params)`（严格只传 2 个参数），套上超时与 signal 竞速，并对明确瞬时错误最多短退避重试 1 次。
 * @param {any} ctx @param {string} method @param {any} params @param {number} ms @param {AbortSignal|null} [signal]
 */
async function callCore(ctx, method, params, ms, signal = null) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (signal?.aborted) throw canceledError();
    let got;
    try {
      got = await raceTimeout(ctx.core.request(method, params), ms, signal);
    } catch (err) {
      if (signal?.aborted) throw canceledError();
      if (attempt === 0 && isTransientError(err)) {
        const waited = await waitBackoff(retryDelayMs(ctx), signal);
        if (!waited || signal?.aborted) throw canceledError();
        continue;
      }
      throw err;
    }
    if (got === CANCELED) throw canceledError();
    if (got === TIMEOUT) throw timeoutError();
    return got;
  }
  throw canceledError();
}

/**
 * 新建知识库：编号照名字生成（小写字母开头、只含小写字母数字 `-` `_`，最多 32 个，保守一点两边都认）；
 * 本地 `taken` 已知占用的直接顺延跳过，不消耗 `KB_TRIES = 5` 次远程尝试预算；服务端回 `kb_exists` 时同步写回 `choice.taken`。
 * 若 5 次远程尝试仍撞名，最后追加短时间戳后缀兜底再试 1 次。加后缀时先给后缀留位再截基名，最终编号始终 ≤32。
 * @param {any} ctx @param {string} name @param {any} choice
 * @param {() => boolean} [canceled] @param {AbortSignal|null} [signal]
 * @param {string} [description]
 * @returns {Promise<string>}
 */
async function createKb(ctx, name, choice, canceled = () => false, signal = null, description = '') {
  const taken = new Set(Array.isArray(choice?.taken) ? choice.taken : []);
  const rememberTaken = (/** @type {string} */ id) => {
    taken.add(id);
    if (choice && typeof choice === 'object') {
      if (!Array.isArray(choice.taken)) choice.taken = [...taken];
      else if (!choice.taken.includes(id)) choice.taken.push(id);
    }
  };
  const ms = rpcTimeoutMs(ctx, KB_CREATE_TIMEOUT_MS);
  const tryCreate = async (/** @type {string} */ id) => {
    if (canceled()) throw canceledError();
    const desc = String(description ?? '').trim() || ctx.text('archive.kb_description');
    await callCore(ctx, 'kb.create', { kb: id, name, description: desc }, ms, signal);
    if (choice && typeof choice === 'object') choice.label = name;
    return id;
  };
  const base = kbIdFor(name);
  let remoteTries = 0;
  for (let n = 0; remoteTries < KB_TRIES && n < 10000; n += 1) {
    if (canceled()) throw canceledError();
    const id = kbTryId(base, n);
    if (taken.has(id)) continue;
    remoteTries += 1;
    try {
      return await tryCreate(id);
    } catch (err) {
      if (reasonOf(err) !== 'kb_exists') throw err;
      rememberTaken(id);
    }
  }
  let stamp = Date.now().toString(36).slice(-4).padStart(4, '0');
  let suffix = `-${stamp}`;
  let stem = base.slice(0, Math.max(1, 32 - suffix.length)).replace(/[-_]+$/, '') || base.slice(0, 1);
  let fallbackId = `${stem}${suffix}`;
  if (taken.has(fallbackId)) {
    stamp = (Date.now() + taken.size + 1).toString(36).slice(-4).padStart(4, '0');
    suffix = `-${stamp}`;
    stem = base.slice(0, Math.max(1, 32 - suffix.length)).replace(/[-_]+$/, '') || base.slice(0, 1);
    fallbackId = `${stem}${suffix}`;
  }
  try {
    return await tryCreate(fallbackId);
  } catch (err) {
    if (reasonOf(err) === 'kb_exists') rememberTaken(fallbackId);
    throw err;
  }
}

/**
 * 撞名时第 n 个候选：`base`、`base-2`、`base-3`……带后缀时把基名截到 `32 - 后缀长度`，
 * 再收掉末尾的 `-`/`_`，避免出现 `foo--2`；第一位仍是字母，总长不超过 32。
 * @param {string} base @param {number} n 从 0 开始
 */
function kbTryId(base, n) {
  if (n === 0) return base;
  const suffix = `-${n + 1}`;
  const stem = base.slice(0, Math.max(1, 32 - suffix.length)).replace(/[-_]+$/, '');
  return `${stem}${suffix}`;
}

/**
 * 知识库编号照名字生成。全中文（或者只剩符号）的名字过滤成空以后，用 `kb-` + 时间戳兜底：
 * 以前固定叫 session-recaps，第二个中文名的库就永远撞名。
 * @param {string} name
 */
function kbIdFor(name) {
  const slug = String(name).trim().toLowerCase().replace(/\s+/g, '-');
  let id = slug.replace(/[^a-z0-9_-]/g, '').replace(/^[^a-z]+/, '').replace(/[-_]+$/, '').slice(0, 32).replace(/[-_]+$/, '');
  if (!id) id = `kb-${Date.now().toString(36)}`;
  return id;
}

/**
 * 把文章存成 blob，再 `kb.add` 进库。库里已经有同路径的文档时不覆盖：换 `-2`、`-3` 再试（基名固定算一次，避免跨午夜日期漂移）。
 * 每次写之前查一次取消；写成交回落盘文档路径，取消了交回 `null`（没写）。
 * @param {any} ctx @param {string} kb @param {string} id @param {string} title @param {string} text
 * @param {() => boolean} canceled @param {AbortSignal|null} [signal]
 * @returns {Promise<string|null>}
 */
async function addDocument(ctx, kb, id, title, text, canceled, signal = null) {
  if (canceled()) return null;
  const base = docBase(id, title);
  const put = await callCore(
    ctx,
    'blob.put',
    { data: base64Of(text), name: `${base}.md`, media_type: 'text/markdown' },
    rpcTimeoutMs(ctx, BLOB_PUT_TIMEOUT_MS),
    signal,
  );
  if (!put || typeof put.blob !== 'string' || !put.blob) {
    throw Object.assign(new Error('blob.put returned no blob'), { data: { reason: 'internal_error' } });
  }
  if (canceled()) return null;
  const addMs = rpcTimeoutMs(ctx, KB_ADD_TIMEOUT_MS);
  let path = `${FOLDER}/${base}.md`;
  for (let n = 1; n <= 5; n += 1) {
    if (canceled()) return null;
    try {
      await callCore(ctx, 'kb.add', { kb, path, blob: put.blob, replace: false }, addMs, signal);
      return path;
    } catch (err) {
      if (canceled() || reasonOf(err) === 'canceled') return null;
      if (reasonOf(err) !== 'document_exists' || n === 5) throw err;
      path = `${FOLDER}/${base}-${n + 1}.md`;
    }
  }
  return null;
}

/**
 * 文章正文：只导了最近一段、或者正文截过时，开头加一句说明。
 * @param {any} ctx @param {{partial: boolean}} record @param {{text: string, partial: boolean}} made
 */
function article(ctx, record, made) {
  const note = record.partial === true || made.partial === true ? `${ctx.text('archive.partial_note')}\n\n` : '';
  return `${note}${made.text}\n`;
}

/**
 * 文档名：有标题 slug 时用 `YYYY-MM-DD-<标题slug(≤24字)>`（撞名由上层自动加 `-2`、`-3`）；
 * 拿不到标题时用 `YYYY-MM-DD-<编号后6位>` 避免全撞名。
 * @param {string} id @param {string} [title] @param {number} [n]
 */
function docBase(id, title = '', n = 1) {
  const day = localDate();
  const digits = String(id ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const tail = digits.slice(-6) || 'session';
  const slug = titleSlug(title);
  return `${day}-${slug || tail}${n > 1 ? `-${n}` : ''}`;
}

/**
 * 标题做成能进文件名的一小段：去掉文件名里不能有的字和控制字符，折叠连续点号，空白并成 `-`，最多 24 个字。
 * @param {string|null} [title]
 */
function titleSlug(title = '') {
  const clean = String(title ?? '')
    .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, ' ')
    .replace(/\.{2,}/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '');
  return [...clean].slice(0, 24).join('').replace(/[-.]+$/, '');
}

/** 本机日期 YYYY-MM-DD。 */
function localDate() {
  const d = new Date();
  const pad = (/** @type {number} */ n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** 文章的 UTF-8 字节写成标准 base64（优先原生 toBase64，降级按 0x2000 分块拼接，免得单次参数过多或巨串频繁重分配）。 @param {string} text */
function base64Of(text) {
  const bytes = UTF8_ENCODER.encode(text);
  if (typeof (/** @type {any} */ (bytes)).toBase64 === 'function') {
    return /** @type {any} */ (bytes).toBase64();
  }
  /** @type {string[]} */
  const chunks = [];
  for (let i = 0; i < bytes.length; i += 0x2000) {
    chunks.push(String.fromCharCode(...bytes.subarray(i, i + 0x2000)));
  }
  return btoa(chunks.join(''));
}

/**
 * 核心拒绝的原因（`data.reason`）；没有别的说法时交回 `other`。 @param {any} err
 */
function reasonOf(err) {
  const data = err && typeof err === 'object' ? err.data : null;
  const reason = data?.reason ?? err?.reason;
  return typeof reason === 'string' && reason ? reason : 'other';
}

/** 核心给的详情说明（`data.message` 或 `err.message`），按码点截短到 160 字避免切坏 Emoji 代理对。 @param {any} err */
function detailOf(err) {
  const data = err && typeof err === 'object' ? err.data : null;
  const msg = data?.message ?? err?.message ?? '';
  return typeof msg === 'string' && msg ? [...msg].slice(0, 160).join('') : '';
}

/** 这个会话的标题（拿不到交回空串）。 @param {any} ctx @param {string} id */
function titleOf(ctx, id) {
  try {
    const title = ctx.sessions.summary(id)?.title;
    return typeof title === 'string' ? title.trim() : '';
  } catch {
    return '';
  }
}

/**
 * 新建知识库时预填的名字：删项目用项目名，删会话（单个、多个）用第一个会话的标题。
 * 长标题按字符截到约 40 个字（不切坏多字节字符）；标题和项目名都拿不到时用当天日期。
 * @param {any} ctx @param {string[]} ids @param {string} [projectName]
 * @returns {string}
 */
function suggestedName(ctx, ids, projectName = '') {
  const raw = String(projectName ?? '').trim() || titleOf(ctx, ids[0]);
  const chars = [...raw];
  const cut = chars.length > PREFILL_MAX ? chars.slice(0, PREFILL_MAX).join('').trim() : raw;
  return cut || localDate();
}

/**
 * 失败原因写成一句给人看的字（文案在清单 text 里）。
 * 取消态复用 `archive.strip.canceled`；认得的照 key 取，诊断型错误带非空 detail 时一并附上；别的用 detail 或 key 兜底。
 * @param {any} ctx @param {{key?: string, detail?: string}} res
 */
function whyText(ctx, res) {
  const key = res?.key ?? 'other';
  if (key === 'canceled') return ctx.text('archive.strip.canceled');
  const detail = typeof res?.detail === 'string' ? res.detail.trim() : '';
  const known = [
    'timeout', 'no_model', 'cooling', 'model_failed', 'export_too_big', 'export_empty',
    'no_kb', 'kb_name_empty', 'kb_read_only', 'kb_packaged', 'document_exists', 'empty_summary',
    'internal_error', 'unknown_kb', 'unknown_model', 'bad_params', 'kb_exists', 'delete_incomplete',
  ];
  const detailKeys = new Set(['bad_params', 'unknown_model', 'unknown_kb', 'internal_error', 'no_model', 'document_exists']);
  if (known.includes(key)) {
    if (key === 'model_failed' && detail && detail !== key) {
      return ctx.text('archive.why.model_failed_detail', { detail });
    }
    const base = ctx.text(`archive.why.${key}`);
    if (detailKeys.has(key) && detail && detail !== key && detail !== base) {
      return /[\u3000-\u9fff\uff00-\uffef]/.test(base) ? `${base}（${detail}）` : `${base} (${detail})`;
    }
    return base;
  }
  return ctx.text('archive.why.other', { reason: detail || key || '' });
}

/**
 * 问的那一句：一个写标题，几个写个数；删项目退化的框按「项目」问。
 * @param {any} ctx @param {string[]} ids @param {boolean} [project]
 * @returns {string}
 */
function question(ctx, ids, project = false) {
  if (project) return ctx.text('ask.project', { count: ids.length });
  if (ids.length > 1) return ctx.text('ask.many', { count: ids.length });
  const name = titleOf(ctx, ids[0]) || ctx.text('ask.unknown');
  return ctx.text('ask.one', { title: name });
}

/**
 * 选中的会话里有带子代理的，附一句；没有的交回 null（先建 Set 单遍扫描 O(M+N)）。
 * @param {any} ctx @param {string[]} ids
 * @returns {string|null}
 */
function childNote(ctx, ids) {
  try {
    if (!Array.isArray(ids) || !ids.length) return null;
    const all = ctx.sessions.index.all();
    if (!Array.isArray(all) || !all.length) return null;
    const picked = new Set(ids);
    const has = all.some((/** @type {any} */ entry) => Boolean(entry?.parent) && picked.has(entry.parent));
    if (!has) return null;
    return ctx.text(ids.length > 1 ? 'ask.children_many' : 'ask.children');
  } catch {
    return null;
  }
}

/**
 * 把 body 里除这一层以外的都设成 inert；交回怎么照原样还原（原来是 inert 的仍保持 inert）。
 * 每一项都兜着：个别元素设不了也不耽误别的。
 * @param {HTMLElement} layer
 * @returns {() => void}
 */
function inertOthers(layer) {
  /** @type {HTMLElement[]} */
  const mine = [];
  for (const el of [...document.body.children]) {
    if (el === layer) continue;
    try {
      let rec = inertRefs.get(el);
      if (!rec) {
        const useInert = 'inert' in el;
        rec = useInert
          ? { count: 0, mode: 'inert', was: /** @type {any} */ (el).inert === true }
          : { count: 0, mode: 'aria-hidden', was: el.getAttribute('aria-hidden') };
        inertRefs.set(el, rec);
      }
      if (rec.count === 0) {
        if (rec.mode === 'inert') /** @type {any} */ (el).inert = true;
        else el.setAttribute('aria-hidden', 'true');
      }
      rec.count += 1;
      mine.push(/** @type {HTMLElement} */ (el));
    } catch {
      // 设不了的这一个就算了
    }
  }
  let restored = false;
  return () => {
    if (restored) return;
    restored = true;
    for (const el of mine) {
      try {
        const rec = inertRefs.get(el);
        if (!rec) continue;
        rec.count -= 1;
        if (rec.count <= 0) {
          inertRefs.delete(el);
          if (rec.mode === 'inert') /** @type {any} */ (el).inert = Boolean(rec.was);
          else if (rec.was === null) el.removeAttribute('aria-hidden');
          else el.setAttribute('aria-hidden', String(rec.was));
        }
      } catch {
        // 同上
      }
    }
  };
}

// —— 会话回收站（纯浏览器 IndexedDB）：设置控件、左下角入口、备份/恢复与弹窗 ——

/** 设置页：回顾超时时间（毫秒），钳位到 [10000, 600000]。 @param {any} ctx @param {any} kit @param {any} live */
function archiveTimeoutSetting(ctx, kit, live) {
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

/** 浏览器回收站最大保留条数，钳位到 [1, 200]，默认 20。 @param {any} ctx */
function trashMaxItems(ctx) {
  const n = Number(ctx?.config?.trash_max_items);
  if (!Number.isFinite(n)) return TRASH_DEFAULT_MAX_ITEMS;
  return Math.max(1, Math.min(TRASH_MAX_ITEMS_LIMIT, Math.trunc(n)));
}

/** 右侧栏「回收站」卡片是否常驻，默认 false。 @param {any} ctx */
function trashCardPin(ctx) {
  return ctx?.config?.trash_card_pin === true;
}

/** 设置页：右侧栏常驻回收站卡片开关。 @param {any} ctx @param {any} kit @param {any} live */
function trashCardPinSetting(ctx, kit, live) {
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
function trashMaxItemsSetting(ctx, kit, live) {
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

/** 创建 SVG 元素（兼容浏览器 createElementNS 与离线单测 MockElement）。 @param {string} tag @param {Record<string, string>} [attrs] */
function svgEl(tag, attrs = {}) {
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
function trashIconSvg() {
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
function syncSideCardIdle(ctx, live) {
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
function mountSideCard(ctx, live) {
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
function mountTrashAction(ctx, live) {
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

/** 是否支持 IndexedDB。 */
function hasIndexedDb() {
  try {
    return typeof indexedDB !== 'undefined' && indexedDB !== null && typeof indexedDB.open === 'function';
  } catch {
    return false;
  }
}

/** 打开 IndexedDB 回收站数据库。 @returns {Promise<IDBDatabase>} */
function openTrashDb() {
  return new Promise((resolve, reject) => {
    if (!hasIndexedDb()) {
      reject(new Error('indexeddb_unavailable'));
      return;
    }
    const req = indexedDB.open(TRASH_DB_NAME, TRASH_DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(TRASH_STORE_NAME)) {
        db.createObjectStore(TRASH_STORE_NAME, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('indexeddb_open_failed'));
  });
}

/** 在事务中执行 IndexedDB 操作并自动关闭连接。 @template T @param {'readonly'|'readwrite'} mode @param {(store: IDBObjectStore) => Promise<T>} fn @returns {Promise<T>} */
async function withTrashStore(mode, fn) {
  const db = await openTrashDb();
  try {
    const tx = db.transaction(TRASH_STORE_NAME, mode);
    const store = tx.objectStore(TRASH_STORE_NAME);
    const result = await fn(store);
    await new Promise((resolve, reject) => {
      if (typeof tx.oncomplete === 'undefined' && typeof tx.addEventListener !== 'function') {
        resolve(undefined);
        return;
      }
      let done = false;
      const finish = (/** @type {any} */ err) => {
        if (done) return;
        done = true;
        if (err) reject(err);
        else resolve(undefined);
      };
      tx.oncomplete = () => finish(null);
      tx.onerror = () => finish(tx.error ?? new Error('indexeddb_tx_failed'));
      tx.onabort = () => finish(tx.error ?? new Error('indexeddb_tx_aborted'));
      queueMicrotask(() => finish(null));
    });
    return result;
  } finally {
    try {
      db.close?.();
    } catch {
      // 忽略关闭异常
    }
  }
}

/** 将 IDBRequest 包装为 Promise。 @template T @param {IDBRequest<T>} req @returns {Promise<T>} */
function idbReq(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('indexeddb_req_failed'));
  });
}

/** 列出浏览器 IndexedDB 中的已删会话（按删除时间倒序）。 */
async function listBrowserTrash() {
  return withTrashStore('readonly', async (store) => {
    const rows = await idbReq(store.getAll());
    const list = Array.isArray(rows) ? rows.filter(Boolean) : [];
    list.sort((a, b) => (Number(b.deletedAt) || 0) - (Number(a.deletedAt) || 0));
    return list;
  });
}

/** 读取单个浏览器回收站条目。 @param {string} id */
async function getBrowserTrashItem(id) {
  return withTrashStore('readonly', async (store) => {
    return idbReq(store.get(id));
  });
}

/** 保存一条备份到 IndexedDB，并按 `maxItems` 淘汰最旧条目。 @param {any} record @param {number} maxItems */
async function saveBrowserTrashItem(record, maxItems) {
  return withTrashStore('readwrite', async (store) => {
    await idbReq(store.put(record));
    const rows = await idbReq(store.getAll());
    const list = Array.isArray(rows) ? rows.filter(Boolean) : [];
    if (list.length > maxItems) {
      list.sort((a, b) => (Number(b.deletedAt) || 0) - (Number(a.deletedAt) || 0));
      for (const stale of list.slice(maxItems)) {
        if (stale?.id != null) await idbReq(store.delete(stale.id));
      }
    }
  });
}

/** 从 IndexedDB 删除一条记录。 @param {string} id */
async function deleteBrowserTrashItem(id) {
  return withTrashStore('readwrite', async (store) => {
    await idbReq(store.delete(id));
  });
}

/** 清空 IndexedDB 回收站。 */
async function clearBrowserTrash() {
  return withTrashStore('readwrite', async (store) => {
    await idbReq(store.clear());
  });
}

/** 从 `sessionStorage['miyu.web.session']` 或 `localStorage['miyu.web.login']` 读取网页端鉴权 token。 */
function readWebAuthToken() {
  const parseToken = (/** @type {any} */ raw) => {
    if (typeof raw !== 'string') return '';
    const s = raw.trim();
    if (!s) return '';
    if (s.startsWith('{')) {
      try {
        const obj = JSON.parse(s);
        const tok = obj?.token ?? obj?.access_token ?? obj?.session ?? '';
        return typeof tok === 'string' ? tok.trim() : '';
      } catch {
        return '';
      }
    }
    return s;
  };
  try {
    if (typeof sessionStorage !== 'undefined' && typeof sessionStorage.getItem === 'function') {
      const tok = parseToken(sessionStorage.getItem('miyu.web.session'));
      if (tok) return tok;
    }
  } catch {
    // 忽略存储访问限制
  }
  try {
    if (typeof localStorage !== 'undefined' && typeof localStorage.getItem === 'function') {
      const tok = parseToken(localStorage.getItem('miyu.web.login'));
      if (tok) return tok;
    }
  } catch {
    // 忽略存储访问限制
  }
  return '';
}

/** 解析 `/export` 或其返回的 `reply.url`。 @param {string} pathOrUrl */
function resolveWebUrl(pathOrUrl) {
  const raw = String(pathOrUrl ?? '').trim();
  if (!raw) return '';
  if (/^https?:/i.test(raw)) return raw;
  if (typeof document !== 'undefined' && typeof document.baseURI === 'string' && /^https?:/i.test(document.baseURI)) {
    try {
      return new URL(raw.replace(/^\/+/, ''), document.baseURI).href;
    } catch {
      // 回退原路径
    }
  }
  return raw.startsWith('/') ? raw : `/${raw}`;
}

/** 读取会话轮数（拿不到返回 0）。 @param {any} ctx @param {string} id */
function turnsOf(ctx, id) {
  try {
    const sum = ctx?.sessions?.summary?.(id);
    const n = Number(sum?.turns ?? sum?.turnCount ?? sum?.rounds ?? 0);
    return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
  } catch {
    return 0;
  }
}

/**
 * 删会话前静默备份到浏览器 IndexedDB（仅 `browser` 模式）：
 * 通过 `POST /export` + `fetch(reply.url)` 获取 ZIP `ArrayBuffer`，按 `trash_max_items` 淘汰最旧条目。
 * 无 token、不支持 `/export` 或 IndexedDB 不可用时优雅跳过，绝不阻断原删除流程。
 * @param {any} ctx @param {any} live @param {string[]} ids
 */
async function backupBeforeDelete(ctx, live, ids) {
  if (live?.closed) return;
  if (!Array.isArray(ids) || !ids.length) return;
  if ((await probeNativeTrash(ctx, live)) === 'native') return;
  if (!hasIndexedDb() || typeof fetch !== 'function') return;
  const token = readWebAuthToken();
  if (!token) return;
  const exportUrl = resolveWebUrl('export');
  if (!exportUrl) return;

  const maxItems = trashMaxItems(ctx);
  const timeout = rpcTimeoutMs(ctx, TRASH_EXPORT_TIMEOUT_MS);
  const uniqueIds = [...new Set(ids.filter(Boolean))];

  for (const id of uniqueIds) {
    if (live.closed) return;
    try {
      const res = await raceTimeout(
        fetch(exportUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ session: id }),
        }),
        timeout,
      );
      if (!res || res === TIMEOUT || !res.ok) continue;
      const reply = await res.json();
      const dlUrl = resolveWebUrl(reply?.url);
      if (!dlUrl) continue;
      const zipRes = await raceTimeout(
        fetch(dlUrl, {
          headers: { Authorization: `Bearer ${token}` },
        }),
        timeout,
      );
      if (!zipRes || zipRes === TIMEOUT || !zipRes.ok) continue;
      const zipBuf = await zipRes.arrayBuffer();
      if (!zipBuf || !zipBuf.byteLength) continue;
      const now = Date.now();
      await saveBrowserTrashItem(
        {
          id: `${id}:${now}:${++seq}`,
          sessionId: id,
          title: titleOf(ctx, id) || ctx.text('ask.unknown'),
          deletedAt: now,
          size: zipBuf.byteLength,
          turns: turnsOf(ctx, id),
          zip: zipBuf,
        },
        maxItems,
      );
    } catch {
      // 静默跳过，不阻断原删除
    }
  }
}

/** 字节数组编码为标准 base64。 @param {Uint8Array} bytes */
function bytesToBase64(bytes) {
  if (typeof (/** @type {any} */ (bytes)).toBase64 === 'function') {
    return /** @type {any} */ (bytes).toBase64();
  }
  /** @type {string[]} */
  const chunks = [];
  for (let i = 0; i < bytes.length; i += 0x2000) {
    chunks.push(String.fromCharCode(...bytes.subarray(i, i + 0x2000)));
  }
  return btoa(chunks.join(''));
}

/**
 * 浏览器模式恢复：读取 ZIP ArrayBuffer，经 `blob.open -> blob.write -> blob.close` 上传后调用 `session.import`。
 * @param {any} ctx @param {string} id
 */
async function restoreBrowserTrashItem(ctx, id) {
  const item = await getBrowserTrashItem(id);
  if (!item?.zip) throw new Error('missing_archive');
  const bytes = item.zip instanceof Uint8Array ? item.zip : new Uint8Array(item.zip);
  const timeout = rpcTimeoutMs(ctx, BLOB_PUT_TIMEOUT_MS);
  const fileName = `${String(item.title || id).replace(/[/\\:*?"<>|]/g, '_')}.zip`;

  const openRes = await callCore(ctx, 'blob.open', { name: fileName, size: bytes.byteLength }, timeout);
  const uploadId = openRes?.upload ?? openRes?.id ?? openRes?.handle ?? openRes?.blob;
  if (!uploadId) throw new Error('blob_open_failed');

  for (let offset = 0; offset < bytes.length; offset += TRASH_CHUNK_BYTES) {
    const chunk = bytesToBase64(bytes.subarray(offset, offset + TRASH_CHUNK_BYTES));
    await callCore(ctx, 'blob.write', { upload: uploadId, offset, data: chunk }, timeout);
  }

  const closeRes = await callCore(ctx, 'blob.close', { upload: uploadId }, timeout);
  const blobId = closeRes?.blob ?? closeRes?.id ?? openRes?.blob ?? uploadId;
  const importRes = await callCore(ctx, 'session.import', { blob: blobId }, timeout);
  await deleteBrowserTrashItem(id);
  const restoredSessionId = String(
    importRes?.main ??
      importRes?.session ??
      (Array.isArray(importRes?.sessions) ? importRes.sessions[0] : '') ??
      item.sessionId ??
      '',
  ).trim();
  return { ...item, restoredSessionId };
}

/** 将核心 `trash.list` 返回的单条记录规范化为与浏览器回收站一致的条目结构。 @param {any} ctx @param {any} row */
function normalizeNativeTrashItem(ctx, row) {
  const id = String(row?.session ?? '').trim();
  const parsedTime = Date.parse(String(row?.deleted_at ?? ''));
  return {
    id,
    sessionId: id,
    title: String(row?.title || row?.preview || '').trim() || ctx.text('ask.unknown'),
    deletedAt: Number.isFinite(parsedTime) ? parsedTime : 0,
    size: Number(row?.bytes) || 0,
    turns: 0,
    parent: row?.parent ? String(row.parent) : '',
    children: Math.max(0, Number(row?.children) || 0),
  };
}

/** 原生回收站存储适配层（直连核心 `trash.list` / `trash.restore` / `trash.purge` / `trash.clear`）。 */
const nativeTrashStore = {
  /** @param {any} ctx */
  async listWithMeta(ctx) {
    const res = await callCore(ctx, 'trash.list', {}, rpcTimeoutMs(ctx, LIST_TIMEOUT_MS));
    if (!res || !Array.isArray(res.sessions)) throw new Error('native_trash_unsupported');
    const items = res.sessions.map((/** @type {any} */ row) => normalizeNativeTrashItem(ctx, row)).filter((/** @type {any} */ x) => x.id);
    const keepDays = Number(res.keep_days) > 0 ? Math.floor(Number(res.keep_days)) : 0;
    return { items, keepDays };
  },
  /** @param {any} ctx */
  async list(ctx) {
    const { items } = await nativeTrashStore.listWithMeta(ctx);
    return items;
  },
  /** @param {any} ctx @param {string} id */
  async restore(ctx, id) {
    let res;
    try {
      res = await callCore(ctx, 'trash.restore', { session: id }, rpcTimeoutMs(ctx, LIST_TIMEOUT_MS));
    } catch (err) {
      const code = String(err?.code ?? '');
      if (code === 'unknown_method' || /unknown_method/i.test(why(err))) {
        res = await callCore(ctx, 'session.restore', { session: id }, rpcTimeoutMs(ctx, LIST_TIMEOUT_MS));
      } else {
        throw err;
      }
    }
    const rawIds = Array.isArray(res?.sessions)
      ? res.sessions
      : Array.isArray(res?.restored)
        ? res.restored
        : [];
    const restoredIds = rawIds.length ? rawIds.map(String) : [id];
    return {
      restoredSessionId: String(res?.session || restoredIds[0] || id).trim(),
      restoredIds,
    };
  },
  /** @param {any} ctx @param {string} id */
  async remove(ctx, id) {
    const res = await callCore(ctx, 'trash.purge', { session: id }, rpcTimeoutMs(ctx, LIST_TIMEOUT_MS));
    const removedIds = Array.isArray(res?.sessions) && res.sessions.length ? res.sessions.map(String) : [id];
    return { removed: Number(res?.removed) || removedIds.length, removedIds };
  },
  /** @param {any} ctx */
  async clear(ctx) {
    const res = await callCore(ctx, 'trash.clear', {}, rpcTimeoutMs(ctx, LIST_TIMEOUT_MS));
    const rawFailed = res?.failed;
    const failedCount =
      typeof rawFailed === 'number'
        ? Math.max(0, rawFailed)
        : Array.isArray(rawFailed)
          ? rawFailed.length
          : 0;
    const failedDetail = Array.isArray(rawFailed)
      ? rawFailed.map((/** @type {any} */ f) => `${f.session}: ${f.error}`).join('; ')
      : '';
    return {
      removed: Number(res?.removed) || 0,
      failedCount,
      failedDetail,
    };
  },
};

/**
 * 探测当前连接的核心是否支持原生会话回收站 RPC（`trash.list`）。
 * 支持时缓存为 `'native'`（跳过删前 `/export` ZIP 备份），不支持或返回非预期结构时自动回退 `'browser'`。
 * @param {any} ctx @param {any} live @param {boolean} [force]
 * @returns {Promise<'native'|'browser'>}
 */
async function probeNativeTrash(ctx, live, force = false) {
  if (!force && live?.trashMode) return live.trashMode;
  if (!force && live?.trashProbe) return live.trashProbe;
  if (typeof ctx?.core?.request !== 'function') {
    if (live) live.trashMode = 'browser';
    return 'browser';
  }
  const task = (async () => {
    try {
      const res = await callCore(ctx, 'trash.list', {}, rpcTimeoutMs(ctx, LIST_TIMEOUT_MS));
      if (res && Array.isArray(res.sessions)) {
        if (live) {
          live.trashMode = 'native';
          live._probedNativeItems = res.sessions
            .map((/** @type {any} */ row) => normalizeNativeTrashItem(ctx, row))
            .filter((/** @type {any} */ x) => x.id);
          live._probedNativeKeepDays = Number(res.keep_days) > 0 ? Math.floor(Number(res.keep_days)) : 0;
        }
        if (!live?.closed) syncSideCardIdle(ctx, live);
        return /** @type {'native'} */ ('native');
      }
    } catch {
      // 核心返回 unknown_method 或其他不支持错误时静默回退浏览器 IndexedDB 模式
    }
    if (live) {
      live.trashMode = 'browser';
      live._probedNativeItems = null;
    }
    return /** @type {'browser'} */ ('browser');
  })();
  if (live) live.trashProbe = task;
  try {
    return await task;
  } finally {
    if (live && live.trashProbe === task) live.trashProbe = null;
  }
}

/** 浏览器回收站存储适配层（IndexedDB 回退方案，供未开启原生回收站的核心使用）。 */
const browserTrashStore = {
  isAvailable: hasIndexedDb,
  list: listBrowserTrash,
  get: getBrowserTrashItem,
  save: saveBrowserTrashItem,
  remove: deleteBrowserTrashItem,
  clear: clearBrowserTrash,
  restore: restoreBrowserTrashItem,
};

/** 宿主是否支持从插件直接切到指定会话。 @param {any} ctx */
function canOpenSession(ctx) {
  const s = ctx?.sessions;
  return Boolean(
    s &&
      (typeof s.open === 'function' ||
        typeof s.select === 'function' ||
        typeof s.activate === 'function' ||
        typeof s.focus === 'function'),
  );
}

/** 尝试调用宿主 `ctx.sessions` 切到恢复出来的会话。 @param {any} ctx @param {string} sessionId */
function openRestoredSession(ctx, sessionId) {
  if (!sessionId) return false;
  const s = ctx?.sessions;
  if (!s) return false;
  for (const fn of ['open', 'select', 'activate', 'focus']) {
    if (typeof s[fn] === 'function') {
      try {
        s[fn](sessionId);
        return true;
      } catch {
        // 忽略单个入口异常，继续尝试其他可用方法
      }
    }
  }
  return false;
}

/** 格式化字节数。 @param {number} bytes */
function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n <= 0) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

/** 格式化删除时间。 @param {number} ts */
function formatTrashTime(ts) {
  if (!ts || !Number.isFinite(ts)) return '';
  try {
    const d = new Date(ts);
    const pad = (/** @type {number} */ n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  } catch {
    return '';
  }
}

/**
 * 打开「会话回收站」弹窗（纯浏览器 IndexedDB）：
 * - 复用 `inertOthers`、焦点陷阱、`isComposing` Esc 防误关、遮罩拖选防误关
 * - 支持按标题搜索过滤、恢复并快捷打开、单条彻底删除以及二次确认清空
 * @param {any} ctx @param {any} live
 */
function openTrash(ctx, live) {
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
  const tag = `sc-trash-${++seq}`;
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
