/**
 * 关于分区
 *
 * 只呈现可验证的信息：版本号取自运行时清单，运行要求来自实际依赖。
 * 不标注作者，也不放置原工程或商店链接；仓库入口是一个 GitHub 图标按钮。
 */
import { createField, el } from "../../../ui/components.js";
import { icon } from "../../../ui/icons.js";

const REPO_URL = "https://github.com/me1dlinger/tabonie";

export function buildAboutSection(section) {
  // 版本号以清单为准，不硬编码
  const manifest = chrome.runtime.getManifest();

  const repoLink = el("a", { className: "tab-btn tab-btn--icon" }, icon("github", { size: 16 }));
  repoLink.href = REPO_URL;
  repoLink.target = "_blank";
  repoLink.rel = "noopener noreferrer";
  repoLink.setAttribute("aria-label", "打开项目仓库");
  repoLink.title = "打开项目仓库";

  section.append(
    el(
      "section",
      { className: "tab-card" },
      el(
        "header",
        { className: "tab-card__head" },
        el("h2", { className: "tab-card__title" }, "关于"),
        el("div", { className: "tab-card__extra" }, repoLink),
      ),
      el(
        "div",
        { className: "tab-card__body op-stack" },
        createField({ label: "版本", control: el("span", { className: "tab-mono" }, manifest.version) }),
        el("div", { className: "tab-divider" }),
        createField({
          label: "运行要求",
          control: el("span", { className: "op-requirement" }, "Windows 系统，需包含 IE11 组件"),
        }),
      ),
    ),
  );

  return {};
}
