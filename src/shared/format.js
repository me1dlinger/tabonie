/**
 * 展示层格式化
 *
 * 只负责把原始数据变成适合单行展示的短文本，不做任何业务判断。
 */

/**
 * 压缩地址长度，保留协议、域名和尾部路径。
 * @param {string} url 原始地址
 * @param {number} [max] 最大字符数
 * @returns {string}
 */
export function shortenUrl(url, max = 64) {
  const raw = String(url || "");
  if (raw.length <= max) return raw;

  try {
    const parsed = new URL(raw);
    const tail = `${parsed.pathname}${parsed.search}${parsed.hash}`;
    const head = `${parsed.protocol}//${parsed.host}`;
    const room = Math.max(4, max - head.length - 1);
    if (tail.length <= room) return head + tail;
    return `${head}${tail.slice(0, Math.max(1, room - 1))}…`;
  } catch {
    return `${raw.slice(0, Math.max(1, max - 1))}…`;
  }
}

/**
 * 相对时间描述。
 * @param {number} timestamp 时间戳（毫秒）
 * @returns {string}
 */
export function formatRelativeTime(timestamp) {
  const at = Number(timestamp) || 0;
  if (!at) return "";

  const delta = Date.now() - at;
  if (delta < 60_000) return "刚刚";
  if (delta < 3_600_000) return `${Math.floor(delta / 60_000)} 分钟前`;
  if (delta < 86_400_000) return `${Math.floor(delta / 3_600_000)} 小时前`;

  const days = Math.floor(delta / 86_400_000);
  if (days < 30) return `${days} 天前`;
  return new Date(at).toLocaleDateString("zh-CN");
}

/**
 * 地址缺标题时的兜底展示。
 * @param {string} url 地址
 * @returns {string}
 */
export function titleFromUrl(url) {
  try {
    const parsed = new URL(url);
    const path = parsed.pathname.replace(/\/+$/, "");
    return path ? `${parsed.host}${path}` : parsed.host;
  } catch {
    return String(url || "");
  }
}

/**
 * 读取页面标题，返回可展示文本。
 * @param {{ title?: string, url?: string }} tab 标签页信息
 * @returns {string}
 */
export function pageLabel(tab) {
  const title = String(tab?.title || "").trim();
  if (title) return title;
  return titleFromUrl(tab?.url || "");
}
