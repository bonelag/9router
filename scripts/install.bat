@echo off
setlocal
set "NINEROUTER_INSTALLER=%~f0"

powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -Command ^
  "$source = Get-Content -Raw -LiteralPath $env:NINEROUTER_INSTALLER;" ^
  "$marker = '# POWERSHELL_INSTALLER';" ^
  "$offset = $source.LastIndexOf($marker);" ^
  "if ($offset -lt 0) { throw 'Embedded installer was not found.' };" ^
  "Invoke-Expression $source.Substring($offset + $marker.Length)"

exit /b %errorlevel%

# POWERSHELL_INSTALLER
$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

function Write-Step([string]$Message) {
  Write-Host "==> $Message" -ForegroundColor Cyan
}

function Resolve-FullExpandedPath([string]$Path) {
  return [IO.Path]::GetFullPath(
    [Environment]::ExpandEnvironmentVariables($Path.Trim().Trim('"'))
  )
}

function Test-9RouterPath([string]$Path) {
  if ([string]::IsNullOrWhiteSpace($Path)) {
    return $false
  }

  try {
    $resolved = Resolve-FullExpandedPath $Path
    $cliPath = Join-Path $resolved "cli.js"
    $packagePath = Join-Path $resolved "package.json"
    if (-not (Test-Path -LiteralPath $cliPath -PathType Leaf)) {
      return $false
    }
    if (-not (Test-Path -LiteralPath $packagePath -PathType Leaf)) {
      return $false
    }

    $package = Get-Content -Raw -LiteralPath $packagePath | ConvertFrom-Json
    return $package.name -eq "9router"
  } catch {
    return $false
  }
}

function Get-NpmGlobalConfig {
  $npmRoot = $null
  $npmPrefix = $null
  if (Get-Command npm -ErrorAction SilentlyContinue) {
    try {
      $rootOut = (& npm root -g 2>$null | Select-Object -First 1)
      if ($LASTEXITCODE -eq 0 -and -not [string]::IsNullOrWhiteSpace($rootOut)) {
        $npmRoot = $rootOut.Trim()
      }
    } catch {}
    try {
      $prefixOut = (& npm prefix -g 2>$null | Select-Object -First 1)
      if ($LASTEXITCODE -eq 0 -and -not [string]::IsNullOrWhiteSpace($prefixOut)) {
        $npmPrefix = $prefixOut.Trim()
      }
    } catch {}
  }
  return @{
    Root = $npmRoot
    Prefix = $npmPrefix
  }
}

function Find-9RouterPath {
  $candidates = [Collections.Generic.List[string]]::new()
  if ($env:NINEROUTER_HOME) {
    $candidates.Add($env:NINEROUTER_HOME)
  }

  $npmInfo = Get-NpmGlobalConfig
  if ($npmInfo.Root) {
    $candidates.Add((Join-Path $npmInfo.Root "9router"))
  }

  if ($env:APPDATA) {
    $candidates.Add((Join-Path $env:APPDATA "npm\node_modules\9router"))
  }
  if ($env:ProgramFiles) {
    $candidates.Add((Join-Path $env:ProgramFiles "nodejs\node_modules\9router"))
  }
  if ($env:LOCALAPPDATA) {
    $candidates.Add((Join-Path $env:LOCALAPPDATA "9router\current"))
  }

  try {
    foreach ($command in Get-Command 9router -All -ErrorAction SilentlyContinue) {
      $commandDir = Split-Path -Parent $command.Source
      if ($commandDir) {
        $candidates.Add((Join-Path $commandDir "node_modules\9router"))
      }
    }
  } catch {}

  foreach ($candidate in $candidates | Select-Object -Unique) {
    if (Test-9RouterPath $candidate) {
      return Resolve-FullExpandedPath $candidate
    }
  }

  return $null
}

function Resolve-FreshInstallTarget {
  $npmInfo = Get-NpmGlobalConfig
  $localBinFallback = if ($env:LOCALAPPDATA) {
    Resolve-FullExpandedPath (Join-Path $env:LOCALAPPDATA "9router\bin")
  } else {
    Resolve-FullExpandedPath (Join-Path ([Environment]::GetFolderPath("UserProfile")) ".9router\bin")
  }

  if ($env:NINEROUTER_HOME) {
    $targetPath = Resolve-FullExpandedPath $env:NINEROUTER_HOME
    $binDir = if ($npmInfo.Prefix) { Resolve-FullExpandedPath $npmInfo.Prefix } else { $localBinFallback }
    return @{
      Target = $targetPath
      BinDir = $binDir
    }
  }

  if ($npmInfo.Root -and $npmInfo.Prefix) {
    return @{
      Target = Resolve-FullExpandedPath (Join-Path $npmInfo.Root "9router")
      BinDir = Resolve-FullExpandedPath $npmInfo.Prefix
    }
  }

  $localCurrent = if ($env:LOCALAPPDATA) {
    Resolve-FullExpandedPath (Join-Path $env:LOCALAPPDATA "9router\current")
  } else {
    Resolve-FullExpandedPath (Join-Path ([Environment]::GetFolderPath("UserProfile")) ".9router\current")
  }

  return @{
    Target = $localCurrent
    BinDir = $localBinFallback
  }
}

function Install-9RouterShims([string]$TargetPath, [string]$BinDir) {
  if ([string]::IsNullOrWhiteSpace($BinDir)) {
    return $false
  }

  New-Item -ItemType Directory -Path $BinDir -Force | Out-Null

  $normalizedTarget = (Resolve-FullExpandedPath $TargetPath).TrimEnd("\")
  $expectedUnderBin = (Resolve-FullExpandedPath (Join-Path $BinDir "node_modules\9router")).TrimEnd("\")
  $isNpmLayout = $normalizedTarget.Equals($expectedUnderBin, [StringComparison]::OrdinalIgnoreCase)

  $cmdCliTarget = if ($isNpmLayout) { "%~dp0\node_modules\9router\cli.js" } else { Join-Path $normalizedTarget "cli.js" }
  $shCliTarget = if ($isNpmLayout) { "`$basedir/node_modules/9router/cli.js" } else { (Join-Path $normalizedTarget "cli.js").Replace("\", "/") }

  $cmdContent = @(
    "@echo off"
    "setlocal"
    "if exist `"%~dp0\node.exe`" ("
    "  `"%~dp0\node.exe`" `"$cmdCliTarget`" %*"
    ") else ("
    "  node `"$cmdCliTarget`" %*"
    ")"
  ) -join "`r`n"

  $ps1TargetLine = if ($isNpmLayout) {
    "`$cli = Join-Path `$basedir `"node_modules\9router\cli.js`""
  } else {
    "`$cli = `"$($normalizedTarget.Replace('"', '`"'))\cli.js`""
  }
  $ps1Content = @(
    "#!/usr/bin/env pwsh"
    "`$basedir = Split-Path `$MyInvocation.MyCommand.Definition -Parent"
    $ps1TargetLine
    "`$nodeExe = Join-Path `$basedir `"node.exe`""
    "if (Test-Path -LiteralPath `$nodeExe) {"
    "  & `$nodeExe `$cli @args"
    "} else {"
    "  & node `$cli @args"
    "}"
    "exit `$LASTEXITCODE"
  ) -join "`r`n"

  $shContent = @(
    "#!/bin/sh"
    "basedir=`$(dirname `"`$(echo `"`$0`" | sed -e 's,\\,/,g')`")"
    "case `"`$basedir`" in"
    "  *CYGWIN*|*MINGW*|*MSYS*) basedir=`$(cygpath -w `"`$basedir`");;"
    "esac"
    "if [ -x `"`$basedir/node`" ]; then"
    "  exec `"`$basedir/node`" `"$shCliTarget`" `"`$@`""
    "else"
    "  exec node `"$shCliTarget`" `"`$@`""
    "fi"
  ) -join "`n"

  $utf8NoBom = [Text.UTF8Encoding]::new($false)
  [IO.File]::WriteAllText((Join-Path $BinDir "9router.cmd"), $cmdContent + "`r`n", $utf8NoBom)
  [IO.File]::WriteAllText((Join-Path $BinDir "9router.ps1"), $ps1Content + "`r`n", $utf8NoBom)
  [IO.File]::WriteAllText((Join-Path $BinDir "9router"), $shContent + "`n", $utf8NoBom)

  $normalizedBin = (Resolve-FullExpandedPath $BinDir).TrimEnd("\")
  $userPath = [Environment]::GetEnvironmentVariable("Path", "User")
  $machinePath = [Environment]::GetEnvironmentVariable("Path", "Machine")
  $allConfiguredEntries = @(
    ($userPath -split ";"),
    ($machinePath -split ";")
  ) | ForEach-Object { $_ } | Where-Object { -not [string]::IsNullOrWhiteSpace($_) } |
    ForEach-Object { $_.Trim().Trim('"').TrimEnd("\") }

  $pathUpdated = $false
  if (-not ($allConfiguredEntries | Where-Object { $_.Equals($normalizedBin, [StringComparison]::OrdinalIgnoreCase) })) {
    $newUserPath = if ([string]::IsNullOrWhiteSpace($userPath)) {
      $normalizedBin
    } else {
      "$($userPath.TrimEnd(';'));$normalizedBin"
    }
    [Environment]::SetEnvironmentVariable("Path", $newUserPath, "User")
    $pathUpdated = $true
  }

  $processEntries = ($env:PATH -split ";") | Where-Object { -not [string]::IsNullOrWhiteSpace($_) } |
    ForEach-Object { $_.Trim().Trim('"').TrimEnd("\") }
  if (-not ($processEntries | Where-Object { $_.Equals($normalizedBin, [StringComparison]::OrdinalIgnoreCase) })) {
    $env:PATH = "$($env:PATH.TrimEnd(';'));$normalizedBin"
  }

  return $pathUpdated
}

function Stop-9RouterProcesses([string]$TargetPath) {
  $targetCli = ([IO.Path]::GetFullPath((Join-Path $TargetPath "cli.js"))).ToLowerInvariant()
  $targetCliSlash = $targetCli.Replace("\", "/")

  Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue |
    Where-Object {
      $commandLine = [string]$_.CommandLine
      $normalized = $commandLine.ToLowerInvariant().Replace("\", "/")
      $normalized.Contains($targetCliSlash)
    } |
    ForEach-Object {
      Write-Host "Stopping running 9Router process $($_.ProcessId)..."
      Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
    }
}

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  throw "Node.js was not found. Install Node.js 20.9 or newer first."
}
$nodeVersionText = (& node -p "process.versions.node" 2>$null).Trim()
$nodeVersion = [version]($nodeVersionText.Split("-")[0])
if ($nodeVersion -lt [version]"20.9.0") {
  throw "Node.js $nodeVersionText is too old. 9Router requires Node.js 20.9 or newer."
}

$repository = if ($env:NINEROUTER_REPO) {
  $env:NINEROUTER_REPO.Trim()
} else {
  "bonelag/9router"
}
if ($repository -notmatch "^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$") {
  throw "Invalid NINEROUTER_REPO: $repository"
}

$existingTarget = Find-9RouterPath
$isFreshInstall = [string]::IsNullOrWhiteSpace($existingTarget)

if ($isFreshInstall) {
  $resolved = Resolve-FreshInstallTarget
  $target = $resolved.Target
  $binDir = $resolved.BinDir
  Write-Step "Mode: Fresh standalone install ($target)"
} else {
  $target = $existingTarget
  $npmInfo = Get-NpmGlobalConfig
  $binDir = if ($npmInfo.Prefix) {
    Resolve-FullExpandedPath $npmInfo.Prefix
  } elseif ($env:LOCALAPPDATA) {
    Resolve-FullExpandedPath (Join-Path $env:LOCALAPPDATA "9router\bin")
  } else {
    $null
  }
  Write-Step "Mode: Overwrite existing installation ($target)"
}

if ($target -in @(
  [IO.Path]::GetPathRoot($target),
  [Environment]::GetFolderPath("UserProfile"),
  $env:ProgramFiles,
  $env:LOCALAPPDATA,
  $env:APPDATA
)) {
  throw "Refusing to use unsafe target path: $target"
}

Write-Step "Checking latest release from $repository"

$headers = @{
  Accept = "application/vnd.github+json"
  "User-Agent" = "9router-one-click-installer"
}
$release = Invoke-RestMethod `
  -Uri "https://api.github.com/repos/$repository/releases/latest" `
  -Headers $headers
$asset = $release.assets |
  Where-Object { $_.name -match "^9router_[0-9].*\.zip$" } |
  Select-Object -First 1
if (-not $asset) {
  throw "The latest release does not contain a 9router_<version>.zip asset."
}

$tempRoot = Join-Path ([IO.Path]::GetTempPath()) (
  "9router-update-" + [Guid]::NewGuid().ToString("N")
)
$archive = Join-Path $tempRoot $asset.name
$payload = Join-Path $tempRoot "payload"
$backup = Join-Path $tempRoot "backup"
$replacementStarted = $false
$createdFreshDir = $false

New-Item -ItemType Directory -Path $tempRoot, $payload, $backup -Force | Out-Null

try {
  Write-Step "Downloading $($asset.name)"
  Invoke-WebRequest -Uri $asset.browser_download_url -Headers $headers -OutFile $archive

  Write-Step "Validating downloaded package"
  Expand-Archive -LiteralPath $archive -DestinationPath $payload -Force
  if (-not (Test-9RouterPath $payload)) {
    throw "Downloaded ZIP is invalid: cli.js and a 9router package.json must be at the archive root."
  }
  if (-not (Test-Path -LiteralPath (Join-Path $payload "node_modules") -PathType Container)) {
    throw "Downloaded ZIP is not portable: node_modules is missing."
  }
  if (-not (Test-Path -LiteralPath (Join-Path $payload "app\server.js") -PathType Leaf)) {
    throw "Downloaded ZIP is incomplete: app\server.js is missing."
  }

  $newPackage = Get-Content -Raw -LiteralPath (Join-Path $payload "package.json") |
    ConvertFrom-Json
  Write-Step "Installing 9Router $($newPackage.version)"

  if (-not $isFreshInstall) {
    Stop-9RouterProcesses $target
    Get-ChildItem -LiteralPath $target -Force |
      Copy-Item -Destination $backup -Recurse -Force
  } else {
    $createdFreshDir = -not (Test-Path -LiteralPath $target)
    New-Item -ItemType Directory -Path $target -Force | Out-Null
  }

  $replacementStarted = $true
  if (-not $isFreshInstall) {
    Get-ChildItem -LiteralPath $target -Force |
      Remove-Item -Recurse -Force
  }
  Get-ChildItem -LiteralPath $payload -Force |
    Copy-Item -Destination $target -Recurse -Force

  $pathUpdated = $false
  if ($isFreshInstall -or -not (Get-Command 9router -ErrorAction SilentlyContinue)) {
    if ($binDir) {
      $pathUpdated = Install-9RouterShims $target $binDir
    }
  }

  & node (Join-Path $target "cli.js") --version
  if ($LASTEXITCODE -ne 0) {
    throw "The installed 9Router package failed its startup check."
  }

  Write-Host ""
  Write-Host "9Router $($newPackage.version) installed successfully." -ForegroundColor Green
  Write-Host "Location: $target"
  if ($pathUpdated -and $binDir) {
    Write-Host "Added $binDir to your User PATH. Open a new terminal and run '9router'." -ForegroundColor Yellow
  } elseif ($binDir) {
    Write-Host "Run '9router' to start."
  }
} catch {
  if ($replacementStarted) {
    if (-not $isFreshInstall) {
      Write-Host "Update failed; restoring the previous installation..." -ForegroundColor Yellow
      Get-ChildItem -LiteralPath $target -Force -ErrorAction SilentlyContinue |
        Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
      Get-ChildItem -LiteralPath $backup -Force -ErrorAction SilentlyContinue |
        Copy-Item -Destination $target -Recurse -Force
    } elseif ($createdFreshDir) {
      Get-ChildItem -LiteralPath $target -Force -ErrorAction SilentlyContinue |
        Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
      Remove-Item -LiteralPath $target -Force -ErrorAction SilentlyContinue
    } else {
      Get-ChildItem -LiteralPath $target -Force -ErrorAction SilentlyContinue |
        Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
    }
  }
  throw
} finally {
  Remove-Item -LiteralPath $tempRoot -Recurse -Force -ErrorAction SilentlyContinue
}
