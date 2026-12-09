/**
 * 自绘组件库
 *
 * 设计原则：
 *  - 不依赖任何其他模块，也不引入第三方运行时；只消费 components.css 的类名。
 *  - 抛弃原生控件外观，但保留原生语义与键盘行为：
 *    开关、分段、下拉全部基于 button / role，无障碍树完整。
 *  - 动态文本一律走 textContent，从根上杜绝超文本注入。
 *  - 浮层（下拉菜单、弹窗、提示）全部挂到 body 下用 fixed 定位，
 *    避免被 overflow 容器或带变换的祖先裁切。
 */

/* 与 tokens.css 的 --dur-fast / --dur-base 保持一致，
   JS 侧的离场定时才能和 CSS 动画严丝合缝 */
const DUR_FAST = 120;
const DUR_BASE = 180;

const BADGE_TONES = new Set(["neutral", "accent", "success", "warning", "danger"]);
const TOAST_TONES = new Set(["info", "success", "danger"]);

let uid = 0;

/* ariaLabel / dataValue 这类驼峰键转成合法的 kebab 属性名 */
const attrName = (key) =>
  /^(aria|data)[A-Z]/.test(key) ? key.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase() : key;

const appendChildren = (node, children) => {
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    if (Array.isArray(child)) {
      appendChildren(node, child);
      continue;
    }
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
};

/* ===================== 基础 DOM 工具 ===================== */

/**
 * 创建元素。attrs 支持 className / dataset / style 对象 / on* 事件 /
 * text 以及任意 HTML 属性（ariaLabel 会归一为 aria-label）。
 * @param {string} tag 标签名
 * @param {object} [attrs] 属性
 * @param {...(Node|string|number|null|Array)} children 子节点
 * @returns {HTMLElement}
 */
export function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value === null || value === undefined || value === false) continue;
    if (key === "className") {
      node.className = value;
    } else if (key === "dataset") {
      Object.assign(node.dataset, value);
    } else if (key === "style" && typeof value === "object") {
      Object.assign(node.style, value);
    } else if (key === "text") {
      node.textContent = value;
    } else if (key.startsWith("on") && typeof value === "function") {
      node.addEventListener(key.slice(2).toLowerCase(), value);
    } else {
      node.setAttribute(attrName(key), value === true ? "" : String(value));
    }
  }
  appendChildren(node, children);
  return node;
}

/* ===================== 开关 ===================== */

/**
 * 自绘开关。button + role="switch"：Space / Enter 原生触发 click，
 * 键盘可用性不需要额外代码；状态全部写在 aria-checked 上供样式消费。
 * @param {{ checked?: boolean, onChange?: (v: boolean) => void, label?: string }} options
 * @returns {{ root: HTMLButtonElement, setChecked(v: boolean): void, setDisabled(v: boolean): void, destroy(): void }}
 */
export function createSwitch({ checked, onChange, label }) {
  let current = Boolean(checked);

  const root = el(
    "button",
    { type: "button", className: "tab-switch", role: "switch", "aria-checked": String(current) },
    el("span", { className: "tab-switch__track" }),
    el("span", { className: "tab-switch__thumb" })
  );
  if (label) root.setAttribute("aria-label", label);

  const apply = (next) => {
    current = Boolean(next);
    root.setAttribute("aria-checked", String(current));
  };

  root.addEventListener("click", () => {
    if (root.disabled) return;
    apply(!current);
    if (typeof onChange === "function") onChange(current);
  });

  return {
    root,
    setChecked(next) {
      /* 程序赋值不广播 onChange，只有用户交互才算一次变更 */
      apply(next);
    },
    setDisabled(next) {
      root.disabled = Boolean(next);
    },
    destroy() {
      root.remove();
    },
  };
}

/* ===================== 分段控件 ===================== */

/**
 * 自绘分段控件（tablist + 滑块指示器）。左右方向键循环切换。
 * @param {{ items: {value: *, label?: string, icon?: Node}[], value?: *, onChange?: (v: *) => void }} options
 * @returns {{ root: HTMLElement, setValue(v: *): void }}
 */
export function createSegmented({ items, value, onChange }) {
  const list = Array.isArray(items) ? items : [];
  const root = el("div", { className: "tab-segmented", role: "tablist" });
  const thumb = el("div", { className: "tab-segmented__thumb" });
  root.append(thumb);

  const select = (index, { focus = false } = {}) => {
    selected = index;
    apply();
    if (focus) tabs[index]?.focus();
    if (typeof onChange === "function") onChange(list[index].value);
  };

  const tabs = list.map((item, index) => {
    const tab = el("button", {
      type: "button",
      className: "tab-segmented__item",
      role: "tab",
      "aria-selected": "false",
      tabIndex: -1,
    });
    if (item.icon instanceof Node) tab.append(item.icon);
    if (item.label) tab.append(document.createTextNode(item.label));
    tab.addEventListener("click", () => select(index, { focus: true }));
    root.append(tab);
    return tab;
  });

  let selected = tabs.length ? Math.max(0, list.findIndex((item) => item.value === value)) : -1;

  const position = () => {
    const tab = tabs[selected];
    if (!tab) {
      thumb.style.width = "0px";
      return;
    }
    /* offset 系列以 .tab-segmented 为参照（它是 relative），thumb 用同一坐标系平移 */
    thumb.style.width = `${tab.offsetWidth}px`;
    thumb.style.transform = `translateX(${tab.offsetLeft}px)`;
  };

  const apply = () => {
    tabs.forEach((tab, index) => {
      const active = index === selected;
      tab.setAttribute("aria-selected", String(active));
      tab.tabIndex = active ? 0 : -1;
    });
    position();
  };

  root.addEventListener("keydown", (event) => {
    if (!tabs.length) return;
    const last = tabs.length - 1;
    let next = null;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") next = selected >= last ? 0 : selected + 1;
    else if (event.key === "ArrowLeft" || event.key === "ArrowUp") next = selected <= 0 ? last : selected - 1;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = last;
    if (next === null) return;
    event.preventDefault();
    select(next, { focus: true });
  });

  apply();
  /* 首次布局后才能读到真实尺寸；再用 ResizeObserver 跟踪容器宽度变化 */
  requestAnimationFrame(position);
  if (typeof ResizeObserver !== "undefined") {
    new ResizeObserver(position).observe(root);
  }

  return {
    root,
    setValue(next) {
      const index = list.findIndex((item) => item.value === next);
      if (index >= 0) {
        selected = index;
        apply();
      }
    },
  };
}

/* ===================== 文本框 ===================== */

/**
 * 自绘文本框：边框与焦点环由外层 wrap 绘制，input 只负责文字。
 * 回车触发 onCommit（供“回车即添加”交互），onInput 供实时校验。
 * @param {{ value?: string, label?: string, placeholder?: string, hint?: string,
 *           clearable?: boolean, onInput?: (v: string) => void, onCommit?: (v: string) => void }} options
 * @returns {{ root: HTMLElement, input: HTMLInputElement, getValue(): string, setValue(v: string): void, setError(msg: string): void, focus(): void }}
 */
export function createTextField({ value, label, placeholder, hint, clearable, onInput, onCommit }) {
  const root = el("div", { className: "tab-field" });
  const input = el("input", {
    className: "tab-input",
    type: "text",
    value: String(value ?? ""),
  });
  if (placeholder) input.placeholder = placeholder;

  const wrap = el("div", { className: "tab-input__wrap" }, input);
  const error = el("div", { className: "tab-field__error" });

  /* 用真实的 label/for 绑定，点击文字也能聚焦输入框 */
  if (label) {
    input.id = `tab-input-${++uid}`;
    root.append(el("label", { className: "tab-field__label", for: input.id }, label));
  } else if (placeholder) {
    input.setAttribute("aria-label", placeholder);
  }
  root.append(wrap, error);
  if (hint) root.append(el("div", { className: "tab-field__hint" }, hint));

  let clearButton = null;
  const syncClear = () => {
    if (clearButton) clearButton.hidden = !input.value;
  };

  if (clearable) {
    clearButton = el("button", { type: "button", className: "tab-btn tab-btn--icon", "aria-label": "清空" }, "×");
    clearButton.addEventListener("click", () => {
      input.value = "";
      syncClear();
      if (typeof onInput === "function") onInput("");
      input.focus();
    });
    wrap.append(el("div", { className: "tab-input__suffix" }, clearButton));
    syncClear();
  }

  input.addEventListener("input", () => {
    syncClear();
    if (typeof onInput === "function") onInput(input.value);
  });

  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      if (typeof onCommit === "function") onCommit(input.value);
    }
  });

  return {
    root,
    input,
    getValue() {
      return input.value;
    },
    setValue(next) {
      input.value = String(next ?? "");
      syncClear();
    },
    setError(message) {
      error.textContent = message || "";
      if (message) {
        wrap.dataset.invalid = "true";
        input.setAttribute("aria-invalid", "true");
      } else {
        delete wrap.dataset.invalid;
        input.removeAttribute("aria-invalid");
      }
    },
    focus() {
      input.focus();
    },
  };
}

/* ===================== 下拉选择 ===================== */

/* 记录当前展开的下拉，供 dismissOverlays 统一收起 */
const openSelectClosers = new Set();

/**
 * 自绘下拉：触发器 button + 浮层 listbox（fixed 定位挂在 body 下）。
 * ↑↓ 移动、Enter/Space 确认、Esc 关闭、点击外部关闭；焦点始终留在触发器上，
 * 通过 aria-activedescendant 报告高亮项。
 * @param {{ items: {value: *, label: string}[], value?: *, placeholder?: string,
 *           onChange?: (v: *) => void }} options
 * @returns {{ root: HTMLElement, setValue(v: *): void, getValue(): * }}
 */
export function createSelect({ items, value, placeholder, onChange, onOpen, onClose }) {
  const list = Array.isArray(items) ? items : [];
  let current = value;
  let isOpen = false;
  let activeIndex = -1;

  const id = `tab-select-${++uid}`;
  const trigger = el("button", {
    type: "button",
    className: "tab-select__trigger",
    "aria-haspopup": "listbox",
    "aria-expanded": "false",
    "aria-owns": `${id}-menu`,
  });
  const menu = el("div", {
    className: "tab-select__menu",
    role: "listbox",
    id: `${id}-menu`,
    hidden: true,
  });

  const options = list.map((item, index) => {
    const option = el(
      "div",
      { className: "tab-select__option", role: "option", "aria-selected": "false", id: `${id}-opt-${index}` },
      String(item.label ?? "")
    );
    option.addEventListener("click", () => commit(index));
    /* 鼠标游走即跟随高亮，与键盘游走共用一套视觉状态 */
    option.addEventListener("mouseenter", () => setActive(index));
    menu.append(option);
    return option;
  });

  const root = el("div", { className: "tab-select" }, trigger);

  const renderTrigger = () => {
    const item = list.find((entry) => entry.value === current);
    const label = item ? String(item.label ?? "") : "";
    trigger.replaceChildren(document.createTextNode(label || placeholder || ""));
    /* ::after 箭头是伪元素，replaceChildren 不会碰掉它 */
    if (label) trigger.removeAttribute("data-placeholder");
    else trigger.setAttribute("data-placeholder", "");
  };

  const renderSelection = () => {
    options.forEach((option, index) => {
      option.setAttribute("aria-selected", String(list[index].value === current));
    });
  };

  const setActive = (index) => {
    if (!options.length) return;
    activeIndex = ((index % options.length) + options.length) % options.length;
    options.forEach((option, i) => {
      if (i === activeIndex) option.setAttribute("data-active", "");
      else option.removeAttribute("data-active");
    });
    trigger.setAttribute("aria-activedescendant", options[activeIndex].id);
    options[activeIndex].scrollIntoView({ block: "nearest" });
  };

  const position = () => {
    if (!isOpen) return;
    const rect = trigger.getBoundingClientRect();
    menu.style.minWidth = `${rect.width}px`;
    const margin = 6;
    const width = menu.offsetWidth;
    const height = menu.offsetHeight;
    /* 下方优先，放不下且上方更宽裕时翻到上方 */
    let top = rect.bottom + margin;
    if (window.innerHeight - top < height && rect.top - margin > height) {
      top = rect.top - height - margin;
    }
    let left = rect.left;
    const maxLeft = window.innerWidth - width - 8;
    if (left > maxLeft) left = Math.max(8, maxLeft);
    menu.style.left = `${Math.round(left)}px`;
    menu.style.top = `${Math.round(top)}px`;
  };

  const onDocPointerDown = (event) => {
    /* 触发器自身的点击交给 click 处理开合，这里只管真正的“外部” */
    if (menu.contains(event.target) || trigger.contains(event.target)) return;
    close();
  };

  const open = () => {
    if (isOpen || !options.length) return;
    isOpen = true;
    document.body.append(menu);
    menu.hidden = false;
    position();
    const currentIdx = list.findIndex((item) => item.value === current);
    setActive(currentIdx >= 0 ? currentIdx : 0);
    trigger.setAttribute("aria-expanded", "true");
    openSelectClosers.add(close);
    document.addEventListener("pointerdown", onDocPointerDown, true);
    window.addEventListener("resize", position, true);
    window.addEventListener("scroll", position, true);
    /* 浮层已挂到 body 并定位完成，宿主可以据此判断「现在需要让出视觉层」 */
    if (typeof onOpen === "function") onOpen();
  };

  function close() {
    if (!isOpen) return;
    isOpen = false;
    menu.hidden = true;
    menu.remove();
    trigger.setAttribute("aria-expanded", "false");
    trigger.removeAttribute("aria-activedescendant");
    openSelectClosers.delete(close);
    document.removeEventListener("pointerdown", onDocPointerDown, true);
    window.removeEventListener("resize", position, true);
    window.removeEventListener("scroll", position, true);
    if (typeof onClose === "function") onClose();
  }

  function commit(index) {
    const item = list[index];
    if (!item) {
      close();
      return;
    }
    const changed = item.value !== current;
    current = item.value;
    renderTrigger();
    renderSelection();
    close();
    if (changed && typeof onChange === "function") onChange(current);
  }

  trigger.addEventListener("click", (event) => {
    /* 键盘产生的 click（detail 为 0）已由 keydown 处理，避免一次按键开合两次 */
    if (event.detail === 0) return;
    if (isOpen) close();
    else open();
  });

  trigger.addEventListener("keydown", (event) => {
    const { key } = event;
    if (!isOpen) {
      if (key === "ArrowDown" || key === "ArrowUp" || key === "Enter" || key === " ") {
        event.preventDefault();
        open();
      }
      return;
    }
    if (key === "Escape") {
      event.preventDefault();
      close();
    } else if (key === "ArrowDown") {
      event.preventDefault();
      setActive(activeIndex + 1);
    } else if (key === "ArrowUp") {
      event.preventDefault();
      setActive(activeIndex - 1);
    } else if (key === "Home") {
      event.preventDefault();
      setActive(0);
    } else if (key === "End") {
      event.preventDefault();
      setActive(options.length - 1);
    } else if (key === "Enter" || key === " ") {
      event.preventDefault();
      commit(activeIndex >= 0 ? activeIndex : 0);
    } else if (key === "Tab") {
      close();
    }
  });

  renderTrigger();
  renderSelection();

  return {
    root,
    setValue(next) {
      if (!list.some((item) => item.value === next)) return;
      current = next;
      renderTrigger();
      renderSelection();
    },
    getValue() {
      return current;
    },
  };
}

/* ===================== 徽标 / 空状态 / 表单行 ===================== */

/**
 * 胶囊徽标。
 * @param {{ text?: string, tone?: "neutral"|"accent"|"success"|"warning"|"danger" }} options
 * @returns {HTMLElement}
 */
export function createBadge({ text, tone }) {
  const safeTone = BADGE_TONES.has(tone) ? tone : "neutral";
  return el("span", { className: `tab-badge tab-badge--${safeTone}` }, text ?? "");
}

/**
 * 空状态。icon 必须是已生成的图标节点（本模块不依赖图标模块）。
 * @param {{ icon?: Node, text?: string, hint?: string }} options
 * @returns {HTMLElement}
 */
export function createEmptyState({ icon, text, hint }) {
  const root = el("div", { className: "tab-empty" });
  if (icon instanceof Node) {
    root.append(el("div", { className: "tab-empty__icon" }, icon));
  } else if (icon) {
    console.warn("[components] createEmptyState 的 icon 需要是图标节点");
  }
  root.append(el("div", { className: "tab-empty__text" }, text ?? ""));
  if (hint) root.append(el("div", { className: "tab-empty__hint" }, hint));
  return root;
}

/**
 * 把任意控件包装为带标签的表单行。
 *
 * `inline` 用于开关这类没有固有宽度的控件：标签与控件左右对齐占一行。
 * 默认的纵向堆叠适合下拉框与文本框，但会让开关悬在标签左下方、失去对齐基准。
 *
 * @param {{ label?: string, hint?: string, control?: Node, inline?: boolean }} options
 * @returns {HTMLElement}
 */
export function createField({ label, hint, control, inline = false }) {
  const root = el("div", { className: inline ? "tab-field tab-field--inline" : "tab-field" });
  if (label) root.append(el("div", { className: "tab-field__label" }, label));
  if (control instanceof Node) root.append(control);
  if (hint) root.append(el("div", { className: "tab-field__hint" }, hint));
  return root;
}

/* ===================== Toast ===================== */

let toastStack = null;

/**
 * 轻量提示：单例堆叠容器，自动消失，容器带 aria-live="polite"。
 * @param {{ tone?: "info"|"success"|"danger", text?: string, duration?: number }} options
 * @returns {void}
 */
export function toast(options) {
  const { tone = "info", text, duration = 2400 } = options || {};
  if (!text) {
    console.warn("[components] toast 缺少文案");
    return;
  }
  if (!toastStack || !toastStack.isConnected) {
    toastStack = el("div", { className: "tab-toast-stack", "aria-live": "polite" });
    document.body.append(toastStack);
  }
  /* 连续触发时只保留最近几条，避免堆成一面墙 */
  while (toastStack.children.length >= 4) toastStack.firstElementChild.remove();

  const safeTone = TOAST_TONES.has(tone) ? tone : "info";
  const node = el("div", { className: `tab-toast tab-toast--${safeTone}` }, String(text));
  toastStack.append(node);

  const timer = setTimeout(dismiss, Math.max(duration, 1200));
  function dismiss() {
    clearTimeout(timer);
    if (!node.isConnected) return;
    node.dataset.leaving = "";
    setTimeout(() => node.remove(), DUR_FAST);
  }
}

/* ===================== 确认弹窗 ===================== */

/* 记录未关闭的弹窗，供 dismissOverlays 以“取消”语义收场 */
const activeDialogClosers = new Set();

/**
 * 自绘确认弹窗：遮罩 + 面板，焦点陷阱 + Esc 取消，返回 Promise。
 * 严禁 window.confirm。
 * @param {{ title?: string, description?: string, confirmText?: string,
 *           cancelText?: string, tone?: "danger" }} options
 * @returns {Promise<boolean>} 确认为 true，取消/关闭为 false
 */
export function showDialog(options) {
  const { title, description, confirmText = "确定", cancelText = "取消", tone } = options || {};
  return new Promise((resolve) => {
    let settled = false;

    const confirmButton = el(
      "button",
      {
        type: "button",
        className: `tab-btn ${tone === "danger" ? "tab-btn--danger" : "tab-btn--primary"}`,
      },
      confirmText
    );
    const cancelButton = el("button", { type: "button", className: "tab-btn tab-btn--ghost" }, cancelText);
    const focusables = [cancelButton, confirmButton];

    const panel = el(
      "div",
      { className: "tab-dialog", role: "dialog", "aria-modal": "true", "aria-label": title || "确认" },
      title ? el("div", { className: "tab-dialog__title" }, title) : null,
      description ? el("div", { className: "tab-dialog__desc" }, description) : null,
      el("div", { className: "tab-dialog__actions" }, cancelButton, confirmButton)
    );

    const backdrop = el("div", { className: "tab-dialog-backdrop" }, panel);

    const finish = (result) => {
      if (settled) return;
      settled = true;
      activeDialogClosers.delete(finish);
      document.removeEventListener("keydown", onKeydown, true);
      backdrop.dataset.leaving = "";
      setTimeout(() => backdrop.remove(), DUR_FAST);
      resolve(result);
    };

    const onKeydown = (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        finish(false);
        return;
      }
      if (event.key !== "Tab") return;
      /* 焦点陷阱：Tab 在操作按钮之间循环，不漏到弹窗之外 */
      const index = focusables.indexOf(document.activeElement);
      event.preventDefault();
      const next = event.shiftKey
        ? index <= 0
          ? focusables.length - 1
          : index - 1
        : index === focusables.length - 1
          ? 0
          : index + 1;
      focusables[next].focus();
    };

    confirmButton.addEventListener("click", () => finish(true));
    cancelButton.addEventListener("click", () => finish(false));
    /* 点遮罩视同取消；面板内部点击不冒泡到这里 */
    backdrop.addEventListener("pointerdown", (event) => {
      if (event.target === backdrop) finish(false);
    });

    document.addEventListener("keydown", onKeydown, true);
    activeDialogClosers.add(finish);
    document.body.append(backdrop);
    /* 默认聚焦主操作，Enter 直接确认 */
    confirmButton.focus();
  });
}

/* ===================== 主题 ===================== */

/**
 * 应用主题：手动覆盖优先于系统偏好。
 * @param {"system"|"light"|"dark"} theme 主题
 * @returns {void}
 */
export function applyTheme(theme) {
  const root = document.documentElement;
  if (theme === "light" || theme === "dark") {
    root.dataset.theme = theme;
  } else {
    delete root.dataset.theme;
  }
  /* 同步 UA 侧的配色感知，保证滚动条等原生部件跟随 */
  root.style.colorScheme = theme === "light" || theme === "dark" ? theme : "light dark";
}

/* ===================== 提示气泡 ===================== */

let tooltipEl = null;

const hideTooltip = () => {
  if (tooltipEl) tooltipEl.hidden = true;
};

const showTooltip = (target, text) => {
  if (!tooltipEl || !tooltipEl.isConnected) {
    tooltipEl = el("div", { className: "tab-tooltip", role: "tooltip", hidden: true });
    document.body.append(tooltipEl);
  }
  tooltipEl.textContent = text;
  tooltipEl.hidden = false;

  /* 先显示拿到真实尺寸，再在同一帧内落位，不会闪现在旧位置 */
  const rect = target.getBoundingClientRect();
  const tipRect = tooltipEl.getBoundingClientRect();
  const margin = 6;
  let top = rect.bottom + margin;
  /* 下方放不下且上方更宽裕时翻到上方，自动避开视口边缘 */
  if (window.innerHeight - top < tipRect.height && rect.top - margin > tipRect.height) {
    top = rect.top - tipRect.height - margin;
  }
  let left = rect.left + rect.width / 2 - tipRect.width / 2;
  left = Math.max(8, Math.min(left, window.innerWidth - tipRect.width - 8));
  tooltipEl.style.left = `${Math.round(left)}px`;
  tooltipEl.style.top = `${Math.round(top)}px`;
};

/* 滚动会让气泡错位，任何滚动直接隐藏，比追着定位更安静 */
window.addEventListener("scroll", hideTooltip, true);

/**
 * 为元素挂自绘提示气泡，悬停与聚焦都会显示。
 * @param {Element} element 目标元素
 * @param {string} text 提示文案
 * @returns {void}
 */
export function attachTooltip(element, text) {
  if (!(element instanceof Element)) return;
  const message = String(text ?? "");
  const show = () => {
    if (element.isConnected && message) showTooltip(element, message);
  };
  /* focusin/focusout 会冒泡，元素内部获得焦点同样能触发 */
  element.addEventListener("mouseenter", show);
  element.addEventListener("mouseleave", hideTooltip);
  element.addEventListener("focusin", show);
  element.addEventListener("focusout", hideTooltip);
}

/* ===================== 浮层收场 ===================== */

/**
 * 关闭所有浮层：下拉菜单、提示气泡，以及尚在展示的确认弹窗（按取消处理）。
 * @returns {void}
 */
export function dismissOverlays() {
  hideTooltip();
  for (const close of [...openSelectClosers]) close();
  for (const finish of [...activeDialogClosers]) finish(false);
}
