# 生成 Releases 发布包
#
# 约定：
#   - 不含游戏程序集（版权）：排除所有与游戏 Managed 目录哈希一致的文件
#   - 不含运行时产出（search-out / out / *.log / *.csv / game-dir.txt）
#   - DspPlan 只保留 win-x64 的 OR-Tools 原生库（去掉 linux/osx，省约 255MB）
#   - 输出 dist\dsp-<version>-win-x64.zip
#
# 用法：
#   pwsh -File src\scripts\pack-release.ps1
#   pwsh -File src\scripts\pack-release.ps1 -GameDir "D:\...\Dyson Sphere Program" -SkipBuild

[CmdletBinding()]
param(
    [string]$GameDir = '',
    [switch]$SkipBuild,
    [string]$OutDir = ''
)

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch { }

$ScriptDir = $PSScriptRoot                       # dsp\src\scripts
$SrcRoot   = Split-Path -Parent $ScriptDir       # dsp\src
$DspRoot   = Split-Path -Parent $SrcRoot         # dsp

# ---------- 版本号（唯一源头：Directory.Build.props） ----------
$DspVersion = $null
$propsPath  = Join-Path $DspRoot 'Directory.Build.props'
if (Test-Path $propsPath) {
    $x = [xml](Get-Content $propsPath -Raw)
    $n = $x.Project.PropertyGroup.ChildNodes | Where-Object { $_.Name -eq 'DspVersion' } | Select-Object -First 1
    if ($n -and $n.InnerText) { $DspVersion = $n.InnerText.Trim() }
}
if (-not $DspVersion) { throw "无法从 Directory.Build.props 读取 DspVersion" }

# ---------- 游戏目录 ----------
if (-not $GameDir) { $GameDir = $env:DSP_GAME_DIR }
if (-not $GameDir) { throw "需要游戏目录：-GameDir 或环境变量 DSP_GAME_DIR" }
$Managed = Join-Path $GameDir 'DSPGAME_Data\Managed'
if (-not (Test-Path (Join-Path $Managed 'Assembly-CSharp.dll'))) {
    throw "游戏目录无效：$Managed 下缺少 Assembly-CSharp.dll"
}
$env:DSP_GAME_DIR = $GameDir

if (-not $OutDir) { $OutDir = Join-Path $DspRoot 'dist' }
$Stage = Join-Path $OutDir "dsp-$DspVersion-win-x64"

Write-Host "版本    : $DspVersion"
Write-Host "游戏目录: $GameDir"
Write-Host "输出    : $Stage"

# ---------- 构建 ----------
if (-not $SkipBuild) {
    $msb = & "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe" -latest -products * `
        -requires Microsoft.Component.MSBuild -find 'MSBuild\**\Bin\MSBuild.exe' 2>$null | Select-Object -First 1
    if (-not $msb) { throw "找不到 MSBuild（需要 Visual Studio 2022）" }
    Write-Host "`n[构建] 解决方案 Debug"
    & $msb (Join-Path $SrcRoot 'DspSearcher.sln') /t:Build /p:Configuration=Debug /v:m /nologo
    if ($LASTEXITCODE -ne 0) { throw "解决方案构建失败" }
    Write-Host "[构建] DspPlan Release"
    & $msb (Join-Path $SrcRoot 'DspPlan\DspPlan.csproj') /t:Build /p:Configuration=Release /v:m /nologo
    if ($LASTEXITCODE -ne 0) { throw "DspPlan 构建失败" }
}

# ---------- 清理暂存 ----------
if (Test-Path $Stage) { Remove-Item $Stage -Recurse -Force }
New-Item -ItemType Directory -Path $Stage -Force | Out-Null

# ---------- 游戏程序集哈希（用于剔除） ----------
Write-Host "`n[收集] 游戏程序集哈希"
$gameHashes = @{}
Get-ChildItem $Managed -Filter '*.dll' -File | ForEach-Object {
    $gameHashes[$_.Name] = (Get-FileHash $_.FullName -Algorithm SHA256).Hash
}
Write-Host "  $(($gameHashes.Keys | Measure-Object).Count) 个 DLL 参与比对"

# 复制文件树，剔除游戏 DLL 与运行时产出
function Copy-Tree {
    param([string]$Src, [string]$DstRel, [string[]]$ExcludeDirs = @(), [string[]]$ExcludeFiles = @())

    $added = 0; $skipped = 0
    Get-ChildItem $Src -Recurse -File | ForEach-Object {
        $rel = $_.FullName.Substring($Src.Length).TrimStart('\')
        $top = ($rel -split '\\')[0]
        if ($ExcludeDirs -contains $top) { $skipped++; return }
        if ($ExcludeFiles -contains $_.Name) { $skipped++; return }
        if ($_.Extension -eq '.dll' -and $gameHashes.ContainsKey($_.Name)) {
            if ($gameHashes[$_.Name] -eq (Get-FileHash $_.FullName -Algorithm SHA256).Hash) {
                $skipped++; return   # 来自游戏的程序集，版权原因剔除
            }
        }
        # 跳过运行期产物（注意：data\*.csv 是随程序发布的数据表，不能按后缀一刀切）
        if ($_.Extension -in '.pdb', '.log') { $skipped++; return }
        if ($_.Name -match '^(headless-search|search-net8|dyson-diag|hive-diag)\.' ) { $skipped++; return }
        if ($_.Name -eq '_cosmic.json') { $skipped++; return }
        if ($rel -match '^(game-dir|e|err|err2|err3|o|out|out2|out3)\.txt$') { $skipped++; return }

        $dst = Join-Path (Join-Path $Stage $DstRel) $rel
        New-Item -ItemType Directory -Path (Split-Path -Parent $dst) -Force | Out-Null
        Copy-Item $_.FullName $dst -Force
        $added++
    }
    Write-Host ("  {0,-12} +{1,4} 文件  (跳过 {2})" -f $DstRel, $added, $skipped)
}

Write-Host "`n[复制] 程序与数据"
Copy-Tree -Src (Join-Path $SrcRoot 'DspSearcher\bin\Debug\net48') -DstRel 'DspSearcher' `
          -ExcludeDirs @('search-out')
Copy-Tree -Src (Join-Path $SrcRoot 'DspSave\bin\Debug\net8.0') -DstRel 'DspSave'
Copy-Tree -Src (Join-Path $SrcRoot 'DspView\bin\Debug\net8.0') -DstRel 'DspView'
Copy-Tree -Src (Join-Path $SrcRoot 'DspFastScan\bin\Debug\net8.0') -DstRel 'DspFastScan'
Copy-Tree -Src (Join-Path $SrcRoot 'DspPlan\bin\Release\net8.0') -DstRel 'DspPlan' `
          -ExcludeDirs @('out')

# DspPlan：只留 Windows 原生库（runtimes 下除去非 win 平台）
$rt = Join-Path $Stage 'DspPlan\runtimes'
if (Test-Path $rt) {
    $removed = 0
    Get-ChildItem $rt -Directory | Where-Object { $_.Name -ne 'win-x64' } | ForEach-Object {
        $sz = (Get-ChildItem $_.FullName -Recurse -File | Measure-Object Length -Sum).Sum
        Remove-Item $_.FullName -Recurse -Force
        $removed += $sz
    }
    Write-Host ("  {0,-12} 移除非 Windows 原生库 {1:N0} MB" -f 'runtimes', ($removed / 1MB))
}

# ---------- 脚本与文档 ----------
Write-Host "`n[复制] 脚本与文档"
$scriptsDst = Join-Path $Stage 'scripts'
New-Item -ItemType Directory -Path $scriptsDst -Force | Out-Null
Copy-Item (Join-Path $ScriptDir 'DSP.bat') $scriptsDst -Force
Copy-Item (Join-Path $ScriptDir 'dsp.ps1') $scriptsDst -Force
Copy-Item (Join-Path $DspRoot 'CHANGELOG.md') $Stage -Force
Copy-Item (Join-Path $DspRoot 'LICENSE') $Stage -Force
# 发布包形态下 dsp.ps1 从包根 version.txt 读版本号（开发态读 Directory.Build.props）
[System.IO.File]::WriteAllText((Join-Path $Stage 'version.txt'), $DspVersion,
    (New-Object System.Text.UTF8Encoding($false)))
# 注意：README.md 与 docs\*.md 是开发文档，不随发布包分发
Write-Host "  scripts/bat+ps1, CHANGELOG, LICENSE, version.txt"

# ---------- 发布说明 ----------
$releaseNotes = @"
DSP 星系浏览器 / 规划器  v$DspVersion
=====================================

## 本包不包含游戏程序集（重要）

出于版权原因，本发布包**不含** Assembly-CSharp.dll 及 UnityEngine.* 等游戏文件。
首次使用需指向你自己已安装的《戴森球计划》：

  游戏目录形如： <Steam 库>\steamapps\common\Dyson Sphere Program
  其下应有：     DSPGAME_Data\Managed\Assembly-CSharp.dll

配置方式（任选其一）：

  1) 运行   DspSearcher\DspSearcher.exe --set-game-dir "<游戏目录>"
     会写入 DspSearcher\game-dir.txt，之后无需再配

  2) 设置环境变量 DSP_GAME_DIR 指向游戏目录

  3) 手动在 DspSearcher\ 下新建 game-dir.txt，第一行写游戏目录

程序也会自动在常见 Steam 安装位置查找（C/D/E/F/G:\software\Steam、SteamLibrary 等）。
仍找不到时会给出完整指引，不会直接崩溃。

## 目录

  DspSearcher\   net48 x86  精算 / 全空间搜索 / 单种子 galaxy.json（必须 x86 对齐游戏浮点）
  DspSave\       net8 x64   存档解析 / 融合 / --cosmic（大档专用，900MB+ 走这个）
  DspFastScan\   net8 x64   快筛引擎，结果交 DspSearcher 精算接力
  DspPlan\       net8 x64   规划器（已裁剪为非 Windows 原生库）
  DspView\       net8 x64   网页渲染 + 本地服务
  scripts\       DSP.bat / dsp.ps1 双击菜单与子命令

   注意：每个 exe 以自身目录为工作目录（依赖 prototypes\ 与 data\），
   手动调用时先 cd 到对应目录。

## 快速开始

  1) 配置游戏目录（见上，只需一次）
  2) 双击 scripts\DSP.bat 进菜单，选 1) 初始生成
  3) 选 2) 规划、3) 存档融合
  4) 选 4) 启动网页   浏览器打开 http://localhost:8765/

或走子命令：

  scripts\dsp.ps1 init  84272982 -Mult 0.1
  scripts\dsp.ps1 plan  84272982 -Seconds 300
  scripts\dsp.ps1 merge 84272982 -Save "982-Z01-143.dsv"
  scripts\dsp.ps1 serve 84272982

## 环境要求

  - Windows 10/11 x64
  - .NET 8 桌面运行时（DspSave/DspView/DspFastScan/DspPlan 需要）
  - .NET Framework 4.8（DspSearcher，Win10 1803+ 自带）

## 变更

见 CHANGELOG.md。
"@
$releaseNotesPath = Join-Path $Stage '使用说明.txt'
[System.IO.File]::WriteAllText($releaseNotesPath, $releaseNotes, (New-Object System.Text.UTF8Encoding($false)))

# ---------- 打 zip ----------
$zipPath = Join-Path $OutDir "dsp-$DspVersion-win-x64.zip"
if (Test-Path $zipPath) { Remove-Item $zipPath -Force }

Write-Host "`n[打包] $zipPath"
Add-Type -AssemblyName System.IO.Compression.FileSystem
[System.IO.Compression.ZipFile]::CreateFromDirectory($Stage, $zipPath, [System.IO.Compression.CompressionLevel]::Optimal, $true)

$zipItem = Get-Item $zipPath
$stageSize = (Get-ChildItem $Stage -Recurse -File | Measure-Object Length -Sum).Sum

# ---------- 汇总 ----------
Write-Host "`n========== 完成 =========="
Write-Host ("暂存目录 : {0}  ({1:N1} MB)" -f $Stage, ($stageSize / 1MB))
Write-Host ("压缩包   : {0}  ({1:N1} MB)" -f $zipPath, ($zipItem.Length / 1MB))
Write-Host "`n各目录体积："
Get-ChildItem $Stage -Directory | ForEach-Object {
    $s = (Get-ChildItem $_.FullName -Recurse -File | Measure-Object Length -Sum)
    Write-Host ("  {0,-14} {1,8:N1} MB  {2,4} files" -f $_.Name, ($s.Sum / 1MB), $s.Count)
}

# 校验：确认不含游戏程序集
Write-Host "`n[校验] 游戏程序集泄露检查"
$leaked = @()
Get-ChildItem $Stage -Recurse -File -Filter '*.dll' | ForEach-Object {
    if ($gameHashes.ContainsKey($_.Name) -and $gameHashes[$_.Name] -eq (Get-FileHash $_.FullName -Algorithm SHA256).Hash) {
        $leaked += $_.FullName.Replace($Stage, '')
    }
}
if ($leaked.Count -gt 0) {
    Write-Host "  [X] 发现 $($leaked.Count) 个游戏程序集！" -ForegroundColor Red
    $leaked | Select-Object -First 10 | ForEach-Object { Write-Host "      $_" -ForegroundColor Red }
    throw "发布包包含游戏程序集，已中止"
} else {
    Write-Host "  [OK] 未包含任何游戏程序集" -ForegroundColor Green
}
