# tabonie 本地宿主

本地宿主是 tabonie 扩展与系统 IE 内核之间的桥：扩展把当前标签页导航到内置
「舞台页」后，由本程序在浏览器内容区上方精确覆盖一个无边框的 IE 内核窗口，
形成「IE 运行在浏览器标签页里」的效果。

## 系统要求

- Windows 10 / 11
- .NET Framework 4.x（系统自带，无需单独安装）
- IE11（Trident）组件。普通桌面版 Windows 默认包含；Windows Server 需要
  启用「桌面体验」功能并安装 IE11
- Chrome / Edge / Chromium（Chromium 内核，版本 116 或更高）

## 安装步骤

以下命令都在本目录（`native/`）下执行。

### 第一步：编译

```powershell
pwsh -File build.ps1
```

产物为本目录下的 `TabonieHost.exe`。编译只依赖系统自带的 `csc.exe`
（.NET Framework 4.x），不需要安装任何构建工具。编译产物无需提交仓库。

### 第二步：获取扩展 ID

1. 在浏览器地址栏输入 `chrome://extensions`（Edge 为 `edge://extensions`）
2. 打开右上角的「开发者模式」
3. 找到 tabonie 扩展，复制它的 ID（一串 32 位字母）

以「加载已解压的扩展程序」方式安装时，扩展目录不变则 ID 不变；
移动过目录会生成新 ID，需要重新执行第三步。

### 第三步：注册宿主

```powershell
pwsh -File install.ps1 -ExtensionId <你的扩展ID>
```

脚本会写入当前用户注册表（无需管理员权限）：

- `HKCU\Software\Google\Chrome\NativeMessagingHosts\com.me1dlinger.tabonie.host`
- `HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\com.me1dlinger.tabonie.host`
- `HKCU:\Software\Chromium\NativeMessagingHosts\com.me1dlinger.tabonie.host`
- `HKCU\Software\Microsoft\Internet Explorer\Main\FeatureControl\FEATURE_BROWSER_EMULATION`
  下的 `TabonieHost.exe = 11001`（IE11 边缘模式）

同时把真实扩展 ID 写入本目录的 `host-manifest.json`。

### 第四步：重启浏览器

必须完全退出浏览器进程再重新打开（Chrome 可在任务管理器确认无残留进程），
否则浏览器不会重新读取 Native Messaging 注册表。

## 验证

打开 tabonie 的设置页，进入「本地服务」分区，点击「重新检测」；
显示已连接即安装成功。

## 卸载

删除以下注册表键并删除本目录即可：

```powershell
Remove-Item "HKCU:\Software\Google\Chrome\NativeMessagingHosts\com.me1dlinger.tabonie.host"
Remove-Item "HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\com.me1dlinger.tabonie.host"
Remove-Item "HKCU:\Software\Chromium\NativeMessagingHosts\com.me1dlinger.tabonie.host"
Remove-ItemProperty "HKCU:\Software\Microsoft\Internet Explorer\Main\FeatureControl\FEATURE_BROWSER_EMULATION" -Name "TabonieHost.exe"
```

## 开发者参考：宿主消息协议

宿主与扩展之间通过 Chrome Native Messaging 通信（stdin / stdout，
每帧为「4 字节小端长度 + UTF-8 JSON」）。事件名与 `src/shared/protocol.js`
中的 `HOST_CMD` / `HOST_EVENT` 一一对应。

扩展发往宿主的指令（除 `ping` 外都带 `id`，用于区分同时存在的多个覆盖窗口）：

| cmd | 字段 | 行为 |
| --- | --- | --- |
| `open` | `id`，`url`，`docMode`，`bounds{x,y,width,height,scale}`，可选 `win{x,y}` | 为该会话创建或复用覆盖窗口，定位并加载 url |
| `bounds` | `id`，`bounds{...}`，可选 `win{x,y}` | 仅更新该窗口的位置尺寸，维持 Z 序三明治 |
| `visible` | `id`，`value`（布尔） | 显示或隐藏该窗口，显示时不抢焦点 |
| `reload` | `id` | 重新加载该窗口的地址 |
| `ping` | 无 | 回复 `pong` |
| `close` | `id`（省略则关闭全部） | 关闭该会话的窗口并回执 `closed`；关闭最后一个后进程退出 |

### 文档模式

`docMode` 取自扩展的文档模式设置（IE 模式工具条或设置页均可切换），宿主据此写入本进程的
`FEATURE_BROWSER_EMULATION` 并附加对应的 `X-UA-Compatible` 请求头：

| docMode | 注册表值 | 请求头 | 含义 |
| --- | --- | --- | --- |
| `ie11`（默认） | 11001 | `IE=edge` | IE11 标准模式，适合绝大多数站点 |
| `ie8` | 8000 | `IE=8` | IE8 兼容模式 |
| `ie7` | 7000 | `IE=7` | IE7 兼容模式 |

Trident 只在渲染控件实例化的那一刻读取该注册表值，所以宿主在 `docMode`
发生变化时会销毁并重建该会话的渲染控件（同一次 `open` 内完成，不影响其它会话）。
值相同时走普通导航，不重建。

`bounds` 与 `win` 均为 DIP（设备无关像素），`scale` 为设备像素比；
宿主按「round(DIP × scale)」换算物理像素后调用 `SetWindowPos`。
`win` 是浏览器窗口左上角坐标，宿主用它按「Chrome_WidgetWin_ 前缀类名 +
矩形距离最近」查找浏览器主窗口，作为 Z 序锚点；找不到时退化为置顶，不影响使用。

宿主发往扩展的事件：

| event | 字段 | 时机 |
| --- | --- | --- |
| `ready` | 无 | 进程启动后立即上报 |
| `pong` | 无 | 收到 `ping` |
| `click` | `id` | 用户点击 IE 内容区（供扩展收起浏览器弹窗） |
| `title` | `id`、`title` | IE 页面标题变化 |
| `popup` | `id`、`url` | IE 内页面请求打开新窗口，宿主已取消默认行为，由扩展开新标签页 |
| `closed` | `id` | 该会话的覆盖窗口已销毁 |
| `error` | `message` | 指令处理异常 |
| `exit` | 无 | 管道断开或全部窗口关闭，即将退出 |

示例报文：

```json
{"cmd":"open","id":"123","url":"https://example.com/","docMode":"ie11","win":{"x":100,"y":80},"bounds":{"x":108,"y":160,"width":1200,"height":800,"scale":1.25}}
{"cmd":"bounds","id":"123","bounds":{"x":108,"y":160,"width":1200,"height":800,"scale":1.25}}
{"cmd":"visible","id":"123","value":false}
{"event":"popup","id":"123","url":"https://example.com/detail?id=1"}
```

## 已知限制

- 多显示器使用不同缩放比例时，浏览器窗口跨屏移动的瞬间坐标可能有一帧误差，
  舞台页的下一次矩形上报会自动纠正。
- 页面内部跳转（点击链接）产生的导航不附加 `X-UA-Compatible` 请求头，
  这类页面由注册表设定的文档模式兜底；若站点自身强制声明了更低的兼容模式，
  文档模式以站点声明为准。
- IE 内核本身不支持现代 JavaScript 特性，复杂页面报错属于内核能力边界，
  与本宿主无关。
