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

**双击本目录的 `安装.cmd` 即可**，无需参数、无需管理员权限。它会：

1. 若目录里还没有 `TabonieHost.exe`，自动调用 `build.ps1` 编译；
2. 调用 `install.ps1` 注册宿主（扩展 ID 已内置，不需要手工查找）。

脚本结束时会提示重启浏览器。下面是脚本实际做的事，供排查参考。

### 编译

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File build.ps1
```

产物为本目录下的 `TabonieHost.exe`。编译只依赖系统自带的 `csc.exe`
（.NET Framework 4.x），不需要安装任何构建工具。编译产物无需提交仓库。

### 扩展 ID

扩展 ID 已由仓库根目录 `manifest.json` 里的 `key` 固定为
`kjglbocjhgdcpjobifiplnefbbemiioo`。无论扩展是拖 zip 安装、加载已解压，
还是换到别的目录，ID 都不会变，因此 `install.ps1` 把它写成默认值，
不需要人工查找。若确实要换成别的 ID（例如改用应用商店版本），
可以显式传参覆盖：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File install.ps1 -ExtensionId <32位ID>
```

### 注册宿主（安装.cmd 会自动执行）

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File install.ps1
```

脚本会写入当前用户注册表（无需管理员权限）：

- `HKCU\Software\Google\Chrome\NativeMessagingHosts\com.me1dlinger.tabonie.host`
- `HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\com.me1dlinger.tabonie.host`
- `HKCU:\Software\Chromium\NativeMessagingHosts\com.me1dlinger.tabonie.host`
- `HKCU\Software\Microsoft\Internet Explorer\Main\FeatureControl\FEATURE_BROWSER_EMULATION`
  下的 `TabonieHost.exe = 11001`（IE11 边缘模式）

同时按 `host-manifest.json` 模板生成 `host-manifest.generated.json`，
写入扩展 ID 与本机 exe 绝对路径；模板本身保持干净，可直接入库。

### 重启浏览器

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

## 已知限制

- 多显示器使用不同缩放比例时，浏览器窗口跨屏移动的瞬间坐标可能有一帧误差，
  舞台页的下一次矩形上报会自动纠正。
- 页面内部跳转（点击链接）产生的导航不附加 `X-UA-Compatible` 请求头，
  这类页面由注册表设定的文档模式兜底；若站点自身强制声明了更低的兼容模式，
  文档模式以站点声明为准。
- IE 内核本身不支持现代 JavaScript 特性，复杂页面报错属于内核能力边界，
  与本宿主无关。
