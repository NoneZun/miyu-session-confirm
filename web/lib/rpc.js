// @ts-check
// 核心 JSON-RPC 调用、超时/退避重试、知识库清单与编解码工具。

import {
  ARCHIVE_TIMEOUT_MAX_MS,
  ARCHIVE_TIMEOUT_MIN_MS,
  ARCHIVE_TIMEOUT_MS,
  CANCELED,
  LIST_TIMEOUT_MS,
  MAX_TIMEOUT_MS,
  RETRY_DELAY_MS,
  TIMEOUT,
  TRANSIENT_STATUSES,
  UTF8_ENCODER,
} from './constants.js';
import { why } from './state.js';

/**
 * 知识库清单：只要写得了的（随包的 package、挂载进来的 mount 都是只读，排掉）。
 * 核心不回答时最多等 LIST_TIMEOUT_MS：超时按失败抛出去，调用方显示「读不出来」或退化成确认框，不静默挂起。
 * @param {any} ctx
 * @returns {Promise<{id: string, name: string}[]>}
 */
export async function listBases(ctx) {
  const got = await raceTimeout(ctx.core.request('kb.list', {}), listTimeoutMs(ctx));
  if (got === TIMEOUT) throw Object.assign(new Error('timeout'), { reason: 'timeout', data: { reason: 'timeout' } });
  return normalizeBases(got);
}

/**
 * kb.list 的回应 → 能写的库（排掉 package、mount）。
 * @param {any} got
 * @returns {{id: string, name: string, description?: string}[]}
 */
export function normalizeBases(got) {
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

/** 钳位超时毫秒数：非法或非正数退回默认，上限钳到 0x7fffffff 防 setTimeout 溢出。 @param {any} raw @param {number} fallback */
export function clampTimeout(raw, fallback) {
  const set = Number(raw);
  const ms = Number.isFinite(set) && set > 0 ? set : fallback;
  return Math.min(ms, MAX_TIMEOUT_MS);
}

/** 回顾最多等多久（毫秒）：默认 120 秒，测试用 ctx.config.archive_timeout_ms 调小。 @param {any} ctx */
export function timeoutMs(ctx) {
  return clampTimeout(ctx.config?.archive_timeout_ms ?? ctx.config?.archiveTimeoutMs, ARCHIVE_TIMEOUT_MS);
}

/** 读知识库清单最多等多久（毫秒）：默认 8 秒，测试用 ctx.config.list_timeout_ms 调小。 @param {any} ctx */
export function listTimeoutMs(ctx) {
  return clampTimeout(ctx.config?.list_timeout_ms ?? ctx.config?.listTimeoutMs, LIST_TIMEOUT_MS);
}

/** 常规核心 RPC 最多等多久（毫秒）：支持 ctx.config.rpcTimeoutMs 统一覆写以便单测。 @param {any} ctx @param {number} fallback */
export function rpcTimeoutMs(ctx, fallback) {
  return clampTimeout(ctx.config?.rpcTimeoutMs ?? ctx.config?.rpc_timeout_ms, fallback);
}

/** 瞬时错误退避重试等待时长（毫秒）：默认 1200ms，支持 ctx.config.retryDelayMs（含 0）覆写。 @param {any} ctx */
export function retryDelayMs(ctx) {
  const raw = ctx.config?.retryDelayMs ?? ctx.config?.retry_delay_ms;
  if (raw === undefined || raw === null || raw === '') return RETRY_DELAY_MS;
  const set = Number(raw);
  return Number.isFinite(set) && set >= 0 ? Math.min(set, MAX_TIMEOUT_MS) : RETRY_DELAY_MS;
}

/** 构造超时与取消内部错误（空 message 免得污染 detailOf）。 */
export function timeoutError() {
  return Object.assign(new Error(''), { reason: 'timeout', data: { reason: 'timeout' } });
}
export function canceledError() {
  return Object.assign(new Error(''), { reason: 'canceled', data: { reason: 'canceled' } });
}

/**
 * 判断是否属于可短退避重试 1 次的明确瞬时错误（cooling、rate_limited、429/502/503/504）；超时与取消绝不自动重试。
 * @param {any} err
 */
export function isTransientError(err) {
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
export function waitBackoff(ms, signal = null) {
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
export function raceTimeout(promise, ms, signal = null) {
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
export async function callCore(ctx, method, params, ms, signal = null) {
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

/** 文章的 UTF-8 字节写成标准 base64（优先原生 toBase64，降级按 0x2000 分块拼接，免得单次参数过多或巨串频繁重分配）。 @param {string} text */
export function base64Of(text) {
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
export function reasonOf(err) {
  const data = err && typeof err === 'object' ? err.data : null;
  const reason = data?.reason ?? err?.reason;
  return typeof reason === 'string' && reason ? reason : 'other';
}

/** 核心给的详情说明（`data.message` 或 `err.message`），按码点截短到 160 字避免切坏 Emoji 代理对。 @param {any} err */
export function detailOf(err) {
  const data = err && typeof err === 'object' ? err.data : null;
  const msg = data?.message ?? err?.message ?? '';
  return typeof msg === 'string' && msg ? [...msg].slice(0, 160).join('') : '';
}


/**
 * 失败原因写成一句给人看的字（文案在清单 text 里）。
 * 取消态复用 `archive.strip.canceled`；认得的照 key 取，诊断型错误带非空 detail 时一并附上；别的用 detail 或 key 兜底。
 * @param {any} ctx @param {{key?: string, detail?: string}} res
 */
export function whyText(ctx, res) {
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



/** 字节数组编码为标准 base64。 @param {Uint8Array} bytes */
export function bytesToBase64(bytes) {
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
