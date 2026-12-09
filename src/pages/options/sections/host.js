/**
 * 本地服务分区
 *
 * 宿主连接由后台独占持有（契约 §4.5），本页只通过 OPTIONS_PROBE_HOST
 * 消息取检测结果，绝不自行连管道，也绝不在未检测前呈现任何连接状态。
 * 未连接时给出明确下一步（按步骤安装后重新检测），不虚构状态。
 */
import { el, toast } from "../../../ui/components.js";
import { icon, setIcon } from "../../../ui/icons.js";

const STATUS_ICONS = {
  probing: "loader-circle",
  connected: "circle-check",
  disconnected: "circle-x",
};

/**
 * 分步安装说明。
 * 命令对应 native/ 目录契约规定的脚本（§5.5：build.ps1 / install.ps1）。
 */
const INSTALL_STEPS = [
  {
    title: "编译本地程序",
    command: "powershell -ExecutionPolicy Bypass -File native\\build.ps1",
    note: "命令在项目根目录执行。",
  },
  {
    title: "安装并注册",
    command:
      "powershell -ExecutionPolicy Bypass -File native\\install.ps1 -ExtensionId <扩展ID>",
    note: "扩展 ID 在 chrome://extensions 开启开发者模式后可见，把 <扩展ID> 换成它。",
  },
  {
    title: "重启浏览器",
    note: "完全退出浏览器后重新打开。",
  },
];

/** 复制命令；剪贴板 API 不可用时退回隐藏文本域方案，避免按钮静默失效 */
const copyText = async (text) => {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const helper = document.createElement("textarea");
    helper.value = text;
    helper.readOnly = true;
    helper.className = "tab-visually-hidden";
    document.body.append(helper);
    helper.select();
    const ok = document.execCommand("copy");
    helper.remove();
    return ok;
  }
};

export function buildHostSection(section, ctx) {
  const statusIcon = el("span", { className: "op-status__icon" });
  const statusText = el("div", { className: "op-status__text" }, "正在检测");
  const statusDetail = el("div", { className: "op-status__detail tab-muted" });
  const nextStep = el("div", { className: "op-status__next" }, "按下方步骤完成安装，然后重新检测。");
  nextStep.hidden = true;

  const probeBtn = el(
    "button",
    { className: "tab-btn", onClick: () => ctx.probeHost() },
    icon("refresh-cw", { size: 14 }),
    "重新检测",
  );
  probeBtn.type = "button";

  const renderStatus = (host) => {
    statusIcon.className = `op-status__icon op-status__icon--${host.phase}`;
    setIcon(statusIcon, STATUS_ICONS[host.phase]);
    statusIcon.classList.toggle("op-spin", host.phase === "probing");
    statusText.textContent =
      host.phase === "connected" ? "已连接" : host.phase === "probing" ? "正在检测" : "未连接";
    statusDetail.textContent = host.detail || "";
    // 未连接时给出明确下一步；其余状态不显示引导，避免堆叠提示
    nextStep.hidden = host.phase !== "disconnected";
  };

  // 安装步骤：每步一条可复制的命令（复制失败如实提示，不假装成功）
  const steps = el("ol", { className: "op-steps" });
  INSTALL_STEPS.forEach((step, index) => {
    const body = el(
      "div",
      { className: "op-step__body" },
      el("div", { className: "op-step__title" }, step.title),
    );
    if (step.command) {
      const cmdText = el(
        "code",
        { className: "op-step__command-text tab-mono tab-truncate" },
        step.command,
      );
      cmdText.title = step.command;
      const copyBtn = el("button", { className: "tab-btn tab-btn--icon tab-btn--sm" });
      copyBtn.type = "button";
      copyBtn.setAttribute("aria-label", `复制「${step.title}」命令`);
      copyBtn.append(icon("copy", { size: 14 }));
      copyBtn.addEventListener("click", async () => {
        const ok = await copyText(step.command);
        toast({ tone: ok ? "success" : "danger", text: ok ? "已复制" : "复制失败" });
      });
      body.append(el("div", { className: "op-step__command" }, cmdText, copyBtn));
    }
    // 步骤说明与命令并存：命令本身不带上下文时，说明放在命令下方
    if (step.note) {
      body.append(el("div", { className: "op-step__note tab-muted" }, step.note));
    }
    steps.append(
      el(
        "li",
        { className: "op-step" },
        el("span", { className: "op-step__index" }, String(index + 1)),
        body,
      ),
    );
  });

  section.append(
    el(
      "section",
      { className: "tab-card" },
      el(
        "header",
        { className: "tab-card__head" },
        el("h2", { className: "tab-card__title" }, "连接状态"),
        el("div", { className: "tab-card__extra" }, probeBtn),
      ),
      el(
        "div",
        { className: "tab-card__body" },
        el(
          "div",
          { className: "op-status" },
          statusIcon,
          el("div", { className: "op-status__body" }, statusText, statusDetail, nextStep),
        ),
      ),
    ),
    el(
      "section",
      { className: "tab-card" },
      el("header", { className: "tab-card__head" }, el("h2", { className: "tab-card__title" }, "安装步骤")),
      el("div", { className: "tab-card__body" }, steps),
    ),
  );

  ctx.onHostStatus(renderStatus);
  renderStatus({ phase: "probing", detail: "" });

  return {};
}
