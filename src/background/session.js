/**
 * IE 会话状态机与宿主指令下发（多会话）
 *
 * 设计要点：
 * - 一个 IE 模式的标签页 = 一个会话 = 宿主里的一个覆盖窗口。
 *   会话按 `String(tabId)` 存入 Map，多个标签页可以同时处于 IE 模式，
 *   宿主报文全部带 `id` 路由到对应的覆盖窗口。
 * - Service Worker 可能随时被回收，会话与几何只保存在内存里；SW 重启后由舞台页
 *   重新发送 REQ.STAGE_MOUNT（或 REQ.STAGE_RETRY 携带舞台页地址）重建。
 * - 坐标换算全部委托 geometry.js，宿主报文全部使用 HOST_CMD 常量，
 *   会话与宿主状态变化通过 PUSH.* 广播给所有扩展页面。
 */
import { HOST_CMD, HOST_EVENT, PUSH } from "../shared/protocol.js";
import { HostBridge } from "../shared/native.js";
import { boundsEqual, isUsableBounds, resolveScreenBounds } from "../shared/geometry.js";
import { isInternalUrl } from "../shared/matcher.js";

/** 舞台页地址，与 manifest 及 pages 端的目录约定一致 */
const STAGE_PAGE_PATH = "src/pages/stage/index.html";

/** 坐标下发容差：亚像素抖动与取整误差都视为「未变化」，抑制无意义报文 */
const BOUNDS_TOLERANCE_PX = 1;

/**
 * 无会话时宿主连接的保留时长：
 * 既避免短时间反复拉起进程，也不让宿主在没有任何会话时常驻后台。
 */
const IDLE_DISCONNECT_MS = 60_000;

/**
 * IE 弹窗防抖窗口：同一会话同一地址在该时间内只开一次。
 * 企业系统菜单可能对同一点击重复触发 NewWindow3，不防抖会连开两个标签页。
 */
const POPUP_DEBOUNCE_MS = 1_000;

const stagePageUrl = () => chrome.runtime.getURL(STAGE_PAGE_PATH);

/** 把目标地址包装成舞台页地址 */
export const toStageUrl = (url) =>
  `${stagePageUrl()}?url=${encodeURIComponent(url)}`;

/** 判断某个地址是否指向舞台页 */
export const isStageUrl = (url) =>
  typeof url === "string" && url.startsWith(stagePageUrl());

/** 从舞台页地址里还原目标地址 */
export const targetOfStageUrl = (url) => {
  if (!isStageUrl(url)) return "";
  try {
    return new URL(url).searchParams.get("url") || "";
  } catch {
    return "";
  }
};

/**
 * 提取舞台页上报的几何信息；content 缺失时退化为铺满视口，
 * 保证宿主窗口至少有正确的落点，后续 BOUNDS 上报会修正。
 */
const pickMetrics = (payload) => {
  const viewport = payload?.viewport;
  if (!viewport || !(viewport.width > 0) || !(viewport.height > 0)) return null;
  const content =
    payload.content && payload.content.width > 0
      ? payload.content
      : { left: 0, top: 0, width: viewport.width, height: viewport.height };
  const scale = Number.isFinite(payload.scale) ? payload.scale : 1;
  return { viewport, content, scale };
};

/** 新会话的几何缓存骨架：metrics 由舞台页首次上报补齐 */
const newGeometry = () => ({
  metrics: null,
  lastBounds: null,
  visible: true,
  lastWin: null,
  /** 舞台页主动让出覆盖窗期间为 true，用来压掉可见性抖动 */
  suspended: false,
});

export class SessionManager {
  /** 依赖注入 */
  #ready;
  #getSettings;
  #broadcast;
  #onHostClick;

  /** 会话表：id（String(tabId)）→ 会话对象 */
  #sessions;
  /** 几何缓存表：与会话表同键，避免把内部字段泄进广播快照 */
  #geoms;
  /** IE 弹窗防抖：`${id}\n${url}` → 时间戳；懒清理，不设轮询 */
  #popupSeen;
  #idleTimer;

  /**
   * @param {object} deps
   * @param {() => Promise<void>} deps.ready 配置加载完成信号（避免在默认配置上做判定）
   * @param {() => object} deps.getSettings 同步读取配置缓存
   * @param {(type: string, payload?: object) => void} deps.broadcast 广播通道
   * @param {() => void} deps.onHostClick 宿主内容区被点击回调（供上层通知弹窗关闭）
   */
  constructor({ ready, getSettings, broadcast, onHostClick }) {
    this.#ready = ready;
    this.#getSettings = getSettings;
    this.#broadcast = broadcast;
    this.#onHostClick = onHostClick;

    this.bridge = new HostBridge();
    this.#sessions = new Map();
    this.#geoms = new Map();
    this.#popupSeen = new Map();
    this.#idleTimer = null;

    this.bridge.onStatus((status, detail) =>
      this.#broadcast(PUSH.HOST_STATUS, { status, detail }),
    );
    this.bridge.on(HOST_EVENT.READY, () => this.#onHostReady());
    this.bridge.on(HOST_EVENT.PONG, () => {
      for (const session of this.#sessions.values()) {
        this.#promoteSession(session);
      }
    });
    this.bridge.on(HOST_EVENT.TITLE, ({ id, title }) =>
      this.#onHostTitle(id, title),
    );
    this.bridge.on(HOST_EVENT.CLICK, () => this.#onHostClick());
    this.bridge.on(HOST_EVENT.POPUP, ({ id, url }) =>
      this.#onHostPopup(id, url),
    );
    this.bridge.on(HOST_EVENT.CLOSED, ({ id }) => this.#onHostClosed(id));
    this.bridge.on(HOST_EVENT.ERROR, ({ message }) =>
      this.#onHostError(message),
    );
    this.bridge.on(HOST_EVENT.EXIT, ({ reason }) => this.#onHostExit(reason));
  }

  /** 全部会话的只读快照（数组，按创建顺序） */
  get sessions() {
    return [...this.#sessions.values()].map((session) => ({ ...session }));
  }

  /** 宿主连接描述，供探测应答使用 */
  describeHost() {
    return { status: this.bridge.status, detail: this.bridge.lastError };
  }

  /** 宿主是否已连通 */
  get connected() {
    return this.bridge.connected;
  }

  // ---------------------------------------------------------------------------
  // 会话生命周期
  // ---------------------------------------------------------------------------

  /**
   * 舞台页挂载：为该标签页创建（或更新）会话并向宿主下发 OPEN。
   * 多会话下每个标签页独立挂载，互不顶替。
   * @param {chrome.tabs.Tab} tab 舞台页所在标签页
   * @param {object} payload 舞台页上报 { url, viewport, content, scale }
   * @returns {Promise<{ ok: boolean, session: object | null, sessionId: string | null, error?: string }>}
   */
  async mount(tab, payload = {}) {
    await this.#ready();
    const targetUrl =
      typeof payload.url === "string" && payload.url
        ? payload.url
        : targetOfStageUrl(tab.url);
    if (!targetUrl || isStageUrl(targetUrl) || isInternalUrl(targetUrl)) {
      return {
        ok: false,
        session: null,
        sessionId: null,
        error: "地址无效",
      };
    }

    const id = String(tab.id);
    // 同一标签页重新挂载（SW 回收后重建 / 重试）沿用标题与起始时间，避免状态层闪烁
    const previous = this.#sessions.get(id) ?? null;
    const geom = this.#geoms.get(id) ?? newGeometry();
    const metrics = pickMetrics(payload);
    if (metrics) geom.metrics = metrics;
    geom.lastBounds = null;
    geom.visible = true;

    const session = {
      id,
      tabId: tab.id,
      windowId: tab.windowId,
      url: targetUrl,
      state: "opening",
      error: null,
      title: previous?.title ?? null,
      startedAt: previous?.startedAt ?? Date.now(),
    };
    this.#sessions.set(id, session);
    this.#geoms.set(id, geom);
    this.#clearIdleDisconnect();
    this.#broadcastSessions();

    await this.#sendOpen(session);
    // 已连通时立即转正；未连通则等 pong / 舞台页首次 BOUNDS 上报
    this.#promoteSession(session);
    return { ok: true, session: this.sessionOf(tab.id), sessionId: id };
  }

  /**
   * 舞台页内容区矩形变化：换算屏幕坐标后下发 BOUNDS。
   * @returns {Promise<boolean>} 是否产生了有效换算
   */
  async updateBounds(tabId, payload) {
    const session = this.#sessions.get(String(tabId));
    if (!session) return false;
    const geom = this.#geoms.get(session.id);
    const metrics = pickMetrics(payload);
    if (metrics) geom.metrics = metrics;

    const bounds = await this.#computeBounds(session, geom);
    if (!bounds) return false;
    // 舞台页已在正常上报几何，说明接管流程已走通，兜底提升会话状态
    this.#promoteSession(session);
    if (boundsEqual(geom.lastBounds, bounds, BOUNDS_TOLERANCE_PX)) return true;
    geom.lastBounds = bounds;
    this.bridge.send({
      cmd: HOST_CMD.BOUNDS,
      id: session.id,
      win: geom.lastWin ?? undefined,
      bounds,
    });
    return true;
  }

  /** 舞台页可见性变化（visibilitychange），只影响该标签页自己的会话 */
  /**
   * 舞台页可见性变化（visibilitychange）。
   *
   * 关键取舍：Chrome 会用「遮挡检测」把被原生覆盖窗盖住的标签页判成 hidden，
   * 而我们收到 hidden 又会去隐藏覆盖窗——这会形成「隐藏→变可见→再隐藏」的抖动，
   * 用户看到的就是点一下白屏闪一下。因此这里过滤掉遮挡造成的假隐藏：
   * 只要该标签页仍是所属窗口的活动标签页，就当作可见。
   * 真的切走标签页由 tabs.onActivated 负责，不依赖这条消息。
   */
  async applyVisibilityFromPage(tabId, visible) {
    const session = this.#sessions.get(String(tabId));
    if (!session) return;
    // 舞台页主动让出覆盖窗（下拉菜单展开）期间，忽略页面可见性抖动：
    // 覆盖窗一藏起来，Chrome 的遮挡判定就会翻回「可见」，若不拦住会把
    // 覆盖窗又弹回来，正好盖住刚展开的菜单。
    if (this.#geoms.get(session.id)?.suspended) return;

    if (!visible) {
      try {
        const tab = await chrome.tabs.get(session.tabId);
        if (tab && tab.active) return;
      } catch {
        // 标签页已被关闭：交给 onTabRemoved 收敛
        return;
      }
    }
    this.#applyVisibility(session, visible);
  }

  /** 让该会话的 IE 内核重新加载当前地址 */
  reload(tabId) {
    const session = this.#sessions.get(String(tabId));
    if (!session) return false;
    this.bridge.send({ cmd: HOST_CMD.RELOAD, id: session.id });
    return true;
  }

  /**
   * 临时让出 / 收回覆盖窗。
   *
   * 舞台页的下拉菜单是浏览器页面里的 DOM，而覆盖窗是原生顶层窗口、永远盖在
   * 内容区之上，菜单展开后会被压住看不见。因此在菜单展开期间把覆盖窗藏起来，
   * 菜单收起后立刻恢复。这只影响该会话，不改变会话本身的存活状态。
   * @param {number} tabId 承载体标签页
   * @param {boolean} suspended 是否让出
   * @returns {boolean} 是否存在对应会话
   */
  setSuspended(tabId, suspended) {
    const session = this.#sessions.get(String(tabId));
    if (!session) return false;
    const geom = this.#geoms.get(session.id);
    if (geom) geom.suspended = suspended === true;
    this.#applyVisibility(session, !suspended);
    return true;
  }

  /**
   * 切换该会话的文档模式并重发 OPEN。
   * 文档模式只在宿主渲染控件实例化时被读取，因此模式变化必须重发 OPEN
   * 让宿主按新档位重建控件，改配置本身不生效。
   * @returns {boolean} 是否存在对应会话
   */
  setDocMode(tabId, mode) {
    const session = this.#sessions.get(String(tabId));
    if (!session) return false;
    void this.#sendOpen(session, mode);
    return true;
  }

  /**
   * 舞台页重试：宿主启动失败后重建连接。
   * SW 被回收导致内存会话丢失时，从舞台页地址还原该标签页自己的会话；
   * 重发 OPEN 由舞台页随后的 REQ.STAGE_MOUNT（携带完整几何）完成，
   * 这里不凭空下发没有坐标的 open 报文。
   */
  async retry(tab, payload = {}) {
    if (!tab) return false;
    await this.#ready();

    const id = String(tab.id);
    if (!this.#sessions.has(id)) {
      const url = targetOfStageUrl(tab.url);
      if (!url || isInternalUrl(url)) return false;
      this.#sessions.set(id, {
        id,
        tabId: tab.id,
        windowId: tab.windowId,
        url,
        state: "error",
        error: null,
        title: null,
        startedAt: Date.now(),
      });
      this.#geoms.set(id, newGeometry());
      this.#broadcastSessions();
    }
    // 重试可能携带了几何：先校准，缩短 MOUNT 前的空白期
    const metrics = pickMetrics(payload);
    if (metrics) this.#geoms.get(id).metrics = metrics;

    this.#clearIdleDisconnect();
    this.bridge.ensureConnected();
    return true;
  }

  /**
   * 手动退出 IE 模式（舞台页主动离开或快捷键切换）。
   * 返回退出会话的原地址，供上层在放行导航前把站点记入跳过名单——
   * 否则舞台页跳回原地址的瞬间，跳过记录可能尚未落盘而被自动规则再次命中。
   */
  leave(tab) {
    const id = Number.isInteger(tab?.id) ? String(tab.id) : "";
    const session = id ? this.#sessions.get(id) : null;
    const url = session?.url || targetOfStageUrl(tab?.url || "");
    if (session) {
      this.#endSession(session);
    } else {
      this.#scheduleIdleDisconnect();
    }
    return url;
  }

  /** 某个标签页的会话快照（探测应答用），无会话时为 null */
  sessionOf(tabId) {
    const session = this.#sessions.get(String(tabId));
    return session ? { ...session } : null;
  }

  // ---------------------------------------------------------------------------
  // 标签页 / 窗口联动（按会话粒度处理，互不影响）
  // ---------------------------------------------------------------------------

  /** 切换标签页：同一窗口内各会话跟随前台标签页显隐 */
  onTabActivated(tabId, windowId) {
    for (const session of this.#sessions.values()) {
      if (session.windowId !== windowId) continue;
      const active = session.tabId === tabId;
      // 切走标签页时清掉「让出」标记：菜单随页面一起不可见了，不该再压住可见性
      if (!active) {
        const geom = this.#geoms.get(session.id);
        if (geom) geom.suspended = false;
      }
      this.#applyVisibility(session, active);
    }
  }

  /** 承载舞台页的标签页被关闭：只结束该标签页的会话 */
  onTabRemoved(tabId) {
    const session = this.#sessions.get(String(tabId));
    if (session) this.#endSession(session);
  }

  /** 浏览器窗口被关闭：结束该窗口里的全部会话 */
  onWindowRemoved(windowId) {
    for (const session of [...this.#sessions.values()]) {
      if (session.windowId === windowId) this.#endSession(session);
    }
  }

  /** 舞台页标签页被导航去别处：页面即将销毁，必须立刻回收该会话的宿主窗口 */
  onTabUpdated(tabId, changeInfo) {
    const session = this.#sessions.get(String(tabId));
    if (session && changeInfo?.url && !isStageUrl(changeInfo.url)) {
      this.#endSession(session);
    }
  }

  /** 浏览器窗口移动或缩放：用各会话缓存的舞台页几何重新换算并下发 */
  async onWindowBoundsChanged(windowId) {
    for (const session of this.#sessions.values()) {
      if (session.windowId !== windowId) continue;
      const geom = this.#geoms.get(session.id);
      if (!geom?.metrics) continue;
      const bounds = await this.#computeBounds(session, geom);
      if (!bounds) continue;
      // 窗口最小化时矩形不可用，直接隐藏覆盖窗口而不是下发畸形坐标
      if (!isUsableBounds(bounds)) {
        this.#applyVisibility(session, false);
        continue;
      }
      if (boundsEqual(geom.lastBounds, bounds, BOUNDS_TOLERANCE_PX)) continue;
      geom.lastBounds = bounds;
      this.bridge.send({
        cmd: HOST_CMD.BOUNDS,
        id: session.id,
        win: geom.lastWin ?? undefined,
        bounds,
      });
    }
  }

  // ---------------------------------------------------------------------------
  // 宿主探测
  // ---------------------------------------------------------------------------

  /**
   * 探测本地宿主连通性。探测成功会留下连接，无存活会话时安排空闲释放。
   */
  async probeHost() {
    const result = await this.bridge.probe();
    if (result.ok && !this.#anySessionNeedsHost()) {
      this.#scheduleIdleDisconnect();
    }
    return result;
  }

  // ---------------------------------------------------------------------------
  // IE 弹窗（HOST_EVENT.POPUP）→ 新标签页
  // ---------------------------------------------------------------------------

  /**
   * IE 内页面要求开新窗口（target=_blank / window.open）：
   * 宿主已取消默认行为，这里在会话所在的同一浏览器窗口里
   * 新建舞台页标签页承载该地址，随后的正常挂载流程会为它创建新的覆盖窗口。
   */
  #onHostPopup(id, url) {
    const key = String(id ?? "");
    const session = this.#sessions.get(key);
    if (!session) return;
    const target = typeof url === "string" ? url.trim() : "";
    // 空地址、非 http(s)、舞台页自身都开不出有意义的标签页
    if (!target || !/^https?:/i.test(target) || isStageUrl(target)) return;

    const debounceKey = `${key}\n${target}`;
    const now = Date.now();
    // 顺手清理过期记录，避免 Map 无限增长；不设轮询定时器
    for (const [seen, at] of this.#popupSeen) {
      if (now - at > POPUP_DEBOUNCE_MS) this.#popupSeen.delete(seen);
    }
    if (this.#popupSeen.has(debounceKey)) return;
    this.#popupSeen.set(debounceKey, now);

    void this.#openPopupTab(session, target, debounceKey);
  }

  /** 新建承载弹窗地址的舞台页标签页，插在来源标签页之后 */
  async #openPopupTab(session, target, debounceKey) {
    let index;
    try {
      const tab = await chrome.tabs.get(session.tabId);
      index = tab.index + 1;
    } catch {
      // 来源标签页可能刚被关闭：退化到窗口末尾
      index = undefined;
    }
    try {
      await chrome.tabs.create({
        url: toStageUrl(target),
        windowId: session.windowId,
        index,
        active: true,
      });
    } catch (error) {
      // 打开失败时回滚防抖记录，用户再次点击仍可重试
      this.#popupSeen.delete(debounceKey);
      console.warn("[session] IE 弹窗开新标签页失败", error);
    }
  }

  /** 该会话的覆盖窗口已被宿主销毁：移除会话并广播 */
  #onHostClosed(id) {
    const key = String(id ?? "");
    const session = this.#sessions.get(key);
    if (!session) return;
    this.#sessions.delete(key);
    this.#geoms.delete(key);
    this.#broadcastSessions();
    this.#scheduleIdleDisconnect();
  }

  // ---------------------------------------------------------------------------
  // 内部实现
  // ---------------------------------------------------------------------------

  /**
   * 用会话缓存的舞台页几何 + 窗口外框换算屏幕矩形。
   * 同时记下窗口左上角（DIP）：宿主靠它找到浏览器主窗口句柄，从而把覆盖层
   * 夹在「浏览器主窗口之上、浏览器弹层之下」。
   */
  async #computeBounds(session, geom) {
    if (!geom?.metrics) return null;
    let win;
    try {
      win = await chrome.windows.get(session.windowId);
    } catch (error) {
      // 窗口可能在异步间隙被关闭，此时会话即将被 onWindowRemoved 回收
      console.warn("[session] 读取浏览器窗口失败", error);
      return null;
    }
    geom.lastWin = { x: win.left, y: win.top };
    return resolveScreenBounds({
      win,
      viewport: geom.metrics.viewport,
      content: geom.metrics.content,
      scale: geom.metrics.scale,
    });
  }

  /** 向宿主重发该会话的 OPEN（挂载 / 文档模式切换 / 宿主重启后的恢复共用） */
  async #sendOpen(session, docMode) {
    const geom = this.#geoms.get(session.id);
    if (!geom) return;
    const bounds = await this.#computeBounds(session, geom);
    if (bounds) geom.lastBounds = bounds;
    geom.visible = true;
    this.bridge.ensureConnected();
    this.bridge.send({
      cmd: HOST_CMD.OPEN,
      id: session.id,
      url: session.url,
      docMode: docMode ?? this.#getSettings().behavior.engineMode,
      win: geom.lastWin ?? undefined,
      bounds: bounds ?? geom.lastBounds ?? undefined,
    });
  }

  /** OPEN 已发出且宿主连通：该会话 opening → active */
  #promoteSession(session) {
    if (session.state === "opening" && this.bridge.connected) {
      this.#setSessionState(session, "active");
    }
  }

  /** 下发该会话的可见性并同步状态（active ⇄ hidden） */
  #applyVisibility(session, visible) {
    const geom = this.#geoms.get(session.id);
    visible = Boolean(visible);
    if (geom && geom.visible !== visible) {
      geom.visible = visible;
      this.bridge.send({
        cmd: HOST_CMD.VISIBLE,
        id: session.id,
        value: visible,
      });
    }
    if (session.state === "active" || session.state === "hidden") {
      this.#setSessionState(session, visible ? "active" : "hidden");
    }
  }

  #setSessionState(session, state, error = null) {
    session.state = state;
    session.error = error;
    this.#broadcastSessions();
  }

  /**
   * 结束单个会话：通知宿主关闭对应覆盖窗口（带 id，不影响其它会话）。
   * 不主动 disconnect 端口，让宿主按需保留；空闲释放由计时器统一裁决。
   */
  #endSession(session) {
    this.#sessions.delete(session.id);
    this.#geoms.delete(session.id);
    if (this.bridge.connected) {
      this.bridge.send({ cmd: HOST_CMD.CLOSE, id: session.id });
    }
    this.#broadcastSessions();
    this.#scheduleIdleDisconnect();
  }

  #onHostReady() {
    if (this.#sessions.size === 0) {
      // 没有会话却连上了宿主（如设置页探测）：计时后释放进程
      this.#scheduleIdleDisconnect();
      return;
    }
    let hasBroken = false;
    for (const session of this.#sessions.values()) {
      if (session.state === "error") {
        // 宿主进程曾退出，全部覆盖窗口已随之消失：需要逐个重建
        hasBroken = true;
      } else {
        this.#promoteSession(session);
      }
    }
    if (hasBroken) {
      for (const session of this.#sessions.values()) {
        if (session.state === "error") void this.#recoverSession(session);
      }
    }
  }

  /** 宿主进程重启后单个失败会话的恢复：重发 OPEN 并乐观恢复状态 */
  async #recoverSession(session) {
    await this.#sendOpen(session);
    // 若宿主再次失败会经 error / exit 事件回到失败态
    this.#setSessionState(session, "active");
  }

  /** 宿主报错是进程级事件：所有会话的覆盖窗口都不可信，统一转失败态 */
  #onHostError(message) {
    for (const session of this.#sessions.values()) {
      this.#setSessionState(session, "error", message || "本地服务出现错误");
    }
  }

  #onHostExit(reason) {
    for (const session of this.#sessions.values()) {
      this.#setSessionState(session, "error", reason || "本地服务已断开");
    }
    // 连接已断：无论有无会话都安排端口释放，
    // 避免 HostBridge 的自动重连在没有会话时无限拉起宿主进程
    this.#scheduleIdleDisconnect();
  }

  #onHostTitle(id, title) {
    const session = this.#sessions.get(String(id ?? ""));
    if (!session || typeof title !== "string" || !title) return;
    session.title = title;
    this.#broadcastSessions();
  }

  /** 是否还有需要宿主常驻的会话（失败态会话没有活的覆盖窗口，不计入） */
  #anySessionNeedsHost() {
    for (const session of this.#sessions.values()) {
      if (session.state !== "error") return true;
    }
    return false;
  }

  /** 无存活会话（全部失败或一个都没有）时延迟断开宿主连接 */
  #scheduleIdleDisconnect() {
    this.#clearIdleDisconnect();
    if (this.#anySessionNeedsHost()) return;
    this.#idleTimer = setTimeout(() => {
      this.#idleTimer = null;
      // 计时期间可能有新会话挂载或失败会话恢复，断开前再核一次
      if (this.#anySessionNeedsHost()) return;
      this.bridge.disconnect();
    }, IDLE_DISCONNECT_MS);
  }

  #clearIdleDisconnect() {
    if (this.#idleTimer) {
      clearTimeout(this.#idleTimer);
      this.#idleTimer = null;
    }
  }

  #broadcastSessions() {
    this.#broadcast(PUSH.SESSION_STATE, { sessions: this.sessions });
  }
}
