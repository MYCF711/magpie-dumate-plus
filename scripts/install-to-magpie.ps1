# DuMate 插件安装/回滚（lead 验收后执行；备份 → 替换 → 复验）
# 用法: powershell -NoProfile -File scripts/install-to-magpie.ps1 [-Rollback]
param([switch]$Rollback)
$ErrorActionPreference = "Continue"
$cfg = "$env:USERPROFILE\.config\magpie"
$stamp = Get-Date -Format "yyyyMMdd-HHmmss"
$bak = "$cfg\backup\dumate-native-$stamp"
# 安装源：GitHub 仓库（跟随默认分支 HEAD；bump version 才会真取到新版，见 AGENTS 坑 10）
$pluginSpec = "github:MYCF711/magpie-dumate-plus"
$oldSpec = "github:R227BOUT/magpie-dumate"
$oldName = "magpie-dumate"
$newName = "magpie-dumate-plus"

function Verify-Magpie {
  $code = & curl.exe -s -o NUL -w "%{http_code}" http://127.0.0.1:3425/v1/models
  if ($code -ne "200") { throw "magpie /v1/models 返回 $code（必须 200）" }
  Write-Output "magpie /v1/models = 200 OK"
}

if ($Rollback) {
  $latest = Get-ChildItem "$cfg\backup" -Directory -Filter "dumate-native-*" | Sort-Object Name -Descending | Select-Object -First 1
  if (-not $latest) { throw "没有可回滚的备份" }
  & magpie plugin rm $newName 2>&1 | Out-Null
  Copy-Item "$($latest.FullName)\plugins.json" "$cfg\plugins.json" -Force
  Copy-Item "$($latest.FullName)\plugin-providers.json" "$cfg\plugin-providers.json" -Force
  & magpie plugin add $oldSpec 2>&1 | Out-Null
  Verify-Magpie
  Write-Output "已回滚到 $oldSpec（备份: $($latest.FullName)）"
  exit 0
}

# 安装前备份
New-Item -ItemType Directory -Force -Path $bak | Out-Null
Copy-Item "$cfg\plugins.json" "$bak\plugins.json"
Copy-Item "$cfg\plugin-providers.json" "$bak\plugin-providers.json"
Write-Output "备份: $bak"

# 移除旧 dumate 插件（provider id 冲突），装新的本地目录
& magpie plugin rm $oldName 2>&1 | ForEach-Object { Write-Output "rm: $_" } ; $global:LASTEXITCODE = 0
& magpie plugin add $pluginSpec 2>&1 | ForEach-Object { Write-Output "add: $_" }
# 确保宿主每日签到调度对 dumate 开启（pluginCheckins 映射）
$settingsPath = "$cfg\settings.json"
$settings = Get-Content $settingsPath -Raw | ConvertFrom-Json
if (-not $settings.pluginCheckins) { $settings | Add-Member -NotePropertyName pluginCheckins -NotePropertyValue ([pscustomobject]@{}) }
if ($settings.pluginCheckins.PSObject.Properties.Name -notcontains "dumate") {
  Copy-Item $settingsPath "$bak\settings.json"
  $settings.pluginCheckins | Add-Member -NotePropertyName dumate -NotePropertyValue $true
  $settings | ConvertTo-Json -Depth 64 | Set-Content $settingsPath -Encoding UTF8
  Write-Output "pluginCheckins.dumate = true（已备份 settings.json）"
}
Start-Sleep 3
Verify-Magpie
$models = & curl.exe -s http://127.0.0.1:3425/v1/models | ConvertFrom-Json
$dumate = @($models.data | Where-Object { $_.id -like "dumate/*" })
Write-Output "dumate 模型数: $($dumate.Count)"
if ($dumate.Count -lt 1) { throw "dumate 模型未出现，请检查插件日志或回滚: -Rollback" }
# 复验 pluginCheckins 是否被宿主重写（若被覆盖，提示用户在设置 UI 打开每日签到）
$s2 = Get-Content $settingsPath -Raw | ConvertFrom-Json
if ($s2.pluginCheckins.dumate -ne $true) { Write-Output "注意: pluginCheckins.dumate 被宿主重写，请在 magpie 设置 UI 打开 dumate 的每日签到" }
Write-Output "安装完成。回滚: powershell -NoProfile -File scripts/install-to-magpie.ps1 -Rollback"