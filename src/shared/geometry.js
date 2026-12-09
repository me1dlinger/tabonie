/**
 * 覆盖层几何换算
 *
 * Chrome 扩展 API 提供的窗口坐标是 DIP（设备无关像素），浏览器自身的标题栏、
 * 标签栏与边框厚度只能通过「窗口外框尺寸」与「标签页视口尺寸」的差值反推。
 * 这里把这段反推集中到一处，宿主侧只接收最终结果。
 */

/**
 * @typedef {object} Bounds 覆盖层矩形（DIP）
 * @property {number} x 屏幕横坐标
 * @property {number} y 屏幕纵坐标
 * @property {number} width 宽度
 * @property {number} height 高度
 *
 * @typedef {object} ChromeWindowRect 浏览器窗口外框
 * @property {number} left 窗口左边
 * @property {number} top 窗口上边
 * @property {number} width 窗口宽度
 * @property {number} height 窗口高度
 *
 * @typedef {object} Viewport 标签页视口
 * @property {number} width 视口宽度
 * @property {number} height 视口高度
 *
 * @typedef {object} ContentRect 内容区在视口中的位置
 * @property {number} left 左边距
 * @property {number} top 上边距
 * @property {number} width 宽度
 * @property {number} height 高度
 */

const asNumber = (value, fallback = 0) =>
  Number.isFinite(value) ? Number(value) : fallback;

/**
 * 推算浏览器界面占用的上下左右边缘厚度。
 * @param {Viewport} viewport 标签页视口尺寸
 * @param {ChromeWindowRect} win 窗口外框
 * @returns {{ borderX: number, chromeTop: number }}
 */
export function measureChromeEdges(viewport, win) {
  const viewportWidth = Math.max(1, asNumber(viewport?.width, 0));
  const viewportHeight = Math.max(1, asNumber(viewport?.height, 0));
  const windowWidth = Math.max(0, asNumber(win?.width, viewportWidth));
  const windowHeight = Math.max(0, asNumber(win?.height, viewportHeight));

  const borderX = Math.max(0, Math.round((windowWidth - viewportWidth) / 2));
  const chromeTop = Math.max(0, Math.round(windowHeight - viewportHeight - borderX));

  return { borderX, chromeTop };
}

/**
 * 把舞台页里内容区的视口矩形换算成屏幕坐标。
 *
 * @param {object} input 换算输入
 * @param {ChromeWindowRect} input.win 浏览器窗口外框
 * @param {Viewport} input.viewport 标签页视口尺寸
 * @param {ContentRect} input.content 内容区在视口中的矩形
 * @param {number} [input.scale] 设备像素比，用于宿主换算物理像素
 * @returns {{ x: number, y: number, width: number, height: number, scale: number }}
 */
export function resolveScreenBounds({ win, viewport, content, scale }) {
  const { borderX, chromeTop } = measureChromeEdges(viewport, win);

  const x = Math.round(asNumber(win?.left, 0) + borderX + asNumber(content?.left, 0));
  const y = Math.round(asNumber(win?.top, 0) + chromeTop + asNumber(content?.top, 0));
  const width = Math.max(0, Math.round(asNumber(content?.width, 0)));
  const height = Math.max(0, Math.round(asNumber(content?.height, 0)));

  return { x, y, width, height, scale: Math.round(asNumber(scale, 1) * 1000) / 1000 };
}

/**
 * 判断两个矩形是否已经足够接近，用于抑制无意义的坐标下发。
 * @param {{ x: number, y: number, width: number, height: number } | null} a 矩形 A
 * @param {{ x: number, y: number, width: number, height: number } | null} b 矩形 B
 * @param {number} [tolerance] 容差（像素）
 * @returns {boolean}
 */
export function boundsEqual(a, b, tolerance = 0) {
  if (!a || !b) return false;
  return (
    Math.abs(a.x - b.x) <= tolerance &&
    Math.abs(a.y - b.y) <= tolerance &&
    Math.abs(a.width - b.width) <= tolerance &&
    Math.abs(a.height - b.height) <= tolerance
  );
}

/**
 * 判断矩形是否具备可显示的面积，过小说明浏览器处于最小化或界面尚未布局完成。
 * @param {{ width: number, height: number } | null} bounds 矩形
 * @returns {boolean}
 */
export const isUsableBounds = (bounds) =>
  Boolean(bounds) && bounds.width > 16 && bounds.height > 16;
