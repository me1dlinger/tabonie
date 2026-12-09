/**
 * 右键菜单
 *
 * 菜单项在 onInstalled / onStartup 时注册（contextMenus 会随浏览器持久化，
 * 这里通过 removeAll 幂等重建）。勾选态在 onShown 里根据规则引擎实时同步，
 * 保证「此站点自动使用 IE」始终反映当前站点的真实判定结果。
 */
import { evaluateAuto, isInternalUrl } from "../shared/matcher.js";

/** 菜单项 id：与消息常量无关，仅作 contextMenus 内部标识 */
const MENU_OPEN_PAGE = "tabonie-open-page";
const MENU_OPEN_LINK = "tabonie-open-link";
const MENU_AUTO_SITE = "tabonie-auto-site";

/** 幂等重建全部菜单项 */
export function registerMenus() {
  // 升级安装会再次触发 onInstalled，先清空避免出现重复项
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: MENU_OPEN_PAGE,
      title: "在 IE 模式中打开当前页面",
      contexts: ["page"],
    });
    chrome.contextMenus.create({
      id: MENU_OPEN_LINK,
      title: "在 IE 模式中打开此链接",
      contexts: ["link"],
    });
    chrome.contextMenus.create({
      id: MENU_AUTO_SITE,
      title: "此站点自动使用 IE",
      contexts: ["page"],
      type: "checkbox",
      checked: false,
    });
  });
}

/**
 * 绑定菜单交互。
 *
 * @param {object} deps
 * @param {() => Promise<void>} deps.ready 配置加载完成信号
 * @param {() => object} deps.getSettings 同步读取配置缓存
 * @param {(tab: object) => void} deps.onOpenPage 页面菜单项回调
 * @param {(linkUrl: string, tab: object) => void} deps.onOpenLink 链接菜单项回调
 * @param {(url: string, desired: boolean) => void} deps.onToggleSite 勾选项回调
 */
export function bindMenuActions({ ready, getSettings, onOpenPage, onOpenLink, onToggleSite }) {
  chrome.contextMenus.onClicked.addListener((info, tab) => {
    if (info.menuItemId === MENU_OPEN_PAGE) {
      onOpenPage(tab);
    } else if (info.menuItemId === MENU_OPEN_LINK) {
      onOpenLink(info.linkUrl, tab);
    } else if (info.menuItemId === MENU_AUTO_SITE) {
      // checkbox 的语义：点击前的勾选态是 wasChecked，点击即表达「想要相反状态」
      onToggleSite(tab?.url || info.pageUrl || "", !info.wasChecked);
    }
  });

  if (!chrome.contextMenus.onShown) return; // 旧版本浏览器无此事件，勾选态退化为静态

  // 缓存上次同步的状态：内容不变时不刷新，避免菜单闪烁
  let lastSyncKey = "";

  chrome.contextMenus.onShown.addListener(async (info, tab) => {
    await ready();
    const url = tab?.url || info?.pageUrl || "";
    const verdict = evaluateAuto(getSettings(), url);
    const checked = verdict.matched;
    // 浏览器内部页面无法使用自动切换，直接置灰而不是显示误导性的勾选态
    const enabled = Boolean(url) && !isInternalUrl(url);
    const syncKey = `${checked}/${enabled}`;
    if (syncKey === lastSyncKey) return;
    lastSyncKey = syncKey;

    try {
      await chrome.contextMenus.update(MENU_AUTO_SITE, { checked, enabled });
      // update 不会重绘已经展开的菜单，必须显式刷新
      chrome.contextMenus.refresh();
    } catch (error) {
      console.warn("[menus] 同步菜单勾选态失败", error);
    }
  });
}
