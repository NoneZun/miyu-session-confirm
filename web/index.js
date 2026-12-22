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


import {
  AUTO,
  CANCELED,
  DIAG_FETCH_TIMEOUT_MS,
  ENTRIES,
  GALLERY,
  MARK,
  NEW,
  TIMEOUT,
} from './lib/constants.js';
import { modalStack, sayComposer, warn, why } from './lib/state.js';
import { clampTimeout, detailOf, listBases, raceTimeout, reasonOf, whyText } from './lib/rpc.js';
import { suggestedName } from './lib/recap.js';
import { backupBeforeDelete, probeNativeTrash } from './lib/trash-store.js';
import { openAsk } from './lib/dialogs.js';
import {
  activeIds,
  cancelTasks,
  enqueue,
  hasQueuedTasks,
  hintStrip,
  isPausedOnFail,
  queuedOrRunningIds,
  removeStrip,
} from './lib/queue.js';
import { mountSideCard, mountTrashAction } from './lib/trash-ui.js';
import { askOn, mountSettings } from './lib/settings.js';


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
    _hintStrip: hintStrip,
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
