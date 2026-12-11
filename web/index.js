// @ts-check
// 这个文件干什么：给网页界面里删会话的三处入口套一层「确认 + 后台回顾」。
// 左栏 Sidebar.removeAll、「全部会话」那一页 SessionsPage.remove、删项目 App.deleteProject 被包住：
// 开关开着，会话先弹一个自己画的框：框里第一行是「删除前先回顾」开关，默认开着（清单里有能写的库时），
// 下面选回顾写进哪个知识库（项目本身已有内置确认，不再弹）。关掉开关就隐藏「回顾到」，点删除直接删，
// 不导出、不调模型、不写库，也不建后台任务；关掉时选好的库留着，再打开还是那个库。
// 一个能写的库都没有时开关禁用、默认关，旁边写一句为什么。没有可写库时删项目也退化成同一个确认框。
// 点「删除」以后大框立刻关掉，回顾放到后台任务里顺序跑：模型把会话总结成文章写进知识库，
// 写成功了才调用原来的方法把会话删掉；回顾失败、取消、超时、任何一步报错都不删（fail-closed）。
// 后台任务的进度是一条贴在左下角（照着左栏的宽度）的小条：运行中、可展开、可取消，失败变红并可重试，
// 成功后变成「已回顾 N 篇到 <库名>」+「查看」只读预览。
// 开关关着、或者类/方法/import 找不到，就原样调用，删除行为和没装这个包一样。
// 页面刷新、关闭时后台任务丢了不算错：会话没删、文章可能写了也可能没写，代码里绝不因此调原方法。
// 停用、卸载时把原型方法、按键监听、还挂着的框、小条和预览都收回。
// 设置（开关、默认库、模型档位）挂在「设置 → 软件包 → 本包」那一页，也有独立的一页，用自己画的下拉顶掉清单自动画的行。

/** 三个删除入口（网页里的类、方法）；只动态 import 这些文件，不改网页自己的模块和 DOM。
 * 网页把包挂在 `/t/<票据>/<包id>/index.js`：从那里退三层就是站根；子路径反代 `/miyu/t/...` 退三层是 `/miyu/`。
 * 所以下面写 `../../../src/ui/...`，不在代码里硬写 `/src` 这种根路径。 */
const ENTRIES = [
  { path: '../../../src/ui/sidebar.js', name: 'Sidebar', method: 'removeAll' },
  { path: '../../../src/ui/sessions-page.js', name: 'SessionsPage', method: 'remove' },
  // 删项目会自己算要删哪些会话、直接调 sidebar.on.removeMany，绕过上面两处；项目本身已经有内置确认，这里只回顾、不再弹确认框
  { path: '../../../src/ui/app.js', name: 'App', method: 'deleteProject', project: true },
];

/** 原型方法上打的记号：同一个页面里万一加载两次，不叠第二层 */
const MARK = Symbol.for('miyu.session-confirm.wrapped');

/** 回顾等模型最多等多久（毫秒）。核心的 model.call 不设超时，包自己控；测试可以用 ctx.config.archive_timeout_ms 调小 */
const ARCHIVE_TIMEOUT_MS = 120000;

/** 读知识库清单最多等多久（毫秒）；读不出来就只让当场新建 */
const LIST_TIMEOUT_MS = 8000;

/** 一次回顾写出来的文档放在库里这一层下面 */
const FOLDER = 'summaries';

/** 下拉里「新建一个知识库…」的值；设置里的默认库也可以存它 */
const NEW = '__new__';

/** 新建知识库时预填的名字最多几个字（按字符数，不切坏多字节字符） */
const PREFILL_MAX = 40;

/** 发给模型的正文最多多少 UTF-8 字节；超了就截最近一段，并在文章开头注明 */
const RECORD_MAX_BYTES = 200 * 1024;

/** 超长会话的退路：先最近 200 轮，还超过 512 KiB 就一轮一轮减半（200 → 100 → 50 → 20）；都太长才报错 */
const FALLBACK_TURNS = [200, 100, 50, 20];

/** 新建知识库撞名时最多试几次（基名 + -2 … -5） */
const KB_TRIES = 5;

/** 成功以后小条停多久自动收起（毫秒）；取消的早一点收 */
const SUCCESS_HIDE_MS = 60000;
const CANCELED_HIDE_MS = 8000;

/** 「这个会话正在回顾」这类提示停多久（毫秒） */
const HINT_HIDE_MS = 4000;

/** model.call 超时的记号：和模型的正常回答区分开 */
const TIMEOUT = Symbol('session-confirm.timeout');

/** 弹框、小条、预览各一个 id，同一页开两次也不撞 */
let seq = 0;

/** 出错原因写成一句给人看的字。 @param {any} err */
const why = (err) => (err instanceof Error ? err.message : String(err));

/** 按这个模块自己的地址拼绝对地址：`/t/票据/包id/` 退三层到站根，子路径反代也对；拼不出来退回原来的写法。 @param {string} path */
function urlOf(path) {
  try {
    return new URL(path, import.meta.url).href;
  } catch {
    return path;
  }
}

/**
 * 说一句。用户看得到的字全部在清单 text 里（`warn.prefix` 是统一前缀）。
 * 只写控制台：这个包没有 inject composer，输入框那条路拿不到，不再留一个永远走不到的分支。
 * @param {any} ctx @param {string} reason
 */
function warn(ctx, reason) {
  console.warn(ctx.text('warn.prefix', { reason }));
}

/**
 * 包的入口。
 * @param {any} ctx
 */
export function apply(ctx) {
  /** 这一次加载留下的东西：正在显示的框和预览（关掉函数）、包过的原型方法（撤回函数）、小条和后台任务 */
  const live = {
    dialogs: /** @type {Set<() => void>} */ (new Set()),
    undo: /** @type {(() => void)[]} */ ([]),
    closed: false,
    strip: /** @type {any} */ (null),
    task: /** @type {any} */ (null),
    queue: /** @type {any[]} */ ([]),
    running: false,
  };
  // 停用、卸载：还挂着的框当作「取消」，后台任务停下（不删），小条和预览拿掉，原型方法和按键监听都收回
  ctx.effect(() => () => {
    live.closed = true;
    for (const cancel of [...live.dialogs]) {
      try {
        cancel();
      } catch {
        // 单个框收不回去不耽误别的
      }
    }
    live.dialogs.clear();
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
    mountSettings(ctx);
  } catch (err) {
    warn(ctx, ctx.text('warn.settings_failed', { why: why(err) }));
  }
  wrapEntries(ctx, live).catch((err) => warn(ctx, ctx.text('warn.entries_failed', { why: why(err) })));
}

/**
 * 设置：本包的设置项自己画控件，挂两处：
 * - `settings.section`（多一页，页名叫「删除会话」）：真正在设置页左侧列表里显示、能点进去的那一页。
 *   带 `[web] dir` 的包会被「软件包」列表排除，也不会走 `settings.package` 那个挂载位，所以交互必须靠这一页。
 * - `settings.package`（`keys: ['ask','kb','model']`）：留着不依赖；真页面上它不显示，不重复渲染同一组控件。
 * 两处用同一个 `settingsBlock`，控件形状一致：总开关、默认知识库下拉（`kb.list` 排掉只读库）、模型档位下拉 + 自定义输入。
 * @param {any} ctx
 */
function mountSettings(ctx) {
  const settingsBlock = (/** @type {any} */ kit) => {
    const askControl = kit.toggle(ctx.config?.ask !== false, (/** @type {boolean} */ next) => {
      return saveSetting(ctx, kit, { ask: next });
    });
    const askRow = kit.row({ name: ctx.text('setting.name'), desc: ctx.text('setting.desc'), control: askControl });

    // 知识库的选项要问核心（kb.list），render 是同步的：先放一行占位，问到了再换成下拉
    const kbBox = document.createElement('div');
    kbBox.className = 'sc-pick';
    kbBox.append(note(ctx.text('setting.kb.loading')));
    fillSettingKb(ctx, kit, kbBox, String(ctx.config?.kb ?? '').trim()).catch((err) => {
      warn(ctx, ctx.text('warn.settings_failed', { why: why(err) }));
    });
    const kbRow = kit.row({ name: ctx.text('setting.kb.name'), desc: ctx.text('setting.kb.desc'), control: kbBox });

    const modelControl = modelPicker(ctx, kit);
    const modelRow = kit.row({ name: ctx.text('setting.model.name'), desc: ctx.text('setting.model.desc'), control: modelControl });

    return kit.group(ctx.text('page.title'), askRow, kbRow, modelRow);
  };

  ctx.slots.mount('settings.section', {
    id: 'session-confirm',
    name: ctx.text('page.title'),
    render: settingsBlock,
  });
  ctx.slots.mount('settings.package', {
    id: 'session-confirm',
    key: ctx.id,
    keys: ['ask', 'kb', 'model'],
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
 * 设置页的知识库下拉：选项来自 kb.list，排掉随包的（package）和挂载的（mount）只读库。
 * 设置里存的那个不在能写的清单里时，照第一个能写的当默认，并在下面写一句它去哪了，不悄悄换掉。
 * @param {any} ctx @param {any} kit @param {HTMLElement} box @param {string} current
 */
async function fillSettingKb(ctx, kit, box, current) {
  let bases = [];
  try {
    bases = await listBases(ctx);
  } catch (err) {
    warn(ctx, ctx.text('warn.list_failed', { why: why(err) }));
    box.replaceChildren(note(ctx.text('setting.kb.load_failed')));
    return;
  }
  try {
    const writable = new Set(bases.map((b) => b.id));
    let saved = String(current ?? '').trim();
    // 空的和 __new__ 都算「新建」；设置里那个库不在了也落回新建（下面写一句它去哪了）
    let shown = saved === '' || saved === NEW || !writable.has(saved) ? NEW : saved;
    /** 下拉换了一项以后重画一次按钮上的字（设置页的下拉是按钮，不是原生 select） */
    const paint = () => {
      const select = kit.select(
        [{ value: NEW, name: ctx.text('archive.new_kb') }, ...bases.map((b) => ({ value: b.id, name: b.name }))],
        shown,
        async (/** @type {string} */ picked) => {
          const ok = await saveSetting(ctx, kit, { kb: picked });
          if (ok) {
            shown = picked;
            saved = picked;
          }
          paint();
          return ok;
        },
      );
      box.replaceChildren(select);
      if (shown === NEW) box.append(note(ctx.text('setting.kb.new_note')));
      if (saved && saved !== NEW && !writable.has(saved)) box.append(note(ctx.text('setting.kb.missing', { kb: saved })));
      if (!bases.length) box.append(note(ctx.text('setting.kb.none')));
    };
    paint();
  } catch (err) {
    warn(ctx, ctx.text('warn.list_failed', { why: why(err) }));
    box.replaceChildren(note(ctx.text('setting.kb.load_failed')));
  }
}

/**
 * 模型档位：下拉（留空 = 对话模型、三档、自定义…）加一个自定义输入框。
 * 设置里的值不是那三档也不是空的，就选「自定义…」并把值填进输入框。
 * 下拉是设置页的按钮式控件，选完重画一次，按钮上的字才跟着换。
 * @param {any} ctx @param {any} kit
 */
function modelPicker(ctx, kit) {
  const box = document.createElement('div');
  box.className = 'sc-pick';
  const custom = '__custom__';
  const isTier = (/** @type {string} */ value) => value === '@lite' || value === '@normal' || value === '@flagship';
  let current = String(ctx.config?.model ?? '').trim();
  let shown = current;
  const customInput = kit.text(isTier(current) ? '' : current, ctx.text('setting.model.custom_hint'), async (/** @type {string} */ text) => {
    const model = String(text).trim();
    const ok = await saveSetting(ctx, kit, { model });
    if (ok) {
      current = model;
      shown = model;
    }
    paint();
    return ok;
  });

  /** 下拉选了一项：自定义只露出输入框，档位和留空写进设置；无论哪种都重画下拉的按钮字 */
  async function pick(/** @type {string} */ picked) {
    if (picked === custom) {
      shown = custom;
      paint();
      try {
        customInput.focus({ preventScroll: true });
      } catch {
        // 聚焦不了也不耽误选自定义
      }
      return false;
    }
    const ok = await saveSetting(ctx, kit, { model: picked });
    shown = ok ? picked : current;
    if (ok) {
      current = picked;
      customInput.value = '';
    }
    paint();
    return ok;
  }

  const paint = () => {
    const isCustom = shown !== '' && !isTier(shown);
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
    customInput.hidden = !isCustom;
    box.replaceChildren(select, customInput);
  };

  paint();
  return box;
}

/**
 * 存一项设置（只发改了这一项，别的项由 packages.set 按项合）。
 * @param {any} ctx @param {any} kit @param {Record<string, any>} patch
 * @returns {Promise<boolean>}
 */
async function saveSetting(ctx, kit, patch) {
  try {
    await ctx.packages.set(ctx.id, { config: patch });
    return true;
  } catch (err) {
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
 * import 失败以后再说清楚一点：文件取不取得到、是 404 还是别的。多问一次只在失败时。
 * @param {any} ctx @param {string} url @param {any} err
 */
async function importReason(ctx, url, err) {
  let detail = '';
  try {
    if (typeof fetch !== 'function') throw new Error(ctx.text('warn.no_fetch'));
    const got = await fetch(url, { cache: 'no-store' });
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
 * 一个个入口包起来：找不到类或方法、import 失败的那一处只 warn 一句、不包，别的地方照常。
 * @param {any} ctx @param {any} live
 */
async function wrapEntries(ctx, live) {
  for (const entry of ENTRIES) {
    const url = urlOf(entry.path);
    /** @type {any} */
    let mod;
    try {
      mod = await import(url);
    } catch (err) {
      warn(ctx, await importReason(ctx, url, err));
      continue;
    }
    // import 还没回来这个包就停了：别再包上去
    if (live.closed) return;
    try {
      const proto = mod?.[entry.name]?.prototype;
      const original = proto?.[entry.method];
      if (typeof original !== 'function') {
        warn(ctx, ctx.text('warn.missing_method', { name: entry.name, method: entry.method, url }));
        continue;
      }
      if (original[MARK]) continue;
      const wrapped = function (/** @type {any[]} */ ...args) {
        // 已经收回了、开关关着：原样调用，一点都不介入
        if (live.closed) return original.apply(this, args);
        if (!askOn(ctx)) return original.apply(this, args);
        if (entry.project) {
          const ids = projectIds(this, args[0]);
          // 读不到索引（null）不等于没有会话：按失败处理，不删；界面也说一句，别让用户以为点了没反应
          if (ids === null) {
            const msg = ctx.text('warn.project_unknown');
            warn(ctx, msg);
            try {
              this.composer?.say?.(msg);
            } catch {
              // 提示发不出去：warn 已经写过了
            }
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
        const wanted = Array.isArray(args[0]) ? args[0] : null;
        if (!wanted || !wanted.length) return original.apply(this, args);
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
        const callArgs = ids.length === wanted.length ? args : [ids, ...args.slice(1)];
        return askAndStart(ctx, live, ids, () => original.apply(this, callArgs));
      };
      wrapped[MARK] = true;
      proto[entry.method] = wrapped;
      live.undo.push(() => {
        // 只有最上面那层还是自己的才还原（别把后面别人包的盖掉）
        if (proto[entry.method] === wrapped) proto[entry.method] = original;
      });
    } catch (err) {
      warn(ctx, ctx.text('warn.wrap_failed', { url, why: why(err) }));
    }
  }
}

/**
 * 删项目时它会删哪些会话（和 App.deleteProject 里的算法一样：项目里的顶层、非一次性会话）。
 * 索引读不出来时交回 `null`（不知道有没有），调用方按失败处理；真的一个都没有才交回 `[]`。
 * @param {any} app @param {any} project
 * @returns {string[]|null}
 */
function projectIds(app, project) {
  try {
    const all = app?.store?.index?.all?.();
    if (!Array.isArray(all)) return null;
    return all
      .filter((/** @type {any} */ e) => e && e.project === project && !e.parent && !e.oneshot && typeof e.session === 'string')
      .map((/** @type {any} */ e) => e.session);
  } catch {
    return null;
  }
}

/**
 * 问一句（选好回顾到哪），确认以后立刻关框、把回顾放进后台任务；框画不出来就当作取消（fail-closed）。
 * 开关关掉时（`choice.review === false`）不建任务、不出小条，直接调原方法。
 * @param {any} ctx @param {any} live @param {string[]} ids @param {() => any} run
 * @param {boolean} [project] 删项目退化出来的确认框：文案按「项目」说
 */
async function askAndStart(ctx, live, ids, run, project = false, projectName = '') {
  let choice = null;
  try {
    choice = await openAsk(ctx, live, { ids, project, projectName });
  } catch (err) {
    warn(ctx, ctx.text('warn.dialog_failed', { why: why(err) }));
    return undefined;
  }
  if (!choice) return undefined;
  if (choice.review === false) return run();
  try {
    enqueue(ctx, live, { ids, choice, run, project });
  } catch (err) {
    // 小条画不出来就不回顾（也不删）：宁可什么都没发生，也不让删除脱离用户的视线
    warn(ctx, ctx.text('warn.strip_failed', { why: why(err) }));
  }
  return undefined;
}

/**
 * 删项目：项目那边已经有内置确认，有可写的库时这里不再弹框，用默认库回顾，成功才调用原方法（它自己删会话和项目）。
 * 一个能写的库都没有（清单读不出来也算）时退化成同一个确认框：开关默认关（没有可写库），能当场新建库的话打开就能回顾。
 * 框画不出来、或者小条画不出来，就停下，项目不删（fail-closed）。
 * @param {any} ctx @param {any} live @param {string[]} ids @param {any} app @param {any[]} args @param {any} original
 */
async function startProject(ctx, live, ids, app, args, original) {
  const projectName = projectNameOf(app, args[0]);
  let choice = null;
  try {
    choice = await defaultChoice(ctx, projectName);
  } catch (err) {
    warn(ctx, ctx.text('warn.list_failed', { why: why(err) }));
  }
  if (!choice) {
    // 没有可写的库：退化成同一个确认框，开关默认关（没有可写库），能新建库的话打开开关就能回顾
    return askAndStart(ctx, live, ids, () => original.apply(app, args), true, projectName);
  }
  try {
    enqueue(ctx, live, { ids, choice, run: () => original.apply(app, args), project: true });
  } catch (err) {
    const reason = why(err);
    warn(ctx, ctx.text('warn.strip_failed', { why: reason }));
    try {
      app.composer?.say?.(ctx.text('warn.not_deleted', { why: reason }));
    } catch {
      // 同上
    }
  }
  return undefined;
}

/**
 * 删项目时默认写进哪个库：设置里选的是具体库、又还能写，就照那个库；
 * 设置是空的、`__new__`，或者那个库不在了，就每次新建一个（名字用项目名，拿不到用日期）。一个能写的库都没有时交回 null。
 * @param {any} ctx @param {string} [projectName]
 * @returns {Promise<{review: true, mode: 'existing', kb: string, label: string}|{review: true, mode: 'new', name: string, taken: string[]}|null>}
 */
async function defaultChoice(ctx, projectName = '') {
  const bases = await listBases(ctx);
  const want = String(ctx.config?.kb ?? '').trim();
  if (!want || want === NEW) {
    if (!bases.length) return null;
    return { review: true, mode: 'new', name: suggestedName(ctx, [], projectName), taken: bases.map((b) => b.id) };
  }
  const pick = bases.find((b) => b.id === want) ?? bases[0];
  return pick ? { review: true, mode: 'existing', kb: pick.id, label: pick.name } : null;
}

/**
 * 项目叫什么（拿不到交回空串）。删项目的入口只收到项目编号，名字在项目表里。
 * @param {any} app @param {any} id
 */
function projectNameOf(app, id) {
  try {
    const project = app?.store?.projects?.get?.(id);
    return typeof project?.name === 'string' ? project.name.trim() : '';
  } catch {
    return '';
  }
}

/**
 * 知识库清单：只要写得了的（随包的 package、挂载进来的 mount 都是只读，排掉）。
 * 核心不回答时最多等 LIST_TIMEOUT_MS：超时按失败抛出去，调用方显示「读不出来」或退化成确认框，不静默挂起。
 * @param {any} ctx
 * @returns {Promise<{id: string, name: string}[]>}
 */
async function listBases(ctx) {
  const got = await raceTimeout(ctx.core.request('kb.list', {}), listTimeoutMs(ctx), () => TIMEOUT);
  if (got === TIMEOUT) throw Object.assign(new Error('timeout'), { data: { reason: 'timeout' } });
  return normalizeBases(got);
}

/**
 * kb.list 的回应 → 能写的库（排掉 package、mount）。
 * @param {any} got
 * @returns {{id: string, name: string}[]}
 */
function normalizeBases(got) {
  const bases = Array.isArray(got?.bases) ? got.bases : [];
  return bases
    .filter((/** @type {any} */ b) => b && typeof b.id === 'string' && b.id && !b.package && !b.mount)
    .map((/** @type {any} */ b) => ({ id: b.id, name: typeof b.name === 'string' && b.name.trim() ? b.name.trim() : b.id }));
}

// —— 后台任务：一个接一个跑，成功才调原方法删除；取消/失败都不删 ——

/**
 * 现在有任务占着的会话编号（正在跑的和排队等着的一起算）。
 * @param {any} live
 * @returns {Set<string>}
 */
function activeIds(live) {
  const set = new Set();
  for (const task of [live.task, ...live.queue]) {
    if (!task) continue;
    for (const id of task.ids) set.add(id);
  }
  return set;
}

/**
 * 排一个后台任务；小条在任务开始时才接过来，前面那个任务的「已回顾」不会被立刻盖掉。
 * @param {any} ctx @param {any} live
 * @param {{ids: string[], choice: any, run: () => any, project?: boolean}} opts
 */
function enqueue(ctx, live, opts) {
  if (live.closed) return;
  ensureStrip(ctx, live);
  const ids = [...new Set(opts.ids)];
  /** @type {any} */
  const task = {
    ids,
    choice: opts.choice,
    run: opts.run,
    project: opts.project === true,
    canceled: false,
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
  paintStrip(ctx, live);
  void pump(ctx, live);
}

/**
 * 队列往前推：一次只跑一个任务，跑完再跑下一个。
 * @param {any} ctx @param {any} live
 */
async function pump(ctx, live) {
  if (live.running || live.closed) return;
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
    // 后台任务自己的意外错误：不删，只 warn（fail-closed）
    warn(ctx, ctx.text('warn.strip_failed', { why: why(err) }));
  } finally {
    live.task = null;
    live.running = false;
  }
  if (!live.closed) void pump(ctx, live);
}

/**
 * 跑一个任务：回顾 → 成功就调原方法删 → 小条变成「已回顾」；取消变「已取消」；失败变红、可重试。
 * 开关关掉的选择不进这个队列（askAndStart 里直接调原方法）；真进来了也只删、不回顾。
 * @param {any} ctx @param {any} live @param {any} task
 */
async function runTask(ctx, live, task) {
  if (live.closed) return;
  if (task.choice?.review === false) {
    try {
      await task.run?.();
    } finally {
      if (!live.closed) removeStrip(live);
    }
    return;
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
  if (task.canceled) {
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
  try {
    await task.run?.();
  } catch (err) {
    warn(ctx, ctx.text('warn.delete_failed', { why: why(err) }));
    showFailView(ctx, live, task, { key: 'other', detail: why(err) }, 'archive.delete_failed');
    return;
  }
  showDone(ctx, live, task);
}

/**
 * archive 的进度钩子：改哪一轮的状态就重画小条（取消以后不再画成运行中）。
 * @param {any} ctx @param {any} live @param {any} task
 */
function hooksFor(ctx, live, task) {
  const find = (/** @type {string} */ id) => task.rounds.find((/** @type {any} */ r) => r.id === id);
  return {
    isCanceled: () => task.canceled || live.closed,
    onStep: () => {},
    /** @param {string} phase @param {string} id */
    onPhase: (phase, id) => {
      const round = find(id);
      if (round) round.state = phase;
      task.phase = phase;
      paintBusy(ctx, live, task);
    },
    /** @param {{id: string, title: string, kb: string, text: string}} art */
    onArticle: (art) => {
      task.articles.push(art);
      const round = find(art.id);
      if (round) round.state = 'done';
      paintBusy(ctx, live, task);
    },
  };
}

/**
 * 用户点「取消」：当前任务在下一个检查点停手，排队的也一起取消；不写库、不删。
 * @param {any} ctx @param {any} live @param {any} [task]
 */
function cancelTasks(ctx, live, task) {
  const current = task ?? live.task;
  if (current) current.canceled = true;
  for (const queued of live.queue) queued.canceled = true;
  live.queue.length = 0;
  if (current && live.strip) {
    live.strip.view = {
      state: 'busy',
      text: ctx.text('archive.strip.canceling'),
      phase: '',
      why: '',
      buttons: [],
    };
    paintStrip(ctx, live);
  }
}

/** 失败以后点「重试」：把同一个任务放回队首，已经写完的会话不重复写。 @param {any} ctx @param {any} live @param {any} task */
function retryTask(ctx, live, task) {
  if (live.closed) return;
  task.canceled = false;
  live.queue.unshift(task);
  void pump(ctx, live);
}

/**
 * 失败那一屏：小条变红，写清原因（沿用 whyText），给「重试」「关闭」；不删。
 * @param {any} ctx @param {any} live @param {any} task @param {{key?: string, detail?: string}} res @param {string} [headlineKey]
 */
function showFailView(ctx, live, task, res, headlineKey) {
  if (Array.isArray(task?.rounds)) {
    const stuck = task.rounds.find((/** @type {any} */ r) => r.state !== 'done' && r.state !== 'canceled');
    if (stuck) stuck.state = 'failed';
  }
  const project = task?.project === true;
  const strip = ensureStrip(ctx, live);
  strip.task = task ?? null;
  strip.view = {
    state: 'failed',
    text: ctx.text(headlineKey ?? (project ? 'archive.failed_title_project' : 'archive.failed_title')),
    phase: '',
    why: whyText(ctx, res),
    buttons: task
      ? [stripButton(ctx, ctx.text('archive.retry'), '', () => retryTask(ctx, live, task)), stripButton(ctx, ctx.text('button.close'), '', () => removeStrip(live))]
      : [stripButton(ctx, ctx.text('button.close'), '', () => removeStrip(live))],
  };
  paintStrip(ctx, live);
}

/** 成功：小条说写了几篇、写到哪个库，给「查看」「关闭」，60 秒后自动收起。 @param {any} ctx @param {any} live @param {any} task */
function showDone(ctx, live, task) {
  const strip = ensureStrip(ctx, live);
  strip.task = task;
  const label = task.choice?.label || task.kb || '';
  strip.view = {
    state: 'done',
    text: ctx.text('archive.strip.done', { count: task.ids.length, kb: label }),
    phase: '',
    why: '',
    buttons: [
      stripButton(ctx, ctx.text('archive.strip.view'), '', () => openView(ctx, live, task)),
      stripButton(ctx, ctx.text('button.close'), '', () => removeStrip(live)),
    ],
  };
  setHideTimer(ctx, live, SUCCESS_HIDE_MS);
  paintStrip(ctx, live);
}

/** 已取消：会话没删；展开还能看到每一轮停在哪；早一点自动收起。 @param {any} ctx @param {any} live @param {any} [task] */
function showCanceled(ctx, live, task) {
  const strip = ensureStrip(ctx, live);
  strip.task = task ?? null;
  strip.view = {
    state: 'canceled',
    text: ctx.text('archive.strip.canceled'),
    phase: '',
    why: '',
    buttons: [stripButton(ctx, ctx.text('button.close'), '', () => removeStrip(live))],
  };
  setHideTimer(ctx, live, CANCELED_HIDE_MS);
  paintStrip(ctx, live);
}

// —— 左栏底部那条进度小条 ——

/**
 * 小条多宽：照着左栏的实际宽度（元素，其次 CSS 变量 `--left-w`），都拿不到就用 260px；
 * 窗口窄时最多占 60%（不盖满屏），最小 180px。
 * @returns {number}
 */
function stripWidth() {
  let width = 0;
  try {
    const bar = typeof document.querySelector === 'function' ? document.querySelector('.sidebar') : null;
    if (bar && typeof bar.getBoundingClientRect === 'function') width = bar.getBoundingClientRect().width || 0;
    if (!width) {
      const shell = typeof document.querySelector === 'function' ? document.querySelector('.app-shell') : null;
      if (shell && typeof getComputedStyle === 'function') {
        width = parseFloat(getComputedStyle(shell).getPropertyValue('--left-w')) || 0;
      }
    }
  } catch {
    width = 0;
  }
  const view = Number(globalThis.window?.innerWidth) || 1024;
  const most = Math.max(180, Math.round(view * 0.6));
  return Math.round(Math.min(width > 0 ? width : 260, most));
}

/** 把宽度重新量一遍。 @param {any} strip */
function sizeStrip(strip) {
  try {
    strip.el.style.width = `${stripWidth()}px`;
  } catch {
    // 量不出来就照 CSS 的 260px 兜着
  }
}

/**
 * 小条只留一条：已经有就交回那一条，没有才建。建的时候顺便量左栏的宽，窗口变了跟着重量。
 * @param {any} ctx @param {any} live
 */
function ensureStrip(ctx, live) {
  if (live.strip) return live.strip;
  const el = document.createElement('div');
  el.className = 'sc-strip';
  el.setAttribute('role', 'status');
  el.setAttribute('aria-live', 'polite');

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
    offResize: null,
    offSize: null,
  };

  main.addEventListener('click', () => {
    strip.expanded = !strip.expanded;
    main.setAttribute('aria-expanded', strip.expanded ? 'true' : 'false');
    main.title = strip.expanded ? ctx.text('archive.strip.collapse') : ctx.text('archive.strip.expand');
    body.hidden = !strip.expanded;
    paintStrip(ctx, live);
  });
  main.title = ctx.text('archive.strip.expand');

  sizeStrip(strip);
  /** 窗口变了、左栏拖宽了：跟着重量，别盖住右边的正文 */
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

  live.strip = strip;
  document.body.append(el);
  return strip;
}

/** 拿掉小条：定时器、监听都摘干净。 @param {any} live */
function removeStrip(live) {
  const strip = live.strip;
  if (!strip) return;
  live.strip = null;
  if (strip.hideTimer) clearTimeout(strip.hideTimer);
  if (strip.hintTimer) clearTimeout(strip.hintTimer);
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
}

/** 给「已回顾」「已取消」定个自动收起的时间。 @param {any} ctx @param {any} live @param {number} ms */
function setHideTimer(ctx, live, ms) {
  const strip = live.strip;
  if (!strip) return;
  if (strip.hideTimer) clearTimeout(strip.hideTimer);
  strip.hideTimer = setTimeout(() => {
    if (live.strip === strip) removeStrip(live);
  }, ms);
}

/**
 * 一句话的临时提示（比如「这个会话正在回顾」）：停 4 秒自己收掉；小条本来没有就临时画一条。
 * @param {any} ctx @param {any} live @param {string} msg
 */
function hintStrip(ctx, live, msg) {
  const strip = ensureStrip(ctx, live);
  strip.hintLine.textContent = msg;
  strip.hintLine.hidden = false;
  if (strip.hintTimer) clearTimeout(strip.hintTimer);
  strip.hintTimer = setTimeout(() => {
    if (live.strip === strip) {
      strip.hintLine.hidden = true;
      strip.hintLine.textContent = '';
    }
  }, HINT_HIDE_MS);
  if (!strip.task) {
    strip.view = {
      state: 'idle',
      text: msg,
      phase: '',
      why: '',
      buttons: [stripButton(ctx, ctx.text('button.close'), '', () => removeStrip(live))],
    };
    setHideTimer(ctx, live, HINT_HIDE_MS);
    paintStrip(ctx, live);
  }
}

/** 小条上的一个按钮：真按钮，能 Tab 到。 @param {any} ctx @param {string} label @param {string} cls @param {() => void} click */
function stripButton(ctx, label, cls, click) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = `sc-btn${cls ? ` ${cls}` : ''}`;
  button.textContent = label;
  button.addEventListener('click', click);
  return button;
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

/** 展开区里的一轮。 @param {any} ctx @param {any} round */
function roundNode(ctx, round) {
  const li = document.createElement('li');
  li.className = 'sc-strip-round';
  li.dataset.state = round.state;
  const title = document.createElement('span');
  title.className = 'sc-strip-round-title';
  title.textContent = round.title;
  const state = document.createElement('span');
  state.className = 'sc-strip-round-state';
  state.textContent = roundText(ctx, round);
  li.append(title, state);
  return li;
}

/** 把现在这份 view 和每一轮的状态画到小条上。 @param {any} ctx @param {any} live */
function paintStrip(ctx, live) {
  const strip = live.strip;
  if (!strip) return;
  const view = strip.view ?? { state: 'busy', text: '', phase: '', why: '', buttons: [] };
  strip.el.dataset.state = view.state;
  strip.text.textContent = view.text;
  strip.phase.textContent = view.phase || '';
  strip.phase.hidden = !view.phase;
  strip.actions.replaceChildren(...(view.buttons ?? []));
  strip.whyLine.textContent = view.why || '';
  strip.whyLine.hidden = !view.why;
  const rounds = strip.task?.rounds ?? [];
  strip.list.replaceChildren(...rounds.map((/** @type {any} */ round) => roundNode(ctx, round)));
  strip.list.hidden = !rounds.length;
  strip.queued.hidden = live.queue.length === 0;
  strip.queued.textContent = live.queue.length ? ctx.text('archive.strip.queued', { count: live.queue.length }) : '';
}

/**
 * 运行中那一屏：第几个 / 共几个 · 标题，旁边是当前阶段，给「取消」。
 * 取消以后不再画回运行中（停在「正在取消…」直到任务真的停下）。
 * @param {any} ctx @param {any} live @param {any} task
 */
function paintBusy(ctx, live, task) {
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
    buttons: [stripButton(ctx, ctx.text('button.cancel'), 'sc-strip-cancel', () => cancelTasks(ctx, live, task))],
  };
  paintStrip(ctx, live);
}

// —— 「查看」：写好的文章只读预览 ——

/**
 * 只读预览：文章标题、正文（纯文本 `<pre>`）、底下一句「已保存到 <库名>」和关闭按钮。
 * Esc、点遮罩、点关闭都能关；停用/卸载时跟着收。
 * @param {any} ctx @param {any} live @param {any} task
 */
function openView(ctx, live, task) {
  const article = task.articles[task.articles.length - 1];
  if (!article) return;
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

  const title = document.createElement('p');
  title.className = 'sc-text sc-view-title';
  title.id = titleId;
  title.textContent = article.title || ctx.text('ask.unknown');

  const body = document.createElement('pre');
  body.className = 'sc-pre';
  body.textContent = article.text;

  const foot = document.createElement('div');
  foot.className = 'sc-view-foot';
  const noteLine = document.createElement('p');
  noteLine.className = 'sc-note';
  noteLine.id = noteId;
  noteLine.textContent = ctx.text('archive.saved_to', { kb: task.choice?.label || task.kb || article.kb || '' });
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'sc-btn';
  close.textContent = ctx.text('button.close');
  foot.append(noteLine, close);

  card.append(title, body, foot);
  layer.append(card);

  let closed = false;
  /** 关掉预览：监听摘掉，节点拿掉 */
  const shut = () => {
    if (closed) return;
    closed = true;
    live.dialogs.delete(shut);
    document.removeEventListener('keydown', onKey, true);
    layer.remove();
  };
  /** @param {KeyboardEvent} event */
  function onKey(event) {
    if (event.key !== 'Escape') return;
    // 捕获阶段先拿到，拦下左栏在冒泡阶段关菜单的 Esc
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
    shut();
  }

  layer.addEventListener('click', (event) => {
    if (event.target === layer) shut();
  });
  close.addEventListener('click', shut);
  document.addEventListener('keydown', onKey, true);
  live.dialogs.add(shut);
  document.body.append(layer);
  close.focus({ preventScroll: true });
}

// —— 确认框：先问「删前回顾」开关，开着再选回顾到哪，点删除就立刻关框 ——

/**
 * 自己画的框：整页一层遮罩、正中一张卡片，第一行是「删除前先回顾」开关（`role="switch"`、`aria-checked` 同步），
 * 开着时下面选回顾目标；关掉就把「回顾到」和新建输入框藏起来，点删除直接调原方法。
 * 点「删除」收下选择、关掉框、交回 choice；点「取消」、`Esc`、点遮罩都交回 null（不删）。
 * 打开时把 body 其余部分 inert，关掉（包括停用、卸载时）还原。
 * @param {any} ctx @param {any} live
 * @param {{ids: string[], project?: boolean}} opts
 * @returns {Promise<{review: false}|{review: true, mode: 'existing', kb: string, label: string}|{review: true, mode: 'new', name: string, taken: string[]}|null>}
 */
function openAsk(ctx, live, opts) {
  return new Promise((resolve) => {
    const ids = opts.ids;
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
      restoreInert();
      restoreInert = () => {};
      if (back?.isConnected) back.focus({ preventScroll: true });
      layer.classList.add('is-leaving');
      let gone = false;
      const drop = () => {
        if (gone) return;
        gone = true;
        layer.remove();
      };
      layer.addEventListener('animationend', drop, { once: true });
      // 动画被关掉（减少动效）、事件没来的兜底
      setTimeout(drop, 400);
      resolve(ok ? choice : null);
    }

    /** 停用、卸载时把正在显示的框当作「取消」。 */
    const cancelAsk = () => answer(false);

    /** @param {KeyboardEvent} event */
    function onKey(event) {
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

    layer.addEventListener('click', (event) => {
      if (event.target === layer) answer(false);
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
      bases: /** @type {{id: string, name: string}[]} */ ([]),
      // 默认就落在「新建一个知识库…」：设置里配了哪个库都不改这一条（用户明确要求）
      current: NEW,
      loading: true,
      loaded: false,
      touched: false,
      // 默认开；删项目退化出来的框默认关（那里本来就没有可写库）
      review: opts.project !== true,
      // 清单回来一个能写的库都没有（或读不出来）：开关禁用、默认关，旁边写一句为什么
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
            reviewNote.textContent = kbState.listFailed
              ? ctx.text('archive.review.list_failed')
              : ctx.text('archive.review.no_kb');
            reviewBtn.setAttribute('aria-describedby', reviewNote.id);
          } else {
            reviewNote.textContent = '';
            reviewBtn.removeAttribute('aria-describedby');
          }
        }
      }
      // 开着回顾就得等清单回来、有个库可写；关着直接删，不用等
      if (deleteBtn) deleteBtn.disabled = on && (kbState.loading || !kbState.current);
      setFocuses([reviewBtn, on ? select : null, on && nameBox && !nameBox.hidden ? nameInput : null, cancelBtn, deleteBtn]);
    }

    /** 拨开关：关掉不清已经选的库，再打开还是那个库；清单里一个能写的都没有时拨不动。 @param {boolean} next */
    function setReview(next) {
      if (done || kbState.reviewLocked || kbState.review === next) return;
      kbState.review = next;
      // 打开时按保留的选择重画下拉（切到关时 current 一直没动）
      if (next) drawKb();
      else refresh();
    }

    /** 按现在拿到的库重画下拉：第一项固定是「新建一个知识库…」，已有库排在它后面。 */
    function drawKb() {
      if (!select || done) return;
      const idset = new Set(kbState.bases.map((b) => b.id));
      // 人没动过就一直选「新建」；动过以后原来选的库不在了（清单变了）也落回「新建」
      if (!kbState.touched) kbState.current = NEW;
      else if (kbState.current !== NEW && !idset.has(kbState.current)) kbState.current = NEW;
      const fresh = document.createElement('option');
      fresh.value = NEW;
      fresh.textContent = ctx.text('archive.new_kb');
      const options = [fresh, ...kbState.bases.map((b) => {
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
      const lab = document.createElement('label');
      lab.className = 'sc-label';
      lab.textContent = ctx.text('archive.to');
      select = document.createElement('select');
      select.className = 'sc-select';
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
        const got = await raceTimeout(ctx.core.request('kb.list', {}), listTimeoutMs(ctx), () => TIMEOUT);
        if (got === TIMEOUT) throw Object.assign(new Error('timeout'), { data: { reason: 'timeout' } });
        kbState.bases = normalizeBases(got);
      } catch (err) {
        kbState.listFailed = true;
        const reason = reasonOf(err) === 'timeout' ? ctx.text('archive.why.timeout') : why(err);
        warn(ctx, ctx.text('warn.list_failed', { why: reason }));
      } finally {
        kbState.loading = false;
        kbState.loaded = true;
        // 一个能写的都没有（或者读不出来）：开关锁成关，旁边写清楚为什么，只能直接删
        if (!kbState.bases.length) {
          kbState.review = false;
          kbState.reviewLocked = true;
        }
        if (!done) drawKb();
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
 * `hooks.isCanceled()` 在开始每个会话前、导出后、写 blob 前、kb.add 前各查一次；取消以后马上停，不再往库里写。
 * 已经写完的会话记在 `choice.done` 里，重试时跳过，不重复 export / model.call / blob.put / kb.add。
 * @param {any} ctx @param {string[]} ids @param {any} choice
 * @param {{isCanceled?: () => boolean, onStep?: (n: number, total: number) => void,
 *   onPhase?: (phase: 'export'|'summary'|'write', id: string) => void,
 *   onArticle?: (art: {id: string, title: string, kb: string, text: string}) => void}} [hooks]
 * @returns {Promise<{ok: boolean, kb?: string, key?: string, detail?: string}>}
 */
async function archive(ctx, ids, choice, hooks = {}) {
  /** 取消过没有；判断本身出错也当作取消（fail-closed） */
  const canceled = () => {
    try {
      return hooks.isCanceled?.() === true;
    } catch {
      return true;
    }
  };
  try {
    if (canceled()) return { ok: false, key: 'canceled' };
    let kb = choice?.mode === 'existing' ? String(choice.kb ?? '') : '';
    if (choice?.mode === 'new') {
      if (!choice.kb) {
        const name = String(choice.name ?? '').trim();
        if (!name) return { ok: false, key: 'kb_name_empty' };
        choice.kb = await createKb(ctx, name, choice);
      }
      kb = String(choice.kb);
    }
    if (!kb) return { ok: false, key: 'no_kb' };
    const doneIds = choice.done instanceof Set ? choice.done : (choice.done = new Set());
    const tier = String(ctx.config?.model ?? '').trim();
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
        hooks.onPhase?.('export', id);
      } catch {
        // 同上
      }
      const record = await readRecord(ctx, id);
      if (canceled()) return { ok: false, key: 'canceled' };
      if (!record.ok) return record;
      try {
        hooks.onPhase?.('summary', id);
      } catch {
        // 同上
      }
      const made = await summarize(ctx, id, record, tier);
      if (canceled()) return { ok: false, key: 'canceled' };
      if (!made.ok) return made;
      try {
        hooks.onPhase?.('write', id);
      } catch {
        // 同上
      }
      const body = article(ctx, record, made);
      const wrote = await addDocument(ctx, kb, id, made.title, body, canceled);
      if (!wrote) return { ok: false, key: 'canceled' };
      doneIds.add(id);
      finished += 1;
      try {
        hooks.onArticle?.({ id, title: made.title, kb, text: body });
      } catch {
        // 预览画不出来不影响已经写好的文章
      }
    }
    return { ok: true, kb };
  } catch (err) {
    return { ok: false, key: reasonOf(err), detail: detailOf(err) };
  }
}

/**
 * 导出会话全文（Markdown、inline）。核心放进回应的上限是 512 KiB，超了（export_too_big）就退：
 * 先最近的范围（`context`），再最近 200 轮；200 轮还超就按轮数减半（100 → 50 → 20）。
 * 没有检查点的会话 `context` 等于全部，所以 `context` 后面必须跟按轮数的退路。全部档都太长才报错、不删。
 * 子会话只要报告（`children: 'reports'`），不把每个子会话整份附上，免得撞上限。
 * @param {any} ctx @param {string} id
 * @returns {Promise<{ok: true, text: string, partial: boolean}|{ok: false, key: string}>}
 */
async function readRecord(ctx, id) {
  const params = { session: id, format: 'markdown', to: 'inline', for: 'read', thinking: false, tools: 'line', children: 'reports' };
  const tiers = /** @type {const} */ (['all', 'context', ...FALLBACK_TURNS.map((turns) => ({ turns }))]);
  let got = null;
  let partial = false;
  for (const range of tiers) {
    try {
      got = await ctx.core.request('session.export', { ...params, range });
      partial = range !== 'all';
      break;
    } catch (err) {
      if (reasonOf(err) !== 'export_too_big') throw err;
      got = null;
    }
  }
  if (!got) return { ok: false, key: 'export_too_big' };
  const text = typeof got?.text === 'string' ? got.text : '';
  if (!text.trim()) return { ok: false, key: 'export_empty' };
  return { ok: true, text, partial };
}

/**
 * 让模型把记录写成文章。模型档位：设置里填了就用 `model`，留空用对话模型（`use: 'chat'`）。
 * 正文超过约 200 KB（UTF-8 字节）时只发最近的一段（从字符边界切，不切坏多字节字符），并让文章开头注明。
 * 核心不设超时，这里用 Promise.race 控（默认 120 秒）。
 * @param {any} ctx @param {string} id @param {{text: string}} record @param {string} tier
 * @returns {Promise<{ok: true, text: string, title: string, partial: boolean}|{ok: false, key: string}>}
 */
async function summarize(ctx, id, record, tier) {
  const title = titleOf(ctx, id);
  const cut = tailBytes(record.text, RECORD_MAX_BYTES);
  /** @type {any} */
  const params = {
    purpose: 'session-archive',
    messages: [
      { role: 'system', text: ctx.text('archive.system') },
      { role: 'user', text: ctx.text('archive.user', { title: title || ctx.text('ask.unknown'), record: cut.text }) },
    ],
  };
  if (tier) params.model = tier;
  else params.use = 'chat';
  const answer = await raceTimeout(ctx.core.request('model.call', params), timeoutMs(ctx), () => TIMEOUT);
  if (answer === TIMEOUT) return { ok: false, key: 'timeout' };
  const body = typeof (/** @type {any} */ (answer))?.text === 'string' ? /** @type {any} */ (answer).text.trim() : '';
  if (!body) return { ok: false, key: 'empty_summary' };
  return { ok: true, text: body, title, partial: cut.cut };
}

/**
 * 只留最后 `limit` 个 UTF-8 字节，从字符边界开始（不切坏多字节字符）；没超原样交回。
 * @param {string} text @param {number} limit
 * @returns {{text: string, cut: boolean}}
 */
function tailBytes(text, limit) {
  const bytes = new TextEncoder().encode(text);
  if (bytes.length <= limit) return { text, cut: false };
  let start = bytes.length - limit;
  // 0x80..0xBF 是续字节：往后退到下一个字符的首字节
  while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) start += 1;
  return { text: new TextDecoder().decode(bytes.subarray(start)), cut: true };
}

/** 回顾最多等多久（毫秒）：默认 120 秒，测试用 ctx.config.archive_timeout_ms 调小。 @param {any} ctx */
function timeoutMs(ctx) {
  const set = Number(ctx.config?.archive_timeout_ms);
  return Number.isFinite(set) && set > 0 ? set : ARCHIVE_TIMEOUT_MS;
}

/** 读知识库清单最多等多久（毫秒）：默认 8 秒，测试用 ctx.config.list_timeout_ms 调小。 @param {any} ctx */
function listTimeoutMs(ctx) {
  const set = Number(ctx.config?.list_timeout_ms);
  return Number.isFinite(set) && set > 0 ? set : LIST_TIMEOUT_MS;
}

/**
 * Promise.race 的超时：到点交回 `onTimeout()`；原来的 promise 之后才拒绝也不会变成 unhandled。
 * @template T @param {Promise<T>} promise @param {number} ms @param {() => T} onTimeout
 * @returns {Promise<T>}
 */
function raceTimeout(promise, ms, onTimeout) {
  /** @type {any} */
  let timer = null;
  promise.catch(() => {});
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(onTimeout()), ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/**
 * 新建知识库：编号照名字生成（小写字母开头、只含小写字母数字 `-` `_`，最多 32 个，保守一点两边都认）；
 * 撞了的换 `-2`、`-3`……最多试五次。加后缀时先给后缀留位再截基名，最终编号始终 ≤32（不然核心会回 bad_params 而不是 kb_exists）。
 * 建好以后记在 choice 上，重试不会重复建。
 * @param {any} ctx @param {string} name @param {any} choice
 * @returns {Promise<string>}
 */
async function createKb(ctx, name, choice) {
  const taken = new Set(Array.isArray(choice?.taken) ? choice.taken : []);
  const base = kbIdFor(name);
  for (let n = 0; n < KB_TRIES; n += 1) {
    const id = kbTryId(base, n);
    if (taken.has(id)) continue;
    try {
      await ctx.core.request('kb.create', { kb: id, name, description: ctx.text('archive.kb_description') });
      choice.label = name;
      return id;
    } catch (err) {
      if (reasonOf(err) !== 'kb_exists') throw err;
      taken.add(id);
    }
  }
  throw Object.assign(new Error('kb_exists'), { data: { reason: 'kb_exists' } });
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
 * 把文章存成 blob，再 `kb.add` 进库。库里已经有同路径的文档时不覆盖：换 `-2`、`-3` 再试。
 * 每次写之前查一次取消；取消了交回 false（没写）。
 * @param {any} ctx @param {string} kb @param {string} id @param {string} title @param {string} text
 * @param {() => boolean} canceled
 * @returns {Promise<boolean>}
 */
async function addDocument(ctx, kb, id, title, text, canceled) {
  if (canceled()) return false;
  const base = docBase(id, title);
  const put = await ctx.core.request('blob.put', { data: base64Of(text), name: `${base}.md`, media_type: 'text/markdown' });
  if (!put || typeof put.blob !== 'string' || !put.blob) {
    throw Object.assign(new Error('blob.put returned no blob'), { data: { reason: 'internal_error' } });
  }
  if (canceled()) return false;
  let path = `${FOLDER}/${base}.md`;
  for (let n = 1; n <= 5; n += 1) {
    if (canceled()) return false;
    try {
      await ctx.core.request('kb.add', { kb, path, blob: put.blob, replace: false });
      return true;
    } catch (err) {
      if (reasonOf(err) !== 'document_exists' || n === 5) throw err;
      path = `${FOLDER}/${docBase(id, title, n + 1)}.md`;
    }
  }
  return false;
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
 * 文档名：`YYYY-MM-DD-<标题slug(≤24字)>-<编号后6位>`，要加序号时接在编号后面。
 * 编号前 8 位是 UUIDv7 的时间戳高位，同一天批量删全撞；改取后 6 位，标题也带上，既好认又不容易撞。
 * 拿不到标题就只用日期和后 6 位。
 * @param {string} id @param {string} [title] @param {number} [n]
 */
function docBase(id, title = '', n = 1) {
  const day = localDate();
  const digits = String(id ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const tail = digits.slice(-6) || 'session';
  const slug = titleSlug(title);
  return `${day}${slug ? `-${slug}` : ''}-${tail}${n > 1 ? `-${n}` : ''}`;
}

/**
 * 标题做成能进文件名的一小段：去掉文件名里不能有的字和控制字符，空白并成 `-`，最多 24 个字。
 * @param {string} [title]
 */
function titleSlug(title = '') {
  const clean = String(title)
    .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, ' ')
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

/** 文章的 UTF-8 字节写成标准 base64（分块转，免得一次 apply 太多参数）。 @param {string} text */
function base64Of(text) {
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

/**
 * 核心拒绝的原因（`data.reason`）；没有别的说法时交回 `other`。 @param {any} err
 */
function reasonOf(err) {
  const data = err && typeof err === 'object' ? err.data : null;
  const reason = data?.reason ?? err?.reason;
  return typeof reason === 'string' && reason ? reason : 'other';
}

/** 核心给的英文原因（`data.message`），截短写给失败那一屏。 @param {any} err */
function detailOf(err) {
  const data = err && typeof err === 'object' ? err.data : null;
  const msg = data?.message ?? (err instanceof Error ? err.message : '');
  return typeof msg === 'string' ? msg.slice(0, 160) : '';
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
 * 认得的照 key 取；别的用核心给的 detail，没有 detail 才退回 key 本身，不再一律说「other」。
 * @param {any} ctx @param {{key?: string, detail?: string}} res
 */
function whyText(ctx, res) {
  const key = res?.key ?? 'other';
  const known = [
    'timeout', 'no_model', 'cooling', 'model_failed', 'export_too_big', 'export_empty',
    'no_kb', 'kb_name_empty', 'kb_read_only', 'kb_packaged', 'document_exists', 'empty_summary',
    'internal_error', 'unknown_kb', 'unknown_model', 'bad_params', 'kb_exists',
  ];
  if (known.includes(key)) {
    if (key === 'model_failed' && res?.detail) return ctx.text('archive.why.model_failed_detail', { detail: res.detail });
    return ctx.text(`archive.why.${key}`);
  }
  return ctx.text('archive.why.other', { reason: res?.detail || key || '' });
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
 * 选中的会话里有带子代理的，附一句；没有的交回 null。
 * @param {any} ctx @param {string[]} ids
 * @returns {string|null}
 */
function childNote(ctx, ids) {
  try {
    const all = ctx.sessions.index.all();
    const has = ids.some((id) => all.some((/** @type {any} */ entry) => entry?.parent === id));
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
  /** @type {Array<[HTMLElement, boolean]>} */
  const saved = [];
  for (const el of [...document.body.children]) {
    if (el === layer) continue;
    const was = /** @type {any} */ (el).inert === true;
    saved.push([/** @type {HTMLElement} */ (el), was]);
    try {
      /** @type {any} */ (el).inert = true;
    } catch {
      // 设不了的这一个就算了
    }
  }
  return () => {
    for (const [el, was] of saved) {
      try {
        /** @type {any} */ (el).inert = was;
      } catch {
        // 同上
      }
    }
  };
}