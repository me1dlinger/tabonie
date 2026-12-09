/**
 * 自动规则引擎
 *
 * 规则支持两种写法：
 *  - 通配（glob）：`*` 代表任意字符；未写协议时自动补 `*://`；未写路径时自动补 `/*`。
 *    以 `*.` 开头的域名同时匹配裸域名与子域名。
 *  - 正则（regex）：以 `re:` 前缀或 `/.../` 包裹，区分大小写的正则按原样执行。
 *
 * 排除规则的优先级高于包含规则：命中排除即视为「不自动进入 IE 模式」。
 */

/**
 * @typedef {import("./storage.js").AutoRule} AutoRule
 * @typedef {import("./storage.js").Settings} Settings
 * @typedef {import("./storage.js").RuleMode} RuleMode
 *
 * @typedef {object} MatchResult
 * @property {boolean} matched 是否自动使用 IE 模式
 * @property {"rule" | "excluded" | "bypass" | "disabled" | "none"} reason 判定原因
 * @property {AutoRule | null} rule 命中的规则
 * @property {string} host 目标站点域名
 */

/** 预置规则：常见需要 IE 内核的场景 */
export const PRESET_RULES = Object.freeze([
  { key: "gov", label: "政务网站", pattern: "*://*.gov.cn/*" },
  { key: "edu", label: "教育网站", pattern: "*://*.edu.cn/*" },
  { key: "lan", label: "局域网 192.168 段", pattern: "*://192.168.*/*" },
  { key: "intranet", label: "内网 10 段", pattern: "*://10.*/*" },
]);

const INTERNAL_SCHEMES = /^(chrome|edge|about|devtools|chrome-extension|moz-extension|view-source|data|javascript):/i;

/**
 * 判断地址是否为浏览器自身页面，此类地址无法交给 IE 内核。
 * @param {string} url 地址
 * @returns {boolean}
 */
export const isInternalUrl = (url) => !url || INTERNAL_SCHEMES.test(url);

/**
 * 取地址的站点域名。
 * @param {string} url 地址
 * @returns {string} 域名，解析失败时为空串
 */
export function hostOf(url) {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
}

/**
 * 把用户输入的简短写法补全为完整规则表达式。
 *
 * `example.com` → `*://example.com/*`
 * `*.corp.cn`   → `*://*.corp.cn/*`
 * `re:^https://a\.b/c` → 保持原样，返回 regex 模式
 *
 * @param {string} input 用户输入
 * @returns {{ pattern: string, mode: RuleMode }}
 */
export function normalizePattern(input) {
  const raw = String(input ?? "").trim();
  if (!raw) return { pattern: "", mode: "glob" };

  if (raw.startsWith("re:")) {
    return { pattern: raw.slice(3).trim(), mode: "regex" };
  }

  const anchored = /^\/(.+)\/[a-z]*$/.exec(raw);
  if (anchored) {
    return { pattern: anchored[1], mode: "regex" };
  }

  let pattern = raw;
  if (!/^(?:\*|[a-z][a-z0-9+.-]*):\/\//i.test(pattern)) {
    pattern = `*://${pattern.replace(/^\/+/, "")}`;
  }

  // 只保留域名部分判断是否需要补路径：`*://` 同样算作协议头
  const withoutScheme = pattern.replace(/^(?:\*|[a-z][a-z0-9+.-]*):\/\//i, "");
  if (!withoutScheme.includes("/")) {
    pattern = `${pattern.replace(/\/+$/, "")}/*`;
  }

  return { pattern, mode: "glob" };
}

const GLOB_ESCAPE = /[.+?^${}()|[\]\\]/g;

/**
 * 把通配表达式编译为正则。
 * @param {string} pattern 通配表达式
 * @returns {RegExp | null} 编译结果，非法时返回 null
 */
export function compileGlob(pattern) {
  if (!pattern) return null;

  let source = pattern.replace(GLOB_ESCAPE, "\\$&");
  // 协议后的 `*.` 兼顾裸域名与子域名；协议头可能是 `https://` 也可能是 `*://`。
  // 此处已转义，因此匹配对象是 `*\.`
  source = source.replace(/^((?:\*|[a-z][a-z0-9+.-]*):\/\/)?\*\\\./i, "$1(?:[^/]*\\.)?");
  source = source.replace(/\*/g, ".*");

  try {
    return new RegExp(`^${source}$`, "i");
  } catch {
    return null;
  }
}

/**
 * 编译单条规则。
 * @param {AutoRule} rule 规则
 * @returns {RegExp | null} 编译结果
 */
export function compileRule(rule) {
  if (!rule || !rule.pattern) return null;
  if (rule.mode === "regex") {
    try {
      return new RegExp(rule.pattern, "i");
    } catch {
      return null;
    }
  }
  return compileGlob(rule.pattern);
}

/**
 * 测试单条规则是否命中地址。
 * @param {AutoRule} rule 规则
 * @param {string} url 地址
 * @returns {boolean}
 */
export function testRule(rule, url) {
  if (!rule || !url) return false;
  const source = compileRule(rule);
  if (!source) return false;
  source.lastIndex = 0;
  return source.test(url);
}

/**
 * 校验规则表达式是否可用，供表单实时反馈。
 * @param {string} input 用户输入
 * @returns {{ ok: boolean, pattern: string, mode: RuleMode, message: string }}
 */
export function validatePattern(input) {
  const { pattern, mode } = normalizePattern(input);
  if (!pattern) return { ok: false, pattern, mode, message: "请输入规则内容" };
  if (mode === "regex") {
    try {
      // eslint-disable-next-line no-new
      new RegExp(pattern);
    } catch {
      return { ok: false, pattern, mode, message: "正则表达式无效" };
    }
  } else {
    if (!compileGlob(pattern)) {
      return { ok: false, pattern, mode, message: "表达式无效" };
    }
    if (!/[a-z0-9\u4e00-\u9fa5]/i.test(pattern.replace(/[*:/\\]/g, ""))) {
      return { ok: false, pattern, mode, message: "规则过于宽泛，请补充域名或路径" };
    }
  }
  return { ok: true, pattern, mode, message: "" };
}

/**
 * 判断一组规则中是否有命中项。
 * @param {AutoRule[]} rules 规则列表
 * @param {string} url 地址
 * @param {boolean} onlyEnabled 是否只考虑启用中的规则
 * @returns {AutoRule | null}
 */
const firstMatch = (rules, url, onlyEnabled) => {
  for (const rule of rules || []) {
    if (onlyEnabled && rule.enabled === false) continue;
    if (testRule(rule, url)) return rule;
  }
  return null;
};

/**
 * 计算某个地址的自动进入判定。
 * @param {Settings} settings 完整配置
 * @param {string} url 地址
 * @returns {MatchResult}
 */
export function evaluateAuto(settings, url) {
  const host = hostOf(url);
  const auto = settings?.auto;

  if (!url || isInternalUrl(url)) {
    return { matched: false, reason: "none", rule: null, host };
  }

  if (!auto || auto.enabled !== true) {
    return { matched: false, reason: "disabled", rule: null, host };
  }

  const excluded = firstMatch(auto.excludes, url, true);
  if (excluded) {
    return { matched: false, reason: "excluded", rule: excluded, host };
  }

  if (auto.respectBypass && host && (auto.bypass || []).includes(host)) {
    return { matched: false, reason: "bypass", rule: null, host };
  }

  const hit = firstMatch(auto.rules, url, true);
  if (hit) {
    return { matched: true, reason: "rule", rule: hit, host };
  }

  return { matched: false, reason: "none", rule: null, host };
}

/**
 * 生成站点级包含规则。
 * @param {string} host 站点域名
 * @param {import("./storage.js").createRuleId} [nextId] id 生成器
 * @returns {AutoRule}
 */
export function makeSiteRule(host, nextId) {
  return {
    id: nextId ? nextId() : `site-${host}`,
    pattern: `*://${host}/*`,
    mode: "glob",
    enabled: true,
    origin: "site",
  };
}

/**
 * 生成站点级排除规则。
 * @param {string} host 站点域名
 * @returns {AutoRule}
 */
export function makeSiteExclude(host) {
  return {
    id: `exclude-${host}`,
    pattern: `*://${host}/*`,
    mode: "glob",
    enabled: true,
    origin: "site",
  };
}

/**
 * 把规则转成面向用户的简短说明。
 * @param {AutoRule | null} rule 规则
 * @returns {string} 说明文字
 */
export function describeRule(rule) {
  if (!rule) return "";
  if (rule.mode === "regex") return `正则 ${rule.pattern}`;
  return rule.pattern.replace(/^\*:\/\//, "").replace(/\/\*$/, "");
}

/**
 * 供设置页实时预览：给出若干典型地址，返回每条规则是否命中。
 * @param {string} input 用户输入
 * @returns {{ ok: boolean, message: string, samples: { url: string, hit: boolean }[] }}
 */
export function previewPattern(input) {
  const verdict = validatePattern(input);
  if (!verdict.ok) return { ok: false, message: verdict.message, samples: [] };

  const rule = { id: "preview", pattern: verdict.pattern, mode: verdict.mode, enabled: true, origin: "user" };
  const bare = verdict.pattern
    .replace(/^\*:\/\/\((?:\?:)?\[[^\]]*\]\\?\.?\)\?/, "")
    .replace(/^\*:\/\//, "")
    .replace(/\/\*$/, "")
    .replace(/\*/g, "app");
  const base = /^[a-z]+:\/\//i.test(bare) ? bare : `https://${bare}`;

  const candidates = [base, base.endsWith("/") ? `${base}sub` : `${base}/sub`];
  return {
    ok: true,
    message: "",
    samples: candidates.map((url) => ({ url, hit: testRule(rule, url) })),
  };
}
