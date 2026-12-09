/**
 * 通用分区
 *
 * 全部为即改即存的偏好项：改动立刻落盘（不设保存按钮），
 * 界面刷新统一走入口处的 onSettingsChange，本模块只在配置被
 * 其他页面改动时纠正控件显示，避免与存储脱节。
 *
 * 主题不在这里：它被收进页头右上角的图标按钮，点一下循环三档，
 * 比一行「主题 + 下拉」更省视觉重量。
 */
import { createField, createSelect, createSwitch, el } from "../../../ui/components.js";

const ENGINE_MODE_ITEMS = [
  { value: "ie11", label: "IE11 标准" },
  { value: "ie8", label: "IE8 兼容" },
  { value: "ie7", label: "IE7 兼容" },
];

export function buildGeneralSection(section, ctx) {
  const settings = ctx.getSettings();

  const openInNewTab = createSwitch({
    checked: settings.behavior.openInNewTab,
    label: "新标签页中打开",
    onChange: (checked) => ctx.persist({ behavior: { openInNewTab: checked } }),
  });

  const engineMode = createSelect({
    items: ENGINE_MODE_ITEMS,
    value: settings.behavior.engineMode,
    onChange: (value) => ctx.persist({ behavior: { engineMode: value } }),
  });

  section.append(
    el(
      "section",
      { className: "tab-card" },
      el(
        "div",
        { className: "tab-card__body op-stack" },
        createField({ label: "新标签页中打开", control: openInNewTab.root, inline: true }),
        el("div", { className: "tab-divider" }),
        createField({ label: "文档模式", control: engineMode.root }),
      ),
    ),
  );

  return {
    /** 外部改动配置时同步控件显示，避免界面与存储不一致 */
    sync(next) {
      openInNewTab.setChecked(next.behavior.openInNewTab);
      engineMode.setValue(next.behavior.engineMode);
    },
  };
}
