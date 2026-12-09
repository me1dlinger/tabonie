/**
 * 设置页入口
 *
 * 数据流约定：配置写入只经 shared/storage（契约 §4.7：页面可直接读写配置，
 * 不绕后台）；写入后的界面刷新统一由 onSettingsChange 驱动，使本页改动与
 * 其他页面（如弹窗）的改动走同一条更新路径，避免双份状态漂移。
 * 宿主连接由后台独占持有（契约 §4.5），本页只能通过消息询问检测结果，
 * 绝不虚构连接状态。
 */
import { loadSettings, patchSettings, onSettingsChange } from "../../shared/storage.js";
import { REQ, PUSH } from "../../shared/protocol.js";
import { createSegmented, createBadge, toast, applyTheme } from "../../ui/components.js";
import { setIcon } from "../../ui/icons.js";
import { buildGeneralSection } from "./sections/general.js";
import { buildRulesSection } from "./sections/rules.js";
import { buildHostSection } from "./sections/host.js";
import { buildAboutSection } from "./sections/about.js";

/** 分区顺序即分段控件顺序，value 与 URL hash 一一对应（#general 等） */
const SECTIONS = [
  { id: "general", label: "通用" },
  { id: "rules", label: "自动规则" },
  { id: "host", label: "本地服务" },
  { id: "about", label: "关于" },
];

/** 头部服务状态徽标：只按检测结果呈现，检测未完成就是「检测中」 */
const HOST_BADGES = {
  probing: { text: "检测中", tone: "warning" },
  connected: { text: "已连接", tone: "success" },
  disconnected: { text: "未连接", tone: "neutral" },
};

/** 主题三档，点在右上角图标上循环切换 */
const THEME_ORDER = ["system", "light", "dark"];
const THEME_META = {
  system: { icon: "monitor", label: "跟随系统" },
  light: { icon: "sun", label: "浅色" },
  dark: { icon: "moon", label: "深色" },
};

const state = {
  settings: null,
  host: { phase: "probing", detail: "" },
};

const hostListeners = new Set();

/** 订阅宿主状态变化；返回取消订阅函数 */
const onHostStatus = (listener) => {
  hostListeners.add(listener);
  return () => hostListeners.delete(listener);
};

const setHostStatus = (phase, detail) => {
  state.host = { phase, detail: detail || "" };
  for (const listener of hostListeners) listener(state.host);
};

/** 请求后台重新探测宿主连接；后台未就绪或应答异常时如实按未连接呈现 */
const probeHost = async () => {
  setHostStatus("probing", "");
  try {
    const res = await chrome.runtime.sendMessage({ type: REQ.OPTIONS_PROBE_HOST });
    if (res && typeof res === "object" && typeof res.ok === "boolean") {
      setHostStatus(res.ok ? "connected" : "disconnected", res.detail || "");
    } else {
      setHostStatus("disconnected", "后台未返回检测结果");
    }
  } catch (error) {
    setHostStatus("disconnected", error?.message ? String(error.message) : "检测请求失败");
  }
};

const ctx = {
  getSettings: () => state.settings,
  /**
   * 即改即存（契约 §5.2：不设「保存」按钮）。
   * 一次改动只提示一次：成功与失败各自单个 toast，不与列表刷新的反馈叠加。
   */
  async persist(patch) {
    try {
      state.settings = await patchSettings(patch);
      toast({ tone: "success", text: "已保存", duration: 1600 });
      return true;
    } catch (error) {
      console.error("[options] 保存配置失败", error);
      toast({ tone: "danger", text: "保存失败，请重试" });
      return false;
    }
  },
  onHostStatus,
  probeHost,
};

/** 从 URL hash 解析目标分区；非法或缺失时回默认分区 */
const sectionFromHash = () => {
  const id = decodeURIComponent(location.hash.slice(1));
  return SECTIONS.some((section) => section.id === id) ? id : "general";
};

const init = async () => {
  state.settings = await loadSettings();
  // 主题先于渲染生效，避免首帧闪错配色
  applyTheme(state.settings.ui.theme);

  const sectionEls = Object.fromEntries(
    SECTIONS.map((section) => [section.id, document.getElementById(`op-section-${section.id}`)]),
  );

  let nav = null;

  /** 切换分区；updateHash 用 replaceState，直达入口不产生多余历史记录 */
  const showSection = (id, updateHash) => {
    for (const section of SECTIONS) sectionEls[section.id].hidden = section.id !== id;
    nav?.setValue(id);
    if (updateHash && location.hash !== `#${id}`) history.replaceState(null, "", `#${id}`);
  };

  nav = createSegmented({
    items: SECTIONS.map((section) => ({ value: section.id, label: section.label })),
    value: sectionFromHash(),
    onChange: (value) => showSection(value, true),
  });
  document.getElementById("op-nav").append(nav.root);

  const syncers = [
    buildGeneralSection(sectionEls.general, ctx),
    buildRulesSection(sectionEls.rules, ctx),
    buildHostSection(sectionEls.host, ctx),
    buildAboutSection(sectionEls.about, ctx),
  ];

  // 头部主题按钮：图标即当前档位，点一下循环；立即生效，不再额外弹提示
  const themeBtn = document.getElementById("op-theme-btn");
  const renderThemeButton = (theme) => {
    const meta = THEME_META[theme] ?? THEME_META.system;
    setIcon(themeBtn, meta.icon, { size: 16 });
    themeBtn.setAttribute("aria-label", `主题：${meta.label}`);
    themeBtn.title = `主题：${meta.label}`;
  };
  renderThemeButton(state.settings.ui.theme);

  themeBtn.addEventListener("click", () => {
    const current = state.settings?.ui?.theme ?? "system";
    const index = THEME_ORDER.indexOf(current);
    const next = THEME_ORDER[(index < 0 ? 0 : index + 1) % THEME_ORDER.length];
    // 先落到界面上再持久化：主题切换的反馈必须是即时的
    applyTheme(next);
    renderThemeButton(next);
    state.settings = { ...state.settings, ui: { theme: next } };
    patchSettings({ ui: { theme: next } }).catch((error) =>
      console.warn("[options] 保存主题失败", error),
    );
  });

  // 头部服务状态徽标跟随宿主状态刷新
  onHostStatus((host) => {
    const conf = HOST_BADGES[host.phase];
    document
      .getElementById("op-host-badge")
      .replaceChildren(createBadge({ text: conf.text, tone: conf.tone }));
  });

  // 后台广播宿主状态变化时同步显示；对未知消息保持沉默（契约 §4.7）
  chrome.runtime.onMessage.addListener((message) => {
    if (!message || typeof message !== "object" || message.type !== PUSH.HOST_STATUS) {
      return undefined;
    }
    setHostStatus(
      message.status === "connected" ? "connected" : "disconnected",
      message.detail || "",
    );
    return undefined;
  });

  // 配置变更（含其他页面写入）统一在此刷新界面，主题跟随最新配置
  onSettingsChange((next) => {
    state.settings = next;
    applyTheme(next.ui.theme);
    renderThemeButton(next.ui.theme);
    for (const syncer of syncers) syncer.sync?.(next);
  });

  // 弹窗等入口用 hash 直达分区，前进后退 / 链接跳转都要能同步
  window.addEventListener("hashchange", () => showSection(sectionFromHash(), false));

  showSection(sectionFromHash(), false);
  probeHost();
};

init();
