$desktop = [Environment]::GetFolderPath("Desktop")
$chrome = @(
  "$env:ProgramFiles\Google\Chrome\Application\chrome.exe",
  "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe",
  "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe"
) | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $chrome) { Write-Host "Google Chrome was not found. Install Chrome first, then run Setup again."; Read-Host "Press Enter"; exit }

$shell = New-Object -ComObject WScript.Shell

# Shortcut 1: Chrome that is not slowed down when Windows thinks it is hidden
$s = $shell.CreateShortcut("$desktop\1 - Start Chrome for Leads.lnk")
$s.TargetPath = $chrome
$s.Arguments = "--disable-background-timer-throttling --disable-renderer-backgrounding --disable-backgrounding-occluded-windows --disable-features=CalculateNativeWinOcclusion,IntensiveWakeUpThrottling"
$s.IconLocation = "$chrome,0"
$s.Save()

# Shortcut 2: leave the VPS running (always opens as administrator)
$p = "$desktop\2 - Disconnect and keep running.lnk"
$d = $shell.CreateShortcut($p)
$d.TargetPath = "$env:windir\System32\cmd.exe"
$d.Arguments = '/c for /f "skip=1 tokens=3" %s in (''query user %USERNAME%'') do %windir%\System32\tscon.exe %s /dest:console'
$d.IconLocation = "$env:windir\System32\shell32.dll,27"
$d.Save()
$b = [IO.File]::ReadAllBytes($p); $b[0x15] = $b[0x15] -bor 0x20; [IO.File]::WriteAllBytes($p, $b)

# Never lock the screen or turn it off
powercfg /change monitor-timeout-ac 0 | Out-Null
powercfg /change standby-timeout-ac 0 | Out-Null
Set-ItemProperty "HKCU:\Control Panel\Desktop" ScreenSaveActive 0 -ErrorAction SilentlyContinue

Write-Host ""
Write-Host "Done. Two shortcuts were added to your Desktop:"
Write-Host "  1 - Start Chrome for Leads   (close other Chrome windows first)"
Write-Host "  2 - Disconnect and keep running   (use this instead of closing Remote Desktop)"
Read-Host "Press Enter to finish"
