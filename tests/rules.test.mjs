/**
 * 规则引擎与配置归一化的回归测试
 *
 *   node tests/rules.test.mjs
 */
import {
  normalizePattern,
  testRule,
  validatePattern,
  evaluateAuto,
  previewPattern,
  PRESET_RULES,
  isInternalUrl,
  hostOf,
} from "../src/shared/matcher.js";
import { DEFAULT_SETTINGS, normalizeSettings, normalizeRule } from "../src/shared/storage.js";

let passed = 0;
const failures = [];

/**
 * 断言两个值序列化后相等。
 * @param {string} label 用例名
 * @param {unknown} actual 实际值
 * @param {unknown} expected 期望值
 */
function eq(label, actual, expected) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) {
    passed += 1;
    return;
  }
  failures.push(`${label}\n    实际 ${a}\n    期望 ${e}`);
}

const glob = (pattern) => ({ id: "t", pattern, mode: "glob", enabled: true, origin: "user" });

// --- 输入归一化 ---------------------------------------------------------

eq("裸域名补全协议与路径", normalizePattern("example.com"), {
  pattern: "*://example.com/*",
  mode: "glob",
});
eq("通配子域名", normalizePattern("*.corp.cn"), { pattern: "*://*.corp.cn/*", mode: "glob" });
eq("re: 前缀转正则", normalizePattern("re:^https://a\\.com/x"), {
  pattern: "^https://a\\.com/x",
  mode: "regex",
});
eq("斜杠包裹转正则", normalizePattern("/^https:\\/\\/a\\.com/"), {
  pattern: "^https:\\/\\/a\\.com",
  mode: "regex",
});
eq("已带协议不改写", normalizePattern("https://oa.example.com/app"), {
  pattern: "https://oa.example.com/app",
  mode: "glob",
});

// --- 匹配语义 -----------------------------------------------------------

eq("站点全站命中", testRule(glob("*://example.com/*"), "https://example.com/a/b"), true);
eq("站点全站不命中其他域", testRule(glob("*://example.com/*"), "https://other.com/"), false);
eq("子域名命中", testRule(glob("*://*.gov.cn/*"), "https://www.gov.cn/x"), true);
eq("子域名同时命中裸域名", testRule(glob("*://*.gov.cn/*"), "http://gov.cn/y"), true);
eq("子域名不误伤形似域名", testRule(glob("*://*.gov.cn/*"), "https://notgov.com.cn/"), false);
eq("内网十段命中", testRule(glob(PRESET_RULES[3].pattern), "http://10.1.2.3:8080/app"), true);
eq("内网 192 命中", testRule(glob(PRESET_RULES[2].pattern), "http://192.168.1.5/"), true);
eq("内网 192 不误伤", testRule(glob(PRESET_RULES[2].pattern), "http://192.169.1.5/"), false);

// --- 校验 ---------------------------------------------------------------

eq("空输入不通过", validatePattern("").ok, false);
eq("过于宽泛不通过", validatePattern("*").ok, false);
eq("非法正则不通过", validatePattern("re:[a-").ok, false);
eq("正常输入通过", validatePattern("oa.example.com").ok, true);

// --- 自动判定 -----------------------------------------------------------

const enabled = normalizeSettings({
  auto: {
    enabled: true,
    rules: [glob("*://*.corp.cn/*")],
    excludes: [glob("*://bad.corp.cn/*")],
  },
});
eq("命中包含规则", evaluateAuto(enabled, "https://oa.corp.cn/login").matched, true);
eq("排除规则优先", evaluateAuto(enabled, "https://bad.corp.cn/x").reason, "excluded");
eq("未命中任何规则", evaluateAuto(enabled, "https://example.com").reason, "none");
eq("浏览器内部页面不处理", evaluateAuto(enabled, "chrome://settings").reason, "none");

const bypassed = normalizeSettings({
  auto: { enabled: true, rules: [glob("*://*.corp.cn/*")], bypass: ["oa.corp.cn"] },
});
eq("站点跳过生效", evaluateAuto(bypassed, "https://oa.corp.cn/x").reason, "bypass");

const disabled = normalizeSettings({ auto: { enabled: false, rules: [glob("*://*.corp.cn/*")] } });
eq("总开关关闭", evaluateAuto(disabled, "https://oa.corp.cn/x").reason, "disabled");

// --- 配置归一化 ---------------------------------------------------------

eq("默认配置字段", Object.keys(DEFAULT_SETTINGS).sort(), ["auto", "behavior", "ui", "version"]);
eq("非法规则被丢弃", normalizeRule({ pattern: "   " }), null);
eq("非法文档模式回落", normalizeSettings({ behavior: { engineMode: "ie6" } }).behavior.engineMode, "ie11");
eq("非法主题回落", normalizeSettings({ ui: { theme: "neon" } }).ui.theme, "system");
eq("跳过列表去重", normalizeSettings({ auto: { bypass: ["a.cn", "a.cn", "b.cn"] } }).auto.bypass, [
  "a.cn",
  "b.cn",
]);

// --- 工具函数 -----------------------------------------------------------

eq("内部协议判定", isInternalUrl("edge://settings"), true);
eq("普通地址判定", isInternalUrl("https://example.com"), false);
eq("取域名", hostOf("https://a.b.cn:8443/x"), "a.b.cn:8443");
eq("预览可用", previewPattern("oa.example.com").ok, true);

// --- 汇总 ---------------------------------------------------------------

if (failures.length) {
  console.log(`\n失败 ${failures.length} 项：\n`);
  for (const item of failures) console.log(`  · ${item}`);
  console.log(`\n通过 ${passed} 项，失败 ${failures.length} 项`);
  process.exit(1);
}

console.log(`规则引擎测试全部通过（${passed} 项）`);
