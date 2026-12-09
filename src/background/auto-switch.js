/**
 * 自动切换
 *
 * 依据规则引擎在标签页加载完成时自动进入 IE 模式。
 * 多会话模型下不再限制同时进入 IE 模式的标签页数量：
 * 每个标签页都有独立的宿主覆盖窗口，互不顶替。
 *
 * 防回环的三层防线（缺一不可）：
 * - 同一标签页只自动切换一次（内存 Set）：自动切换本身会把标签页导航到
 *   舞台页，若不记录，舞台页加载完成会再次触发判定。
 * - 舞台页地址与浏览器内部地址直接跳过：即使 Set 因 Service Worker
 *   重启被清空，也不会把「IE 模式套在 IE 模式上」。
 * - 手动退出时由上层把站点记入跳过名单（storage.auto.bypass），
 *   持久阻断「退出 → 回到原地址 → 又被拉回」的循环。
 */
import { evaluateAuto, isInternalUrl } from "../shared/matcher.js";
import { isStageUrl } from "./session.js";

/**
 * 创建自动切换器。
 *
 * @param {object} deps
 * @param {() => Promise<void>} deps.ready 配置加载完成信号（避免用默认配置误判）
 * @param {() => object} deps.getSettings 同步读取配置缓存
 * @param {(tab: object) => void} deps.enterAuto 进入 IE 模式回调
 * @returns {{ handledTabCount: () => number }} 诊断入口
 */
export function createAutoSwitch({ ready, getSettings, enterAuto }) {
  /** 已自动切换过的标签页集合 */
  const handled = new Set();

  chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    // 只在加载完成时判定一次，加载中的地址还可能发生跳转
    if (changeInfo?.status !== "complete" || !tab?.url) return;
    if (handled.has(tabId)) return;
    // 舞台页与浏览器内部页面不参与自动切换
    if (isStageUrl(tab.url) || isInternalUrl(tab.url)) return;

    void (async () => {
      await ready();
      const verdict = evaluateAuto(getSettings(), tab.url);
      if (!verdict.matched) return;
      handled.add(tabId);
      enterAuto(tab);
    })();
  });

  // 标签页关闭后回收记录，防止 Set 无限增长
  chrome.tabs.onRemoved.addListener((tabId) => handled.delete(tabId));

  return { handledTabCount: () => handled.size };
}
