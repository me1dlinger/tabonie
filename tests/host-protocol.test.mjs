/**
 * 本地宿主协议测试（多窗口版）
 *
 * 直接启动 native/TabonieHost.exe，按 Native Messaging 的帧格式（4 字节小端长度 +
 * UTF-8 JSON）收发报文，验证 ready / ping-pong / 多会话 open / bounds / visible /
 * 文档模式 / 单会话 close 不影响其它会话 / 全部 close 后退出。
 *
 *   node tests/host-protocol.test.mjs
 *
 * 前置：先执行 pwsh -File native/build.ps1。
 * 说明：open 使用 127.0.0.1:1 这类必然连接失败的地址，窗口停在屏幕外，
 * 不会在桌面上闪现；测试结束会把注册表恢复到 IE11 默认值。
 */
import { spawn, execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";

const HOST_EXE = path.resolve("native/TabonieHost.exe");
const TIMEOUT_MS = 15_000;
const REG_PATH =
  "HKCU\\Software\\Microsoft\\Internet Explorer\\Main\\FeatureControl\\FEATURE_BROWSER_EMULATION";

if (!existsSync(HOST_EXE)) {
  console.error("找不到 native/TabonieHost.exe，请先运行 pwsh -File native/build.ps1");
  process.exit(1);
}

const checks = [];
const record = (name, ok, detail = "") => {
  checks.push({ name, ok, detail });
  console.log(`${ok ? "通过" : "失败"}  ${name}${detail ? `  ${detail}` : ""}`);
};

const encode = (message) => {
  const payload = Buffer.from(JSON.stringify(message), "utf8");
  const header = Buffer.alloc(4);
  header.writeUInt32LE(payload.length, 0);
  return Buffer.concat([header, payload]);
};

const child = spawn(HOST_EXE, [], { stdio: ["pipe", "pipe", "inherit"] });

const inbox = [];
let pending = Buffer.alloc(0);
const waiters = [];

child.stdout.on("data", (chunk) => {
  pending = Buffer.concat([pending, chunk]);
  while (pending.length >= 4) {
    const length = pending.readUInt32LE(0);
    if (pending.length < 4 + length) break;
    const body = pending.subarray(4, 4 + length).toString("utf8");
    pending = pending.subarray(4 + length);
    let parsed;
    try {
      parsed = JSON.parse(body);
    } catch {
      parsed = { raw: body };
    }
    inbox.push(parsed);
    while (waiters.length) waiters.shift()();
  }
});

const send = (message) => child.stdin.write(encode(message));

const expectEvent = (predicate, label, timeout = TIMEOUT_MS) =>
  new Promise((resolve) => {
    const started = Date.now();
    const poll = () => {
      const index = inbox.findIndex(predicate);
      if (index >= 0) {
        const [hit] = inbox.splice(index, 1);
        record(label, true, JSON.stringify(hit).slice(0, 120));
        resolve(hit);
        return;
      }
      if (Date.now() - started > timeout) {
        record(label, false, "超时");
        resolve(null);
        return;
      }
      waiters.push(() => setTimeout(poll, 10));
    };
    poll();
  });

const alive = () => child.exitCode === null && child.signalCode === null;

const readDocMode = () => {
  try {
    const out = execFileSync("reg", ["query", REG_PATH, "/v", "TabonieHost.exe"]).toString();
    const match = /REG_DWORD\s+0x([0-9a-f]+)/i.exec(out);
    return match ? Number.parseInt(match[1], 16) : null;
  } catch {
    return null;
  }
};

const restoreRegistry = () => {
  try {
    execFileSync("reg", [
      "add", REG_PATH, "/v", "TabonieHost.exe", "/t", "REG_DWORD", "/d", "11001", "/f",
    ]);
    record("测试结束恢复默认文档模式", true, "11001");
  } catch {
    record("测试结束恢复默认文档模式", false, "写注册表失败");
  }
};

/** 屏幕外矩形：不会在用户桌面上闪现 */
const offscreen = (width = 640, height = 480) => ({
  x: -32000,
  y: -32000,
  width,
  height,
  scale: 1,
});

const open = (id, docMode = "ie11") =>
  send({
    cmd: "open",
    id,
    url: "http://127.0.0.1:1/",
    docMode,
    win: { x: -32000, y: -32000 },
    bounds: offscreen(),
  });

const finish = async () => {
  const failed = checks.filter((item) => !item.ok).length;
  restoreRegistry();
  try {
    if (alive()) child.kill();
  } catch {
    /* 已退出 */
  }
  console.log(`\n${checks.length - failed} 项通过，${failed} 项失败`);
  process.exit(failed === 0 ? 0 : 1);
};

const run = async () => {
  // 1. 启动即上报 ready
  await expectEvent((m) => m.event === "ready", "启动上报 ready");

  // 2. 心跳
  send({ cmd: "ping" });
  await expectEvent((m) => m.event === "pong", "ping 得到 pong");

  // 3. 两个会话并存
  open("t1");
  open("t2", "ie11");
  await new Promise((resolve) => setTimeout(resolve, 800));
  record("两个会话可同时 open", alive(), alive() ? "" : "进程意外退出");
  record(
    "open 未产生致命错误",
    !inbox.some((m) => m.event === "error" && /崩溃|未处理/.test(String(m.message)))
  );

  // 4. 分别下发 bounds / visible，不应崩溃
  send({ cmd: "bounds", id: "t1", win: { x: -32000, y: -32000 }, bounds: offscreen(800, 600) });
  send({ cmd: "bounds", id: "t2", win: { x: -32000, y: -32000 }, bounds: offscreen(900, 700) });
  send({ cmd: "visible", id: "t1", value: false });
  send({ cmd: "visible", id: "t2", value: true });
  send({ cmd: "visible", id: "t1", value: true });
  send({ cmd: "ping" });
  await expectEvent((m) => m.event === "pong", "多会话 bounds/visible 后仍响应 ping");

  // 5. 文档模式：ie8 → 8000
  open("t1", "ie8");
  await new Promise((resolve) => setTimeout(resolve, 600));
  record("docMode=ie8 写入注册表 8000", readDocMode() === 8000, String(readDocMode()));

  // 6. 只关 t1：应收到 closed，且进程仍存活（t2 还在）
  send({ cmd: "close", id: "t1" });
  const closed = await expectEvent(
    (m) => m.event === "closed" && m.id === "t1",
    "关闭 t1 收到 closed 事件"
  );
  record("关闭 t1 后进程仍存活（t2 未受影响）", Boolean(closed) && alive());
  send({ cmd: "ping" });
  await expectEvent((m) => m.event === "pong", "关闭单个会话后宿主仍响应");

  // 7. 关闭 t2 → 进程退出
  const exited = new Promise((resolve) => child.once("exit", (code) => resolve(code)));
  send({ cmd: "close", id: "t2" });
  const code = await Promise.race([
    exited,
    new Promise((resolve) => setTimeout(() => resolve("timeout"), 5000)),
  ]);
  record("关闭最后一个会话后进程退出", code === 0, `exit=${code}`);

  await finish();
};

run().catch(async (error) => {
  record("测试执行", false, String(error?.message || error));
  await finish();
});
