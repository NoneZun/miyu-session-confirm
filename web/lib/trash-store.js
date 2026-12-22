// @ts-check
// 双模式会话回收站存储层：优先核心原生 RPC（trash.*），不支持时无缝回退浏览器 IndexedDB。

import {
  BLOB_PUT_TIMEOUT_MS,
  LIST_TIMEOUT_MS,
  TIMEOUT,
  TRASH_CHUNK_BYTES,
  TRASH_DB_NAME,
  TRASH_DB_VERSION,
  TRASH_DEFAULT_MAX_ITEMS,
  TRASH_EXPORT_TIMEOUT_MS,
  TRASH_MAX_ITEMS_LIMIT,
  TRASH_STORE_NAME,
} from './constants.js';
import { nextSeq, why } from './state.js';
import { bytesToBase64, callCore, raceTimeout, rpcTimeoutMs } from './rpc.js';
import { titleOf } from './recap.js';

/** 浏览器回收站最大保留条数，钳位到 [1, 200]，默认 20。 @param {any} ctx */
export function trashMaxItems(ctx) {
  const n = Number(ctx?.config?.trash_max_items);
  if (!Number.isFinite(n)) return TRASH_DEFAULT_MAX_ITEMS;
  return Math.max(1, Math.min(TRASH_MAX_ITEMS_LIMIT, Math.trunc(n)));
}

/** 右侧栏「回收站」卡片是否常驻，默认 false。 @param {any} ctx */
export function trashCardPin(ctx) {
  return ctx?.config?.trash_card_pin === true;
}


/** 是否支持 IndexedDB。 */
export function hasIndexedDb() {
  try {
    return typeof indexedDB !== 'undefined' && indexedDB !== null && typeof indexedDB.open === 'function';
  } catch {
    return false;
  }
}

/** 打开 IndexedDB 回收站数据库。 @returns {Promise<IDBDatabase>} */
export function openTrashDb() {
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
export async function withTrashStore(mode, fn) {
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
export function idbReq(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('indexeddb_req_failed'));
  });
}

/** 列出浏览器 IndexedDB 中的已删会话（按删除时间倒序）。 */
export async function listBrowserTrash() {
  return withTrashStore('readonly', async (store) => {
    const rows = await idbReq(store.getAll());
    const list = Array.isArray(rows) ? rows.filter(Boolean) : [];
    list.sort((a, b) => (Number(b.deletedAt) || 0) - (Number(a.deletedAt) || 0));
    return list;
  });
}

/** 读取单个浏览器回收站条目。 @param {string} id */
export async function getBrowserTrashItem(id) {
  return withTrashStore('readonly', async (store) => {
    return idbReq(store.get(id));
  });
}

/** 保存一条备份到 IndexedDB，并按 `maxItems` 淘汰最旧条目。 @param {any} record @param {number} maxItems */
export async function saveBrowserTrashItem(record, maxItems) {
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
export async function deleteBrowserTrashItem(id) {
  return withTrashStore('readwrite', async (store) => {
    await idbReq(store.delete(id));
  });
}

/** 清空 IndexedDB 回收站。 */
export async function clearBrowserTrash() {
  return withTrashStore('readwrite', async (store) => {
    await idbReq(store.clear());
  });
}

/** 从 `sessionStorage['miyu.web.session']` 或 `localStorage['miyu.web.login']` 读取网页端鉴权 token。 */
export function readWebAuthToken() {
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
export function resolveWebUrl(pathOrUrl) {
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
export function turnsOf(ctx, id) {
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
export async function backupBeforeDelete(ctx, live, ids) {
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
          id: `${id}:${now}:${nextSeq()}`,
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

/**
 * 浏览器模式恢复：读取 ZIP ArrayBuffer，经 `blob.open -> blob.write -> blob.close` 上传后调用 `session.import`。
 * @param {any} ctx @param {string} id
 */
export async function restoreBrowserTrashItem(ctx, id) {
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
export function normalizeNativeTrashItem(ctx, row) {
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
export const nativeTrashStore = {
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
export async function probeNativeTrash(ctx, live, force = false) {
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
        if (!live?.closed) live._syncSideCardIdle?.();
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
export const browserTrashStore = {
  isAvailable: hasIndexedDb,
  list: listBrowserTrash,
  get: getBrowserTrashItem,
  save: saveBrowserTrashItem,
  remove: deleteBrowserTrashItem,
  clear: clearBrowserTrash,
  restore: restoreBrowserTrashItem,
};

/** 宿主是否支持从插件直接切到指定会话。 @param {any} ctx */
export function canOpenSession(ctx) {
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
export function openRestoredSession(ctx, sessionId) {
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
export function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n <= 0) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

/** 格式化删除时间。 @param {number} ts */
export function formatTrashTime(ts) {
  if (!ts || !Number.isFinite(ts)) return '';
  try {
    const d = new Date(ts);
    const pad = (/** @type {number} */ n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  } catch {
    return '';
  }
}
