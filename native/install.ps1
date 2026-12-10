# install.ps1 —— 注册 tabonie 本地宿主
#
# 用法：直接运行即可，无需参数。
#   双击同目录的 install.cmd（推荐，自动绕过执行策略）
#   或：powershell -NoProfile -ExecutionPolicy Bypass -File install.ps1
#
# 扩展 ID 已按 manifest.json 的 key 固定下来，所以这里写成默认值：
# 无论扩展是拖 zip 装、加载已解压还是换目录，ID 都不变，不需要人工查。
#
# 做四件事（全部写入当前用户 HKCU，无需管理员权限）：
# 1. 基于 host-manifest.json 模板生成 host-manifest.generated.json
#    （写入扩展 ID 与本机 exe 绝对路径，模板本身保持干净、可直接入库）；
# 2. 在 Chrome 的 NativeMessagingHosts 下注册生成清单的绝对路径；
# 3. 在 Edge / Chromium 的同一位置各注册一份；
# 4. 写入 FEATURE_BROWSER_EMULATION，让 Trident 以 IE11 边缘模式渲染页面。

param(
    [string]$ExtensionId = "kjglbocjhgdcpjobifiplnefbbemiioo"
)

$ErrorActionPreference = "Stop"
$root = $PSScriptRoot
$hostName = "com.me1dlinger.tabonie.host"
$templatePath = Join-Path $root "host-manifest.json"
$manifestPath = Join-Path $root "host-manifest.generated.json"
$exePath = Join-Path $root "TabonieHost.exe"

if (-not (Test-Path $exePath)) {
    throw "未找到 TabonieHost.exe，请先运行同目录的 build.ps1（或双击 install.cmd）"
}
if (-not (Test-Path $templatePath)) {
    throw "未找到 host-manifest.json 模板"
}

if ([string]::IsNullOrWhiteSpace($ExtensionId)) {
    throw "扩展 ID 为空；正常情况下不应出现，请重新下载安装包"
}

$ExtensionId = $ExtensionId.Trim().ToLowerInvariant()
if ($ExtensionId -notmatch '^[a-p]{32}$') {
    throw "扩展 ID 格式不正确：应为 32 位 a 到 p 的字母"
}

# ------------------------------------------------- 1) 生成实例清单
$origin = "chrome-extension://$ExtensionId/"
$text = [System.IO.File]::ReadAllText($templatePath)

$updated = [regex]::Replace($text, '"allowed_origins"\s*:\s*\[[^\]]*\]',
    ('"allowed_origins": ["' + $origin + '"]'))
if ($updated -eq $text) {
    throw "host-manifest.json 模板中未找到 allowed_origins 字段"
}

# 宿主可执行文件路径必须写成绝对路径：浏览器对相对 path 的解析在不同版本上不一致，
# 一旦解析失败只会报「无法连接宿主」，排查成本很高。
$updated = [regex]::Replace($updated, '"path"\s*:\s*"[^"]*"',
    ('"path": "' + ($exePath -replace '\\', '\\') + '"'))

Write-Host "将生成实例清单：$manifestPath"
Write-Host "  allowed_origins = [$origin]"
Write-Host "  path            = $exePath"
[System.IO.File]::WriteAllText($manifestPath, $updated, (New-Object System.Text.UTF8Encoding($false)))

# ------------------------------------------------- 2) Native Messaging 注册
$targets = @(
    "HKCU:\Software\Google\Chrome\NativeMessagingHosts",
    "HKCU:\Software\Microsoft\Edge\NativeMessagingHosts",
    "HKCU:\Software\Chromium\NativeMessagingHosts"
)
foreach ($base in $targets) {
    $keyPath = "$base\$hostName"
    Write-Host "将写入注册表：$keyPath"
    Write-Host "  (默认) = $manifestPath"
    if (-not (Test-Path $keyPath)) {
        New-Item -Path $keyPath -Force | Out-Null
    }
    Set-Item -Path $keyPath -Value $manifestPath
}

# ------------------------------------------------- 3) IE11 文档模式注册
# FEATURE_BROWSER_EMULATION 缺省时 Trident 以 IE7 模式解析页面，
# 11001 强制 IE11 边缘模式。值名必须与可执行文件名一致。
$emulationPath = "HKCU:\Software\Microsoft\Internet Explorer\Main\FeatureControl\FEATURE_BROWSER_EMULATION"
Write-Host "将写入注册表：$emulationPath"
Write-Host "  TabonieHost.exe = 11001 (DWORD)"
if (-not (Test-Path $emulationPath)) {
    New-Item -Path $emulationPath -Force | Out-Null
}
New-ItemProperty -Path $emulationPath -Name "TabonieHost.exe" -Value 11001 -PropertyType DWord -Force | Out-Null

Write-Host ""
Write-Host "安装完成。"
Write-Host ""
Write-Host "接下来："
Write-Host "  1. 打开 chrome://extensions（Edge 为 edge://extensions），把 tabonie 的 zip 拖进去，"
Write-Host "     或点「加载已解压的扩展程序」选择解压出来的目录"
Write-Host "  2. 完全退出浏览器（任务管理器确认没有残留进程），再重新打开"
Write-Host ""
Write-Host "扩展 ID 固定为：$ExtensionId"
Write-Host "若浏览器已经在运行，必须先重启，否则读不到本地服务。"
