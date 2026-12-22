// @ts-check
// 会话回顾流水线：session.recap、AI 自动归类、建库与写库。

import {
  AUTO,
  BLOB_PUT_TIMEOUT_MS,
  FOLDER,
  KB_ADD_TIMEOUT_MS,
  KB_CREATE_TIMEOUT_MS,
  KB_TRIES,
  NEW,
  PREFILL_MAX,
} from './constants.js';
import {
  base64Of,
  callCore,
  canceledError,
  detailOf,
  listBases,
  reasonOf,
  rpcTimeoutMs,
  timeoutMs,
} from './rpc.js';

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
export async function archive(ctx, ids, choice, hooks = {}) {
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
export async function recapSession(ctx, id, signal = null) {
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
export function formatRecapNote(title, text) {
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
export async function classifyKb(ctx, title, recap, bases, tier, signal = null) {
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
export function parseAutoRoute(rawBody, bases, fallbackTitle) {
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
export function stripOuterMarkdownFence(text) {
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

/**
 * 本地 `taken` 已知占用的直接顺延跳过，不消耗 `KB_TRIES = 5` 次远程尝试预算；服务端回 `kb_exists` 时同步写回 `choice.taken`。
 * 若 5 次远程尝试仍撞名，最后追加短时间戳后缀兜底再试 1 次。加后缀时先给后缀留位再截基名，最终编号始终 ≤32。
 * @param {any} ctx @param {string} name @param {any} choice
 * @param {() => boolean} [canceled] @param {AbortSignal|null} [signal]
 * @param {string} [description]
 * @returns {Promise<string>}
 */
export async function createKb(ctx, name, choice, canceled = () => false, signal = null, description = '') {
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
export function kbTryId(base, n) {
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
export function kbIdFor(name) {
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
export async function addDocument(ctx, kb, id, title, text, canceled, signal = null) {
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
export function article(ctx, record, made) {
  const note = record.partial === true || made.partial === true ? `${ctx.text('archive.partial_note')}\n\n` : '';
  return `${note}${made.text}\n`;
}

/**
 * 文档名：有标题 slug 时用 `YYYY-MM-DD-<标题slug(≤24字)>`（撞名由上层自动加 `-2`、`-3`）；
 * 拿不到标题时用 `YYYY-MM-DD-<编号后6位>` 避免全撞名。
 * @param {string} id @param {string} [title] @param {number} [n]
 */
export function docBase(id, title = '', n = 1) {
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
export function titleSlug(title = '') {
  const clean = String(title ?? '')
    .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, ' ')
    .replace(/\.{2,}/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '');
  return [...clean].slice(0, 24).join('').replace(/[-.]+$/, '');
}

/** 本机日期 YYYY-MM-DD。 */
export function localDate() {
  const d = new Date();
  const pad = (/** @type {number} */ n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** 这个会话的标题（拿不到交回空串）。 @param {any} ctx @param {string} id */
export function titleOf(ctx, id) {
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
export function suggestedName(ctx, ids, projectName = '') {
  const raw = String(projectName ?? '').trim() || titleOf(ctx, ids[0]);
  const chars = [...raw];
  const cut = chars.length > PREFILL_MAX ? chars.slice(0, PREFILL_MAX).join('').trim() : raw;
  return cut || localDate();
}

/**
 * 问的那一句：一个写标题，几个写个数；删项目退化的框按「项目」问。
 * @param {any} ctx @param {string[]} ids @param {boolean} [project]
 * @returns {string}
 */
export function question(ctx, ids, project = false) {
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
export function childNote(ctx, ids) {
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
