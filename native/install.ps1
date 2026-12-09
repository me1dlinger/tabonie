# install.ps1 —— 注册 tabonie 本地宿主
#
# 用法：pwsh -File install.ps1 -ExtensionId <扩展ID>
#
# 做四件事（全部写入当前用户 HKCU，无需管理员权限）：
# 1. 基于 host-manifest.json 模板生成 host-manifest.generated.json
#    （写入真实扩展 ID 与本机 exe 绝对路径，模板本身保持干净、可直接入库）；
# 2. 在 Chrome 的 NativeMessagingHosts 下注册生成清单的绝对路径；
# 3. 在 Edge / Chromium 的同一位置各注册一份；
# 4. 写入 FEATURE_BROWSER_EMULATION，让 Trident 以 IE11 边缘模式渲染页面。
#
# 每一步写注册表 / 写文件之前都会先打印将要写入的键与值。

param(
    [string]$ExtensionId = ""
)

$ErrorActionPreference = "Stop"
$root = $PSScriptRoot
$hostName = "com.me1dlinger.tabonie.host"
$templatePath = Join-Path $root "host-manifest.json"
$manifestPath = Join-Path $root "host-manifest.generated.json"
$exePath = Join-Path $root "TabonieHost.exe"

if (-not (Test-Path $exePath)) {
    throw "未找到 TabonieHost.exe，请先运行：pwsh -File build.ps1"
}
if (-not (Test-Path $templatePath)) {
    throw "未找到 host-manifest.json 模板"
}

if ([string]::IsNullOrWhiteSpace($ExtensionId)) {
    Write-Host "缺少扩展 ID。获取方式："
    Write-Host "  1. 打开浏览器，地址栏输入 chrome://extensions（Edge 为 edge://extensions）"
    Write-Host "  2. 打开「开发者模式」"
    Write-Host "  3. 复制 tabonie 扩展的 ID（32 位字母）"
    Write-Host "  4. 重新运行：pwsh -File install.ps1 -ExtensionId <扩展ID>"
    exit 1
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
Write-Host "安装完成。若浏览器正在运行，请完全退出后重新打开再使用。"
