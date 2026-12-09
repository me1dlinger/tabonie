/**
 * 舞台页逻辑
 *
 * 本页只画一条工具条和一个空白内容区；真正的 IE 渲染由本地宿主的覆盖窗口完成。
 * 因此本页最关键的职责是把内容区的屏幕几何持续、准确地报给后台，
 * 并在加载、接管、失败之间维护状态机。
 */
import { REQ, PUSH } from "../../shared/protocol.js";
import { loadSettings } from "../../shared/storage.js";
import { createSelect } from "../../ui/components.js";
import { setIcon } from "../../ui/icons.js";

/** 保活间隔：防止后台与宿主的连接被回收 */
const TICK_MS = 15_000;

/** 刷新按钮的类移除时机：略长于动画时长，保证一圈转完再摘掉类 */
const SPIN_MS = 600;

/** 判断 window.close() 是否生效的等待时长 */
const CLOSE_WAIT_MS = 200;

/** 文档模式档位：与 storage 的 EngineMode 保持一致（ie9 已移除） */
const DOCMODE_ITEMS = [
  { value: "ie11", label: "IE11 标准" },
  { value: "ie8", label: "IE8 兼容" },
  { value: "ie7", label: "IE7 兼容" },
];

const $ = (id) => document.getElementById(id);

const els = {
  pill: $("st-pill"),
  docmodeSlot: $("st-docmode-slot"),
  canvas: $("st-canvas"),
  loading: $("st-loading"),
  fail: $("st-fail"),
  failIcon: $("st-fail-icon"),
  failTitle: $("st-fail-title"),
  failHint: $("st-fail-hint"),
  retry: $("st-retry"),
  reload: $("st-reload"),
  open: $("st-open"),
  close: $("st-close"),
};

/**
 * 解析并校验目标地址。
 * 缺失、无法解析或非 http/https 一律视为非法，直接进失败态。
 */
function readTargetUrl() {
  let raw = null;
  try {
    raw = new URLSearchParams(location.search).get("url");
  } catch {
    raw = null;
  }
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.href;
  } catch {
    return null;
  }
}

const targetUrl = readTargetUrl();

/** 数值取整，避免浮点噪声淹没真实变化 */
const round = (n) => Math.round(n);

/** 视口尺寸与缩放：宿主据此换算物理像素，scale 必须保留原值（如 1.25），取整会错位 */
function viewportInfo() {
  return {
    viewport: { width: round(innerWidth), height: round(innerHeight) },
    scale: window.devicePixelRatio,
  };
}

/** 内容区矩形：坐标是页面坐标，后台叠加浏览器窗口几何得到屏幕坐标 */
function contentRect() {
  const r = els.canvas.getBoundingClientRect();
  return {
    left: round(r.left),
    top: round(r.top),
    width: round(r.width),
    height: round(r.height),
  };
}

/** 发送运行时消息；后台不存在时吞掉错误，避免打断本地状态机 */
function send(type, body = {}) {
  try {
    return chrome.runtime.sendMessage({ type, ...body });
  } catch (error) {
    return Promise.resolve(undefined);
  }
}

/**
 * 状态机：loading（未接管）→ active（已接管，状态层隐藏）→ fail。
 * 内容区永远存在，状态层只是覆盖其上。
 */
function setState(state) {
  const loading = state === "loading";
  const fail = state === "fail";
  const active = state === "active";
  els.loading.hidden = !loading;
  els.fail.hidden = !fail;
  els.canvas.setAttribute("aria-hidden", String(!active));
}

/** 失败态文案可复用：宿主不可用与地址无效共用一套结构 */
function showFail({ title, hint, retryable, iconName }) {
  els.failTitle.textContent = title;
  els.failHint.textContent = hint;
  els.retry.hidden = !retryable;
  setIcon(els.failIcon, iconName, { size: 22 });
  setState("fail");
}

/** 挂载：请求后台驱动宿主打开覆盖窗口 */
async function mount() {
  setState("loading");
  const res = await send(REQ.STAGE_MOUNT, {
    url: targetUrl,
    ...viewportInfo(),
    content: contentRect(),
  });
  if (!res || !res.ok) {
    // 后台未回应或明确失败都按失败处理，不虚构状态
    showFail({
      title: "本地服务不可用",
      hint: "请确认本地服务已安装并正在运行",
      retryable: true,
      iconName: "triangle-alert",
    });
    return;
  }
  const session = res.session;
  // 后台允许多个会话并存，本页需要记住自己的会话标识，
  // 才能在后续的全量广播里挑出自己的那一条
  if (res.sessionId) mySessionId = String(res.sessionId);
  else if (session?.id) mySessionId = String(session.id);

  if (session && session.state === "error") {
    showFail({
      title: "本地服务不可用",
      hint: "请确认本地服务已安装并正在运行",
      retryable: true,
      iconName: "triangle-alert",
    });
    return;
  }
  if (session && session.state === "active") {
    setState("active");
  }
  // opening 时保持加载态，等待后台广播 SESSION_STATE
}

/**
 * 本页所属的会话标识（由后台在挂载应答里给出，等于本标签页的 tabId）。
 * 后台允许同时存在多个 IE 会话，广播是全量列表，靠它挑出自己那一条。
 */
let mySessionId = "";

let boundsFrame = 0;

/** 用 rAF 合并同一帧内的多次矩形变化，只上报一次 */
function scheduleBounds() {
  if (boundsFrame) return;
  boundsFrame = requestAnimationFrame(() => {
    boundsFrame = 0;
    send(REQ.STAGE_BOUNDS, {
      ...viewportInfo(),
      content: contentRect(),
    });
  });
}

let closed = false;
let tickTimer = 0;

function startLifecycle() {
  const observer = new ResizeObserver(scheduleBounds);
  observer.observe(els.canvas);
  window.addEventListener("resize", scheduleBounds);
  // 页面本身禁止滚动，但仍监听，防止外力（如缩放）引起位移漏报
  window.addEventListener("scroll", scheduleBounds, { passive: true });

  tickTimer = setInterval(() => {
    send(REQ.STAGE_TICK);
  }, TICK_MS);

  document.addEventListener("visibilitychange", () => {
    send(REQ.STAGE_VISIBILITY, { hidden: document.hidden });
    // 切回前台时窗口可能被移动过，立刻补报一次矩形
    if (!document.hidden) scheduleBounds();
  });

  window.addEventListener("pagehide", () => {
    // 页面即将销毁：停掉定时器与观察器，避免向已死的后台发消息
    closed = true;
    clearInterval(tickTimer);
    observer.disconnect();
    if (boundsFrame) cancelAnimationFrame(boundsFrame);
  });

  return observer;
}

function leave() {
  // 退出前先通知后台结束会话，再由调用方导航或关窗
  return send(REQ.STAGE_LEAVE);
}

function bindToolbar() {
  els.reload.addEventListener("click", () => {
    send(REQ.STAGE_RELOAD);
    // 仅做视觉反馈，不改按钮文案，也不虚构加载进度
    els.reload.classList.remove("st-spin");
    void els.reload.offsetWidth; // 强制重排，保证连续点击也能重放动画
    els.reload.classList.add("st-spin");
    setTimeout(() => els.reload.classList.remove("st-spin"), SPIN_MS);
  });

  els.open.addEventListener("click", async () => {
    await leave();
    location.replace(targetUrl);
  });

  els.close.addEventListener("click", async () => {
    await leave();
    window.close();
    // 浏览器可能拒绝关闭非脚本打开的页面；仍存活则回退为导航离开
    setTimeout(() => {
      if (!closed) location.replace(targetUrl);
    }, CLOSE_WAIT_MS);
  });

  els.retry.addEventListener("click", async () => {
    if (!targetUrl) return;
    send(REQ.STAGE_RETRY);
    await mount();
  });
}

/**
 * 后台广播：
 * - SESSION_STATE：接管成功即隐藏状态层；出错则回到失败态。
 * - HOST_STATUS：宿主连接恢复不自动改状态（MOUNT/RETRY 才是重入口），保持克制。
 */
chrome.runtime.onMessage.addListener((msg) => {
  if (!msg || typeof msg.type !== "string") return undefined;
  // 信封统一为 { type, payload }，同时兼容直接平铺字段的写法
  const payload = msg.payload ?? msg;

  if (msg.type === PUSH.SESSION_STATE) {
    // 后台推送的是全量会话列表（多标签页可同时处于 IE 模式），只认自己那一条
    const raw = payload?.sessions ?? payload?.session ?? payload;
    const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
    const mine = mySessionId
      ? list.find((item) => item && String(item.id ?? item.tabId) === mySessionId)
      : list[0];
    if (!mine) return undefined;
    if (mine.state === "active") setState("active");
    if (mine.state === "error") {
      showFail({
        title: "本地服务不可用",
        hint: "请确认本地服务已安装并正在运行",
        retryable: true,
        iconName: "triangle-alert",
      });
    }
    return undefined;
  }

  if (msg.type === PUSH.HOST_STATUS) {
    return undefined; // 状态展示交由会话状态驱动，避免两套来源打架
  }

  return undefined; // 未知消息保持沉默
});

/**
 * 文档模式下拉。
 * 切换只发消息、不禁用控件、不改文案：后台负责写回配置并对该会话重发 OPEN
 * （宿主会重建渲染控件）；失败保持安静，仅 console.warn，不打扰用户。
 */
/**
 * 让出 / 收回原生覆盖窗。
 *
 * 覆盖窗是宿主创建的顶层窗口，永远盖在页面内容区之上；而文档模式下拉是页面里的
 * DOM 浮层，展开后正好落在内容区，会被覆盖窗压住看不见。所以菜单展开期间先把
 * 覆盖窗藏起来，收起后再恢复。失败只记日志，不打扰用户。
 * @param {boolean} suspended 是否让出
 */
function setOverlaySuspended(suspended) {
  try {
    chrome.runtime
      .sendMessage({ type: REQ.STAGE_SUSPEND, suspended })
      .catch((error) => console.warn("[stage] 覆盖窗挂起未送达", error));
  } catch (error) {
    console.warn("[stage] 覆盖窗挂起未送达", error);
  }
}

function buildDocmode() {
  const docmode = createSelect({
    items: DOCMODE_ITEMS,
    value: "ie11",
    onChange: (mode) => {
      try {
        chrome.runtime.sendMessage({ type: REQ.STAGE_DOCMODE, mode }).catch((error) => {
          console.warn("[stage] 切换文档模式未送达", error);
        });
      } catch (error) {
        // 扩展上下文失效等同步异常同样保持安静
        console.warn("[stage] 切换文档模式未送达", error);
      }
    },
    /* 菜单展开时让出覆盖窗，否则浮层会被原生窗口压住 */
    onOpen: () => setOverlaySuspended(true),
    onClose: () => setOverlaySuspended(false),
  });
  docmode.root.classList.add("st-docmode");
  docmode.root.querySelector(".tab-select__trigger")?.setAttribute("aria-label", "文档模式");
  els.docmodeSlot.append(docmode.root);

  // 初始值以已存配置为准；读取失败时留在 ie11 默认，不额外提示
  loadSettings()
    .then((settings) => docmode.setValue(settings.behavior.engineMode))
    .catch((error) => console.warn("[stage] 读取文档模式失败", error));
}

function init() {
  // 工具条图标统一由 icons.js 注入，禁止手写 SVG
  setIcon(document.querySelector(".st-bar__logo"), "app-window", { size: 16 });
  setIcon(document.querySelector(".st-status--loading .st-status__icon"), "loader-circle", { size: 22 });
  setIcon(els.reload, "rotate-ccw", { size: 16 });
  setIcon(els.open, "square-arrow-out-up-right", { size: 16 });
  setIcon(els.close, "x", { size: 16 });

  buildDocmode();

  if (targetUrl) {
    els.pill.textContent = targetUrl;
    els.pill.title = targetUrl;
  } else {
    // 地址无效：三个动作按钮失去对象，一并禁用
    els.pill.textContent = "地址无效";
    els.pill.title = "";
    els.reload.disabled = true;
    els.open.disabled = true;
    els.close.disabled = true;
    showFail({
      title: "地址无效",
      hint: "缺少可打开的网页地址",
      retryable: false,
      iconName: "circle-alert",
    });
    return;
  }

  bindToolbar();
  startLifecycle();
  mount();
}

init();
