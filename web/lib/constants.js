// @ts-check
// 全局常量与配置阈值。

/** 四个删除入口（网页里的类、方法）；只动态 import 这些文件，不改网页自己的模块和 DOM。
 * 浏览器 HTTP(S) 环境下由 `urlOf` 基于 `document.baseURI` 解析（同宿主 `index.html` / `app.js`，与包挂载层级深度无关，兼容子路径反代）；
 * 离线 Node 单测环境自动回退基于 `import.meta.url` 退三层。 */
export const ENTRIES = [
  { path: 'src/ui/sidebar.js', name: 'Sidebar', method: 'removeAll' },
  { path: 'src/ui/sessions-page.js', name: 'SessionsPage', method: 'remove' },
  // 删项目会自己算要删哪些会话、直接调 sidebar.on.removeMany，绕过上面两处；项目本身已经有内置确认，这里只回顾、不再弹确认框
  { path: 'src/ui/app.js', name: 'App', method: 'deleteProject', project: true },
  // 聊天输入框 `/delete` 命令会调 App.deleteCurrent，直接发 session.delete、不经过 Sidebar 或 SessionsPage
  { path: 'src/ui/app.js', name: 'App', method: 'deleteCurrent', current: true },
];

/** 宿主皮肤样张的虚拟会话编号（只存在前端预览里，核心没有这个会话） */
export const GALLERY = 'gallery:skin';

/** 原型方法上打的记号：同一个页面里万一加载两次，不叠第二层 */
export const MARK = Symbol.for('miyu.session-confirm.wrapped');

/** 回顾等模型最多等多久（毫秒）。核心的 model.call 不设超时，包自己控；测试可以用 ctx.config.archive_timeout_ms 调小 */
export const ARCHIVE_TIMEOUT_MS = 120000;

/** 读知识库清单最多等多久（毫秒）；读不出来就只让当场新建 */
export const LIST_TIMEOUT_MS = 8000;

/** 其余核心 RPC 的默认超时（毫秒）；测试可以用 ctx.config.rpcTimeoutMs 统一调小 */
export const KB_CREATE_TIMEOUT_MS = 15000;
export const BLOB_PUT_TIMEOUT_MS = 30000;
export const KB_ADD_TIMEOUT_MS = 20000;

/** setTimeout 安全上限（32 位有符号整数最大值，超出会溢出成立即触发） */
export const MAX_TIMEOUT_MS = 0x7fffffff;

/** 瞬时错误（cooling、429/502/503/504）自动短退避重试的默认等待毫秒数；测试可用 ctx.config.retryDelayMs 覆写 */
export const RETRY_DELAY_MS = 1200;

/** 一次回顾写出来的文档放在库里这一层下面 */
export const FOLDER = 'summaries';

/** 下拉里「新建一个知识库…」的值；设置里的默认库也可以存它 */
export const NEW = '__new__';

/** 下拉里「AI 自动归类（不匹配才新建）」的值；也是默认选项 */
export const AUTO = '__auto__';

/** 新建知识库时预填的名字最多几个字（按字符数，不切坏多字节字符） */
export const PREFILL_MAX = 40;

/** 新建知识库撞名时最多远程尝试几次（本地已知占用的直接跳过不计入预算，耗尽后时间戳后缀兜底再试 1 次） */
export const KB_TRIES = 5;

/** 成功以后小条停多久自动收起（毫秒）；取消的早一点收 */
export const SUCCESS_HIDE_MS = 60000;
export const CANCELED_HIDE_MS = 8000;

/** 「这个会话正在回顾」这类提示停多久（毫秒） */
export const HINT_HIDE_MS = 4000;

/** 入口动态 import 失败后诊断 fetch 的默认超时（毫秒） */
export const DIAG_FETCH_TIMEOUT_MS = 4000;

/** 回顾超时设置范围（毫秒） */
export const ARCHIVE_TIMEOUT_MIN_MS = 10000;
export const ARCHIVE_TIMEOUT_MAX_MS = 600000;

/** 会话回收站（纯浏览器 IndexedDB）：库名、表名与保留条数上限 */
export const TRASH_DB_NAME = 'miyu-session-confirm-trash';
export const TRASH_DB_VERSION = 1;
export const TRASH_STORE_NAME = 'sessions';
export const TRASH_DEFAULT_MAX_ITEMS = 20;
export const TRASH_MAX_ITEMS_LIMIT = 200;
export const TRASH_CHUNK_BYTES = 64 * 1024;
export const TRASH_EXPORT_TIMEOUT_MS = 10000;
export const TRASH_CLEAR_CONFIRM_MS = 4000;

/** raceTimeout 超时与中止记号：和正常回应区分开 */
export const TIMEOUT = Symbol('session-confirm.timeout');
export const CANCELED = Symbol('session-confirm.canceled');

/** 明确不可靠原样点「重试」恢复的永久错误：失败小条只留「关闭」 */
export const NON_RETRYABLE_KEYS = new Set(['export_empty', 'kb_read_only', 'kb_packaged']);

/** 可自动短退避重试 1 次的瞬时 HTTP 状态码 */
export const TRANSIENT_STATUSES = new Set([429, 502, 503, 504]);

/** 复用模块级 UTF-8 编解码器单例，避免高频分配 */
export const UTF8_ENCODER = new TextEncoder();
export const UTF8_DECODER = new TextDecoder();

