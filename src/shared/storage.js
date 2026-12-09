/**
 * 配置读写
 *
 * 所有页面只通过本模块访问 chrome.storage，保证默认值、结构迁移和变更广播只有一处实现。
 */

const SETTINGS_KEY = "tabonie.settings.v1";
const HISTORY_KEY = "tabonie.history.v1";

/** 历史记录保留条数 */
const HISTORY_LIMIT = 8;

/**
 * @typedef {"ie11" | "ie8" | "ie7"} EngineMode
 * @typedef {"glob" | "regex"} RuleMode
 *
 * @typedef {object} AutoRule
 * @property {string} id 规则标识
 * @property {string} pattern 规则表达式
 * @property {RuleMode} mode 匹配方式
 * @property {boolean} enabled 是否生效
 * @property {"user" | "preset" | "site"} origin 规则来源
 *
 * @typedef {object} Settings
 * @property {number} version 结构版本
 * @property {{ enabled: boolean, rules: AutoRule[], excludes: AutoRule[], bypass: string[], respectBypass: boolean }} auto
 * @property {{ openInNewTab: boolean, engineMode: EngineMode }} behavior
 * @property {{ theme: "system" | "light" | "dark" }} ui
 *
 * @typedef {object} HistoryEntry
 * @property {string} url 地址
 * @property {string} title 页面标题
 * @property {string} host 站点域名
 * @property {number} at 打开时间戳
 */

/** @type {Settings} */
export const DEFAULT_SETTINGS = Object.freeze({
  version: 1,
  auto: {
    enabled: false,
    rules: [],
    excludes: [],
    bypass: [],
    respectBypass: true,
  },
  behavior: {
    openInNewTab: false,
    engineMode: "ie11",
  },
  ui: {
    theme: "system",
  },
});

const ENGINE_MODES = new Set(["ie11", "ie8", "ie7"]);
const RULE_MODES = new Set(["glob", "regex"]);
const RULE_ORIGINS = new Set(["user", "preset", "site"]);
const THEMES = new Set(["system", "light", "dark"]);

const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

/** 生成稳定且不重复的规则 id */
export const createRuleId = () =>
  `r-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

/**
 * 归一化单条规则；结构不合法时返回 null。
 * @param {unknown} raw 原始规则
 * @returns {AutoRule | null}
 */
export function normalizeRule(raw) {
  if (!isObject(raw)) return null;
  const pattern = typeof raw.pattern === "string" ? raw.pattern.trim() : "";
  if (!pattern) return null;

  return {
    id: typeof raw.id === "string" && raw.id ? raw.id : createRuleId(),
    pattern,
    mode: RULE_MODES.has(raw.mode) ? raw.mode : "glob",
    enabled: raw.enabled !== false,
    origin: RULE_ORIGINS.has(raw.origin) ? raw.origin : "user",
  };
}

/** @param {unknown} list @returns {AutoRule[]} */
const normalizeRuleList = (list) =>
  Array.isArray(list) ? list.map(normalizeRule).filter(Boolean) : [];

/**
 * 把任意来源的配置对象补全为完整的 Settings。
 * @param {unknown} raw 原始配置
 * @returns {Settings}
 */
export function normalizeSettings(raw) {
  const source = isObject(raw) ? raw : {};
  const auto = isObject(source.auto) ? source.auto : {};
  const behavior = isObject(source.behavior) ? source.behavior : {};
  const ui = isObject(source.ui) ? source.ui : {};

  return {
    version: DEFAULT_SETTINGS.version,
    auto: {
      enabled: typeof auto.enabled === "boolean" ? auto.enabled : DEFAULT_SETTINGS.auto.enabled,
      rules: normalizeRuleList(auto.rules),
      excludes: normalizeRuleList(auto.excludes),
      bypass: Array.isArray(auto.bypass)
        ? [...new Set(auto.bypass.filter((h) => typeof h === "string" && h))]
        : [],
      respectBypass:
        typeof auto.respectBypass === "boolean"
          ? auto.respectBypass
          : DEFAULT_SETTINGS.auto.respectBypass,
    },
    behavior: {
      openInNewTab:
        typeof behavior.openInNewTab === "boolean"
          ? behavior.openInNewTab
          : DEFAULT_SETTINGS.behavior.openInNewTab,
      engineMode: ENGINE_MODES.has(behavior.engineMode)
        ? behavior.engineMode
        : DEFAULT_SETTINGS.behavior.engineMode,
    },
    ui: {
      theme: THEMES.has(ui.theme) ? ui.theme : DEFAULT_SETTINGS.ui.theme,
    },
  };
}

/** 读取原始存储值 */
const readRaw = async (key) => {
  const bag = await chrome.storage.local.get(key);
  return bag ? bag[key] : undefined;
};

/**
 * 读取并归一化配置。
 * @returns {Promise<Settings>}
 */
export async function loadSettings() {
  try {
    return normalizeSettings(await readRaw(SETTINGS_KEY));
  } catch (error) {
    console.warn("[storage] 读取配置失败，回退到默认配置", error);
    return normalizeSettings(undefined);
  }
}

/**
 * 用给定配置覆盖存储，返回实际落盘的结果。
 * @param {Settings} next 完整配置
 * @returns {Promise<Settings>}
 */
export async function replaceSettings(next) {
  const normalized = normalizeSettings(next);
  await chrome.storage.local.set({ [SETTINGS_KEY]: normalized });
  return normalized;
}

const mergeDeep = (base, patch) => {
  if (!isObject(base) || !isObject(patch)) return isObject(patch) ? { ...patch } : base;
  const result = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    result[key] = isObject(value) && isObject(base[key]) ? mergeDeep(base[key], value) : value;
  }
  return result;
};

/**
 * 局部更新配置。
 * @param {object} patch 需要覆盖的字段
 * @returns {Promise<Settings>}
 */
export async function patchSettings(patch) {
  const current = await loadSettings();
  return replaceSettings(mergeDeep(current, patch));
}

/**
 * 订阅配置变化。
 * @param {(settings: Settings) => void} listener 回调
 * @returns {() => void} 取消订阅
 */
export function onSettingsChange(listener) {
  const handler = (changes, area) => {
    if (area !== "local" || !changes[SETTINGS_KEY]) return;
    listener(normalizeSettings(changes[SETTINGS_KEY].newValue));
  };
  chrome.storage.onChanged.addListener(handler);
  return () => chrome.storage.onChanged.removeListener(handler);
}

/**
 * 读取最近使用记录。
 * @returns {Promise<HistoryEntry[]>}
 */
export async function loadHistory() {
  try {
    const raw = await readRaw(HISTORY_KEY);
    if (!Array.isArray(raw)) return [];
    return raw
      .filter((item) => isObject(item) && typeof item.url === "string")
      .map((item) => ({
        url: item.url,
        title: typeof item.title === "string" ? item.title : "",
        host: typeof item.host === "string" ? item.host : "",
        at: Number(item.at) || 0,
      }))
      .slice(0, HISTORY_LIMIT);
  } catch (error) {
    console.warn("[storage] 读取使用记录失败", error);
    return [];
  }
}

/**
 * 记录一次 IE 模式打开，同一地址只保留最近一次。
 * @param {{ url: string, title?: string }} entry 记录内容
 * @returns {Promise<void>}
 */
export async function pushHistory(entry) {
  try {
    let host = "";
    try {
      host = new URL(entry.url).host;
    } catch {
      host = "";
    }
    const item = { url: entry.url, title: entry.title || "", host, at: Date.now() };
    const current = await loadHistory();
    const next = [item, ...current.filter((row) => row.url !== item.url)].slice(0, HISTORY_LIMIT);
    await chrome.storage.local.set({ [HISTORY_KEY]: next });
  } catch (error) {
    console.warn("[storage] 写入使用记录失败", error);
  }
}

/** 清空使用记录 */
export async function clearHistory() {
  await chrome.storage.local.remove(HISTORY_KEY);
}
