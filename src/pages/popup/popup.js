/**
 * 工具栏弹窗
 *
 * 职责边界：只做「当前标签页」相关的展示与一次性行为（打开、复制、开关站点规则）。
 * 宿主连接、会话状态机都由后台持有，这里全部通过 REQ 消息间接获取，避免双端状态漂移。
 */

import { REQ, PUSH } from "../../shared/protocol.js";
import { loadHistory } from "../../shared/storage.js";
import { formatRelativeTime } from "../../shared/format.js";
import { icon, setIcon } from "../../ui/icons.js";
import { el, createSwitch, toast } from "../../ui/components.js";

// ---------------------------------------------------------------------------
// DOM 引用
// ---------------------------------------------------------------------------

const $ = (id) => document.getElementById(id);

const markHost = $("pp-mark");
const settingsBtn = $("pp-settings-btn");
const faviconImg = $("pp-favicon");
const faviconFallback = $("pp-favicon-fallback");
const titleEl = $("pp-title");
const urlEl = $("pp-url");
const copyBtn = $("pp-copy-btn");
const openBtn = $("pp-open-btn");
const openHint = $("pp-open-hint");
const siteRow = $("pp-site-row");
const hostRow = $("pp-host-row");
const hostSettingsBtn = $("pp-host-settings-btn");
const historySection = $("pp-history");
const historyList = $("pp-history-list");
const versionEl = $("pp-version");

// ---------------------------------------------------------------------------
// 运行态（只存后台应答，不在弹窗内二次推断）
// ---------------------------------------------------------------------------

/** @type {{ tab: object|null, auto: { matched: boolean }|null, host: { status: string }|null, probeOk: boolean }} */
const state = {
  tab: null,
  auto: null,
  host: null,
  probeOk: false,
};

/** 站点规则开关；弹窗打开期间只创建一次，后续仅同步状态 */
let siteSwitch = null;

/** 防止后台应答回写开关时再次触发用户回调，形成回环 */
let syncingSwitch = false;

// ---------------------------------------------------------------------------
// 基础工具
// ---------------------------------------------------------------------------

/**
 * 发送运行时消息并返回应答。
 * 后台未就绪时 chrome.runtime.sendMessage 会抛错或返回 undefined，统一收敛为 null，
 * 调用方按「未知状态」降级，避免白屏。
 * @param {string} type REQ 消息类型
 * @param {object} [payload] 附加字段
 * @returns {Promise<object|null>}
 */
async function sendMessage(type, payload = {}) {
  try {
    return (await chrome.runtime.sendMessage({ type, ...payload })) ?? null;
  } catch (error) {
    console.warn(`[popup] 消息发送失败：${type}`, error);
    return null;
  }
}

/**
 * 打开设置页。
 * 无分区时走 openOptionsPage（浏览器会自动聚焦已打开的设置页）；
 * 需要直达分区时改用地址直开并附带 hash，因为 openOptionsPage 不支持传参。
 * @param {string} [hash] 分区锚点，如 "host"
 */
async function openSettings(hash) {
  try {
    if (!hash) {
      await chrome.runtime.openOptionsPage();
      return;
    }
    const page = chrome.runtime.getManifest()?.options_ui?.page
      ?? chrome.runtime.getManifest()?.options_page;
    if (!page) {
      await chrome.runtime.openOptionsPage();
      return;
    }
    const base = chrome.runtime.getURL(page);
    // 设置页可能已经打开：优先复用，找不到再开新标签页；
    // tabs 权限缺失时回退到不带分区锚点的 openSettings，保证设置入口永远可达
    try {
      const tabs = await chrome.tabs.query({ url: `${base}*` });
      const target = tabs[0];
      if (target) {
        await chrome.tabs.update(target.id, { active: true, url: `${base}#${hash}` });
      } else {
        await chrome.tabs.create({ active: true, url: `${base}#${hash}` });
      }
    } catch {
      await chrome.runtime.openOptionsPage();
    }
  } catch (error) {
    console.warn("[popup] 打开设置页失败", error);
    toast({ tone: "danger", text: "无法打开设置页" });
  }
}

// ---------------------------------------------------------------------------
// 渲染
// ---------------------------------------------------------------------------

/** 渲染当前页面块：图标、标题、完整地址 */
function renderPageInfo() {
  const tab = state.tab;

  // 探测失败时保留结构但只说明缺失，不虚构页面信息
  const title = tab?.title?.trim() || tab?.url || "";
  titleEl.textContent = state.probeOk ? title : "无法读取当前页面";

  const url = tab?.url || "";
  urlEl.textContent = url;
  urlEl.title = url;
  urlEl.hidden = !url;

  copyBtn.disabled = !url;
  attachCopy(url);

  const favicon = tab?.favIconUrl;
  faviconImg.hidden = !favicon;
  faviconImg.onerror = () => {
    faviconImg.hidden = true;
    faviconFallback.hidden = false;
  };
  if (favicon) {
    faviconImg.src = favicon;
    faviconFallback.hidden = true;
  } else {
    faviconFallback.hidden = false;
  }
}

/** 渲染主按钮与禁用原因 */
function renderOpenAction() {
  const internal = state.probeOk && state.tab?.internal === true;
  openBtn.disabled = !state.probeOk || internal;

  // 内部页面必须说清为什么不可用，其余禁用场景保持安静
  if (internal) {
    openHint.textContent = "浏览器内部页面无法使用 IE 内核";
    openHint.hidden = false;
  } else if (!state.probeOk) {
    openHint.textContent = "后台服务未响应，请重新打开弹窗";
    openHint.hidden = false;
  } else {
    openHint.hidden = true;
  }
}

/** 渲染站点自动规则行（含开关） */
function renderSiteRow() {
  const hasHost = Boolean(state.auto && state.tab && !state.tab.internal);
  siteRow.hidden = !hasHost;
  if (!hasHost) return;

  if (!siteSwitch) {
    siteSwitch = createSwitch({
      checked: state.auto.matched === true,
      label: "此站点自动使用 IE",
      onChange: onSiteToggle,
    });
    siteRow.append(
      el("span", { className: "pp-row__label" }, "此站点自动使用 IE"),
      el("span", { className: "pp-row__control" }, siteSwitch.root),
    );
  } else {
    syncingSwitch = true;
    siteSwitch.setChecked(state.auto.matched === true);
    syncingSwitch = false;
  }
}

/** 渲染本地服务状态行：仅在未连接时出现 */
function renderHostRow() {
  const connected = state.probeOk && state.host?.status === "connected";
  hostRow.hidden = connected || !state.probeOk;

  // 探测失败时状态未知，不能断言未连接，因此整行不展示
  if (state.probeOk && !connected) {
    setIcon($("pp-host-icon"), "circle-alert", { size: 16 });
  }
}

/**
 * 渲染最近使用列表，最多 5 条。
 * 读取历史直接走 storage 模块（契约 §4.7：扩展页面可直读，无需绕后台）。
 */
async function renderHistory() {
  let entries = [];
  try {
    entries = (await loadHistory()).slice(0, 5);
  } catch (error) {
    console.warn("[popup] 读取最近使用失败", error);
  }

  historySection.hidden = entries.length === 0;
  historyList.replaceChildren();

  for (const entry of entries) {
    historyList.append(
      el(
        "button",
        {
          className: "tab-list__row pp-history-row",
          type: "button",
          title: entry.url,
          onClick: () => onHistoryOpen(entry.url),
        },
        el(
          "span",
          { className: "tab-list__main" },
          el("span", { className: "tab-list__title tab-truncate" }, entry.title || entry.url),
        ),
        el(
          "span",
          { className: "tab-list__meta tab-muted" },
          entry.at ? formatRelativeTime(entry.at) : "",
        ),
      ),
    );
  }
}

// ---------------------------------------------------------------------------
// 交互
// ---------------------------------------------------------------------------

/** 主按钮：在当前标签页进入 IE 模式，成功即关闭弹窗 */
async function onOpen() {
  openBtn.disabled = true;
  const res = await sendMessage(REQ.POPUP_OPEN);
  openBtn.disabled = false;

  if (res?.ok) {
    window.close();
    return;
  }
  // 失败必须说明真实原因；后台没给出原因时只说未完成，不猜测
  toast({ tone: "danger", text: res?.error || "未能进入 IE 模式" });
}

/** 历史条目：在当前标签页打开该地址的 IE 模式 */
async function onHistoryOpen(url) {
  const res = await sendMessage(REQ.POPUP_OPEN_URL, { url });
  if (res?.ok) {
    window.close();
    return;
  }
  toast({ tone: "danger", text: res?.error || "未能进入 IE 模式" });
}

/** 站点规则开关：翻转后用后台返回的新判定回写开关 */
async function onSiteToggle(checked) {
  if (syncingSwitch || !state.tab) return;

  const res = await sendMessage(REQ.POPUP_TOGGLE_SITE, {
    checked,
    tabId: state.tab.id,
  });

  if (res?.ok && res.auto) {
    state.auto = res.auto;
    syncingSwitch = true;
    siteSwitch.setChecked(res.auto.matched === true);
    syncingSwitch = false;
    // 以后台判定为准：可能因排除规则或已有规则与开关朝向不一致，不能断言规则增删
    toast({
      tone: "success",
      text: res.auto.matched === true ? "此站点将自动使用 IE" : "此站点不自动使用 IE",
    });
    return;
  }

  // 变更未生效：开关回到真实状态，并用 toast 说明
  syncingSwitch = true;
  siteSwitch.setChecked(!checked);
  syncingSwitch = false;
  toast({ tone: "danger", text: res?.error || "站点规则未变更" });
}

/** 复制当前地址：成功只弹 toast，按钮文案保持不变 */
function attachCopy(url) {
  copyBtn.onclick = async () => {
    if (!url) return;
    try {
      await navigator.clipboard.writeText(url);
      toast({ tone: "success", text: "已复制地址" });
    } catch (error) {
      console.warn("[popup] 复制地址失败", error);
      toast({ tone: "danger", text: "复制失败" });
    }
  };
}

// ---------------------------------------------------------------------------
// 初始化与后台广播
// ---------------------------------------------------------------------------

/** 弹窗初始化：一次性探测 + 挂接图标与事件 */
async function init() {
  // 静态图标：全部来自统一图标包
  setIcon(markHost, "app-window", { size: 18 });
  setIcon(settingsBtn, "settings", { size: 16 });
  setIcon(faviconFallback, "globe", { size: 16 });
  setIcon(copyBtn, "copy", { size: 16 });
  openBtn.replaceChildren(icon("app-window", { size: 16 }), document.createTextNode("在 IE 模式中打开"));

  // 版本号只从 manifest 读取，不硬编码
  try {
    versionEl.textContent = chrome.runtime.getManifest().version || "";
  } catch {
    versionEl.textContent = "";
  }

  settingsBtn.addEventListener("click", () => openSettings());
  hostSettingsBtn.addEventListener("click", () => openSettings("host"));
  openBtn.addEventListener("click", onOpen);

  // 广播监听：只响应已知消息，未知类型保持沉默（契约 §4.7）
  chrome.runtime.onMessage.addListener((message) => {
    if (!message || typeof message !== "object") return;
    // 信封统一为 { type, payload }，同时兼容直接平铺字段的历史写法
    const payload = message.payload ?? message;

    if (message.type === PUSH.HOST_STATUS) {
      state.host = { status: payload.status, detail: payload.detail ?? "" };
      renderHostRow();
      return;
    }

    if (message.type === PUSH.HOST_CLICK) {
      // 用户在 IE 内容区点了一下，弹窗失去存在意义
      window.close();
      return;
    }

    if (message.type === PUSH.SESSION_STATE) {
      // 当前标签页已进入 IE 模式时弹窗没有存在意义，直接关闭。
      // 会话可能全量推送（{ sessions: [...] }），也可能单值推送或平铺，三种都认
      const raw = payload?.sessions ?? payload?.session ?? payload;
      const list = Array.isArray(raw) ? raw : [raw];
      const mine = state.tab
        ? list.some((item) => item && typeof item === "object" && item.tabId === state.tab.id)
        : false;
      if (mine && state.tab && list.some((item) => item && item.state !== "error")) {
        window.close();
      }
      return;
    }
  });

  // 探测当前标签页：应答缺失时整页降级为「未知状态」，不白屏
  const probe = await sendMessage(REQ.POPUP_PROBE);
  if (probe && typeof probe === "object") {
    state.probeOk = true;
    state.tab = probe.tab ?? null;
    state.auto = probe.auto ?? null;
    state.host = probe.host ?? null;
  } else {
    state.probeOk = false;
  }

  renderPageInfo();
  renderOpenAction();
  renderSiteRow();
  renderHostRow();
  await renderHistory();

  // 探测异常属于真实故障，记录告警便于诊断
  if (!state.probeOk) {
    console.warn("[popup] 后台未返回探测结果，弹窗已降级");
  }
}

init();
