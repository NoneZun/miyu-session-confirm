// @ts-check
// 共享弹窗栈、inert 引用计数与通用日志/提示工具。

/** 弹框、小条、预览各一个 id，同一页开两次也不撞 */
let seq = 0;
/** 打开中的弹窗栈（栈顶最后）：Esc / Tab 只给栈顶处理；每项 {kind: 'ask'|'view'} */
/** @type {Array<{kind: string}>} */
export const modalStack = [];
/** inert 引用计数：多个弹窗叠加时，第一个设 true（不支持 inert 的旧环境回退为 aria-hidden="true"）、最后一个才还原成最初的值 */
/** @type {WeakMap<Element, {count: number, mode: 'inert'|'aria-hidden', was: boolean|string|null}>} */
const inertRefs = new WeakMap();

/** 出错原因写成一句给人看的字。 @param {any} err */
export const why = (err) => (err instanceof Error ? err.message : String(err));


/** 分配递增唯一序号。 */
export function nextSeq() {
  return ++seq;
}

/**
 * 把插件告警写成带统一前缀的控制台消息。
 * @param {any} ctx @param {string} reason
 */
export function warn(ctx, reason) {
  console.warn(ctx.text('warn.prefix', { reason }));
}

/**
 * 在输入框上方气泡提示用户一句：优先读取官方懒注入服务 `ctx.composer?.say`，不可用时再回退宿主实例 `target?.composer?.say`。
 * @param {any} ctx @param {string} text @param {any} [target]
 * @returns {boolean}
 */
export function sayComposer(ctx, text, target = null) {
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
 * 把 body 里除这一层以外的都设成 inert；交回怎么照原样还原（原来是 inert 的仍保持 inert）。
 * 每一项都兜着：个别元素设不了也不耽误别的。
 * @param {HTMLElement} layer
 * @returns {() => void}
 */
export function inertOthers(layer) {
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
