# tabonie

在浏览器里用 Internet Explorer 内核打开网页。

现代浏览器已经移除 Trident 渲染引擎与 ActiveX 支持，但不少内网系统、网银、政务与教育平台仍依赖它们。
tabonie 把 IE 的渲染窗口无缝覆盖在浏览器内容区之上，用一个标签页就能停留在这类站点里，
不必在浏览器和独立 IE 窗口之间来回切换。

---

## 功能

- **一键进入 IE 模式**：当前标签页直接切换，IE 渲染窗口覆盖在内容区，位置与浏览器窗口同步。
- **三种入口**：工具栏面板、页面右键菜单、快捷键 `Alt+Shift+I`。
- **自动规则**：按通配或正则匹配地址，命中后自动进入 IE 模式；支持排除规则与站点级跳过。
- **本地服务自检**：设置页可直接检测本地服务是否可用，并给出分步安装指引。
- **使用记录**：面板里保留最近打开的站点，便于再次进入。

---

## 环境要求

| 项 | 要求 |
| --- | --- |
| 操作系统 | Windows 10 / 11 |
| 浏览器 | Chrome 116 以上，或同版本 Edge |
| 运行时 | .NET Framework 4.x（系统自带） |
| 系统组件 | 已启用 Internet Explorer 11 功能 |

IE 模式依赖 Windows 自带的 Trident 内核，因此本项目只能在 Windows 上使用。

---

## 安装

### 1. 安装扩展

从 [Releases](https://github.com/me1dlinger/tabonie/releases) 下载 `tabonie-xxx.zip` 安装到浏览器

### 2. 安装本地服务

从 [Releases](https://github.com/me1dlinger/tabonie/releases) 下载 `tabonie-host-xxx.zip`，
解压到任意目录，然后**双击解压目录里的 `安装.cmd`**。

脚本会把宿主注册到当前用户（Chrome、Edge、Chromium 三处），无需管理员权限，
也无需任何参数或输入。脚本已内置扩展 ID。

从源码使用同理：在 `native/` 目录双击 `安装.cmd`；若目录里还没有
`TabonieHost.exe`，脚本会自动调用 `build.ps1` 编译（只依赖系统自带的
.NET Framework 4.x）。

### 3. 重启浏览器

完全退出浏览器进程（任务管理器里确认没有残留），再重新打开。

---

## 使用

### 进入与退出

在任意网页上点击工具栏图标，选择「在 IE 模式中打开」，或直接按 `Alt+Shift+I`。
进入后顶部工具条提供文档模式下拉、刷新、在浏览器中打开、关闭；关闭即回到原页面。

多个标签页可以同时处于 IE 模式，每个标签页有独立的覆盖窗口。

### IE 内打开的链接

IE 页面里的 `target=_blank` 链接与 `window.open()` 会被转成浏览器的新标签页，
同样以 IE 模式打开。新的覆盖窗口与旧窗口共用 Windows 级的 cookie 存储，登录态延续。

### 自动规则

打开设置页的「自动规则」分区，启用自动切换后添加规则。规则支持两种写法：

| 写法 | 含义 |
| --- | --- |
| `example.com` | 该站点全站 |
| `*.corp.cn/*` | `corp.cn` 及其所有子域名 |
| `https://oa.example.com/*` | 限定协议与站点 |
| `re:^https://\w+\.example\.com/legacy` | 正则，区分写法不做转义 |

规则输入框会实时显示命中预览与错误提示。

「排除规则」的优先级高于「包含规则」：命中排除即不自动进入 IE 模式。
面板里的「此站点自动使用 IE」开关是站点级的快捷入口，等价于添加或移除该站点对应的规则。

### 文档模式

三档可选，可在 IE 模式工具条上直接切换（立即生效，无需退出重进），也可在设置页「通用」分区设置：

| 档位 | 对应 | 适用 |
| --- | --- | --- |
| IE11 标准 | `11001` | 绝大多数站点 |
| IE8 兼容 | `8000` | 依赖旧版渲染的老系统 |
| IE7 兼容 | `7000` | 极老的内部系统 |

### 主题

设置页「通用」分区的主题是三档分段按钮：跟随系统 / 浅色 / 深色，点一下即刻生效。

---

## 目录结构

```
tabonie/
├── manifest.json                扩展清单（Manifest V3）
├── assets/icons/                扩展与品牌图标
├── src/
│   ├── shared/                  协议、配置、规则、几何、宿主连接、格式化
│   ├── ui/                      设计令牌、基础样式、自绘组件、统一图标
│   ├── background/              Service Worker：会话状态、菜单、自动切换
│   └── pages/
│       ├── popup/               工具栏面板
│       ├── options/             设置页
│       └── stage/               IE 模式的舞台页
├── native/                      Windows 本地服务（C#）、编译与安装脚本
└── tests/                       规则引擎与宿主协议回归
```

---

## 技术说明

「在浏览器里运行 IE」并不是真的把 IE 塞进浏览器，而是两层协同：

1. 扩展把当前标签页导航到内置的**舞台页**，舞台页只画一条工具条，留出内容区；
2. 舞台页用 `ResizeObserver` 持续上报内容区矩形，后台结合浏览器窗口几何换算出屏幕坐标；
3. 后台通过 Native Messaging 把坐标发给本地服务，本地服务创建一个无边框的 Trident 窗口，
   精确覆盖在内容区之上，并随浏览器移动、缩放、切换标签页同步显隐。

扩展端为纯原生 ES Module，没有构建步骤。本地服务依赖 .NET Framework 与 Windows 自带的 IE 内核。

---

## 开发

```powershell
pwsh -File native/build.ps1         # 编译本地服务
node tests/rules.test.mjs           # 规则引擎回归
node tests/host-protocol.test.mjs   # 本地宿主报文往返（多窗口 / 文档模式）
```

改完扩展代码后，Chrome 不会自动重新读取未打包扩展的脚本，需要在 `chrome://extensions`
里点该扩展卡片上的「重新加载」。

扩展端权限刻意保持最小：`storage`、`tabs`、`contextMenus`、`nativeMessaging`，
不申请任何站点访问权限，因此安装时不会出现「读取和更改您在所有网站上的数据」的提示。

---

## 许可

GNU General Public License v3.0 [LICENSE](LICENSE)。

界面图标来自 [Lucide](https://lucide.dev)（ISC License），几何数据随构建产物一并分发。
