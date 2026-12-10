/**
 * 本地宿主连接
 *
 * 封装 Native Messaging 长连接：状态机、断线重连、心跳保活与请求应答。
 * 后台是唯一持有点，其余页面通过运行时消息间接使用。
 */
import {
  HOST_NAME,
  HOST_CMD,
  HOST_EVENT,
  HEARTBEAT_MS,
  RECONNECT_BACKOFF,
} from "./protocol.js";

/** 连接状态 */
export const HOST_STATUS = Object.freeze({
  /** 尚未尝试连接 */
  IDLE: "idle",
  /** 正在建立连接 */
  CONNECTING: "connecting",
  /** 已连接 */
  CONNECTED: "connected",
  /** 本机未安装宿主程序 */
  MISSING: "missing",
  /** 连接失败 */
  FAILED: "failed",
});

/**
 * 把浏览器返回的英文连接错误转成可展示的中文。
 *
 * chrome.runtime.lastError 的原文会直接进界面（"Specified native messaging host
 * not found." 之类），界面上不该出现英文，这里按常见情形归并；
 * 认不出来的保留原文，至少不丢信息。
 * @param {unknown} message 原始错误
 * @returns {string} 中文描述
 */
const humanizeError = (message) => {
  const text = String(message ?? "").trim();
  if (!text) return "";
  if (/not found|not installed/i.test(text)) return "未找到本地服务程序";
  if (/forbidden|access to the specified/i.test(text)) return "本地服务与扩展不匹配";
  if (/not allowed|denied|failed to start/i.test(text)) return "无法启动本地服务";
  return text;
};

/** 排队消息上限，超出时丢弃最旧的坐标类消息 */
const QUEUE_LIMIT = 4;

/** 一次探测的默认超时 */
const PROBE_TIMEOUT_MS = 1500;

export class HostBridge {
  /** @type {chrome.runtime.Port | null} */
  #port = null;
  /** @type {string} */
  #status = HOST_STATUS.IDLE;
  /** @type {Map<string, Set<Function>>} */
  #listeners = new Map();
  /** @type {Set<(status: string, detail: string) => void>} */
  #statusListeners = new Set();
  /** @type {object[]} */
  #queue = [];
  /** @type {number} */
  #retryIndex = 0;
  /** @type {ReturnType<typeof setTimeout> | null} */
  #retryTimer = null;
  /** @type {ReturnType<typeof setInterval> | null} */
  #heartbeatTimer = null;
  /** @type {string} */
  #lastError = "";

  /** 当前连接状态 */
  get status() {
    return this.#status;
  }

  /** 最近一次连接错误描述 */
  get lastError() {
    return this.#lastError;
  }

  /** 是否已经可用 */
  get connected() {
    return this.#status === HOST_STATUS.CONNECTED && this.#port !== null;
  }

  /**
   * 订阅宿主事件。
   * @param {string} event 事件名，见 HOST_EVENT
   * @param {(payload: any) => void} handler 处理函数
   * @returns {() => void} 取消订阅
   */
  on(event, handler) {
    if (!this.#listeners.has(event)) this.#listeners.set(event, new Set());
    this.#listeners.get(event).add(handler);
    return () => this.#listeners.get(event)?.delete(handler);
  }

  /**
   * 订阅连接状态变化。
   * @param {(status: string, detail: string) => void} handler 处理函数
   * @returns {() => void} 取消订阅
   */
  onStatus(handler) {
    this.#statusListeners.add(handler);
    return () => this.#statusListeners.delete(handler);
  }

  #emit(event, payload) {
    const set = this.#listeners.get(event);
    if (!set) return;
    for (const handler of set) {
      try {
        handler(payload);
      } catch (error) {
        console.warn(`[host] 事件处理失败：${event}`, error);
      }
    }
  }

  #setStatus(status, rawDetail = "") {
    if (this.#status === status) return;
    const detail = humanizeError(rawDetail);
    this.#status = status;
    this.#lastError = detail;
    for (const handler of this.#statusListeners) {
      try {
        handler(status, detail);
      } catch (error) {
        console.warn("[host] 状态回调失败", error);
      }
    }
  }

  /**
   * 建立连接；已连接时直接返回。
   * @returns {chrome.runtime.Port | null} 可用端口
   */
  ensureConnected() {
    if (this.#port) return this.#port;

    this.#setStatus(HOST_STATUS.CONNECTING);
    let port;
    try {
      port = chrome.runtime.connectNative(HOST_NAME);
    } catch (error) {
      this.#setStatus(HOST_STATUS.MISSING, String(error?.message || error));
      this.#scheduleRetry();
      return null;
    }

    this.#retryIndex = 0;
    this.#port = port;

    port.onMessage.addListener((message) => {
      if (!message || typeof message !== "object") return;
      const event = message.event;
      if (!event) return;

      if (event === HOST_EVENT.PONG || event === HOST_EVENT.READY) {
        this.#setStatus(HOST_STATUS.CONNECTED);
        this.#startHeartbeat();
        this.#flushQueue();
      } else if (event === HOST_EVENT.ERROR) {
        console.warn("[host] 宿主报告错误", message.message);
      }
      this.#emit(event, message);
    });

    port.onDisconnect.addListener(() => {
      const error = chrome.runtime.lastError;
      const detail = error?.message || "";
      this.#port = null;
      this.#stopHeartbeat();
      this.#queue = [];

      if (detail) {
        this.#setStatus(HOST_STATUS.MISSING, detail);
        // 会话状态里也会带上这句描述，同样不该出现英文原文
        this.#emit(HOST_EVENT.EXIT, { reason: humanizeError(detail) });
      } else {
        this.#setStatus(HOST_STATUS.FAILED, "本地服务连接已断开");
        this.#emit(HOST_EVENT.EXIT, { reason: "断线" });
        this.#scheduleRetry();
      }
    });

    // 主动发一次心跳，确认宿主已被系统真正拉起
    this.#postNow({ cmd: HOST_CMD.PING });
    return port;
  }

  #postNow(message) {
    if (!this.#port) return false;
    try {
      this.#port.postMessage(message);
      return true;
    } catch (error) {
      console.warn("[host] 发送失败", error);
      this.#port = null;
      this.#stopHeartbeat();
      this.#setStatus(HOST_STATUS.FAILED, "消息发送失败");
      this.#scheduleRetry();
      return false;
    }
  }

  #flushQueue() {
    if (!this.#queue.length) return;
    const pending = this.#queue;
    this.#queue = [];
    for (const message of pending) this.#postNow(message);
  }

  /**
   * 发送报文；未连接时先建链并排队。
   * @param {object} message 报文
   * @returns {boolean} 是否已直接写入管道
   */
  send(message) {
    if (this.connected) return this.#postNow(message);

    if (!this.#port) this.ensureConnected();
    if (!this.#port) return false;

    if (this.#queue.length >= QUEUE_LIMIT) this.#queue.shift();
    this.#queue.push(message);
    return false;
  }

  #startHeartbeat() {
    this.#stopHeartbeat();
    this.#heartbeatTimer = setInterval(() => {
      if (!this.connected) return;
      this.#postNow({ cmd: HOST_CMD.PING });
    }, HEARTBEAT_MS);
  }

  #stopHeartbeat() {
    if (this.#heartbeatTimer) {
      clearInterval(this.#heartbeatTimer);
      this.#heartbeatTimer = null;
    }
  }

  #scheduleRetry() {
    if (this.#retryTimer) return;
    const delay = RECONNECT_BACKOFF[Math.min(this.#retryIndex, RECONNECT_BACKOFF.length - 1)];
    this.#retryIndex += 1;
    this.#retryTimer = setTimeout(() => {
      this.#retryTimer = null;
      if (!this.#port) this.ensureConnected();
    }, Math.max(delay, 200));
  }

  /**
   * 主动断开连接，宿主进程会随管道关闭退出。
   * @returns {void}
   */
  disconnect() {
    if (this.#retryTimer) {
      clearTimeout(this.#retryTimer);
      this.#retryTimer = null;
    }
    this.#stopHeartbeat();
    this.#queue = [];
    if (this.#port) {
      try {
        this.#port.disconnect();
      } catch {
        /* 端口可能已被浏览器回收 */
      }
      this.#port = null;
    }
    this.#setStatus(HOST_STATUS.IDLE);
  }

  /**
   * 探测本地宿主是否可用（连接成功后立即断开，不留驻进程）。
   * @param {number} [timeout] 超时时间（毫秒）
   * @returns {Promise<{ ok: boolean, status: string, detail: string }>}
   */
  async probe(timeout = PROBE_TIMEOUT_MS) {
    const wasConnected = this.connected;

    const settled = new Promise((resolve) => {
      const stop = this.onStatus((status, detail) => {
        if (status === HOST_STATUS.CONNECTED) {
          stop();
          resolve({ ok: true, status, detail: "" });
        } else if (status === HOST_STATUS.MISSING || status === HOST_STATUS.FAILED) {
          stop();
          resolve({ ok: false, status, detail });
        }
      });
    });

    if (!this.connected) this.ensureConnected();

    const result = await Promise.race([
      settled,
      new Promise((resolve) =>
        setTimeout(() => resolve({ ok: false, status: "timeout", detail: "本地服务未响应" }), timeout)
      ),
    ]);

    if (!wasConnected && this.connected && !result.ok) {
      // 探测超时后不要留下悬挂连接
      this.disconnect();
    }
    return result;
  }
}
