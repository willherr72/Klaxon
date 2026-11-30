#requires -Version 7.2
param(
    [switch]$SideBySide,
    [ValidateNotNullOrEmpty()][string]$PlannerOrigin = 'https://offline-proof-v2.convex.cloud',
    [ValidateNotNullOrEmpty()][string]$RetainedInstaller
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
if (-not $IsWindows -or -not [Environment]::Is64BitProcess -or
    $env:GITHUB_ACTIONS -cne 'true' -or $env:RUNNER_OS -cne 'Windows' -or
    $env:KLAXON_FIXTURE_RUNNER -cne 'github-hosted') {
    throw 'Run the installer lifecycle only on a disposable GitHub-hosted Windows runner.'
}

$options = @('--owner-origin', $PlannerOrigin)
if ($SideBySide) { $options += '--side-by-side' }
if ($PSBoundParameters.ContainsKey('RetainedInstaller')) { $options += @('--retained-installer', $RetainedInstaller) }
$report = python -B (Join-Path $PSScriptRoot 'windows-development-installer.py') @options
if ($LASTEXITCODE -ne 0) { throw 'Planner archive inspection failed.' }
$report = $report | ConvertFrom-Json
$slug = ([uri]$PlannerOrigin).Host.Split('.')[0]
if ($SideBySide) {
    $product = 'Klaxon Planner'
    $binary = 'klaxon-planner.exe'
    $identifier = 'com.klaxon.planner'
    $scheme = "klaxon-planner-$slug"
} else {
    $product = "Klaxon Planner Candidate - $slug"
    $binary = "klaxon-planner-candidate-$slug.exe"
    $identifier = "dev.klaxon.v2.candidate.$slug"
    $scheme = "klaxon-v2-$slug"
}
$version = (Get-Content -Raw (Join-Path $PSScriptRoot '../src-tauri/tauri.conf.json') | ConvertFrom-Json).version
$dir = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) $product
$exe = Join-Path $dir $binary
$remove = Join-Path $dir 'uninstall.exe'
$registration = "HKCU:\Software\Classes\$scheme"
$uninstall = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\$product"
$settings = "HKCU:\Software\klaxon\$product"
function Get-Shortcuts($name) {
    foreach ($folder in 'Programs','DesktopDirectory') {
        Join-Path ([Environment]::GetFolderPath($folder)) "$name.lnk"
    }
}
$shortcuts = Get-Shortcuts $product
$owned = @($dir, $registration, $uninstall) + $shortcuts
function Assert-Absent($paths) {
    foreach ($path in $paths) {
        if (Test-Path -LiteralPath $path) { throw "Unexpected existing installer fixture state at $path" }
    }
}
Assert-Absent ($owned + $settings)

if ($report.productName -cne $product -or $report.identifier -cne $identifier -or
    (Get-FileHash -LiteralPath $report.installer).Hash -ine $report.installerSha256) {
    throw 'The inspected installer must match the expected distribution and fingerprint.'
}

$shell = New-Object -ComObject WScript.Shell
if ($SideBySide) {
    $legacyDir = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'Klaxon'
    $legacyData = Join-Path ([Environment]::GetFolderPath('ApplicationData')) 'com.klaxon.app'
    $legacyUninstall = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\Klaxon'
    $legacyExe = Join-Path $legacyDir 'klaxon.exe'
    $legacyRemove = Join-Path $legacyDir 'uninstall.exe'
    $legacyFiles = @($legacyExe, $legacyRemove, (Join-Path $legacyData 'klaxon.db'),
        (Join-Path $legacyData 'klaxon-iroh-secret.bin'))
    $legacyShortcuts = Get-Shortcuts 'Klaxon'
    $candidateProtocol = "HKCU:\Software\Classes\klaxon-v2-$slug"
    $fixtureText = 'Synthetic v1 planner fixture'
    Assert-Absent (@($legacyDir, $legacyData, $legacyUninstall, $candidateProtocol) + $legacyShortcuts)
    New-Item -ItemType Directory -Path $legacyDir, $legacyData | Out-Null
    foreach ($path in $legacyFiles) {
        if ($path -ne $legacyRemove) { [IO.File]::WriteAllText($path, $fixtureText) }
    }
    # Fresh runner profiles can lack the parent Uninstall and Classes keys.
    New-Item -Path $legacyUninstall -Force | Out-Null
    New-ItemProperty -LiteralPath $legacyUninstall -Name UninstallString -Value ('"' + $legacyRemove + '"') | Out-Null
    New-Item -Path $candidateProtocol -Force -Value 'URL:synthetic candidate' | Out-Null
    New-ItemProperty -LiteralPath $candidateProtocol -Name 'URL Protocol' -Value '' | Out-Null
    $candidateCommand = '"C:\synthetic-fixture\klaxon-planner-candidate.exe" "%1"'
    New-Item -Path "$candidateProtocol\shell\open\command" -Force -Value $candidateCommand | Out-Null
    foreach ($path in $legacyShortcuts) {
        $link = $shell.CreateShortcut($path)
        $link.TargetPath = $legacyExe
        $link.Save()
    }
}
function Assert-LegacyState {
    foreach ($path in $legacyFiles) {
        if ([IO.File]::ReadAllText($path) -cne $fixtureText) { throw "Changed v1 fixture at $path" }
    }
    if ((Get-ItemPropertyValue -LiteralPath $legacyUninstall -Name UninstallString) -ine ('"' + $legacyRemove + '"')) {
        throw 'Changed v1 uninstall registration.'
    }
    foreach ($path in $legacyShortcuts) {
        if (-not (Test-Path -LiteralPath $path) -or $shell.CreateShortcut($path).TargetPath -ine $legacyExe) {
            throw "Changed v1 shortcut at $path"
        }
    }
    if ((Get-Item -LiteralPath "$candidateProtocol\shell\open\command").GetValue('') -cne $candidateCommand -or
        (Get-Item -LiteralPath $candidateProtocol).GetValue('') -cne 'URL:synthetic candidate') {
        throw 'Changed the same-deployment candidate URI handler.'
    }
}
try {
    if ($SideBySide) {
        $incomplete = Start-Process -FilePath $report.installer -ArgumentList "/S /D=$legacyDir" -WindowStyle Hidden -Wait -PassThru
        if ($incomplete.ExitCode -eq 0) { throw 'The installer accepted a v1 directory with a missing uninstaller.' }
        Assert-Absent ($owned + @($legacyRemove, (Join-Path $legacyDir $binary)))
        [IO.File]::WriteAllText($legacyRemove, $fixtureText)
        Assert-LegacyState
        $collision = Start-Process -FilePath $report.installer -ArgumentList "/S /D=$legacyDir" -WindowStyle Hidden -Wait -PassThru
        if ($collision.ExitCode -eq 0) { throw 'The installer accepted the v1 install directory.' }
        Assert-LegacyState
        Assert-Absent $owned
    }
    $setup = Start-Process -FilePath $report.installer -ArgumentList '/S' -WindowStyle Hidden -Wait -PassThru
    if ($setup.ExitCode -ne 0) { throw "Installation exited with $($setup.ExitCode)." }
    if ((Get-FileHash -LiteralPath $exe).Hash -ine $report.packagedExeSha256) {
        throw 'Installed planner differs from the inspected x64 payload.'
    }
    $entry = Get-ItemProperty -LiteralPath $uninstall
    if ($entry.DisplayName -cne $product -or $entry.DisplayVersion -cne $version -or
        $entry.InstallLocation -ine ('"' + $dir + '"') -or $entry.UninstallString -ine ('"' + $remove + '"') -or
        (Get-Item -LiteralPath $settings).GetValue('') -ine $dir) {
        throw 'Installed name, version, directory or uninstall command differs from the inspected distribution.'
    }
    if ($SideBySide -and $entry.PlannerOrigin -cne $PlannerOrigin) { throw 'The installed deployment pin differs.' }
    $protocol = Get-Item -LiteralPath $registration
    if ($protocol.GetValueNames() -notcontains 'URL Protocol' -or $protocol.GetValue('') -cne "URL:$identifier protocol" -or
        (Get-Item -LiteralPath "$registration\shell\open\command").GetValue('') -ine ('"' + $exe + '" "%1"')) {
        throw 'The installed URI handler must pass one quoted link to this planner.'
    }
    foreach ($shortcut in $shortcuts) {
        if (-not (Test-Path -LiteralPath $shortcut -PathType Leaf) -or
            $shell.CreateShortcut($shortcut).TargetPath -ine $exe) { throw "Wrong shortcut target at $shortcut" }
    }
    if ($SideBySide) { Assert-LegacyState }
} finally {
    if (Test-Path -LiteralPath $remove -PathType Leaf) {
        $process = Start-Process -FilePath $remove -ArgumentList '/S' -WindowStyle Hidden -Wait -PassThru
        if ($process.ExitCode -ne 0) { throw "Uninstall exited with $($process.ExitCode)." }
    }
    Assert-Absent $owned
    if ($SideBySide) {
        Assert-LegacyState
        Remove-Item -LiteralPath ($legacyFiles + $legacyShortcuts)
        Remove-Item -LiteralPath $legacyUninstall
        foreach ($key in 'shell\open\command', 'shell\open', 'shell') {
            Remove-Item -LiteralPath (Join-Path $candidateProtocol $key)
        }
        Remove-Item -LiteralPath $candidateProtocol
        foreach ($folder in $legacyDir, $legacyData) { [IO.Directory]::Delete($folder) }
    }
}
Write-Output 'Verified the installed x64 planner, version, protocol and shortcuts, and their removal.'
