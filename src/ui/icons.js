/**
 * 统一图标入口
 *
 * 图标几何全部来自 Lucide 图标包，本项目不允许手写 SVG。
 * 页面中一律通过 icon() / iconMarkup() 产出图标，保证线宽、尺寸、端点风格一致。
 */
import { GEOMETRY } from "./icon-data.js";

/** 可用图标名列表 */
export const ICON_NAMES = Object.freeze(Object.keys(GEOMETRY));

const escapeAttr = (value) =>
  String(value).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

/**
 * @typedef {object} IconOptions
 * @property {number} [size] 画布尺寸（像素），默认 16
 * @property {number} [strokeWidth] 线宽，默认 1.75
 * @property {string} [className] 追加到根节点的类名
 * @property {string} [label] 无障碍名称；省略时图标按装饰性处理
 */

/**
 * 生成图标标记字符串。
 * @param {string} name 图标名
 * @param {IconOptions} [options] 图标选项
 * @returns {string} SVG 标记
 */
export function iconMarkup(name, options = {}) {
  const body = GEOMETRY[name];
  if (!body) {
    console.warn(`[icons] 未收录的图标：${name}`);
    return "";
  }

  const size = options.size ?? 16;
  const className = ["tab-icon", options.className].filter(Boolean).join(" ");
  const a11y = options.label
    ? ` role="img" aria-label="${escapeAttr(options.label)}"`
    : ' aria-hidden="true" focusable="false"';

  return (
    `<svg class="${escapeAttr(className)}" viewBox="0 0 24 24" width="${size}" height="${size}"` +
    ` fill="none" stroke="currentColor" stroke-width="${options.strokeWidth ?? 1.75}"` +
    ` stroke-linecap="round" stroke-linejoin="round"${a11y}>${body}</svg>`
  );
}

/**
 * 生成图标节点。
 * @param {string} name 图标名
 * @param {IconOptions} [options] 图标选项
 * @returns {SVGElement | null} 图标节点
 */
export function icon(name, options = {}) {
  const markup = iconMarkup(name, options);
  if (!markup) return null;

  const template = document.createElement("template");
  template.innerHTML = markup;
  return template.content.firstElementChild;
}

/**
 * 用图标替换宿主元素的全部内容。
 * @param {Element | null | undefined} host 宿主元素
 * @param {string} name 图标名
 * @param {IconOptions} [options] 图标选项
 * @returns {void}
 */
export function setIcon(host, name, options = {}) {
  if (!host) return;
  const node = icon(name, options);
  host.replaceChildren(...(node ? [node] : []));
}
