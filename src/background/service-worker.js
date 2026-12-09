/**
 * 后台入口：装配、事件注册与消息路由
 *
 * MV3 Service Worker 会被随时回收，因此：
 * - 所有事件监听器都在顶层同步注册；
 * - 配置维护在内存缓存里，随 storage.onChanged 同步更新；
 * - 会话状态由舞台页的 REQ.STAGE_MOUNT / REQ.STAGE_RETRY 按需重建；
 * - 不使用 setInterval 做业务轮询，宿主保活由 HostBridge 的心跳负责。
 */
import { REQ, PUSH } from "../shared/protocol.js";
import {
  DEFAULT_SETTINGS,
  createRuleId,
  loadSettings,
  onSettingsChange,
  patchSettings,
  pushHistory,
  replaceSettings,
} from "../shared/storage.js";
import {
  evaluateAuto,
  hostOf,
  isInternalUrl,
  makeSiteExclude,
  makeSiteRule,
} from "../shared/matcher.js";
import { HOST_STATUS } from "../shared/native.js";
import {
  SessionManager,
  isStageUrl,
  targetOfStageUrl,
  toStageUrl,
} from "./session.js";
import { bindMenuActions, registerMenus } from "./menus.js";
import { createAutoSwitch } from "./auto-switch.js";

/** manifest 里定义的快捷键命令名（协议层没有对应常量） */
const COMMAND_TOGGLE_IE = "toggle-ie";

/** 文档模式合法取值：宿主按注册表值重建渲染控件 */
const DOC_MODES = new Set(["ie11", "ie8", "ie7"]);

// ---------------------------------------------------------------------------
// 配置缓存
// ---------------------------------------------------------------------------

/** @type {import("../shared/storage.js").Settings} */
let settings = DEFAULT_SETTINGS;
const settingsReady = loadSettings().then((loaded) => {
  settings = loaded;
});
// 自己写入的变更同样会触发 onChanged，缓存始终与存储一致
onSettingsChange((next) => {
  settings = next;
});

const getSettings = () => settings;

// ---------------------------------------------------------------------------
// 广播
// ---------------------------------------------------------------------------

/**
 * 向所有扩展页面广播。接收方可能全部关闭，
 * 回调里读取 lastError 抑制「无接收方」的报错。
 */
const broadcast = (type, payload = {}) => {
  try {
    chrome.runtime.sendMessage({ type, ...payload }, () => {
      void chrome.runtime.lastError;
    });
  } catch {
    // 发送通道异常不影响后台主流程
  }
};

// ---------------------------------------------------------------------------
// 会话管理器与宿主连接（后台是宿主连接的唯一持有点）
// ---------------------------------------------------------------------------

const manager = new SessionManager({
  ready: () => settingsReady,
  getSettings,
  broadcast,
  // 宿主内容区被点击：广播一条内部消息，弹窗监听后自行关闭
  onHostClick: () => broadcast(PUSH.HOST_CLICK),
});

// ---------------------------------------------------------------------------
// 进入 / 退出 IE 模式
// ---------------------------------------------------------------------------

const activeTab = async () => {
  const [tab] = await chrome.tabs.query({
    active: true,
    lastFocusedWindow: true,
  });
  return tab ?? null;
};

/**
 * 把某个地址导航进舞台页。
 * @param {string} url 目标地址
 * @param {chrome.tabs.Tab | null} vehicleTab 承载标签页
 * @param {{ newTab?: boolean }} options newTab 省略时遵循用户设置
 */
async function navigateToStage(url, vehicleTab, { newTab } = {}) {
  const stage = toStageUrl(url);
  const useNewTab = newTab ?? getSettings().behavior.openInNewTab;
  if (useNewTab) {
    await chrome.tabs.create({
      url: stage,
      windowId: vehicleTab?.windowId,
      index: Number.isInteger(vehicleTab?.index)
        ? vehicleTab.index + 1
        : undefined,
    });
    return true;
  }
  const tabId = vehicleTab?.id ?? (await activeTab())?.id;
  if (!Number.isInteger(tabId)) return false;
  await chrome.tabs.update(tabId, { url: stage });
  return true;
}

/** 在指定地址上进入 IE 模式并记录历史 */
async function enterIeForUrl(url, vehicleTab, options = {}) {
  const trimmed = typeof url === "string" ? url.trim() : "";
  if (!trimmed || isInternalUrl(trimmed) || isStageUrl(trimmed)) {
    return { ok: false, error: "此页面无法使用 IE 模式" };
  }
  await settingsReady;
  const navigated = await navigateToStage(trimmed, vehicleTab, options);
  if (!navigated) return { ok: false, error: "未找到可用的标签页" };
  // 历史记录只写原始地址：舞台页地址对用户没有意义
  void pushHistory({ url: trimmed });
  return { ok: true };
}

/** 在标签页当前地址上进入 IE 模式 */
async function enterIeForTab(tab, options = {}) {
  if (!tab) return { ok: false, error: "未找到活动标签页" };
  return enterIeForUrl(tab.url, tab, options);
}

/**
 * 手动退出 IE 模式后记录站点跳过。
 * 只有自动规则本来就会再次命中时才写入，避免污染与规则无关的记录；
 * 该记录是「退出 → 跳回原地址」回环的持久防线（内存集合会随 SW 回收丢失）。
 */
async function recordManualBypass(url) {
  if (typeof url !== "string" || !url || isInternalUrl(url)) return;
  await settingsReady;
  const current = getSettings();
  if (!current.auto.respectBypass) return;
  if (!evaluateAuto(current, url).matched) return;
  const host = hostOf(url);
  if (!host || current.auto.bypass.includes(host)) return;
  await patchSettings({ auto: { bypass: [...current.auto.bypass, host] } });
}

/**
 * 站点级自动开关切换。
 * @param {string} url 站点任一地址
 * @param {boolean} [desired] 目标状态；省略时按当前判定取反
 * @returns {Promise<{ ok: boolean, auto: object }>} 变更后的判定
 */
async function applySiteToggle(url, desired) {
  const trimmed = typeof url === "string" ? url.trim() : "";
  const host = hostOf(trimmed);
  if (!trimmed || !host || isInternalUrl(trimmed)) {
    await settingsReady;
    return {
      ok: false,
      auto: evaluateAuto(getSettings(), trimmed),
    };
  }
  await settingsReady;
  const current = getSettings();
  const verdict = evaluateAuto(current, trimmed);
  const want = typeof desired === "boolean" ? desired : !verdict.matched;

  // 状态已一致时直接返回，避免重复写库
  if (want === verdict.matched) return { ok: true, auto: verdict };

  const sitePattern = `*://${host}/*`;
  const patch = { auto: {} };

  if (want) {
    // 打开站点开关时顺带启用自动切换，否则新规则不会参与判定
    patch.auto.enabled = true;
    // 清掉同域的排除规则与跳过记录，避免两条配置互相打架
    patch.auto.excludes = current.auto.excludes.filter(
      (rule) => rule.pattern !== sitePattern,
    );
    patch.auto.bypass = current.auto.bypass.filter((entry) => entry !== host);
    patch.auto.rules = [...current.auto.rules, makeSiteRule(host, createRuleId)];
  } else if (verdict.rule?.origin === "site") {
    // 命中的是站点规则：直接移除
    patch.auto.rules = current.auto.rules.filter(
      (rule) => rule.id !== verdict.rule.id,
    );
  } else {
    // 命中的是用户或预置规则：加排除而不是删除用户已有配置
    patch.auto.excludes = [
      ...current.auto.excludes,
      makeSiteExclude(host),
    ];
  }

  const next = await patchSettings(patch);
  return { ok: true, auto: evaluateAuto(next, trimmed) };
}

// ---------------------------------------------------------------------------
// 生命周期
// ---------------------------------------------------------------------------

chrome.runtime.onInstalled.addListener(() => {
  registerMenus();
  // 把归一化后的配置写回：首次安装时落盘默认结构，升级时保留用户数据
  void replaceSettings(loadSettings());
});

chrome.runtime.onStartup.addListener(() => {
  // contextMenus 随浏览器持久化，这里幂等补注册，覆盖被外部清理的情况
  registerMenus();
});

// ---------------------------------------------------------------------------
// 右键菜单
// ---------------------------------------------------------------------------

bindMenuActions({
  ready: () => settingsReady,
  getSettings,
  onOpenPage: (tab) => {
    void enterIeForTab(tab);
  },
  onOpenLink: (linkUrl, tab) => {
    void enterIeForUrl(linkUrl, tab);
  },
  onToggleSite: (url, desired) => {
    void applySiteToggle(url, desired);
  },
});

// ---------------------------------------------------------------------------
// 自动切换
// ---------------------------------------------------------------------------

createAutoSwitch({
  ready: () => settingsReady,
  getSettings,
  enterAuto: (tab) => {
    // 自动切换必须替换当前标签页，否则会产生一个无人认领的新标签页
    void enterIeForTab(tab, { newTab: false });
  },
});

// ---------------------------------------------------------------------------
// 标签页 / 窗口联动
// ---------------------------------------------------------------------------

chrome.tabs.onActivated.addListener(({ tabId, windowId }) =>
  manager.onTabActivated(tabId, windowId),
);
chrome.tabs.onRemoved.addListener((tabId) => manager.onTabRemoved(tabId));
chrome.tabs.onUpdated.addListener((tabId, changeInfo) =>
  manager.onTabUpdated(tabId, changeInfo),
);
chrome.windows.onRemoved.addListener((windowId) =>
  manager.onWindowRemoved(windowId),
);
// 窗口移动 / 缩放不触发舞台页的 ResizeObserver，由后台主动补算坐标
chrome.windows.onBoundsChanged.addListener((window) =>
  manager.onWindowBoundsChanged(window.id),
);

// ---------------------------------------------------------------------------
// 快捷键：在当前标签页切换 IE 模式
// ---------------------------------------------------------------------------

chrome.commands.onCommand.addListener((command) => {
  if (command !== COMMAND_TOGGLE_IE) return;
  void (async () => {
    await settingsReady;
    const tab = await activeTab();
    if (!tab) return;

    // 已在 IE 模式：退出并回到原地址
    if (isStageUrl(tab.url)) {
      const target = targetOfStageUrl(tab.url);
      if (!target) return;
      const leftUrl = manager.leave(tab);
      // 先落盘跳过记录再导航，防止原地址命中自动规则被立刻拉回
      await recordManualBypass(leftUrl || target);
      await chrome.tabs.update(tab.id, { url: target });
      return;
    }

    // 浏览器内部页面无法进入 IE 模式
    if (isInternalUrl(tab.url)) return;

    // 快捷键的切换语义固定在当前标签页内进出，不受「新标签页打开」设置影响
    const result = await enterIeForTab(tab, { newTab: false });
    if (!result.ok) {
      console.warn("[background] 快捷键进入 IE 模式失败", result.error);
    }
  })();
});

// ---------------------------------------------------------------------------
// 消息路由
// ---------------------------------------------------------------------------

const handlers = {
  /** 弹窗初始化：当前标签页 + 规则判定 + 会话 + 宿主状态 */
  [REQ.POPUP_PROBE]: async () => {
    const tab = await activeTab();
    await settingsReady;

    let host = manager.describeHost();
    // 未连接时补一次探测：服务状态行需要真实结论而不是过期的 idle
    if (host.status !== HOST_STATUS.CONNECTED) {
      const probed = await manager.probeHost();
      host = { status: probed.status, detail: probed.detail };
    }

    return {
      tab: tab
        ? {
            id: tab.id,
            windowId: tab.windowId,
            url: tab.url,
            title: tab.title,
            favIconUrl: tab.favIconUrl,
            internal: isInternalUrl(tab.url),
          }
        : null,
      auto: tab
        ? evaluateAuto(getSettings(), tab.url)
        : { matched: false, reason: "none", rule: null, host: "" },
      // 单值语义：只返回当前标签页对应的会话（多会话下弹窗只关心自己）
      session: tab ? manager.sessionOf(tab.id) : null,
      host,
    };
  },

  /** 弹窗：在当前标签页打开 IE 模式 */
  [REQ.POPUP_OPEN]: async () => {
    const tab = await activeTab();
    return enterIeForTab(tab);
  },

  /** 弹窗：指定地址在 IE 模式中打开（最近使用等入口） */
  [REQ.POPUP_OPEN_URL]: async (message) => {
    const url = typeof message?.url === "string" ? message.url.trim() : "";
    if (!url || isInternalUrl(url) || isStageUrl(url)) {
      return { ok: false, error: "地址无效" };
    }
    const tab = await activeTab();
    return enterIeForUrl(url, tab);
  },

  /** 弹窗：为当前站点添加或移除自动规则（弹窗传开关目标态与标签页 id） */
  [REQ.POPUP_TOGGLE_SITE]: async (message) => {
    let tab = null;
    if (Number.isInteger(message?.tabId)) {
      try {
        tab = await chrome.tabs.get(message.tabId);
      } catch {
        // 标签页可能已被关闭，回退到活动标签页
        tab = null;
      }
    }
    if (!tab) tab = await activeTab();
    const desired =
      typeof message?.checked === "boolean" ? message.checked : undefined;
    return applySiteToggle(tab?.url || "", desired);
  },

  /** 设置页：探测本地宿主（连接由后台独占持有） */
  [REQ.OPTIONS_PROBE_HOST]: async () => {
    if (manager.connected) {
      const host = manager.describeHost();
      return { ok: true, status: host.status, detail: host.detail };
    }
    const result = await manager.probeHost();
    return { ok: result.ok, status: result.status, detail: result.detail };
  },

  /** 舞台页：挂载完成，重建会话并打开覆盖窗口 */
  [REQ.STAGE_MOUNT]: async (message, sender) => {
    if (!sender.tab) {
      return { ok: false, session: null, sessionId: null, error: "缺少标签页上下文" };
    }
    return manager.mount(sender.tab, message);
  },

  /** 舞台页：内容区矩形变化 */
  [REQ.STAGE_BOUNDS]: async (message, sender) => {
    await manager.updateBounds(sender.tab?.id, message);
    return { ok: true };
  },

  /** 舞台页：可见性变化（visibilitychange 上报 hidden） */
  [REQ.STAGE_VISIBILITY]: async (message, sender) => {
    const visible =
      typeof message?.visible === "boolean"
        ? message.visible
        : message?.hidden !== true;
    manager.applyVisibilityFromPage(sender.tab?.id, visible);
    return { ok: true };
  },

  /** 舞台页：保活信号；携带几何信息时顺带校准坐标 */
  [REQ.STAGE_TICK]: async (message, sender) => {
    if (message?.viewport && message?.content) {
      await manager.updateBounds(sender.tab?.id, message);
    }
    return { ok: true };
  },

  /** 舞台页：让该会话的 IE 内核重新加载当前地址 */
  [REQ.STAGE_RELOAD]: async (message, sender) => ({
    ok: manager.reload(sender.tab?.id),
  }),

  /** 舞台页：宿主启动失败后重试（舞台页随后会重新 MOUNT 下发完整几何） */
  [REQ.STAGE_RETRY]: async (message, sender) => ({
    ok: await manager.retry(sender.tab, message),
  }),

  /**
   * 舞台页：切换文档模式（IE11 / IE8 / IE7）。
   * 先校验取值并写回 behavior.engineMode，再对该会话重发 OPEN
   * （宿主据 docMode 重建渲染控件，模式变化只有重开才生效）。
   */
  [REQ.STAGE_DOCMODE]: async (message, sender) => {
    const mode = typeof message?.mode === "string" ? message.mode : "";
    if (!DOC_MODES.has(mode)) {
      return { ok: false, error: "不支持的文档模式" };
    }
    await patchSettings({ behavior: { engineMode: mode } });
    return { ok: manager.setDocMode(sender.tab?.id, mode) };
  },

  /** 舞台页：下拉菜单展开时让出覆盖窗，收起后恢复 */
  [REQ.STAGE_SUSPEND]: async (message, sender) => {
    const suspended = message?.suspended === true;
    return { ok: manager.setSuspended(sender.tab?.id, suspended) };
  },

  /** 舞台页：退出 IE 模式 */
  [REQ.STAGE_LEAVE]: async (message, sender) => {
    const leftUrl = manager.leave(sender.tab);
    // 先落盘跳过记录再应答：舞台页收到 ok 会立刻跳回原地址
    await recordManualBypass(leftUrl);
    return { ok: true };
  },
};

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message.type !== "string") return;
  const handler = handlers[message.type];
  // 未知消息一律沉默（返回 undefined），不抢占其他监听方的应答通道
  if (!handler) return;

  Promise.resolve(handler(message, sender)).then(
    (response) => sendResponse(response ?? { ok: false, error: "后台未产生应答" }),
    (error) => {
      console.error("[background] 处理消息失败", message.type, error);
      sendResponse({ ok: false, error: "后台处理失败" });
    },
  );
  // 异步应答必须显式保持消息通道打开
  return true;
});
