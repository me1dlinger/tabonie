/**
 * 消息常量
 *
 * 扩展内部一律使用「域:动作」命名，后台按域路由；与本地宿主的通信使用独立命名空间，
 * 避免两套协议混用。
 */

// ---------------------------------------------------------------------------
// 扩展内部消息（chrome.runtime.sendMessage / onMessage）
// ---------------------------------------------------------------------------

/** 页面 → 后台 */
export const REQ = Object.freeze({
  /** 弹窗初始化：读取当前标签页与运行状态 */
  POPUP_PROBE: "popup:probe",
  /** 弹窗：在当前标签页打开 IE 模式 */
  POPUP_OPEN: "popup:open",
  /** 弹窗：指定 URL 在 IE 模式中打开 */
  POPUP_OPEN_URL: "popup:open-url",
  /** 弹窗：为当前站点添加或移除自动规则 */
  POPUP_TOGGLE_SITE: "popup:toggle-site",
  /** 设置页：探测本地宿主连通性（连接由后台独占持有） */
  OPTIONS_PROBE_HOST: "options:probe-host",
  /** 舞台页：挂载完成，请求宿主打开覆盖窗口 */
  STAGE_MOUNT: "stage:mount",
  /** 舞台页：内容区矩形变化 */
  STAGE_BOUNDS: "stage:bounds",
  /** 舞台页：可见性变化 */
  STAGE_VISIBILITY: "stage:visibility",
  /** 舞台页：退出 IE 模式 */
  STAGE_LEAVE: "stage:leave",
  /** 舞台页：让 IE 内核重新加载当前地址 */
  STAGE_RELOAD: "stage:reload",
  /** 舞台页：宿主启动失败后重试 */
  STAGE_RETRY: "stage:retry",
  /** 舞台页：保活信号，维持后台与宿主的连接不被回收 */
  STAGE_TICK: "stage:tick",
  /** 舞台页：切换文档模式（IE7 / IE8 / IE11），立即生效 */
  STAGE_DOCMODE: "stage:docmode",
  /** 舞台页：临时让出/收回覆盖窗（下拉菜单展开时需要，否则菜单会被原生覆盖窗压住） */
  STAGE_SUSPEND: "stage:suspend",
});

/** 后台 → 页面（广播，不属于任何请求的响应） */
export const PUSH = Object.freeze({
  /** 宿主连接状态变化 */
  HOST_STATUS: "host:status",
  /** IE 会话状态变化 */
  SESSION_STATE: "session:state",
  /** 用户点击了 IE 内容区，弹窗应自行收起 */
  HOST_CLICK: "host:click",
});

// ---------------------------------------------------------------------------
// 与本地宿主的报文（Native Messaging，换行无关的 JSON）
//
// 宿主可以同时存在多个覆盖窗口（每个 IE 模式的标签页一个），
// 因此除 ping 外的每条指令都带 `id`（会话标识，等于承载该标签页的 tabId）。
// ---------------------------------------------------------------------------

/** 扩展 → 宿主 */
export const HOST_CMD = Object.freeze({
  OPEN: "open",
  BOUNDS: "bounds",
  VISIBLE: "visible",
  RELOAD: "reload",
  CLOSE: "close",
  PING: "ping",
});

/** 宿主 → 扩展 */
export const HOST_EVENT = Object.freeze({
  READY: "ready",
  PONG: "pong",
  ERROR: "error",
  EXIT: "exit",
  CLICK: "click",
  TITLE: "title",
  /** IE 内页面要求打开新窗口（target=_blank / window.open），附 url 与 id */
  POPUP: "popup",
  /** 该会话的覆盖窗口已被宿主销毁 */
  CLOSED: "closed",
});

/** 本地宿主注册名（必须与 native/host-manifest.json 的 name 一致） */
export const HOST_NAME = "com.me1dlinger.tabonie.host";

/** 心跳间隔：既用于探测存活，也用于阻止 Service Worker 提前休眠 */
export const HEARTBEAT_MS = 20_000;

/** 舞台页坐标上报的最小间隔 */
export const BOUNDS_THROTTLE_MS = 16;

/** 宿主连接断开后的重连退避序列（毫秒） */
export const RECONNECT_BACKOFF = [0, 400, 1200, 3000, 8000];
