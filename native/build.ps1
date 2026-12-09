# build.ps1 —— 编译 tabonie 本地宿主
#
# 用法：pwsh -File build.ps1
# 产物：本目录下的 TabonieHost.exe（编译产物不出本目录，无需提交仓库）。
#
# 说明：
# - csc.exe 随 .NET Framework 4.x 附带，无需安装任何构建工具或 NuGet 依赖；
# - /warnaserror+ 把警告当错误，保证交付的产物零警告；
# - app.manifest 通过 /win32manifest 嵌入，声明 PerMonitorV2 DPI 感知与 asInvoker。

$ErrorActionPreference = "Stop"
$root = $PSScriptRoot

$csc = Join-Path $env:windir "Microsoft.NET\Framework64\v4.0.30319\csc.exe"
if (-not (Test-Path $csc)) {
    $csc = Join-Path $env:windir "Microsoft.NET\Framework\v4.0.30319\csc.exe"
}
if (-not (Test-Path $csc)) {
    throw "未找到 csc.exe，请确认已安装 .NET Framework 4.x"
}

$source = Join-Path $root "TabonieHost.cs"
$manifest = Join-Path $root "app.manifest"
$output = Join-Path $root "TabonieHost.exe"

if (-not (Test-Path $source)) { throw "未找到源文件：$source" }
if (-not (Test-Path $manifest)) { throw "未找到清单文件：$manifest" }

$arguments = @(
    "/nologo",
    "/target:winexe",
    "/platform:anycpu",
    "/optimize+",
    "/warn:4",
    "/warnaserror+",
    "/r:System.dll",
    "/r:System.Drawing.dll",
    "/r:System.Windows.Forms.dll",
    "/r:System.Web.Extensions.dll",
    "/win32manifest:$manifest",
    "/out:$output",
    $source
)

Write-Host "编译中：$source"
& $csc @arguments
if ($LASTEXITCODE -ne 0) {
    throw "编译失败（exit $LASTEXITCODE）"
}

Write-Host "编译完成：$output"
