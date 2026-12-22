import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { registerHooks } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(TEST_DIR, '..');
const WEB_DIR = path.join(ROOT_DIR, 'web');
const MANIFEST_PATH = path.join(WEB_DIR, 'manifest.json');
const INDEX_PATH = path.join(WEB_DIR, 'index.js');
const STYLE_PATH = path.join(WEB_DIR, 'style.css');

const manifestRaw = fs.readFileSync(MANIFEST_PATH, 'utf8');
const manifest = JSON.parse(manifestRaw);
const indexSource = fs.readFileSync(INDEX_PATH, 'utf8');
const webLibDir = path.join(WEB_DIR, 'lib');
const allWebJsSource = [
  indexSource,
  ...(fs.existsSync(webLibDir)
    ? fs
        .readdirSync(webLibDir)
        .filter((f) => f.endsWith('.js'))
        .sort()
        .map((f) => fs.readFileSync(path.join(webLibDir, f), 'utf8'))
    : []),
].join('\n');
const styleSource = fs.readFileSync(STYLE_PATH, 'utf8');

class MockClassList {
  constructor(el) {
    this.el = el;
    this.set = new Set();
  }
  _syncFromString(str) {
    this.set = new Set(String(str ?? '').split(/\s+/).filter(Boolean));
  }
  add(...names) {
    for (const n of names) if (n) this.set.add(n);
  }
  remove(...names) {
    for (const n of names) this.set.delete(n);
  }
  contains(name) {
    return this.set.has(name);
  }
  toggle(name, force) {
    if (force === true) {
      this.set.add(name);
      return true;
    }
    if (force === false) {
      this.set.delete(name);
      return false;
    }
    if (this.set.has(name)) {
      this.set.delete(name);
      return false;
    }
    this.set.add(name);
    return true;
  }
  toString() {
    return [...this.set].join(' ');
  }
}

class MockElement {
  constructor(tagName) {
    this.tagName = String(tagName).toUpperCase();
    this.id = '';
    this.type = '';
    this.value = '';
    this.htmlFor = '';
    this.placeholder = '';
    this.maxLength = 0;
    this.tabIndex = -1;
    this.scrollTop = 0;
    this.hidden = false;
    this.disabled = false;
    this.checked = false;
    this.textContent = '';
    this.children = [];
    this.parentNode = null;
    this.attributes = new Map();
    this.dataset = {};
    this.style = {
      setProperty: (k, v) => {
        this.style[k] = v;
      },
      removeProperty: (k) => {
        delete this.style[k];
      },
    };
    this.classList = new MockClassList(this);
    this.listeners = new Map();
  }

  get className() {
    return this.classList.toString();
  }
  set className(val) {
    this.classList._syncFromString(val);
  }

  get isConnected() {
    let cur = this;
    while (cur) {
      if (cur === globalThis.document?.body) return true;
      cur = cur.parentNode;
    }
    return false;
  }

  setAttribute(k, v) {
    const val = String(v);
    this.attributes.set(k, val);
    if (k === 'id') this.id = val;
    if (k === 'for') this.htmlFor = val;
  }
  getAttribute(k) {
    if (k === 'id' && this.id) return this.id;
    if (k === 'for' && this.htmlFor) return this.htmlFor;
    return this.attributes.has(k) ? this.attributes.get(k) : null;
  }
  removeAttribute(k) {
    this.attributes.delete(k);
    if (k === 'id') this.id = '';
    if (k === 'for') this.htmlFor = '';
  }
  hasAttribute(k) {
    return this.attributes.has(k);
  }

  append(...nodes) {
    for (const node of nodes) {
      if (node == null) continue;
      if (typeof node === 'string') {
        this.textContent += node;
        continue;
      }
      if (node.parentNode) {
        const idx = node.parentNode.children.indexOf(node);
        if (idx !== -1) node.parentNode.children.splice(idx, 1);
      }
      node.parentNode = this;
      this.children.push(node);
    }
    if (this.tagName === 'SELECT' && this.children.length && !this.value) {
      this.value = this.children[0].value;
    }
  }

  replaceChildren(...nodes) {
    for (const c of this.children) c.parentNode = null;
    this.children = [];
    if (this.tagName === 'SELECT') this.value = '';
    this.append(...nodes);
  }

  remove() {
    if (!this.parentNode) return;
    const idx = this.parentNode.children.indexOf(this);
    if (idx !== -1) this.parentNode.children.splice(idx, 1);
    this.parentNode = null;
  }

  contains(other) {
    let cur = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }

  addEventListener(type, fn, opts) {
    const arr = this.listeners.get(type) ?? [];
    arr.push({ fn, capture: Boolean(typeof opts === 'boolean' ? opts : opts?.capture) });
    this.listeners.set(type, arr);
  }

  removeEventListener(type, fn) {
    const arr = this.listeners.get(type);
    if (!arr) return;
    const idx = arr.findIndex((x) => x.fn === fn);
    if (idx !== -1) arr.splice(idx, 1);
  }

  dispatchEvent(rawEv) {
    const ev = {
      type: rawEv.type,
      target: rawEv.target ?? this,
      currentTarget: this,
      isComposing: Boolean(rawEv.isComposing),
      keyCode: rawEv.keyCode ?? 0,
      key: rawEv.key ?? '',
      shiftKey: Boolean(rawEv.shiftKey),
      ctrlKey: Boolean(rawEv.ctrlKey),
      altKey: Boolean(rawEv.altKey),
      metaKey: Boolean(rawEv.metaKey),
      defaultPrevented: false,
      _stopped: false,
      _stoppedImmediate: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation() {
        this._stopped = true;
      },
      stopImmediatePropagation() {
        this._stopped = true;
        this._stoppedImmediate = true;
      },
      ...rawEv,
    };
    if (!ev.target) ev.target = this;
    const arr = [...(this.listeners.get(ev.type) ?? [])];
    for (const item of arr) {
      item.fn.call(this, ev);
      if (ev._stoppedImmediate) break;
    }
    return !ev.defaultPrevented;
  }

  click() {
    if (this.disabled) return;
    this.dispatchEvent({ type: 'click', target: this });
  }

  focus() {
    if (globalThis.document) {
      globalThis.document.activeElement = this;
    }
  }

  querySelector(sel) {
    return findInTree(this, sel, true);
  }
  querySelectorAll(sel) {
    return findInTree(this, sel, false);
  }
}

function matchSimple(el, sel) {
  if (!el || !(el instanceof MockElement)) return false;
  if (sel.startsWith('.')) return el.classList.contains(sel.slice(1));
  if (sel.startsWith('#')) return el.id === sel.slice(1);
  const attrMatch = sel.match(/^\[([^=\]]+)(?:="([^"]*)")?\]$/);
  if (attrMatch) {
    const val = el.getAttribute(attrMatch[1]);
    return attrMatch[2] === undefined ? val !== null : val === attrMatch[2];
  }
  return el.tagName === sel.toUpperCase();
}

function findInTree(root, sel, firstOnly) {
  const out = [];
  const visit = (node) => {
    for (const child of node.children ?? []) {
      if (matchSimple(child, sel)) {
        if (firstOnly) return child;
        out.push(child);
      }
      const found = visit(child);
      if (firstOnly && found) return found;
    }
    return null;
  };
  const hit = visit(root);
  return firstOnly ? hit : out;
}

function setupDom(baseURI = '') {
  const docListeners = new Map();
  const body = new MockElement('body');
  const doc = {
    baseURI,
    body,
    activeElement: body,
    createElement: (tag) => new MockElement(tag),
    querySelector: (sel) => body.querySelector(sel),
    querySelectorAll: (sel) => body.querySelectorAll(sel),
    addEventListener(type, fn, opts) {
      const arr = docListeners.get(type) ?? [];
      arr.push({ fn, capture: Boolean(typeof opts === 'boolean' ? opts : opts?.capture) });
      docListeners.set(type, arr);
    },
    removeEventListener(type, fn) {
      const arr = docListeners.get(type);
      if (!arr) return;
      const idx = arr.findIndex((x) => x.fn === fn);
      if (idx !== -1) arr.splice(idx, 1);
    },
    dispatchEvent(rawEv) {
      const ev = {
        type: rawEv.type,
        target: rawEv.target ?? body,
        isComposing: Boolean(rawEv.isComposing),
        keyCode: rawEv.keyCode ?? 0,
        key: rawEv.key ?? '',
        shiftKey: Boolean(rawEv.shiftKey),
        ctrlKey: Boolean(rawEv.ctrlKey),
        altKey: Boolean(rawEv.altKey),
        metaKey: Boolean(rawEv.metaKey),
        defaultPrevented: false,
        _stopped: false,
        _stoppedImmediate: false,
        preventDefault() {
          this.defaultPrevented = true;
        },
        stopPropagation() {
          this._stopped = true;
        },
        stopImmediatePropagation() {
          this._stopped = true;
          this._stoppedImmediate = true;
        },
        ...rawEv,
      };
      const arr = [...(docListeners.get(ev.type) ?? [])];
      for (const item of arr) {
        item.fn.call(doc, ev);
        if (ev._stoppedImmediate) break;
      }
      return !ev.defaultPrevented;
    },
  };
  globalThis.HTMLElement = MockElement;
  globalThis.document = doc;
  globalThis.window = {
    innerWidth: 1280,
    addEventListener() {},
    removeEventListener() {},
  };
  return doc;
}

setupDom();

globalThis.__SC_TEST__ = {
  failImports: new Set(),
  sidebarCalls: [],
  sessionsCalls: [],
  projectCalls: [],
  deleteCurrentCalls: [],
};

class Sidebar {
  async removeAll(ids, extra) {
    globalThis.__SC_TEST__.sidebarCalls.push({ ids, extra });
    if (typeof this.on?.removeMany === 'function') await this.on.removeMany(ids);
    return 'sidebar-deleted';
  }
}
class SessionsPage {
  async remove(ids, extra) {
    globalThis.__SC_TEST__.sessionsCalls.push({ ids, extra });
    return 'sessions-deleted';
  }
}
class App {
  constructor(indexFn = () => [], projectsMap = new Map(), opts = {}) {
    this.current = opts.current ?? null;
    this.store = {
      index: { all: indexFn },
      projects: { get: (id) => projectsMap.get(id) },
      sessions: opts.sessions ?? new Map(),
      conn: opts.conn ?? { request: async () => ({}) },
      leaving() {},
      drop() {},
    };
    this.desks = { drop() {} };
    this.descendants = () => [];
    this.newSession = () => {
      this.current = null;
    };
    this.composerSays = [];
    this.composer = { say: (m) => this.composerSays.push(m) };
  }
  async deleteCurrent() {
    globalThis.__SC_TEST__.deleteCurrentCalls.push(this.current);
    return 'current-deleted';
  }
  async deleteProject(projectId) {
    globalThis.__SC_TEST__.projectCalls.push(projectId);
    return 'project-deleted';
  }
}

globalThis.__SC_TEST__.Sidebar = Sidebar;
globalThis.__SC_TEST__.SessionsPage = SessionsPage;
globalThis.__SC_TEST__.App = App;

const WHITEBOX_URL = 'virtual:///session-confirm/web/index-whitebox.js';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.endsWith('/src/ui/sidebar.js')) {
      if (globalThis.__SC_TEST__.failImports.has('sidebar')) {
        return { url: 'virtual:///fail/sidebar.js', shortCircuit: true };
      }
      return { url: 'virtual:///src/ui/sidebar.js', shortCircuit: true };
    }
    if (specifier.endsWith('/src/ui/sessions-page.js')) {
      if (globalThis.__SC_TEST__.failImports.has('sessions-page')) {
        return { url: 'virtual:///fail/sessions-page.js', shortCircuit: true };
      }
      return { url: 'virtual:///src/ui/sessions-page.js', shortCircuit: true };
    }
    if (specifier.endsWith('/src/ui/app.js')) {
      if (globalThis.__SC_TEST__.failImports.has('app')) {
        return { url: 'virtual:///fail/app.js', shortCircuit: true };
      }
      return { url: 'virtual:///src/ui/app.js', shortCircuit: true };
    }
    if (specifier === WHITEBOX_URL) {
      return { url: WHITEBOX_URL, shortCircuit: true };
    }
    if (context.parentURL === WHITEBOX_URL && specifier.startsWith('./lib/')) {
      return { url: pathToFileURL(path.join(WEB_DIR, specifier)).href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith('virtual:///fail/')) {
      return {
        format: 'module',
        source: `throw new Error('simulated import failure: ${url}');`,
        shortCircuit: true,
      };
    }
    if (url === 'virtual:///src/ui/sidebar.js') {
      return {
        format: 'module',
        source: 'export const Sidebar = globalThis.__SC_TEST__.Sidebar;',
        shortCircuit: true,
      };
    }
    if (url === 'virtual:///src/ui/sessions-page.js') {
      return {
        format: 'module',
        source: 'export const SessionsPage = globalThis.__SC_TEST__.SessionsPage;',
        shortCircuit: true,
      };
    }
    if (url === 'virtual:///src/ui/app.js') {
      return {
        format: 'module',
        source: 'export const App = globalThis.__SC_TEST__.App;',
        shortCircuit: true,
      };
    }
    if (url === WHITEBOX_URL) {
      return {
        format: 'module',
        source: `${indexSource}
export { urlOf, wrapEntries };
export { SUCCESS_HIDE_MS } from './lib/constants.js';
export { inertOthers, modalStack } from './lib/state.js';
export { archive } from './lib/recap.js';
export {
  backupBeforeDelete,
  probeNativeTrash,
  nativeTrashStore,
  saveBrowserTrashItem,
  listBrowserTrash,
  restoreBrowserTrashItem,
  clearBrowserTrash,
} from './lib/trash-store.js';
export { openAsk, openView } from './lib/dialogs.js';
export { ensureStrip, paintStrip, paintBusy, runTask, enqueue, setHideTimer } from './lib/queue.js';
export { openTrash } from './lib/trash-ui.js';`,
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});

const mod = await import(WHITEBOX_URL);
const realMod = await import(pathToFileURL(INDEX_PATH).href);

function lookupText(key, vars = {}) {
  const parts = String(key).split('.');
  let cur = manifest.text.zh;
  for (const p of parts) cur = cur?.[p];
  let str = typeof cur === 'string' ? cur : key;
  for (const [k, v] of Object.entries(vars)) {
    str = str.replaceAll(`{${k}}`, String(v));
  }
  return str;
}

function makeCtx(overrides = {}) {
  const cleanups = [];
  const composerSays = [];
  const coreCalls = [];
  const modelCalls = [];
  const ctx = {
    id: 'session-confirm',
    config: { ask: true, kb: '', model: '', ...(overrides.config ?? {}) },
    text: (k, v) => lookupText(k, v),
    effect(fn) {
      const stop = fn();
      if (typeof stop === 'function') cleanups.push(stop);
    },
    slots: { mount() {} },
    packages: { set: async () => {} },
    composer: {
      say: (msg) => composerSays.push(msg),
    },
    sessions: {
      summary: (id) => ({ title: `会话 ${id}` }),
      index: { all: () => [] },
      ...(overrides.sessions ?? {}),
    },
    core: {
      request: async (op, payload) => {
        coreCalls.push({ op, payload });
        if (op === 'kb.list') return { bases: [] };
        if (op === 'session.export') return { text: 'user: hi\nassistant: hello' };
        if (op === 'session.recap') return { text: '看了皮肤变量表，改了圆角和间距，测试通过。', cached: false };
        if (op === 'model.call') {
          modelCalls.push(payload);
          return { text: '# 总结\n\n内容完整。' };
        }
        if (op === 'kb.create') return { base: { id: 'kb-new-1', name: payload?.name ?? 'new-kb' } };
        if (op === 'blob.put') return { blob: 'blob-1' };
        if (op === 'kb.add') return { ok: true, path: payload?.path ?? 'summaries/doc.md' };
        return {};
      },
      ...(overrides.core ?? {}),
    },
    model: {
      call: async (req) => {
        modelCalls.push(req);
        return { text: '# 总结\n\n内容完整。' };
      },
      ...(overrides.model ?? {}),
    },
    _composerSays: composerSays,
    _coreCalls: coreCalls,
    _modelCalls: modelCalls,
    dispose() {
      for (const fn of cleanups.splice(0)) fn();
    },
    ...overrides,
  };
  if (overrides.config) ctx.config = { ask: true, kb: '', model: '', ...overrides.config };
  return ctx;
}

const flush = (ms = 0) => new Promise((r) => setTimeout(r, ms));

function makeLive() {
  return {
    dialogs: new Set(),
    watchers: new Set(),
    undo: [],
    closed: false,
    strip: null,
    task: null,
    queue: [],
    pendingIds: new Set(),
    running: false,
    paused: false,
    batch: { articles: [], rounds: [], labels: [] },
  };
}

function flattenKeys(obj, prefix = '') {
  const out = new Map();
  for (const [k, v] of Object.entries(obj ?? {})) {
    const next = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      for (const [ck, cv] of flattenKeys(v, next)) out.set(ck, cv);
    } else {
      out.set(next, String(v ?? ''));
    }
  }
  return out;
}

function placeholdersOf(str) {
  return new Set([...String(str).matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1]));
}

describe('a. Manifest 与多语言完整性', () => {
  it('web/manifest.json 结构合法且包含 composer~ 懒依赖', () => {
    assert.equal(manifest.id, 'session-confirm');
    assert.equal(typeof manifest.version, 'string');
    assert.ok(Array.isArray(manifest.inject));
    for (const dep of ['packages', 'sessions', 'slots', 'core', 'composer~']) {
      assert.ok(manifest.inject.includes(dep), `manifest.inject 缺少 ${dep}`);
    }
    assert.ok(Array.isArray(manifest.styles) && manifest.styles.includes('style.css'));
    assert.ok(manifest.text && manifest.text.zh && manifest.text.en && manifest.text.ja);
  });

  it('zh / en / ja 三语 key 集合与占位符 {...} 完全一致', () => {
    const zh = flattenKeys(manifest.text.zh);
    const en = flattenKeys(manifest.text.en);
    const ja = flattenKeys(manifest.text.ja);

    const zhKeys = [...zh.keys()].sort();
    const enKeys = [...en.keys()].sort();
    const jaKeys = [...ja.keys()].sort();

    assert.deepEqual(enKeys, zhKeys, 'en 与 zh 的 i18n key 集合不一致');
    assert.deepEqual(jaKeys, zhKeys, 'ja 与 zh 的 i18n key 集合不一致');

    for (const k of zhKeys) {
      const pZh = [...placeholdersOf(zh.get(k))].sort();
      const pEn = [...placeholdersOf(en.get(k))].sort();
      const pJa = [...placeholdersOf(ja.get(k))].sort();
      assert.deepEqual(pEn, pZh, `key "${k}" 的 en 与 zh 占位符不一致`);
      assert.deepEqual(pJa, pZh, `key "${k}" 的 ja 与 zh 占位符不一致`);
    }
  });

  it('web/index.js 中静态引用的 ctx.text(...) key 全部存在于 manifest.text', () => {
    const zh = flattenKeys(manifest.text.zh);
    const matches = [...allWebJsSource.matchAll(/ctx\.text\(\s*['"]([a-zA-Z0-9_.]+)['"]/g)];
    assert.ok(matches.length > 10, '应能提取到静态 ctx.text 调用');
    const missing = [];
    for (const m of matches) {
      if (!zh.has(m[1])) missing.push(m[1]);
    }
    assert.deepEqual(missing, [], `web/*.js 引用了未定义的 i18n key: ${missing.join(', ')}`);
  });
});

describe('b. 第 8 项核心行为', () => {
  beforeEach(() => {
    setupDom();
    globalThis.__SC_TEST__.failImports.clear();
    globalThis.__SC_TEST__.sidebarCalls = [];
    globalThis.__SC_TEST__.sessionsCalls = [];
    globalThis.__SC_TEST__.projectCalls = [];
    mod.modalStack.length = 0;
  });

  it('urlOf 优先基于 document.baseURI 解析并在离线无 HTTP baseURI 时回退 import.meta.url', () => {
    document.baseURI = 'https://proxy.example.com/miyu/sub/';
    assert.equal(mod.urlOf('src/ui/sidebar.js'), 'https://proxy.example.com/miyu/sub/src/ui/sidebar.js');
    assert.equal(mod.urlOf('/src/ui/app.js'), 'https://proxy.example.com/miyu/sub/src/ui/app.js');

    document.baseURI = '';
    const offlineUrl = mod.urlOf('src/ui/sidebar.js');
    assert.ok(offlineUrl.endsWith('/src/ui/sidebar.js'), `离线回退 URL 异常: ${offlineUrl}`);
    assert.ok(!offlineUrl.startsWith('http'), '离线时不应解析为 http(s)');
  });

  it('wrapEntries 并发挂载且 3 个入口全部失效时显式 warn + composer.say 提醒一次', async () => {
    const warns = [];
    const origWarn = console.warn;
    console.warn = (...args) => warns.push(args.join(' '));
    try {
      const ctx = makeCtx();
      const live = makeLive();
      globalThis.__SC_TEST__.failImports.add('sidebar');
      globalThis.__SC_TEST__.failImports.add('sessions-page');
      globalThis.__SC_TEST__.failImports.add('app');
      globalThis.fetch = async () => ({ ok: false, status: 404 });

      await mod.wrapEntries(ctx, live);

      assert.equal(ctx._composerSays.length, 1, '全部入口失败时应通过 composer.say 提醒 1 次');
      assert.ok(ctx._composerSays[0].includes('没有包上'), '提醒文案应包含 entries_failed');
      assert.ok(warns.some((w) => w.includes('没有包上')), '应输出 entries_failed 告警');
    } finally {
      console.warn = origWarn;
    }
  });

  it('进度小条复用按钮与列表 DOM 节点，且删除完成后 task.run 置为 null 释放引用', async () => {
    const ctx = makeCtx();
    const live = makeLive();
    const strip = mod.ensureStrip(ctx, live);

    const task = {
      id: 't1',
      ids: ['s1', 's2'],
      choice: { review: true, mode: 'new', name: '测试库', taken: [] },
      kb: '测试库',
      run: async () => {},
      articles: [],
      rounds: [
        { id: 's1', title: '会话 s1', state: 'waiting' },
        { id: 's2', title: '会话 s2', state: 'waiting' },
      ],
      phase: 'export',
      deleting: false,
      canceled: false,
      controller: new AbortController(),
    };
    live.task = task;
    strip.task = task;
    strip.expanded = true;
    mod.paintBusy(ctx, live, task);

    const firstCancelBtn = strip.actions.children[0];
    const firstRoundLi = strip.roundNodes.get('s1').li;
    assert.ok(firstCancelBtn, '应创建取消按钮');
    assert.ok(firstRoundLi, '应创建轮次列表项');

    task.phase = 'summary';
    task.rounds[0].state = 'done';
    mod.paintBusy(ctx, live, task);
    assert.equal(strip.actions.children[0], firstCancelBtn, '进度小条取消按钮应复用同一 DOM 节点');
    assert.equal(strip.roundNodes.get('s1').li, firstRoundLi, '进度列表项应复用同一 DOM 节点');

    let ranDelete = false;
    task.run = async () => {
      ranDelete = true;
    };
    await mod.runTask(ctx, live, task);
    assert.equal(ranDelete, true, '应执行原删除函数');
    assert.equal(task.run, null, '删除完成后应将 task.run 置为 null 释放闭包');
    if (live.strip?.hideTimer) clearTimeout(live.strip.hideTimer);
  });

  it('多篇预览支持 1 / N 切换，打开时暂停 60s 自动隐藏并在关闭后恢复', () => {
    const ctx = makeCtx();
    const live = makeLive();
    const strip = mod.ensureStrip(ctx, live);
    strip.view = { state: 'done', count: 2, label: '回顾库' };
    mod.setHideTimer(ctx, live, mod.SUCCESS_HIDE_MS);
    assert.ok(live.strip.hideTimer, '完成态小条应启动 60s 自动隐藏定时器');

    const task = {
      kb: '回顾库',
      choice: { kb: 'kb-1', label: '回顾库' },
      articles: [
        { title: '第一篇', text: '正文一', kb: 'kb-1', label: '回顾库', path: 'summaries/1.md' },
        { title: '第二篇', text: '正文二', kb: 'kb-1', label: '回顾库', path: 'summaries/2.md' },
      ],
    };

    const timers = [];
    const origSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = (fn, ms, ...args) => {
      const id = origSetTimeout(fn, ms, ...args);
      timers.push({ ms, id });
      return id;
    };
    try {
      mod.openView(ctx, live, task);
      assert.equal(live.strip.hideTimer, null, '打开预览窗后应暂停并清空 hideTimer');

      const pager = document.body.querySelector('.sc-view-pager');
      const titleEl = document.body.querySelector('.sc-view-title');
      const navBtns = document.body.querySelector('.sc-view-nav').children.filter((el) => el.tagName === 'BUTTON');
      const [prevBtn, nextBtn] = navBtns;
      assert.equal(pager.textContent, '1 / 2');
      assert.equal(titleEl.textContent, '第一篇');
      assert.equal(prevBtn.disabled, true);
      assert.equal(nextBtn.disabled, false);

      nextBtn.click();
      assert.equal(pager.textContent, '2 / 2');
      assert.equal(titleEl.textContent, '第二篇');
      assert.equal(prevBtn.disabled, false);
      assert.equal(nextBtn.disabled, true);

      document.dispatchEvent({ type: 'keydown', key: 'ArrowLeft' });
      assert.equal(pager.textContent, '1 / 2');
      assert.equal(titleEl.textContent, '第一篇');

      const closeBtn = document.body.querySelector('.sc-view-foot').children.find((el) => el.tagName === 'BUTTON');
      closeBtn.click();
      assert.ok(live.strip.hideTimer, '关闭预览窗后应恢复 hideTimer');
      assert.ok(timers.some((t) => t.ms === mod.SUCCESS_HIDE_MS), '恢复的定时器时长应为 60000ms');
    } finally {
      globalThis.setTimeout = origSetTimeout;
      if (live.strip?.hideTimer) clearTimeout(live.strip.hideTimer);
    }
  });
});

describe('c. 第 9 项交互、无障碍与 CSS 兜底', () => {
  beforeEach(() => {
    setupDom();
    mod.modalStack.length = 0;
  });

  it('openAsk 与 openView 在输入法 isComposing 或 keyCode === 229 时按 Esc 不误关', async () => {
    const ctx = makeCtx({
      core: { request: async (op) => (op === 'kb.list' ? { bases: [] } : {}) },
    });
    const live = makeLive();

    const pAsk = mod.openAsk(ctx, live, { ids: ['s1'] });
    await flush(5);
    assert.ok(document.body.querySelector('.sc-ask'));

    document.dispatchEvent({ type: 'keydown', key: 'Escape', isComposing: true });
    document.dispatchEvent({ type: 'keydown', key: 'Escape', keyCode: 229 });
    assert.equal(mod.modalStack.length, 1, '输入法组合态 Esc 不应关闭确认框');

    document.dispatchEvent({ type: 'keydown', key: 'Escape' });
    const res = await pAsk;
    assert.equal(res, null);
    assert.equal(mod.modalStack.length, 0);

    mod.openView(ctx, live, { articles: [{ title: 'A', text: 'B', kb: 'K' }] });
    assert.equal(mod.modalStack.length, 1);
    document.dispatchEvent({ type: 'keydown', key: 'Escape', isComposing: true });
    document.dispatchEvent({ type: 'keydown', key: 'Escape', keyCode: 229 });
    assert.equal(mod.modalStack.length, 1, '输入法组合态 Esc 不应关闭预览框');
    document.dispatchEvent({ type: 'keydown', key: 'Escape' });
    assert.equal(mod.modalStack.length, 0);
  });

  it('框内拖选滑到遮罩松开不误关，只有遮罩按下并松开才关闭', async () => {
    const ctx = makeCtx({
      core: { request: async (op) => (op === 'kb.list' ? { bases: [] } : {}) },
    });
    const live = makeLive();

    const pAsk = mod.openAsk(ctx, live, { ids: ['s1'] });
    await flush(5);
    const layer = document.body.querySelector('.sc-ask');
    const card = document.body.querySelector('.sc-card');

    layer.dispatchEvent({ type: 'pointerdown', target: card });
    layer.dispatchEvent({ type: 'click', target: layer });
    assert.equal(mod.modalStack.length, 1, '框内按下滑到遮罩松开不应关闭确认框');

    layer.dispatchEvent({ type: 'pointerdown', target: layer });
    layer.dispatchEvent({ type: 'click', target: layer });
    assert.equal(await pAsk, null);
    assert.equal(mod.modalStack.length, 0);

    mod.openView(ctx, live, { articles: [{ title: 'A', text: 'B', kb: 'K' }] });
    const viewLayer = document.body.querySelector('.sc-view');
    const viewCard = document.body.querySelector('.sc-view-card');
    viewLayer.dispatchEvent({ type: 'pointerdown', target: viewCard });
    viewLayer.dispatchEvent({ type: 'click', target: viewLayer });
    assert.equal(mod.modalStack.length, 1, '预览框内按下滑到遮罩松开不应关闭');
    viewLayer.dispatchEvent({ type: 'pointerdown', target: viewLayer });
    viewLayer.dispatchEvent({ type: 'click', target: viewLayer });
    assert.equal(mod.modalStack.length, 0);
  });

  it('openAsk 关闭动画过滤子元素冒泡的 animationend', async () => {
    const ctx = makeCtx({
      core: { request: async (op) => (op === 'kb.list' ? { bases: [] } : {}) },
    });
    const live = makeLive();
    const pAsk = mod.openAsk(ctx, live, { ids: ['s1'] });
    await flush(5);
    const layer = document.body.querySelector('.sc-ask');
    const card = document.body.querySelector('.sc-card');

    document.dispatchEvent({ type: 'keydown', key: 'Escape' });
    await pAsk;
    assert.ok(layer.classList.contains('is-leaving'));
    assert.equal(layer.isConnected, true, '触发退场动画时 layer 仍在 DOM 中');

    layer.dispatchEvent({ type: 'animationend', target: card });
    assert.equal(layer.isConnected, true, '子元素 animationend 不应提前移除 layer');

    layer.dispatchEvent({ type: 'animationend', target: layer });
    assert.equal(layer.isConnected, false, 'layer 自身 animationend 应立即移除节点');
  });

  it('<label for> 与 <select id> 及新建输入框 <input id> 正确关联', async () => {
    const ctx = makeCtx({
      core: { request: async (op) => (op === 'kb.list' ? { bases: [{ id: 'kb1', name: '库1' }] } : {}) },
    });
    const live = makeLive();
    const pAsk = mod.openAsk(ctx, live, { ids: ['s1'] });
    await flush(5);

    const switchBtn = document.body.querySelector('.sc-switch');
    switchBtn.click();

    const select = document.body.querySelector('.sc-select');
    const input = document.body.querySelector('.sc-input');
    const labels = document.body.querySelectorAll('.sc-label');
    assert.ok(select.id, 'select 应有 id');
    assert.ok(input.id, 'input 应有 id');
    assert.ok(labels.some((l) => l.htmlFor === select.id), '应存在 htmlFor 指向 select.id 的 label');
    assert.ok(labels.some((l) => l.htmlFor === input.id), '应存在 htmlFor 指向 input.id 的 label');

    document.dispatchEvent({ type: 'keydown', key: 'Escape' });
    await pAsk;
  });

  it('旧环境无 inert 时回退 aria-hidden="true"，并在关闭后准确还原原值', () => {
    const siblingNoAttr = document.createElement('div');
    const siblingFalse = document.createElement('div');
    siblingFalse.setAttribute('aria-hidden', 'false');
    const layer = document.createElement('div');
    document.body.append(siblingNoAttr, siblingFalse, layer);

    assert.equal('inert' in siblingNoAttr, false, '测试环境应模拟无 inert 属性');
    const restore1 = mod.inertOthers(layer);
    const restore2 = mod.inertOthers(layer);

    assert.equal(siblingNoAttr.getAttribute('aria-hidden'), 'true');
    assert.equal(siblingFalse.getAttribute('aria-hidden'), 'true');

    restore1();
    assert.equal(siblingNoAttr.getAttribute('aria-hidden'), 'true');
    assert.equal(siblingFalse.getAttribute('aria-hidden'), 'true');

    restore2();
    assert.equal(siblingNoAttr.getAttribute('aria-hidden'), null);
    assert.equal(siblingFalse.getAttribute('aria-hidden'), 'false');
  });

  it('web/style.css 包含禁用危险按钮、CSS 变量 fallback 与窄屏滚动约束', () => {
    assert.match(styleSource, /\.sc-btn\.sc-danger:not\(:disabled\):hover/);
    assert.match(styleSource, /\.sc-btn\.sc-danger:disabled:hover/);
    assert.match(styleSource, /max-height:\s*calc\(100dvh\s*-\s*32px\)/);
    assert.match(styleSource, /overflow-y:\s*auto/);
    assert.match(styleSource, /overscroll-behavior:\s*contain/);
    for (const v of ['--surface', '--text', '--danger', '--line', '--r-14', '--space']) {
      const re = new RegExp(`var\\(${v}\\s*,`);
      assert.match(styleSource, re, `CSS 变量 ${v} 应提供 fallback 默认值`);
    }
  });
});

describe('d. v0.4.8+ 核心契约', () => {
  beforeEach(() => {
    setupDom();
    mod.modalStack.length = 0;
  });

  it('回顾开关默认关闭：直接点删除不调模型不写库，直接返回 { review: false }', async () => {
    const ctx = makeCtx({
      core: { request: async (op) => (op === 'kb.list' ? { bases: [{ id: 'kb1', name: '库1' }] } : {}) },
    });
    const live = makeLive();
    const pAsk = mod.openAsk(ctx, live, { ids: ['s1'] });
    await flush(5);

    const switchBtn = document.body.querySelector('.sc-switch');
    const field = document.body.querySelector('.sc-field');
    assert.equal(switchBtn.getAttribute('aria-checked'), 'false');
    assert.equal(switchBtn.classList.contains('is-on'), false);
    assert.equal(field.hidden, true, '默认关闭时「回顾到」字段应隐藏');

    const delBtn = document.body.querySelector('.sc-danger');
    assert.equal(delBtn.disabled, false, '默认关闭时删除按钮立即可用');
    delBtn.click();

    const choice = await pAsk;
    assert.deepEqual(choice, { review: false });
    assert.equal(ctx._modelCalls.length, 0);
  });

  it('零可写库时不锁死开关，仍可拨开并选择新建知识库', async () => {
    const ctx = makeCtx({
      core: { request: async (op) => (op === 'kb.list' ? { bases: [] } : {}) },
    });
    const live = makeLive();
    const pAsk = mod.openAsk(ctx, live, { ids: ['s1'] });
    await flush(10);

    const switchBtn = document.body.querySelector('.sc-switch');
    assert.equal(switchBtn.disabled, false, '零库时开关不应被禁用');
    switchBtn.click();
    assert.equal(switchBtn.getAttribute('aria-checked'), 'true');

    const select = document.body.querySelector('.sc-select');
    assert.equal(select.value, '__auto__');
    select.value = '__new__';
    select.dispatchEvent(new Event('change'));
    const delBtn = document.body.querySelector('.sc-danger');
    assert.equal(delBtn.disabled, false);
    delBtn.click();

    const choice = await pAsk;
    assert.equal(choice.review, true);
    assert.equal(choice.mode, 'new');
  });

  it('AI 自动归类：命中已有库直接写入，未命中按主题新建库并去掉文件名 UUID 尾缀', async () => {
    const created = [];
    const added = [];
    let callIdx = 0;
    const ctx = makeCtx({
      sessions: {
        summary: (id) => ({ title: id === 's1' ? 'Miyu Card Padding' : 'Niri Keybind Setup' }),
      },
      core: {
        request: async (op, params) => {
          if (op === 'session.export') return { text: 'some conversation' };
          if (op === 'session.recap') {
            return {
              text: params.session === 's1-abcdef'
                ? '补齐右栏回收站卡片水平 12px 内边距并跑通测试。'
                : '整理了 niri 工作区切换快捷键配置。',
              cached: params.session === 's1-abcdef',
            };
          }
          if (op === 'model.call') {
            callIdx += 1;
            if (callIdx === 1) {
              return {
                text: [
                  'KB_ACTION: existing',
                  'KB_ID: miyu-kb',
                  'KB_NAME:',
                  'KB_DESC:',
                  'DOC_TITLE: 右栏卡片内边距修复',
                ].join('\n'),
              };
            }
            return {
              text: [
                'KB_ACTION: new',
                'KB_ID:',
                'KB_NAME: Arch Linux',
                'KB_DESC: Arch 与 niri 桌面配置笔记',
                'DOC_TITLE: niri 快捷键配置',
              ].join('\n'),
            };
          }
          if (op === 'blob.put') return { blob: `blob-${callIdx}` };
          if (op === 'kb.create') {
            created.push(params);
            return { ok: true };
          }
          if (op === 'kb.add') {
            added.push(params);
            return { ok: true };
          }
          return {};
        },
      },
    });
    const choice = {
      review: true,
      mode: 'auto',
      name: 'fallback-name',
      bases: [{ id: 'miyu-kb', name: 'MiyuWeb', description: 'Miyu 扩展开发' }],
      taken: ['miyu-kb'],
    };
    const res = await mod.archive(ctx, ['s1-abcdef', 's2-123456'], choice);
    assert.equal(res.ok, true);
    assert.equal(added.length, 2);
    assert.equal(added[0].kb, 'miyu-kb');
    assert.match(added[0].path, /^summaries\/\d{4}-\d{2}-\d{2}-右栏卡片内边距修复\.md$/);
    assert.equal(created.length, 1);
    assert.equal(created[0].name, 'Arch Linux');
    assert.equal(created[0].description, 'Arch 与 niri 桌面配置笔记');
    assert.equal(added[1].kb, created[0].kb);
    assert.match(added[1].path, /^summaries\/\d{4}-\d{2}-\d{2}-niri-快捷键配置\.md$/);
    assert.equal(callIdx, 2);
  });

  it('不回顾直删时若 removeMany 返回缺失条目，应捕获 delete_incomplete 并给出可见提示与告警', async () => {
    const warns = [];
    const origWarn = console.warn;
    console.warn = (...args) => warns.push(args.join(' '));
    const ctx = makeCtx({
      sessions: { summary: (id) => ({ title: `会话 ${id}` }) },
    });
    try {
      realMod.apply(ctx);
      await flush(20);

      const sidebar = new globalThis.__SC_TEST__.Sidebar();
      sidebar.on = {
        removeMany: async () => [],
      };
      const pRemove = sidebar.removeAll(['s-conflict']);
      await flush(10);

      const delBtn = document.body.querySelector('.sc-danger');
      assert.ok(delBtn, '应弹出确认框');
      delBtn.click();
      await pRemove;
      await flush(20);

      assert.ok(warns.some((w) => w.includes('未能删除')), `应输出告警，实际：${warns.join(' | ')}`);
      const stripText = document.body.querySelector('.sc-strip-text');
      assert.ok(stripText && stripText.textContent.includes('未能删除'), `应显示可见失败提示，实际：${stripText?.textContent ?? ''}`);
    } finally {
      console.warn = origWarn;
      ctx.dispose();
    }
  });

  it('读库失败时禁用回顾开关并显示 list_failed 提示，仍可直接删除或取消', async () => {
    const ctx = makeCtx({
      core: {
        request: async (op) => {
          if (op === 'kb.list') throw new Error('network down');
          return {};
        },
      },
    });
    const live = makeLive();
    const pAsk = mod.openAsk(ctx, live, { ids: ['s1'] });
    await flush(10);

    const switchBtn = document.body.querySelector('.sc-switch');
    assert.equal(switchBtn.disabled, true, '读库失败时回顾开关应禁用');
    assert.equal(switchBtn.getAttribute('aria-checked'), 'false');
    const reviewNote = document.body.querySelectorAll('.sc-note').find((n) => !n.hidden && n.textContent.includes('知识库清单没读出来'));
    assert.ok(reviewNote, '应显示 archive.review.list_failed 提示');

    const delBtn = document.body.querySelector('.sc-danger');
    assert.equal(delBtn.disabled, false, '读库失败时仍可直接点删除');
    delBtn.click();
    assert.deepEqual(await pAsk, { review: false });
  });

  it('删项目时若索引返回 null 则按失败处理，不删项目并提示 project_unknown', async () => {
    const warns = [];
    const origWarn = console.warn;
    console.warn = (...args) => warns.push(args.join(' '));
    try {
      const ctx = makeCtx({
        sessions: {
          summary: (id) => ({ title: `会话 ${id}` }),
          index: { all: () => null },
        },
      });
      realMod.apply(ctx);
      await flush(20);

      const app = new App(() => null, new Map());
      const res = await app.deleteProject('proj-1');
      assert.equal(res, undefined);
      assert.equal(globalThis.__SC_TEST__.projectCalls.length, 0, '索引不可用时绝不调用原 deleteProject');
      assert.ok(ctx._composerSays.some((m) => m.includes('读不到会话清单')), '应通过 composer.say 提示 project_unknown');
      ctx.dispose();
    } finally {
      console.warn = origWarn;
    }
  });
});

describe('e. /delete (App.deleteCurrent) 拦截与后台回顾', () => {
  beforeEach(() => {
    setupDom();
    mod.modalStack.length = 0;
    globalThis.__SC_TEST__.failImports.clear();
    globalThis.__SC_TEST__.deleteCurrentCalls = [];
  });

  it('无当前会话、皮肤样张或 gone 会话时直接透传原生 deleteCurrent，不弹确认框', async () => {
    const ctx = makeCtx();
    realMod.apply(ctx);
    await flush(20);

    const appEmpty = new App(() => [], new Map(), { current: null });
    assert.equal(await appEmpty.deleteCurrent(), 'current-deleted');

    const appGallery = new App(() => [], new Map(), { current: 'gallery:skin' });
    assert.equal(await appGallery.deleteCurrent(), 'current-deleted');

    const sessions = new Map([['s-gone', { gone: true }]]);
    const appGone = new App(() => [], new Map(), { current: 's-gone', sessions });
    assert.equal(await appGone.deleteCurrent(), 'current-deleted');

    assert.deepEqual(globalThis.__SC_TEST__.deleteCurrentCalls, [null, 'gallery:skin', 's-gone']);
    assert.equal(document.body.querySelector('.sc-overlay'), null, '透传场景不应弹出确认框');
    ctx.dispose();
  });

  it('弹出确认框后点击取消不删除会话', async () => {
    const ctx = makeCtx({
      core: { request: async (op) => (op === 'kb.list' ? { bases: [{ id: 'kb1', name: '库1' }] } : {}) },
    });
    realMod.apply(ctx);
    await flush(20);

    const app = new App(() => [], new Map(), { current: 's-cancel' });
    const pDel = app.deleteCurrent();
    await flush(10);

    const cancelBtn = document.body.querySelector('.sc-btn');
    assert.ok(cancelBtn, '应弹出确认框');
    cancelBtn.click();

    const res = await pDel;
    assert.equal(res, undefined);
    assert.equal(globalThis.__SC_TEST__.deleteCurrentCalls.length, 0);
    ctx.dispose();
  });

  it('关闭回顾开关时直接调用原生 deleteCurrent，不导出不调模型不写库', async () => {
    const ctx = makeCtx({
      core: { request: async (op) => (op === 'kb.list' ? { bases: [{ id: 'kb1', name: '库1' }] } : {}) },
    });
    realMod.apply(ctx);
    await flush(20);

    const app = new App(() => [], new Map(), { current: 's-direct' });
    const pDel = app.deleteCurrent();
    await flush(10);

    const switchBtn = document.body.querySelector('.sc-switch');
    assert.equal(switchBtn.getAttribute('aria-checked'), 'false');
    const delBtn = document.body.querySelector('.sc-danger');
    delBtn.click();

    const res = await pDel;
    assert.equal(res, 'current-deleted');
    assert.deepEqual(globalThis.__SC_TEST__.deleteCurrentCalls, ['s-direct']);
    assert.equal(ctx._modelCalls.length, 0);
    assert.ok(!ctx._coreCalls.some((c) => c.op === 'session.export' || c.op === 'kb.add'));
    ctx.dispose();
  });

  it('开启回顾开关后走后台队列，写库成功后再执行真正删除', async () => {
    let releaseModel;
    const modelGate = new Promise((r) => {
      releaseModel = r;
    });
    const ctx = makeCtx({
      core: {
        request: async (op, payload) => {
          ctx._coreCalls.push({ op, payload });
          if (op === 'kb.list') return { bases: [{ id: 'kb1', name: '库1' }] };
          if (op === 'session.export') return { text: 'user: hello\nassistant: world' };
          if (op === 'session.recap') return { text: '完成了需求确认与测试。', cached: false };
          if (op === 'model.call') {
            ctx._modelCalls.push(payload);
            await modelGate;
            return { text: '# 回顾\n\n完成。' };
          }
          if (op === 'kb.create') return { base: { id: 'kb-new', name: payload?.name ?? '新库' } };
          if (op === 'blob.put') return { blob: 'blob-1' };
          if (op === 'kb.add') return { ok: true, path: 'summaries/s-review.md' };
          return {};
        },
      },
    });
    try {
      realMod.apply(ctx);
      await flush(20);

      const app = new App(() => [], new Map(), { current: 's-review' });
      const pDel = app.deleteCurrent();
      await flush(10);

      const switchBtn = document.body.querySelector('.sc-switch');
      switchBtn.click();
      assert.equal(switchBtn.getAttribute('aria-checked'), 'true');

      const delBtn = document.body.querySelector('.sc-danger');
      delBtn.click();
      const res = await pDel;
      assert.equal(res, undefined, '入队后应立即关闭确认框并返回');
      await flush(10);

      assert.equal(globalThis.__SC_TEST__.deleteCurrentCalls.length, 0, '回顾未完成前绝不调用原生 deleteCurrent');
      assert.ok(document.body.querySelector('.sc-strip'), '应显示左下角后台进度小条');

      // 回顾仍在运行中时重复触发 /delete 应被排队拦截
      const dupRes = await app.deleteCurrent();
      assert.equal(dupRes, undefined);
      assert.equal(document.body.querySelector('.sc-overlay'), null, '排队中的会话不应再弹确认框');

      releaseModel();
      await flush(30);

      assert.equal(ctx._modelCalls.length, 1);
      assert.ok(ctx._coreCalls.some((c) => c.op === 'kb.add'), '应已写入知识库');
      assert.deepEqual(globalThis.__SC_TEST__.deleteCurrentCalls, ['s-review'], '回顾写库成功后才应调用原生 deleteCurrent');
    } finally {
      ctx.dispose();
    }
  });

  it('停用扩展时完整还原 App.prototype.deleteCurrent', async () => {
    const origDeleteCurrent = App.prototype.deleteCurrent;
    const ctx = makeCtx();
    realMod.apply(ctx);
    await flush(20);

    assert.notEqual(App.prototype.deleteCurrent, origDeleteCurrent, '启用后应已包装 App.prototype.deleteCurrent');
    ctx.dispose();
    assert.equal(App.prototype.deleteCurrent, origDeleteCurrent, '停用后应还原为原始 deleteCurrent');

    const app = new App(() => [], new Map(), { current: 's-after-dispose' });
    const res = await app.deleteCurrent();
    assert.equal(res, 'current-deleted');
    assert.deepEqual(globalThis.__SC_TEST__.deleteCurrentCalls, ['s-after-dispose']);
    assert.equal(document.body.querySelector('.sc-overlay'), null);
  });
});

function setupMockIndexedDb() {
  const stores = new Map();
  const reqWith = (fn) => {
    const req = { result: undefined, error: null, onsuccess: null, onerror: null, onupgradeneeded: null };
    queueMicrotask(() => {
      try {
        req.result = fn(req);
        req.onsuccess?.({ target: req });
      } catch (err) {
        req.error = err;
        req.onerror?.({ target: req });
      }
    });
    return req;
  };
  globalThis.indexedDB = {
    open(name) {
      const db = {
        objectStoreNames: { contains: (s) => stores.has(`${name}:${s}`) },
        createObjectStore(s) {
          if (!stores.has(`${name}:${s}`)) stores.set(`${name}:${s}`, new Map());
          return {};
        },
        transaction(s) {
          const key = `${name}:${s}`;
          if (!stores.has(key)) stores.set(key, new Map());
          const map = stores.get(key);
          const tx = {
            oncomplete: null,
            onerror: null,
            onabort: null,
            objectStore() {
              return {
                put: (val) => reqWith(() => { map.set(val.id, val); return val.id; }),
                get: (id) => reqWith(() => map.get(id)),
                getAll: () => reqWith(() => [...map.values()]),
                delete: (id) => reqWith(() => { map.delete(id); return undefined; }),
                clear: () => reqWith(() => { map.clear(); return undefined; }),
              };
            },
          };
          return tx;
        },
        close() {},
      };
      const req = { result: db, error: null, onsuccess: null, onerror: null, onupgradeneeded: null };
      queueMicrotask(() => {
        try {
          req.onupgradeneeded?.({ target: req });
          req.onsuccess?.({ target: req });
        } catch (err) {
          req.error = err;
          req.onerror?.({ target: req });
        }
      });
      return req;
    },
  };
  return stores;
}

describe('f. 会话回收站（纯浏览器 IndexedDB、搜索、快捷打开与清空确认）', () => {
  beforeEach(() => {
    setupDom('https://miyu.example/');
    mod.modalStack.length = 0;
    globalThis.__SC_TEST__.failImports.clear();
    globalThis.__SC_TEST__.sidebarCalls = [];
    delete globalThis.indexedDB;
    delete globalThis.sessionStorage;
    delete globalThis.localStorage;
  });

  it('manifest.json 已移除 service 模式设置，并保留合规的回收站与超时设置项', () => {
    assert.equal(manifest.version, '0.8.2');
    assert.equal(manifest.settings.trash_mode, undefined);
    assert.equal(manifest.settings.trash_service_url, undefined);
    assert.equal(manifest.settings.trash_service_token, undefined);
    assert.equal(manifest.settings.trash_max_items.type, 'number');
    assert.equal(manifest.settings.trash_max_items.integer, true);
    assert.equal(manifest.settings.trash_max_items.default, 20);
    assert.equal(manifest.settings.trash_max_items.min, 1);
    assert.equal(manifest.settings.trash_max_items.max, 200);
    assert.equal(manifest.settings.trash_card_pin.type, 'boolean');
    assert.equal(manifest.settings.trash_card_pin.default, false);
    assert.equal(manifest.settings.archive_timeout_ms.type, 'number');
    assert.equal(manifest.settings.archive_timeout_ms.default, 120000);
  });

  it('sidebar.actions 挂载回收站 SVG 按钮并在卸载时完整清理', async () => {
    const slotMounts = [];
    let unmounted = false;
    const ctx = makeCtx({
      slots: {
        mount(slot, spec) {
          slotMounts.push({ slot, spec });
          if (slot === 'sidebar.actions') {
            const el = spec.render();
            document.body.append(el);
            return () => {
              unmounted = true;
              el.remove();
            };
          }
          return () => {};
        },
      },
    });

    realMod.apply(ctx);
    await flush(20);

    const trashMount = slotMounts.find((m) => m.slot === 'sidebar.actions');
    assert.ok(trashMount, '应挂载到 sidebar.actions');
    const btn = document.body.querySelector('[data-sc-trash-btn="1"]');
    assert.ok(btn, '应渲染回收站按钮');
    assert.equal(btn.getAttribute('aria-label'), '会话回收站');
    assert.equal(btn.title, '会话回收站');
    assert.ok(btn.querySelector('svg'), '按钮内应包含内联 SVG 图标');

    ctx.dispose();
    assert.equal(unmounted, true, '卸载时应调用 slots.mount 返回的清理函数');
    assert.equal(document.body.querySelector('[data-sc-trash-btn="1"]'), null, '卸载后按钮应从 DOM 移除');
  });

  it('删前静默导出备份到 IndexedDB、按 trash_max_items 淘汰旧条目，并支持分块 session.import 恢复', async () => {
    setupMockIndexedDb();
    globalThis.sessionStorage = {
      getItem: (k) => (k === 'miyu.web.session' ? JSON.stringify({ token: 'tok-web-1' }) : null),
    };
    const origFetch = globalThis.fetch;
    const zipBytes = new Uint8Array([80, 75, 3, 4, 1, 2, 3, 4]);
    const exportRequests = [];
    globalThis.fetch = async (url, init = {}) => {
      exportRequests.push({ url, init });
      if (String(url).endsWith('/export')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ url: '/download/s-export.zip' }),
        };
      }
      if (String(url).includes('/download/s-export.zip')) {
        return {
          ok: true,
          status: 200,
          arrayBuffer: async () => zipBytes.buffer.slice(0),
        };
      }
      return { ok: false, status: 404 };
    };

    try {
      const ctx = makeCtx({
        config: { ask: false, trash_max_items: 2 },
      });
      realMod.apply(ctx);
      await flush(20);

      const sidebar = new Sidebar();
      await sidebar.removeAll(['s1']);
      await flush(5);
      await sidebar.removeAll(['s2']);
      await flush(5);
      await sidebar.removeAll(['s3']);
      await flush(10);

      assert.equal(globalThis.__SC_TEST__.sidebarCalls.length, 3, '原删除应正常执行 3 次');
      assert.ok(exportRequests.some((r) => r.init?.headers?.Authorization === 'Bearer tok-web-1'), '应携带 web token 请求 /export');

      const items = await mod.listBrowserTrash();
      assert.equal(items.length, 2, '超出 trash_max_items=2 时应自动淘汰最旧条目');
      assert.deepEqual(items.map((x) => x.sessionId), ['s3', 's2']);

      const uploadedChunks = [];
      const restoreCtx = makeCtx({
        core: {
          request: async (op, payload) => {
            restoreCtx._coreCalls.push({ op, payload });
            if (op === 'blob.open') return { upload: 'up-1' };
            if (op === 'blob.write') {
              uploadedChunks.push(payload);
              return { ok: true };
            }
            if (op === 'blob.close') return { blob: 'blob-zip-1' };
            if (op === 'session.import') return { main: 's3-restored', sessions: ['s3-restored'], present: [] };
            return {};
          },
        },
      });
      const restored = await mod.restoreBrowserTrashItem(restoreCtx, items[0].id);
      assert.equal(restored.restoredSessionId, 's3-restored');
      const openCall = restoreCtx._coreCalls.find((c) => c.op === 'blob.open');
      assert.ok(typeof openCall?.payload?.name === 'string' && openCall.payload.name.endsWith('.zip'));
      assert.equal(openCall?.payload?.size, zipBytes.length);
      assert.ok(uploadedChunks.length >= 1, '应通过 blob.write 上传 base64 分块');
      assert.equal(uploadedChunks[0].upload, 'up-1');
      assert.equal(uploadedChunks[0].offset, 0);
      assert.equal(Buffer.from(uploadedChunks[0].data, 'base64').length, zipBytes.length);
      assert.ok(
        restoreCtx._coreCalls.some((c) => c.op === 'session.import' && c.payload?.blob === 'blob-zip-1'),
        '应调用 session.import 还原会话',
      );
      const after = await mod.listBrowserTrash();
      assert.equal(after.length, 1, '恢复成功后应从浏览器回收站移除该条目');
      ctx.dispose();
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('无 token 或 /export 不支持时优雅跳过备份不阻断原删除', async () => {
    setupMockIndexedDb();
    const origFetch = globalThis.fetch;
    globalThis.fetch = async () => ({ ok: false, status: 404 });
    try {
      const ctx = makeCtx({ config: { ask: false } });
      realMod.apply(ctx);
      await flush(20);

      const sidebar = new Sidebar();
      const res = await sidebar.removeAll(['s-no-token']);
      assert.equal(res, 'sidebar-deleted');
      const items = await mod.listBrowserTrash();
      assert.equal(items.length, 0);
      ctx.dispose();
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('回收站弹窗支持标题搜索、恢复后快捷打开、单条彻底删除与清空二次确认', async () => {
    setupMockIndexedDb();
    const zipBuf = new Uint8Array([80, 75, 3, 4]).buffer;
    await mod.saveBrowserTrashItem(
      { id: 'item-1', sessionId: 's-alpha', title: 'Alpha 设计讨论', deletedAt: 1700000002000, size: 2048, turns: 5, zip: zipBuf },
      20,
    );
    await mod.saveBrowserTrashItem(
      { id: 'item-2', sessionId: 's-beta', title: 'Beta 排障记录', deletedAt: 1700000001000, size: 1024, turns: 3, zip: zipBuf },
      20,
    );
    await mod.saveBrowserTrashItem(
      { id: 'item-3', sessionId: 's-gamma', title: 'Gamma 临时笔记', deletedAt: 1700000000000, size: 512, turns: 1, zip: zipBuf },
      20,
    );

    const openedSessions = [];
    const ctx = makeCtx({
      sessions: {
        open(id) {
          openedSessions.push(id);
        },
      },
      core: {
        request: async (op) => {
          if (op === 'blob.open') return { upload: 'up-open' };
          if (op === 'blob.write') return { ok: true };
          if (op === 'blob.close') return { blob: 'blob-open' };
          if (op === 'session.import') return { main: 's-alpha', sessions: ['s-alpha'], present: [] };
          return {};
        },
      },
    });
    const live = makeLive();
    mod.openTrash(ctx, live);
    await flush(20);

    assert.equal(document.body.querySelector('.sc-trash-badge').textContent, '浏览器回收站');
    assert.equal(document.body.querySelectorAll('.sc-trash-item').length, 3);

    // 输入法 isComposing 时按 Esc 不误关
    document.dispatchEvent({ type: 'keydown', key: 'Escape', isComposing: true });
    assert.ok(document.body.querySelector('.sc-trash'), 'isComposing 时 Esc 不应关闭回收站弹窗');

    // 搜索过滤与无匹配提示
    const searchInput = document.body.querySelector('.sc-trash-search');
    searchInput.value = 'beta';
    searchInput.dispatchEvent({ type: 'input' });
    assert.equal(document.body.querySelectorAll('.sc-trash-item').length, 1);
    assert.equal(document.body.querySelector('.sc-trash-item-title').textContent, 'Beta 排障记录');

    searchInput.value = '不存在的标题';
    searchInput.dispatchEvent({ type: 'input' });
    assert.equal(document.body.querySelectorAll('.sc-trash-item').length, 0);
    assert.equal(document.body.querySelector('.sc-trash-empty').textContent, '没有匹配的已删会话');

    // 清空搜索词，恢复第一条并点击「立即打开」
    searchInput.value = '';
    searchInput.dispatchEvent({ type: 'input' });
    assert.equal(document.body.querySelectorAll('.sc-trash-item').length, 3);

    const firstRestoreBtn = document.body.querySelectorAll('.sc-trash-item')[0].querySelectorAll('button')[0];
    firstRestoreBtn.click();
    await flush(20);
    assert.equal(document.body.querySelectorAll('.sc-trash-item').length, 2);
    const openNowBtn = document.body.querySelector('.sc-trash-alert-actions')?.querySelector('button');
    assert.ok(openNowBtn, '恢复成功后且宿主支持 sessions.open 时应显示「立即打开」按钮');
    assert.equal(openNowBtn.textContent, '立即打开');

    // 点「立即打开」应切到恢复的会话并关闭弹窗
    openNowBtn.click();
    assert.deepEqual(openedSessions, ['s-alpha']);
    assert.equal(document.body.querySelector('.sc-trash'), null);

    // 重新打开弹窗：测试单条彻底删除与清空二次确认
    mod.openTrash(ctx, live);
    await flush(20);
    assert.equal(document.body.querySelectorAll('.sc-trash-item').length, 2);

    // 彻底删除第一条（Beta）
    const purgeBtn = document.body.querySelectorAll('.sc-trash-item')[0].querySelectorAll('button')[1];
    assert.equal(purgeBtn.textContent, '彻底删除');
    purgeBtn.click();
    await flush(10);
    assert.equal(purgeBtn.textContent, '确认删除？');
    assert.equal(document.body.querySelectorAll('.sc-trash-item').length, 2, '首次点击彻底删除不应直接删除');
    purgeBtn.click();
    await flush(20);
    assert.equal(document.body.querySelectorAll('.sc-trash-item').length, 1);

    // 点一次「清空」只进入二次确认态，不立即清空
    const clearBtn = document.body.querySelector('.sc-trash-head-actions').querySelectorAll('button')[1];
    assert.equal(clearBtn.textContent, '清空');
    clearBtn.click();
    await flush(10);
    assert.equal(clearBtn.textContent, '确认清空？');
    assert.equal((await mod.listBrowserTrash()).length, 1, '首次点击清空不应直接删除数据');

    // 再次点击「确认清空？」才真正清空
    clearBtn.click();
    await flush(20);
    assert.equal((await mod.listBrowserTrash()).length, 0);
    assert.equal(document.body.querySelector('.sc-trash-empty').textContent, '回收站是空的');

    document.dispatchEvent({ type: 'keydown', key: 'Escape' });
    assert.equal(document.body.querySelector('.sc-trash'), null);
  });

  it('原生回收站：自动探测 trash.list，跳过删前 /export 备份，并支持列表、恢复、单条删除与清空', async () => {
    setupMockIndexedDb();
    let fetchCount = 0;
    const origFetch = globalThis.fetch;
    globalThis.fetch = async () => {
      fetchCount += 1;
      return { ok: true, json: async () => ({ url: '/dl/should-not-run.zip' }) };
    };
    globalThis.sessionStorage = { getItem: () => 'tok-native' };
    try {
      let nativeRows = [
        { session: 's-parent', title: '父会话讨论', deleted_at: '2026-12-20T12:00:00.000Z', bytes: 4096, children: 1 },
        { session: 's-preview', preview: '无标题首句预览', deleted_at: '2026-12-20T11:00:00.000Z', bytes: 1024, children: 0 },
        { session: 's-solo', title: '独立会话', deleted_at: '2026-12-20T10:00:00.000Z', bytes: 2048, children: 0 },
        { session: 's-last', title: '最后一条', deleted_at: '2026-12-20T09:00:00.000Z', bytes: 512, children: 0 },
      ];
      const openedSessions = [];
      const rpcLog = [];
      const ctx = makeCtx({
        sessions: {
          open(id) {
            openedSessions.push(id);
          },
        },
        core: {
          request: async (op, payload) => {
            rpcLog.push({ op, payload });
            if (op === 'trash.list') return { sessions: nativeRows, keep_days: 7 };
            if (op === 'trash.restore') {
              const restored = payload.session === 's-parent' ? ['s-parent', 's-child'] : [payload.session];
              nativeRows = nativeRows.filter((r) => !restored.includes(r.session));
              return { sessions: restored };
            }
            if (op === 'trash.purge') {
              nativeRows = nativeRows.filter((r) => r.session !== payload.session);
              return { removed: 1 };
            }
            if (op === 'trash.clear') {
              assert.deepEqual(payload, {}, 'trash.clear 不得传多余参数');
              const removed = nativeRows.length;
              nativeRows = [];
              return { removed, failed: 0 };
            }
            return {};
          },
        },
      });
      const live = makeLive();

      // 原生模式：删前备份应自动跳过，不发 /export 也不写 IndexedDB
      await mod.backupBeforeDelete(ctx, live, ['s-skip']);
      assert.equal(live.trashMode, 'native');
      assert.equal(fetchCount, 0, '原生回收站模式下不应触发 /export 备份');
      assert.equal((await mod.listBrowserTrash()).length, 0);

      // 打开弹窗应展示「原生回收站」徽章、完整列表（含 preview 回退标题与子会话数）
      mod.openTrash(ctx, live);
      await flush(20);
      assert.equal(document.body.querySelector('.sc-trash-badge').textContent, '原生回收站');
      const keepHint = document.body.querySelector('.sc-trash-keep');
      assert.equal(keepHint.hidden, false);
      assert.equal(keepHint.textContent, '已删会话保留 7 天，到期由核心自动清理');
      const titles = [...document.body.querySelectorAll('.sc-trash-item-title')].map((el) => el.textContent);
      assert.deepEqual(titles, ['父会话讨论', '无标题首句预览', '独立会话', '最后一条']);
      const firstMeta = document.body.querySelectorAll('.sc-trash-item-meta')[0].textContent;
      assert.ok(firstMeta.includes('含 1 个子会话'), `首条元信息应包含子会话数量，实际为: ${firstMeta}`);

      // 恢复父会话调用官方 trash.restore，并弹出「立即打开」
      const restoreParentBtn = document.body.querySelectorAll('.sc-trash-item')[0].querySelectorAll('button')[0];
      restoreParentBtn.click();
      await flush(20);
      assert.equal(document.body.querySelectorAll('.sc-trash-item').length, 3);
      assert.ok(rpcLog.some((r) => r.op === 'trash.restore' && r.payload?.session === 's-parent'));
      assert.ok(document.body.querySelector('.sc-trash-status').querySelector('p').textContent.includes('原生回收站'));
      const openBtn = document.body.querySelector('.sc-trash-alert-actions')?.querySelector('button');
      assert.ok(openBtn);
      openBtn.click();
      assert.deepEqual(openedSessions, ['s-parent']);
      assert.equal(document.body.querySelector('.sc-trash'), null);

      // 重新打开：单条彻底删除 + 二次确认清空
      mod.openTrash(ctx, live);
      await flush(20);
      assert.equal(document.body.querySelectorAll('.sc-trash-item').length, 3);
      const nativePurgeBtn = document.body.querySelectorAll('.sc-trash-item')[0].querySelectorAll('button')[1];
      nativePurgeBtn.click();
      await flush(10);
      assert.equal(nativePurgeBtn.textContent, '确认删除？');
      assert.equal(document.body.querySelectorAll('.sc-trash-item').length, 3);
      nativePurgeBtn.click();
      await flush(20);
      assert.equal(document.body.querySelectorAll('.sc-trash-item').length, 2);

      const clearBtn = document.body.querySelector('.sc-trash-head-actions').querySelectorAll('button')[1];
      clearBtn.click();
      await flush(10);
      assert.equal(clearBtn.textContent, '确认清空？');
      clearBtn.click();
      await flush(20);
      assert.equal(nativeRows.length, 0);
      assert.equal(document.body.querySelector('.sc-trash-empty').textContent, '回收站是空的');

      document.dispatchEvent({ type: 'keydown', key: 'Escape' });
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('原生回收站：trash.clear 部分失败（数字 failed > 0）时刷新列表并给出提示', async () => {
    let nativeRows = [
      { session: 's-ok', title: '可删会话', deleted_at: '2026-12-20T12:00:00.000Z', bytes: 512, children: 0 },
      { session: 's-stuck', title: '残留会话', deleted_at: '2026-12-20T11:00:00.000Z', bytes: 512, children: 0 },
    ];
    const ctx = makeCtx({
      core: {
        request: async (op) => {
          if (op === 'trash.list') return { sessions: nativeRows, keep_days: 7 };
          if (op === 'trash.clear') {
            nativeRows = nativeRows.filter((r) => r.session === 's-stuck');
            return { removed: 1, failed: 1 };
          }
          return {};
        },
      },
    });
    const live = makeLive();
    mod.openTrash(ctx, live);
    await flush(20);
    const clearBtn = document.body.querySelector('.sc-trash-head-actions').querySelectorAll('button')[1];
    clearBtn.click();
    await flush(10);
    clearBtn.click();
    await flush(20);
    assert.equal(document.body.querySelectorAll('.sc-trash-item').length, 1);
    assert.equal(document.body.querySelector('.sc-trash-item-title').textContent, '残留会话');
    assert.ok(document.body.querySelector('.sc-trash-status').querySelector('p').textContent.includes('仍有 1 个会话未能删除'));
    document.dispatchEvent({ type: 'keydown', key: 'Escape' });
  });

  it('官方核心返回 unknown_method 时自动回退到浏览器 IndexedDB 回收站', async () => {
    setupMockIndexedDb();
    const zipBuf = new Uint8Array([80, 75, 3, 4]).buffer;
    await mod.saveBrowserTrashItem(
      { id: 'fallback-1', sessionId: 's-fb', title: '回退测试会话', deletedAt: 1700000005000, size: 512, turns: 2, zip: zipBuf },
      20,
    );
    const ctx = makeCtx({
      core: {
        request: async (op) => {
          if (op === 'trash.list') {
            const err = new Error('unknown_method');
            err.code = 'unknown_method';
            throw err;
          }
          return {};
        },
      },
    });
    const live = makeLive();
    mod.openTrash(ctx, live);
    await flush(20);

    assert.equal(live.trashMode, 'browser');
    assert.equal(document.body.querySelector('.sc-trash-badge').textContent, '浏览器回收站');
    assert.equal(document.body.querySelectorAll('.sc-trash-item').length, 1);
    assert.equal(document.body.querySelector('.sc-trash-item-title').textContent, '回退测试会话');

    document.dispatchEvent({ type: 'keydown', key: 'Escape' });
  });
});
