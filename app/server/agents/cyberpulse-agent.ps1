<#
CyberPulse inventory agent for Windows.

Reports what this computer runs (Windows build, installed programs, running
Docker containers) to CyberPulse once a day and at logon, so vulnerabilities
are checked against the versions really installed. Read-only: it changes
nothing on the computer except its own config, scheduled task and this script.

  # As Administrator:
  .\cyberpulse-agent.ps1 -Install -Url https://cyberpulse.example -Token cpi_... [-Type workstation|laptop|server] [-NoContainerPackages]
  .\cyberpulse-agent.ps1 -Update      # a newer script over the installed one: config and token stay
  .\cyberpulse-agent.ps1 -Print       # show the report that would be sent, send nothing
  .\cyberpulse-agent.ps1 -Run         # send now (the scheduled task does this daily)
  .\cyberpulse-agent.ps1 -Uninstall

Each running Docker container (Docker Desktop) is reported as its own asset:
the image's application and, for Linux containers, the packages inside it
(read with a read-only "docker exec"; -NoContainerPackages turns that off).
Docker Desktop runs only while someone is signed in: when it is not running
the report says nothing about containers, and none is taken as removed.

Needs: Windows PowerShell 5.1 or PowerShell 7. Outbound HTTPS to the CyberPulse URL only.
#>
[CmdletBinding(DefaultParameterSetName = 'Help')]
param(
  [Parameter(ParameterSetName = 'Install')][switch]$Install,
  [Parameter(ParameterSetName = 'Install', Mandatory = $true)][string]$Url,
  [Parameter(ParameterSetName = 'Install', Mandatory = $true)][string]$Token,
  [Parameter(ParameterSetName = 'Install')][ValidateSet('workstation', 'laptop', 'server')][string]$Type,
  [Parameter(ParameterSetName = 'Install')][switch]$NoContainerPackages,
  [Parameter(ParameterSetName = 'Update')][switch]$Update,
  [Parameter(ParameterSetName = 'Run')][switch]$Run,
  [Parameter(ParameterSetName = 'Print')][switch]$Print,
  [Parameter(ParameterSetName = 'Uninstall')][switch]$Uninstall
)

$ErrorActionPreference = 'Stop'
$AgentVersion = '1.1.0'
$InstallDir = Join-Path $env:ProgramFiles 'CyberPulse'
$DataDir = Join-Path $env:ProgramData 'CyberPulse'
$ConfFile = Join-Path $DataDir 'agent.json'
$TaskName = 'CyberPulse inventory agent'

function ConvertTo-Field {
  param([object]$Value)
  if ($null -eq $Value) { return '' }
  return (([string]$Value) -replace "[`t`r`n]", ' ').Trim()
}

function Line {
  param([object[]]$Fields)
  $clean = foreach ($f in $Fields) { ConvertTo-Field $f }
  return ($clean -join "`t")
}

function Test-Admin {
  $id = [Security.Principal.WindowsIdentity]::GetCurrent()
  return (New-Object Security.Principal.WindowsPrincipal($id)).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

# Always the 64-bit registry view: a 32-bit PowerShell would otherwise see
# WOW6432Node (no MachineGuid, no 64-bit programs).
function Get-Hklm {
  $view = if ([Environment]::Is64BitOperatingSystem) { [Microsoft.Win32.RegistryView]::Registry64 } else { [Microsoft.Win32.RegistryView]::Default }
  return [Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::LocalMachine, $view)
}

function Get-RegValue {
  param($Hive, [string]$Path, [string]$Name)
  $k = $Hive.OpenSubKey($Path)
  if ($null -eq $k) { return $null }
  try { return $k.GetValue($Name) } finally { $k.Close() }
}

# ------------------------------------------------------------------ Docker

# Runs inside each Linux container (POSIX sh, busybox-compatible): OS release
# and installed packages. Read-only. Same as the Linux agent's.
$ContainerScript = @'
if [ -r /etc/os-release ]; then
  . /etc/os-release
  printf 'cos\t%s\t%s\t%s\t%s\n' "$ID" "$ID_LIKE" "$VERSION_ID" "$PRETTY_NAME"
fi
if command -v dpkg-query >/dev/null 2>&1; then
  dpkg-query -W -f='${db:Status-Abbrev}\t${Package}\t${Version}\t${source:Package}\t${source:Version}\n' 2>/dev/null \
    | awk -F'\t' '$1 ~ /^ii/ { printf "cpkg\tdpkg\t%s\t%s\t%s\t%s\n", $2, $3, $4, $5 }'
elif command -v apk >/dev/null 2>&1; then
  apk list -I 2>/dev/null | awk '{
    full=$1; origin=$3; gsub(/[{}]/, "", origin);
    n=split(full, p, "-"); ver=p[n-1] "-" p[n]; name=p[1]; for (i=2; i<=n-2; i++) name=name "-" p[i];
    printf "cpkg\tapk\t%s\t%s\t%s\t%s\n", name, ver, origin, ver }'
elif command -v rpm >/dev/null 2>&1; then
  rpm -qa --qf 'cpkg\trpm\t%{NAME}\t%{VERSION}-%{RELEASE}\t%{NAME}\t%{VERSION}-%{RELEASE}\n' 2>/dev/null
fi
for b in node python3 php nginx java; do
  command -v "$b" >/dev/null 2>&1 || continue
  case "$b" in
    node) v=$(node --version 2>/dev/null) ;;
    python3) v=$(python3 --version 2>&1) ;;
    php) v=$(php -r 'echo PHP_VERSION;' 2>/dev/null) ;;
    nginx) v=$(nginx -v 2>&1) ;;
    java) v=$(java -version 2>&1 | head -n 1) ;;
  esac
  v=$(printf '%s' "$v" | grep -oE '[0-9]+(\.[0-9]+)+' | head -n 1)
  [ -n "$v" ] && printf 'cpkg\tbin\t%s\t%s\t%s\t%s\n' "$b" "$v" "$b" "$v"
done
'@

# docker.exe of Docker Desktop: on the PATH, or where Docker Desktop puts it
# (the PATH of SYSTEM may not have it).
function Find-Docker {
  $cmd = Get-Command docker.exe -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  foreach ($p in @((Join-Path $env:ProgramFiles 'Docker\Docker\resources\bin\docker.exe'), (Join-Path $env:ProgramFiles 'Docker\docker.exe'))) {
    if (Test-Path $p) { return $p }
  }
  return $null
}

# Runs docker with a time limit; optional text on stdin. Returns
# @{ Code; Out } (Code -1 = timed out or could not start).
function Invoke-Docker {
  param([string]$Exe, [string[]]$Arguments, [string]$StdIn = $null, [int]$TimeoutSec = 30)
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $Exe
  $psi.Arguments = ($Arguments | ForEach-Object { if ($_ -match '[\s"]') { '"' + ($_ -replace '"', '\"') + '"' } else { $_ } }) -join ' '
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.RedirectStandardInput = $true
  $psi.StandardOutputEncoding = [Text.Encoding]::UTF8
  try {
    $p = [System.Diagnostics.Process]::Start($psi)
  } catch {
    return @{ Code = -1; Out = '' }
  }
  $stdout = $p.StandardOutput.ReadToEndAsync()
  $null = $p.StandardError.ReadToEndAsync()
  if ($StdIn) {
    # LF only: the script runs in a Linux shell.
    $bytes = [Text.Encoding]::UTF8.GetBytes(($StdIn -replace "`r", ''))
    try { $p.StandardInput.BaseStream.Write($bytes, 0, $bytes.Length) } catch { }
  }
  try { $p.StandardInput.Close() } catch { }
  if (-not $p.WaitForExit($TimeoutSec * 1000)) {
    try { $p.Kill() } catch { }
    return @{ Code = -1; Out = '' }
  }
  $p.WaitForExit()
  return @{ Code = $p.ExitCode; Out = $stdout.Result }
}

# Running containers as report lines: "docker ok" first when the list could
# be read (the server then retires containers that stop showing up).
function Get-ContainerLines([bool]$packages) {
  $lines = New-Object System.Collections.Generic.List[string]
  $docker = Find-Docker
  if (-not $docker) { return $lines }
  # SYSTEM has no Docker context of its own: try the default engine, then
  # Docker Desktop's two named pipes.
  # (An empty array from an if expression would turn into $null: a flag.)
  $found = $false
  $hostArgs = @()
  $osType = ''
  foreach ($h in @('', 'npipe:////./pipe/docker_engine', 'npipe:////./pipe/dockerDesktopLinuxEngine')) {
    $a = @()
    if ($h) { $a = @('-H', $h) }
    $info = Invoke-Docker $docker ($a + @('info', '--format', '{{.OSType}}')) -TimeoutSec 20
    if ($info.Code -eq 0 -and $info.Out -and $info.Out.Trim()) { $found = $true; $hostArgs = $a; $osType = $info.Out.Trim(); break }
  }
  if (-not $found) { return $lines }
  $ps = Invoke-Docker $docker ($hostArgs + @('ps', '--format', '{{.Names}}{{"\t"}}{{.Image}}{{"\t"}}{{.ID}}')) -TimeoutSec 30
  if ($ps.Code -ne 0) { return $lines }
  $lines.Add((Line @('docker', 'ok')))
  $rows = @($ps.Out -split "`n" | ForEach-Object { $_.Trim("`r") } | Where-Object { $_ } | Select-Object -First 300)
  foreach ($row in $rows) {
    $f = $row -split "`t"
    if ($f.Count -lt 3) { continue }
    $name = $f[0]; $img = $f[1]; $cid = $f[2]
    $label = (Invoke-Docker $docker ($hostArgs + @('image', 'inspect', '--format', '{{index .Config.Labels "org.opencontainers.image.version"}}', $img)) -TimeoutSec 20).Out
    $label = if ($label) { $label.Trim() } else { '' }
    if ($label -eq '<no value>') { $label = '' }
    $lines.Add((Line @('container', $name, $img, $label, $cid)))
    # Packages only from Linux containers (Windows ones have no sh);
    # containers without a shell (distroless, scratch) just report nothing.
    if ($packages -and $osType -eq 'linux') {
      $r = Invoke-Docker $docker ($hostArgs + @('exec', '-i', $cid, 'sh')) -StdIn $ContainerScript -TimeoutSec 30
      foreach ($l in ($r.Out -split "`n")) {
        $parts = $l.Trim("`r") -split "`t"
        if (($parts[0] -eq 'cos' -or $parts[0] -eq 'cpkg') -and $parts.Count -ge 3) {
          $lines.Add((Line (@($parts[0], $name) + $parts[1..($parts.Count - 1)])))
        }
      }
    }
  }
  return $lines
}

# ------------------------------------------------------------------ report

function Get-Report([string]$type, [bool]$containerPackages = $true) {
  $hklm = Get-Hklm
  $out = New-Object System.Collections.Generic.List[string]
  $out.Add((Line @('agent', $AgentVersion)))
  $out.Add((Line @('host', $env:COMPUTERNAME)))
  try { $out.Add((Line @('fqdn', [System.Net.Dns]::GetHostEntry('').HostName))) } catch { }

  # Only a hash of the machine GUID leaves the computer.
  $guid = Get-RegValue $hklm 'SOFTWARE\Microsoft\Cryptography' 'MachineGuid'
  if (-not $guid) { $guid = (Get-CimInstance Win32_ComputerSystemProduct).UUID }
  if (-not $guid) { $guid = $env:COMPUTERNAME }
  $sha = [System.Security.Cryptography.SHA256]::Create()
  $hash = ($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes("cyberpulse:$guid")) | ForEach-Object { $_.ToString('x2') }) -join ''
  $out.Add((Line @('machine', $hash)))

  $os = Get-CimInstance Win32_OperatingSystem
  $cs = Get-CimInstance Win32_ComputerSystem
  if (-not $type) {
    if ($os.ProductType -ne 1) { $type = 'server' }
    else {
      $chassis = @((Get-CimInstance Win32_SystemEnclosure).ChassisTypes)
      $type = if ($chassis | Where-Object { $_ -in 8, 9, 10, 14, 31, 32 }) { 'laptop' } else { 'workstation' }
    }
  }
  $out.Add((Line @('type', $type)))

  # Microsoft states affected ranges as full builds: 10.0.<build>.<UBR>.
  $cvPath = 'SOFTWARE\Microsoft\Windows NT\CurrentVersion'
  $build = "10.0.$(Get-RegValue $hklm $cvPath 'CurrentBuild').$(Get-RegValue $hklm $cvPath 'UBR')"
  $out.Add((Line @('winos', $os.Caption, $build)))
  $out.Add((Line @('vendor', $cs.Manufacturer)))
  $out.Add((Line @('model', $cs.Model)))

  try {
    Get-NetIPAddress -ErrorAction Stop |
      Where-Object { $_.IPAddress -notmatch '^(127\.|169\.254\.|::1$|fe80:)' -and $_.InterfaceAlias -notmatch 'vEthernet|VirtualBox|VMware|Loopback|WSL|Hyper-V' } |
      Select-Object -First 16 |
      ForEach-Object { $out.Add((Line @('ip', $_.IPAddress))) }
  } catch { }

  $seen = @{}
  foreach ($path in @('SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall', 'SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall')) {
    $root = $hklm.OpenSubKey($path)
    if ($null -eq $root) { continue }
    foreach ($sub in $root.GetSubKeyNames()) {
      $k = $root.OpenSubKey($sub)
      if ($null -eq $k) { continue }
      try {
        $name = $k.GetValue('DisplayName')
        if (-not $name -or $k.GetValue('ParentKeyName')) { continue }
        $ver = $k.GetValue('DisplayVersion')
        $id = "$name|$ver"
        if (-not $seen.ContainsKey($id)) {
          $seen[$id] = $true
          $out.Add((Line @('app', $name, $ver, $k.GetValue('Publisher'))))
        }
      } finally { $k.Close() }
    }
    $root.Close()
  }
  $hklm.Close()
  try { foreach ($l in (Get-ContainerLines $containerPackages)) { $out.Add($l) } } catch { }
  return ($out -join "`n") + "`n"
}

function Send-Report {
  if (-not (Test-Path $ConfFile)) { throw "Not installed: $ConfFile missing (run -Install first)" }
  $conf = Get-Content $ConfFile -Raw | ConvertFrom-Json
  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
  $packages = -not ($conf.PSObject.Properties.Name -contains 'containerPackages' -and $conf.containerPackages -eq $false)
  $body = [Text.Encoding]::UTF8.GetBytes((Get-Report $conf.type $packages))
  $uri = ($conf.url.TrimEnd('/')) + '/api/inventory/report'
  $attempt = 0
  while ($true) {
    try {
      $r = Invoke-RestMethod -Method Post -Uri $uri -Body $body -ContentType 'text/plain; charset=utf-8' `
        -Headers @{ Authorization = "Bearer $($conf.token)" } -TimeoutSec 120 -UseBasicParsing
      Write-Output ("CyberPulse: asset '{0}', {1} technologies, {2} containers" -f $r.asset, $r.technologies, $r.containers)
      return
    } catch {
      $attempt++
      if ($attempt -ge 3) { throw }
      Start-Sleep -Seconds 30
    }
  }
}

function Install-Agent {
  if (-not (Test-Admin)) { throw 'Run PowerShell as Administrator to install.' }
  if ($Url -notmatch '^https://') { throw '-Url must be the https:// address of CyberPulse' }
  if ($Token -notmatch '^cpi_[A-Za-z0-9_-]{40,60}$') { throw '-Token must be an inventory token (cpi_...)' }

  New-Item -ItemType Directory -Force -Path $InstallDir, $DataDir | Out-Null
  $script = Join-Path $InstallDir 'cyberpulse-agent.ps1'
  Copy-Item -Path $PSCommandPath -Destination $script -Force

  # The config holds the token: SYSTEM and Administrators only, set BEFORE
  # the file is written. Well-known SIDs, not names: group names are
  # localised ("Administradores", "Administrateurs"...).
  $acl = New-Object System.Security.AccessControl.DirectorySecurity
  $acl.SetAccessRuleProtection($true, $false)
  foreach ($sid in @('S-1-5-18', 'S-1-5-32-544')) {
    $who = New-Object System.Security.Principal.SecurityIdentifier($sid)
    $acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($who, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')))
  }
  Set-Acl -Path $DataDir -AclObject $acl
  @{ url = $Url.TrimEnd('/'); token = $Token; type = $Type; containerPackages = (-not $NoContainerPackages) } | ConvertTo-Json | Set-Content -Path $ConfFile -Encoding UTF8

  Register-AgentTask $script
  Write-Output "Installed: scheduled task '$TaskName' (daily and at logon). Sending the first report..."
  Send-Report
}

# Daily, and 15 minutes after someone signs in (Docker Desktop is only up
# then). As SYSTEM, which alone can read the token.
function Register-AgentTask([string]$script) {
  $action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$script`" -Run"
  $start = (Get-Date).Date.AddHours(9).AddMinutes((Get-Random -Minimum 0 -Maximum 120))
  $daily = New-ScheduledTaskTrigger -Daily -At $start
  $logon = New-ScheduledTaskTrigger -AtLogOn
  $logon.Delay = 'PT15M'
  $settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 30)
  $system = (New-Object System.Security.Principal.SecurityIdentifier('S-1-5-18')).Translate([System.Security.Principal.NTAccount]).Value
  $principal = New-ScheduledTaskPrincipal -UserId $system -LogonType ServiceAccount -RunLevel Highest
  Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger @($daily, $logon) -Settings $settings -Principal $principal -Force | Out-Null
}

# This (newer) script over the installed one; the config and token stay.
function Update-Agent {
  if (-not (Test-Admin)) { throw 'Run PowerShell as Administrator to update.' }
  if (-not (Test-Path $ConfFile)) { throw "Not installed: $ConfFile missing (use -Install with a token)" }
  $script = Join-Path $InstallDir 'cyberpulse-agent.ps1'
  if ((Resolve-Path $PSCommandPath).Path -ne (Join-Path (Resolve-Path $InstallDir).Path 'cyberpulse-agent.ps1')) {
    Copy-Item -Path $PSCommandPath -Destination $script -Force
  }
  Register-AgentTask $script
  Write-Output "Updated to $AgentVersion (config and token kept). Sending a report..."
  Send-Report
}

function Uninstall-Agent {
  if (-not (Test-Admin)) { throw 'Run PowerShell as Administrator to uninstall.' }
  Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
  Remove-Item -Recurse -Force -ErrorAction SilentlyContinue $DataDir, $InstallDir
  Write-Output 'CyberPulse agent removed. The asset stays in CyberPulse until you delete it there.'
}

switch ($PSCmdlet.ParameterSetName) {
  'Install' { Install-Agent }
  'Update' { Update-Agent }
  'Run' { Send-Report }
  'Print' { Get-Report $null $true }
  'Uninstall' { Uninstall-Agent }
  default { Get-Help $PSCommandPath; exit 1 }
}
