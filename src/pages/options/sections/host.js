/**
 * 本地服务分区
 *
 * 宿主连接由后台独占持有（契约 §4.5），本页只通过 OPTIONS_PROBE_HOST
 * 消息取检测结果，绝不自行连管道，也绝不在未检测前呈现任何连接状态。
 *
 * 未连接时只给一条可执行的下一步：下载安装包、双击 install.cmd。
 * 不再列编译/注册命令——安装脚本已内置扩展 ID，那套手工步骤已经过时。
 */
import { el } from "../../../ui/components.js";
import { icon, setIcon } from "../../../ui/icons.js";

/** 安装包发布页；指向本仓库，不涉及其它站点 */
const RELEASES_URL = "https://github.com/me1dlinger/tabonie/releases";

const STATUS_ICONS = {
  probing: "loader-circle",
  connected: "circle-check",
  disconnected: "circle-x",
};

export function buildHostSection(section, ctx) {
  const statusIcon = el("span", { className: "op-status__icon" });
  const statusText = el("div", { className: "op-status__text" }, "正在检测");
  const statusDetail = el("div", { className: "op-status__detail tab-muted" });

  const downloadLink = el(
    "a",
    { className: "tab-btn tab-btn--sm" },
    "下载安装包",
    icon("arrow-up-right", { size: 14 }),
  );
  downloadLink.href = RELEASES_URL;
  downloadLink.target = "_blank";
  downloadLink.rel = "noopener noreferrer";

  const nextStep = el(
    "div",
    { className: "op-status__next" },
    el("span", {}, "解压后运行install.cmd"),
    downloadLink,
  );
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
    // 未连接时给出下一步；其余状态不显示引导，避免堆叠提示
    nextStep.hidden = host.phase !== "disconnected";
  };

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
  );

  ctx.onHostStatus(renderStatus);
  renderStatus({ phase: "probing", detail: "" });

  return {};
}
