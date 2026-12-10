/**
 * 自动规则分区
 *
 * 约定：
 * - 列表渲染只用 el()/createElement + 文本节点，规则内容绝不拼进 innerHTML。
 * - 删除规则、清空列表、清除跳过记录一律先经 showDialog 二次确认。
 * - 排除规则优先级高于包含规则（契约 §4.3），界面上必须说明该业务规则。
 */
import { createRuleId } from "../../../shared/storage.js";
import { PRESET_RULES, previewPattern, validatePattern } from "../../../shared/matcher.js";
import {
  createBadge,
  createEmptyState,
  createField,
  createSwitch,
  createTextField,
  el,
  showDialog,
} from "../../../ui/components.js";
import { icon } from "../../../ui/icons.js";

/** 规则来源的用户可见名称（storage 里 origin: user / preset / site） */
const ORIGIN_LABELS = { user: "自定义", preset: "预置", site: "站点" };

/** 危险操作确认弹窗的统一封装：默认取消在先、确认使用危险色 */
const confirmAction = (options) => showDialog({ cancelText: "取消", tone: "danger", ...options });

/** 仅图标的删除按钮，删除对象由 aria-label 说明 */
const createDeleteButton = (label, onClick) => {
  const button = el("button", { className: "tab-btn tab-btn--icon tab-btn--danger", onClick });
  button.type = "button";
  button.setAttribute("aria-label", label);
  button.append(icon("trash-2", { size: 15 }));
  return button;
};

export function buildRulesSection(section, ctx) {
  const settings = ctx.getSettings();

  const getAuto = () => ctx.getSettings().auto;

  const persistAuto = (partial) => ctx.persist({ auto: partial });

  // —— 启用自动切换（总开关） ——
  const autoSwitch = createSwitch({
    checked: settings.auto.enabled,
    label: "启用自动切换",
    onChange: (checked) => persistAuto({ enabled: checked }),
  });

  // —— 包含 / 排除规则列表渲染 ——
  const renderRuleList = (listEl, kind, clearBtn) => {
    const rules = getAuto()[kind];
    // 空列表时清空按钮无意义，直接隐藏
    clearBtn.hidden = rules.length === 0;
    listEl.replaceChildren();
    if (!rules.length) {
      listEl.append(
        createEmptyState({
          icon: icon("filter", { size: 20 }),
          text: "暂无规则",
          hint: "在上方输入地址或表达式添加",
        }),
      );
      return;
    }
    for (const rule of rules) {
      const toggle = createSwitch({
        checked: rule.enabled,
        label: "启用规则",
        onChange: (checked) =>
          // 停用是可逆操作，直接落盘；不可逆的删除才需要确认
          persistAuto({
            [kind]: getAuto()[kind].map((item) =>
              item.id === rule.id ? { ...item, enabled: checked } : item,
            ),
          }),
      });

      const del = createDeleteButton("删除规则", () => removeRule(kind, rule));

      // 表达式截断展示，完整内容靠 title 悬浮可见
      const title = el("div", { className: "tab-list__title tab-mono tab-truncate" }, rule.pattern);
      title.title = rule.pattern;

      listEl.append(
        el(
          "li",
          { className: "tab-list__row" },
          el(
            "div",
            { className: "tab-list__main" },
            title,
            el(
              "div",
              { className: "tab-list__meta" },
              createBadge({
                text: ORIGIN_LABELS[rule.origin] ?? ORIGIN_LABELS.user,
                tone: "neutral",
              }),
            ),
          ),
          el("div", { className: "tab-list__actions" }, toggle.root, del),
        ),
      );
    }
  };

  const addRule = async (kind, rule) => {
    const rules = getAuto()[kind];
    // 同一表达式去重：重复添加会造成列表膨胀且无行为差异
    if (rules.some((item) => item.pattern === rule.pattern)) return false;
    await persistAuto({ [kind]: [...rules, rule] });
    return true;
  };

  const removeRule = async (kind, rule) => {
    const ok = await confirmAction({
      title: "删除规则",
      description: `删除后「${rule.pattern}」不再生效。`,
      confirmText: "删除",
    });
    if (!ok) return;
    await persistAuto({ [kind]: getAuto()[kind].filter((item) => item.id !== rule.id) });
  };

  const clearRules = async (kind) => {
    const count = getAuto()[kind].length;
    if (!count) return;
    const ok = await confirmAction({
      title: kind === "rules" ? "清空包含规则" : "清空排除规则",
      description: `将删除 ${count} 条规则，删除后不可恢复。`,
      confirmText: "清空",
    });
    if (!ok) return;
    await persistAuto({ [kind]: [] });
  };

  // —— 添加规则：实时校验 + 命中预览，回车提交 ——
  const createRuleComposer = ({ ariaLabel, placeholder, kind, exists }) => {
    const preview = el("div", { className: "op-preview" });
    preview.hidden = true;

    const renderPreview = (value) => {
      field.setError("");
      preview.replaceChildren();
      const input = String(value ?? "").trim();
      if (!input) {
        preview.hidden = true;
        return;
      }
      // 实时校验：非法输入就地展示原因，不打断输入、不弹窗
      const verdict = validatePattern(input);
      preview.hidden = false;
      if (!verdict.ok) {
        preview.append(el("div", { className: "op-preview__error" }, verdict.message));
        return;
      }
      preview.append(el("div", { className: "op-preview__pattern tab-mono" }, verdict.pattern));
      for (const sample of previewPattern(input).samples) {
        preview.append(
          el(
            "div",
            { className: "op-preview__line" },
            el(
              "span",
              { className: sample.hit ? "op-preview__hit" : "op-preview__miss" },
              icon(sample.hit ? "check" : "x", { size: 14 }),
            ),
            el("span", { className: "op-preview__url tab-mono tab-truncate" }, sample.url),
            el("span", { className: "tab-muted" }, sample.hit ? "命中" : "未命中"),
          ),
        );
      }
    };

    const field = createTextField({
      placeholder,
      clearable: true,
      onInput: renderPreview,
      // 回车提交；同时保留显式的「添加」按钮，避免只能靠回车才能添加
      onCommit: (value) => submit(value),
    });

    /**
     * 提交一条规则：先校验，再判重，最后落库。
     * @param {string} value 输入框当前内容
     */
    async function submit(value) {
      const input = String(value ?? "").trim();
      const verdict = validatePattern(input);
      if (!verdict.ok) {
        field.setError(verdict.message || "表达式无效");
        return;
      }
      if (exists(verdict.pattern)) {
        field.setError("规则已存在");
        return;
      }
      const ok = await addRule(kind, {
        id: createRuleId(),
        pattern: verdict.pattern,
        mode: verdict.mode,
        enabled: true,
        origin: "user",
      });
      if (ok) {
        // 提交成功后清空输入并撤下预览，保持输入区干净
        field.setValue("");
        renderPreview("");
      }
    }

    const addButton = el(
      "button",
      {
        type: "button",
        className: "tab-btn tab-btn--primary tab-btn--sm",
        onClick: () => submit(field.getValue()),
      },
      "添加",
    );
    addButton.setAttribute("aria-label", ariaLabel);

    field.input.setAttribute("aria-label", ariaLabel);

    return {
      root: el(
        "div",
        { className: "op-composer" },
        el("div", { className: "op-composer__row" }, field.root, addButton),
        preview,
      ),
    };
  };

  const hasPattern = (kind, pattern) => getAuto()[kind].some((item) => item.pattern === pattern);

  const includeComposer = createRuleComposer({
    ariaLabel: "添加包含规则",
    placeholder: "example.com 或 *://*.gov.cn/*",
    kind: "rules",
    exists: (pattern) => hasPattern("rules", pattern),
  });

  const excludeComposer = createRuleComposer({
    ariaLabel: "添加排除规则",
    placeholder: "example.com 或 *://*.example.com/login/*",
    kind: "excludes",
    exists: (pattern) => hasPattern("excludes", pattern),
  });

  const includeList = el("ul", { className: "tab-list op-rule-list" });
  const excludeList = el("ul", { className: "tab-list op-rule-list" });
  const bypassList = el("ul", { className: "tab-list" });

  const createClearButton = (label, onClick) => {
    const button = el("button", { className: "tab-btn tab-btn--ghost tab-btn--sm", onClick }, label);
    button.type = "button";
    return button;
  };

  const includeClear = createClearButton("清空", () => clearRules("rules"));
  const excludeClear = createClearButton("清空", () => clearRules("excludes"));

  // —— 预置规则胶囊：已添加的不可重复添加 ——
  const presetWrap = el("div", { className: "op-pills" });

  const renderPresets = () => {
    presetWrap.replaceChildren();
    const rules = getAuto().rules;
    for (const preset of PRESET_RULES) {
      const added = rules.some((item) => item.pattern === preset.pattern);
      const pill = el(
        "button",
        {
          className: `op-pill${added ? " op-pill--added" : ""}`,
          onClick: () =>
            addRule("rules", {
              id: createRuleId(),
              pattern: preset.pattern,
              mode: "glob",
              enabled: true,
              origin: "preset",
            }),
        },
        el("span", { className: "op-pill__label" }, preset.label),
        el("span", { className: "op-pill__pattern tab-mono tab-truncate" }, preset.pattern),
        added
          ? icon("check", { size: 14, className: "op-pill__added-icon" })
          : icon("plus", { size: 14 }),
      );
      pill.type = "button";
      // 已存在的预置置为不可添加
      pill.disabled = added;
      pill.setAttribute("aria-label", `${preset.label}${added ? "（已添加）" : ""}`);
      presetWrap.append(pill);
    }
  };

  // —— 手动跳过记录：逐条 / 全部清除都要先确认 ——
  const renderBypass = () => {
    const bypass = getAuto().bypass;
    bypassClearAll.hidden = bypass.length === 0;
    bypassList.replaceChildren();
    if (!bypass.length) {
      bypassList.append(createEmptyState({ icon: icon("clock", { size: 20 }), text: "暂无跳过记录" }));
      return;
    }
    for (const host of bypass) {
      const del = el("button", { className: "tab-btn tab-btn--icon tab-btn--danger", onClick: () => removeBypass(host) });
      del.type = "button";
      del.setAttribute("aria-label", "清除跳过记录");
      del.append(icon("x", { size: 15 }));

      bypassList.append(
        el(
          "li",
          { className: "tab-list__row" },
          el(
            "div",
            { className: "tab-list__main" },
            el("div", { className: "tab-list__title tab-mono tab-truncate" }, host),
          ),
          el("div", { className: "tab-list__actions" }, del),
        ),
      );
    }
  };

  const removeBypass = async (host) => {
    const ok = await confirmAction({
      title: "清除跳过记录",
      description: `清除「${host}」后，该站点恢复按规则自动进入 IE 模式。`,
      confirmText: "清除",
    });
    if (!ok) return;
    await persistAuto({ bypass: getAuto().bypass.filter((item) => item !== host) });
  };

  const clearBypass = async () => {
    const count = getAuto().bypass.length;
    if (!count) return;
    const ok = await confirmAction({
      title: "清除全部跳过记录",
      description: `将清除 ${count} 条记录，这些站点恢复按规则自动进入 IE 模式。`,
      confirmText: "全部清除",
    });
    if (!ok) return;
    await persistAuto({ bypass: [] });
  };

  const bypassClearAll = createClearButton("全部清除", clearBypass);

  // —— 组装分区结构 ——
  section.append(
    el(
      "section",
      { className: "tab-card" },
      el(
        "div",
        { className: "tab-card__body" },
        createField({ label: "启用自动切换", control: autoSwitch.root, inline: true }),
      ),
    ),
    el(
      "section",
      { className: "tab-card" },
      el(
        "header",
        { className: "tab-card__head" },
        el("h2", { className: "tab-card__title" }, "包含规则"),
        el("div", { className: "tab-card__extra" }, includeClear),
      ),
      el("div", { className: "tab-card__body" }, includeComposer.root, includeList),
    ),
    el(
      "section",
      { className: "tab-card" },
      el(
        "header",
        { className: "tab-card__head" },
        el("h2", { className: "tab-card__title" }, "排除规则"),
        el("div", { className: "tab-card__extra" }, excludeClear),
      ),
      el(
        "div",
        { className: "tab-card__body" },
        // 排除优先于包含：这是规则引擎的实际优先级，必须如实说明
        el("p", { className: "op-card-note tab-muted" }, "排除规则优先于包含规则。"),
        excludeComposer.root,
        excludeList,
      ),
    ),
    el(
      "section",
      { className: "tab-card" },
      el("header", { className: "tab-card__head" }, el("h2", { className: "tab-card__title" }, "预置规则")),
      el("div", { className: "tab-card__body" }, presetWrap),
    ),
    el(
      "section",
      { className: "tab-card" },
      el(
        "header",
        { className: "tab-card__head" },
        el("h2", { className: "tab-card__title" }, "手动跳过"),
        el("div", { className: "tab-card__extra" }, bypassClearAll),
      ),
      el("div", { className: "tab-card__body" }, bypassList),
    ),
  );

  renderRuleList(includeList, "rules", includeClear);
  renderRuleList(excludeList, "excludes", excludeClear);
  renderPresets();
  renderBypass();

  return {
    /** 配置变化（本页或其他页面写入）时重绘列表与胶囊 */
    sync() {
      autoSwitch.setChecked(getAuto().enabled);
      renderRuleList(includeList, "rules", includeClear);
      renderRuleList(excludeList, "excludes", excludeClear);
      renderPresets();
      renderBypass();
    },
  };
}
