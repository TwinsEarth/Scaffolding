<# Native installation checks use a unique product identity and a private directory. #>
[CmdletBinding()]
param([Parameter(Mandatory)][string]$Installer, [Parameter(Mandatory)][string]$ProductName,
    [Parameter(Mandatory)][string]$RegistryKey,
    [Parameter(Mandatory)][string]$OutputDirectory, [Parameter(Mandatory)][string]$Language)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'windows-installer-ui.ps1')
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
[InstallerCapture]::Initialize()
[InstallerCapture]::ProductName = $ProductName
$installPath = Join-Path $OutputDirectory 'Installed App'
$appPath = Join-Path $installPath ($ProductName + '.exe')
$uninstaller = Join-Path $installPath ('Uninstall ' + $ProductName + '.exe')
$processes = [Collections.Generic.List[Diagnostics.Process]]::new()
$results = [Collections.Generic.List[string]]::new()
$expected = Get-Content (Join-Path $PSScriptRoot 'expected/windows-installer.json') -Raw | ConvertFrom-Json
$resource = Get-Content (Join-Path $PSScriptRoot "../installer/locales/$Language.json") -Encoding UTF8 -Raw | ConvertFrom-Json
$localizedCopy = @{ $Language = $resource.strings }
function Add-TrackedProcesses([object[]]$Candidates) {
    foreach ($candidate in @($Candidates)) {
        if ($null -eq $candidate) { continue }
        $candidateId = $null
        try { $candidateId = $candidate.Id } catch { continue }
        $known = $false
        foreach ($tracked in $processes) {
            try {
                if ($tracked.Id -eq $candidateId) { $known = $true; break }
            } catch { }
        }
        if (-not $known) { $processes.Add($candidate) }
    }
}
function Get-InstalledProcesses([string]$ExpectedPath = $appPath) {
    $found = [Collections.Generic.List[Diagnostics.Process]]::new()
    foreach ($candidate in @(Get-Process -Name $ProductName -ErrorAction SilentlyContinue)) {
        try {
            $candidatePath = $candidate.Path
            if ($candidatePath) {
                $isAppPath = [string]::Equals($candidatePath, $ExpectedPath, [StringComparison]::OrdinalIgnoreCase)
                $isUnderInstall = $candidatePath.StartsWith($installPath + '\', [StringComparison]::OrdinalIgnoreCase)
                if ($isAppPath -or $isUnderInstall) { $found.Add($candidate) }
            }
        } catch { }
    }
    return $found.ToArray()
}
function Wait-Control([Diagnostics.Process]$Process, [string]$Text, [switch]$Dialog, [switch]$Exact) {
    $timer = [Diagnostics.Stopwatch]::StartNew()
    do {
        if ($Process.HasExited) { throw "Process exited before '$Text': $($Process.ExitCode)" }
        $control = if ($Dialog) {
            if ($Exact) { [InstallerCapture]::FindDialogTextExact($Process.Id, $Text) }
            else { [InstallerCapture]::FindDialogText($Process.Id, $Text) }
        } elseif ($Exact) {
            [InstallerCapture]::FindTextExact($Process.Id, $Text)
        } else {
            [InstallerCapture]::FindText($Process.Id, $Text)
        }
        if ($control -ne [IntPtr]::Zero) { return $control }
        Start-Sleep -Milliseconds 25
    } while ($timer.Elapsed.TotalSeconds -lt 30)
    throw "Missing '$Text': $([InstallerCapture]::VisibleText($Process.Id))"
}
function Wait-Button([Diagnostics.Process]$Process, [string]$Text) {
    $timer = [Diagnostics.Stopwatch]::StartNew()
    do {
        if ($Process.HasExited) { throw "Process exited before button '$Text': $($Process.ExitCode)" }
        $control = [InstallerCapture]::FindButton($Process.Id, $Text)
        if ($control -ne [IntPtr]::Zero) { return $control }
        Start-Sleep -Milliseconds 25
    } while ($timer.Elapsed.TotalSeconds -lt 30)
    throw "Missing button '$Text': $([InstallerCapture]::VisibleText($Process.Id))"
}
function Wait-Edit([Diagnostics.Process]$Process, [string]$Text) {
    $timer = [Diagnostics.Stopwatch]::StartNew()
    do {
        if ($Process.HasExited) { throw "Process exited before edit '$Text': $($Process.ExitCode)" }
        $control = [InstallerCapture]::FindEdit($Process.Id, $Text)
        if ($control -ne [IntPtr]::Zero) { return $control }
        Start-Sleep -Milliseconds 25
    } while ($timer.Elapsed.TotalSeconds -lt 30)
    throw "Missing edit '$Text': $([InstallerCapture]::VisibleText($Process.Id))"
}
function Wait-Dialog([Diagnostics.Process]$Process, [string]$Text) {
    $timer = [Diagnostics.Stopwatch]::StartNew()
    do {
        if ($Process.HasExited) { throw "Process exited before dialog '$Text': $($Process.ExitCode)" }
        $control = [InstallerCapture]::FindDialogTextExact($Process.Id, $Text)
        if ($control -ne [IntPtr]::Zero) { return $control }
        $window = [InstallerCapture]::FindWindowTitle($Process.Id, $Text)
        if ($window -ne [IntPtr]::Zero) { return $window }
        Start-Sleep -Milliseconds 25
    } while ($timer.Elapsed.TotalSeconds -lt 30)
    throw "Missing dialog '$Text': $([InstallerCapture]::VisibleText($Process.Id))"
}
function Start-Setup([string]$Theme, [string]$Path = $installPath) {
    $arguments = '/THEME=' + $Theme
    if ($Path) { $arguments += ' /D=' + $Path }
    $process = Start-Process -FilePath $Installer -ArgumentList $arguments -PassThru -WindowStyle Normal
    $processes.Add($process)
    $timer = [Diagnostics.Stopwatch]::StartNew()
    do {
        if ($process.HasExited) { throw "Setup exited: $($process.ExitCode)" }
        if ([InstallerCapture]::HasIncompleteWindow($process.Id)) { throw 'Installer appeared before its page was ready' }
        $window = [InstallerCapture]::Find($process.Id)
        if ($window -ne [IntPtr]::Zero) { break }
        Start-Sleep -Milliseconds 5
    } while ($timer.Elapsed.TotalSeconds -lt 30)
    if ($window -eq [IntPtr]::Zero) { throw 'Installer welcome window did not appear' }
    $timer.Restart()
    while ([InstallerCapture]::GetProp($window, 'HarnessInstaller.Presented') -eq [IntPtr]::Zero) {
        if ($process.HasExited -or $timer.Elapsed.TotalSeconds -gt 10) { throw 'Installer welcome window was not presented' }
        Start-Sleep -Milliseconds 10
    }
    [InstallerCapture]::Reveal($window)
    $languages = @($localizedCopy.Keys | Where-Object {
        [InstallerCapture]::FindButton($process.Id, $localizedCopy[$_].INSTALLER_INSTALL) -ne [IntPtr]::Zero
    })
    if ($languages.Count -ne 1) { throw "Cannot identify installer language: $([InstallerCapture]::VisibleText($process.Id))" }
    $script:copy = $localizedCopy[$languages[0]]
    [void](Wait-Button $process $copy.INSTALLER_INSTALL)
    return $process
}
function Click-Control([Diagnostics.Process]$Process, [string]$Text) {
    [InstallerCapture]::Click((Wait-Button $Process $Text))
}
function Dismiss([Diagnostics.Process]$Process, [string]$Text) {
    $dialog = [InstallerCapture]::TopLevel((Wait-Dialog $Process $Text))
    $button = [InstallerCapture]::GetDlgItem($dialog, 2)
    if ($button -eq [IntPtr]::Zero -or -not [InstallerCapture]::IsWindowVisible($button)) {
        $button = [InstallerCapture]::GetDlgItem($dialog, 1)
    }
    if ($button -eq [IntPtr]::Zero -or -not [InstallerCapture]::IsWindowVisible($button)) { throw 'Dialog lacks a dismiss button' }
    [InstallerCapture]::Click($button)
    $timer = [Diagnostics.Stopwatch]::StartNew()
    while ([InstallerCapture]::IsWindow($dialog)) {
        if ($timer.Elapsed.TotalSeconds -gt 10) { throw 'Dialog did not close' }
        Start-Sleep -Milliseconds 25
    }
}
function Finish-Setup([Diagnostics.Process]$Process, [bool]$Launch, [string]$Theme, [string]$Bounds) {
    $script:launchedProcess = $null
    $timer = [Diagnostics.Stopwatch]::StartNew()
    $previous = 0
    $progressWaitError = $null
    $window = [InstallerCapture]::Find($Process.Id)
    while ([InstallerCapture]::FindButton($Process.Id, $copy.INSTALLER_FINISH) -eq [IntPtr]::Zero) {
        if ($Process.HasExited -or $timer.Elapsed.TotalSeconds -gt 30) {
            if ($progressWaitError) { throw "Installer did not complete: $progressWaitError" }
            throw 'Installer did not complete'
        }
        if ([InstallerCapture]::HasVisibleClass($Process.Id, 'msctls_progress32') -ne $expected.nativeProgressVisible) { throw 'Stock green progress bar is visible' }
        if ([InstallerCapture]::HasVisibleClass($Process.Id, 'HarnessInstallerProgress')) {
            try {
                $percent = [InstallerCapture]::Progress($window)
            } catch {
                # RevealFinish clears the progress caption and shows the finish controls in the same UI tick.
                if ([InstallerCapture]::FindButton($Process.Id, $copy.INSTALLER_FINISH) -ne [IntPtr]::Zero) { continue }
                $progressWaitError = $_.Exception.Message
                Start-Sleep -Milliseconds 25
                continue
            }
            $progressWaitError = $null
            if ($percent -lt $previous) { throw 'Installation progress went backwards' }
            if ($percent -eq 100 -and [InstallerCapture]::GetProp($window, 'HarnessInstaller.Succeeded') -eq [IntPtr]::Zero) { throw 'Installation showed 100% before success' }
            $previous = $percent
        }
        Start-Sleep -Milliseconds 25
    }
    if ([InstallerCapture]::GetProp($window, 'HarnessInstaller.CompletedPercent').ToInt32() -ne 100) { throw 'Finish page replaced an incomplete progress bar' }
    $checkbox = Wait-Button $Process $copy.INSTALLER_LAUNCH
    $state = [InstallerCapture]::SendMessage($checkbox, 0xF0, [IntPtr]::Zero, [IntPtr]::Zero).ToInt32()
    if ($state -ne $expected.launchCheckboxState) { throw 'Unexpected launch checkbox default' }
    if (-not $Launch) {
        [InstallerCapture]::Click($checkbox)
        $timer = [Diagnostics.Stopwatch]::StartNew()
        while ([InstallerCapture]::SendMessage($checkbox, 0xF0, [IntPtr]::Zero, [IntPtr]::Zero).ToInt32() -ne 0) {
            if ($timer.Elapsed.TotalSeconds -gt 5) { throw 'Checkbox did not toggle' }
            Start-Sleep -Milliseconds 25
        }
    }
    $window = [InstallerCapture]::Find($Process.Id)
    if ([InstallerCapture]::GetProp($window, 'HarnessInstaller.Stage').ToInt32() -ne 4) { throw 'Installation did not reach cleanup' }
    if ([InstallerCapture]::Bounds($window) -ne $Bounds) { throw 'Completion page moved or resized the installer' }
    [void][InstallerCapture]::Save($window, (Join-Path $OutputDirectory ($Theme + '-finish.png')))
    if ($Launch) {
        $hiddenApp = $appPath + '.hold'
        Move-Item -LiteralPath $appPath -Destination $hiddenApp
        try {
            Click-Control $Process $copy.INSTALLER_FINISH
            Dismiss $Process $copy.INSTALLER_LAUNCH_FAILED
            if (-not [InstallerCapture]::IsWindowVisible($window)) { throw 'Launch failure did not restore the finish page' }
        } finally {
            Move-Item -LiteralPath $hiddenApp -Destination $appPath
        }
        $finish = Wait-Button $Process $copy.INSTALLER_FINISH
        # Snapshot installed application processes by executable path before Finish.
        $existingApps = @(Get-InstalledProcesses)
        Add-TrackedProcesses $existingApps
        $beforeIds = @($existingApps | ForEach-Object { $_.Id })
        [void][InstallerCapture]::SendMessage($window, 0x28, $finish, [IntPtr]1)
        [void][InstallerCapture]::PostMessage($finish, 0x100, [IntPtr]13, [IntPtr]::Zero)
    } else {
        Click-Control $Process $copy.INSTALLER_FINISH
    }
    if ($Launch) {
        # Register the launched application by its process path immediately, before waiting on the installer to exit.
        $launchTimer = [Diagnostics.Stopwatch]::StartNew()
        do {
            $launched = @(Get-InstalledProcesses | Where-Object { $beforeIds -notcontains $_.Id })
            if ($launched.Count -gt 0) {
                $script:launchedProcess = $launched[0]
                Add-TrackedProcesses $launched
                break
            }
            if ($Process.HasExited -and $launchTimer.Elapsed.TotalSeconds -gt 1) { break }
            Start-Sleep -Milliseconds 25
        } while ($launchTimer.Elapsed.TotalSeconds -lt 10)
    }
    $timer = [Diagnostics.Stopwatch]::StartNew()
    while ([InstallerCapture]::IsWindowVisible($window)) {
        if ($timer.Elapsed.TotalSeconds -gt 2) { throw 'Finish did not dismiss the installer promptly' }
        Start-Sleep -Milliseconds 25
    }
    if (-not $Process.WaitForExit(10000) -or $Process.ExitCode -ne 0) { throw 'Finish did not exit successfully' }
}
function Run-Silent([string]$Arguments, [int]$Code) {
    $process = Start-Process -FilePath $Installer -ArgumentList $Arguments -PassThru -WindowStyle Hidden
    $processes.Add($process)
    if (-not $process.WaitForExit(60000)) { throw 'Silent setup did not exit' }
    if ($process.ExitCode -ne $Code) { throw "Silent setup returned $($process.ExitCode), expected $Code" }
}
$failure = $null
try {
    $process = Start-Setup light
    $results.Add('welcome-presented-on-first-show')
    $window = [InstallerCapture]::Find($process.Id)
    [void][InstallerCapture]::Save($window, (Join-Path $OutputDirectory 'light-welcome.png'))
    Click-Control $process $copy.INSTALLER_CHOOSE_PATH
    $edit = Wait-Edit $process $installPath
    [void][InstallerCapture]::Save($window, (Join-Path $OutputDirectory 'light-path.png'))
    Click-Control $process $copy.INSTALLER_BROWSE
    Dismiss $process $copy.INSTALLER_CHOOSE_PATH
    [void][InstallerCapture]::SendMessage($window, 0x28, $edit, [IntPtr]1)
    $driveRoot = [IO.Path]::GetPathRoot($installPath)
    foreach ($invalidPath in @('C:\Windows\Harness Installer Test', $driveRoot, ($driveRoot + '\'), ($driveRoot + '\\'))) {
        [void][InstallerCapture]::SendMessage($edit, 0xC, [IntPtr]::Zero, $invalidPath)
        [void][InstallerCapture]::PostMessage($edit, 0x100, [IntPtr]13, [IntPtr]::Zero)
        Dismiss $process $copy.INSTALLER_PATH_INVALID
    }
    $results.Add('canonical-drive-roots-rejected-before-ownership-check')
    [void][InstallerCapture]::SendMessage($edit, 0xC, [IntPtr]::Zero, $installPath)
    [InstallerCapture]::MoveBy($window, 73, -41)
    $bounds = [InstallerCapture]::Bounds($window)
    Click-Control $process $copy.INSTALLER_INSTALL
    Finish-Setup $process $false light $bounds
    if (-not (Test-Path -LiteralPath $appPath) -or (Test-Path -LiteralPath (Join-Path $installPath 'launched.txt'))) { throw 'Unchecked launch behavior failed' }
    $results.Add('enter-validates-current-path-and-unchecked-launch')
    $results.Add('completion-preserves-window-position')
    $results.Add('welcome-ready-before-first-show')
    $results.Add('successful-install-paints-100-before-finish')

    $process = Start-Setup light
    Click-Control $process $copy.INSTALLER_INSTALL
    [void](Wait-Button $process $copy.INSTALLER_FINISH)
    Click-Control $process ([string][char]0xD7)
    if (-not $process.WaitForExit(10000) -or $process.ExitCode -ne 0) { throw 'Completion close did not exit successfully' }
    if (Test-Path -LiteralPath (Join-Path $installPath 'launched.txt')) { throw 'Completion close launched the application' }
    $results.Add('completion-close-exits-without-launch')

    $lockedFile = [IO.File]::Open($appPath, 'Open', 'Read', 'Read')
    try {
        $process = Start-Setup light
        Click-Control $process $copy.INSTALLER_INSTALL
        $copyButton = Wait-Control $process $copy.INSTALLER_EXTRACT_COPY
        $dialog = [InstallerCapture]::TopLevel($copyButton)
        $automation = [Windows.Automation.AutomationElement]::FromHandle($dialog)
        $heading = $automation.FindFirst([Windows.Automation.TreeScope]::Descendants,
            [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty, $copy.INSTALLER_DIRECTORY_FAILED))
        if ($null -eq $heading) { throw 'Directory failure dialog lacks its localized heading' }
        [void][InstallerCapture]::SaveNative($dialog, (Join-Path $OutputDirectory 'directory-failure.png'), $false)
        [void][InstallerCapture]::SendMessage($dialog, (0x400 + 102), [IntPtr]1, [IntPtr]::Zero)
        if (-not $process.WaitForExit(10000) -or $process.ExitCode -ne 2 -or -not (Test-Path -LiteralPath $appPath)) {
            throw 'Directory failure did not exit with the old installation intact'
        }
    } finally {
        $lockedFile.Dispose()
    }
    $results.Add('locked-directory-shows-error-and-copy-control-and-preserves-installation')

    $process = Start-Setup dark ''
    Click-Control $process $copy.INSTALLER_CHOOSE_PATH
    $edit = Wait-Edit $process $installPath
    [void][InstallerCapture]::SendMessage($edit, 0xC, [IntPtr]::Zero, ($installPath + '\\'))
    [void][InstallerCapture]::Save([InstallerCapture]::Find($process.Id), (Join-Path $OutputDirectory 'dark-welcome.png'))
    $bounds = [InstallerCapture]::Bounds([InstallerCapture]::Find($process.Id))
    Click-Control $process $copy.INSTALLER_INSTALL
    Finish-Setup $process $true dark $bounds
    $registration = Get-ItemProperty ('HKCU:\Software\' + $RegistryKey)
    if ($registration.InstallLocation.TrimEnd('\') -ne $installPath -or -not (Test-Path -LiteralPath $appPath)) {
        throw 'Trailing separators changed the registered installation directory'
    }
    $results.Add('registered-directory-with-trailing-separators')
    $app = $script:launchedProcess
    if (-not $app) {
        $timer = [Diagnostics.Stopwatch]::StartNew()
        do {
            $installed = @(Get-InstalledProcesses)
            if ($installed.Count -gt 0) { $app = $installed[0]; Add-TrackedProcesses @($app); break }
            Start-Sleep -Milliseconds 25
        } while ($timer.Elapsed.TotalSeconds -lt 15)
    }
    if (-not $app -or -not $app.Path -or -not ([string]::Equals($app.Path, $appPath, [StringComparison]::OrdinalIgnoreCase))) {
        throw 'Finish did not launch the installed test application'
    }
    $results.Add('registered-directory-and-checked-launch')
    $results.Add('launch-failure-retry-and-prompt-dismissal')

    function Assert-RunningRejected([Diagnostics.Process]$Setup) {
        [void](Wait-Dialog $Setup $copy.INSTALLER_RUNNING)
        if ([InstallerCapture]::HasVisibleClass($Setup.Id, 'HarnessInstallerProgress')) { throw 'Running-app rejection started progress UI' }
        if (Get-ChildItem -LiteralPath $OutputDirectory -Directory -Filter 'Installed App.new-*') { throw 'Running-app rejection staged payload files' }
        Dismiss $Setup $copy.INSTALLER_RUNNING
        if (-not $Setup.WaitForExit(10000) -or $Setup.ExitCode -ne 2 -or $app.HasExited) { throw 'Running application was not preserved' }
    }
    $process = Start-Process -FilePath $Installer -ArgumentList ('/THEME=dark /D=' + $installPath) -PassThru -WindowStyle Hidden
    $processes.Add($process)
    Assert-RunningRejected $process
    $results.Add('running-app-rejected-before-welcome-and-extraction')
    Run-Silent ('/S /D=' + $installPath) 2
    if ($app.HasExited) { throw 'Silent rejection stopped the running application' }
    if (Get-ChildItem -LiteralPath $OutputDirectory -Directory -Filter 'Installed App.new-*') { throw 'Silent rejection staged payload files' }
    $results.Add('silent-running-app-rejected-before-extraction')
    Dismiss $app 'Installer test application is running.'
    if (-not $app.WaitForExit(10000)) { throw 'Test application did not exit' }

    $process = Start-Setup dark
    $app = Start-Process -FilePath $appPath -PassThru -WindowStyle Hidden
    Add-TrackedProcesses @($app)
    [void](Wait-Dialog $app 'Installer test application is running.')
    Click-Control $process $copy.INSTALLER_INSTALL
    Assert-RunningRejected $process
    Dismiss $app 'Installer test application is running.'
    if (-not $app.WaitForExit(10000)) { throw 'Test application did not exit' }
    $results.Add('app-started-on-welcome-rejected-before-extraction')

    $otherPath = Join-Path $OutputDirectory 'Other Installation'
    New-Item -ItemType Directory -Path $otherPath | Out-Null
    $otherApp = Join-Path $otherPath ($ProductName + '.exe')
    Copy-Item -LiteralPath $appPath -Destination $otherApp
    $otherProcess = Start-Process -FilePath $otherApp -PassThru -WindowStyle Hidden
    Add-TrackedProcesses @($otherProcess)
    [void](Wait-Dialog $otherProcess 'Installer test application is running.')
    Run-Silent '/S --updated' 0
    if ($otherProcess.HasExited) { throw 'Unrelated installation was stopped' }
    Dismiss $otherProcess 'Installer test application is running.'
    if (-not $otherProcess.WaitForExit(10000)) { throw 'Unrelated test application did not exit' }
    if (-not (Test-Path -LiteralPath $appPath)) { throw 'Silent update moved the registered installation' }
    $registration = Get-ItemProperty ('HKCU:\Software\' + $RegistryKey)
    if ($registration.InstallLocation.TrimEnd('\') -ne $installPath) { throw 'Silent update changed InstallLocation' }
    $results.Add('silent-update-retains-directory-and-ignores-unrelated-process')
    Run-Silent ('/S /allusers /D=' + $installPath) 2
    $foreign = Join-Path $OutputDirectory 'Foreign App'
    New-Item -ItemType Directory -Path $foreign | Out-Null
    Set-Content -LiteralPath (Join-Path $foreign 'keep.txt') -Value 'preserved'
    Run-Silent ('/S /D=' + $foreign) 2
    if ((Get-Content -LiteralPath (Join-Path $foreign 'keep.txt')) -ne 'preserved') { throw 'Foreign directory changed' }
    $results.Add('invalid-destination-rejection')
} catch {
    $failure = $_
    Write-Output "Installer check failed: $_"
    throw
} finally {
    $cleanupErrors = [Collections.Generic.List[string]]::new()
    foreach ($process in $processes) {
        try {
            if (-not $process.HasExited) { $process.Kill(); [void]$process.WaitForExit(10000) }
        } catch {
            $cleanupErrors.Add("Could not stop test process: $($_.Exception.Message)")
        }
        try { $process.Dispose() } catch { }
    }
    # Safety net: stop any application process still running from this installation directory.
    try {
        foreach ($leftover in @(Get-InstalledProcesses)) {
            try {
                if (-not $leftover.HasExited) { $leftover.Kill(); [void]$leftover.WaitForExit(10000) }
                $leftover.Dispose()
            } catch {
                $cleanupErrors.Add("Could not stop leftover application: $($_.Exception.Message)")
            }
        }
    } catch {
        $cleanupErrors.Add("Could not inspect leftover applications: $($_.Exception.Message)")
    }
    if (Test-Path -LiteralPath $uninstaller) {
        $uninstallProcess = $null
        try {
            $uninstallProcess = Start-Process -FilePath $uninstaller -ArgumentList '/S' -PassThru -WindowStyle Hidden
            if (-not $uninstallProcess.WaitForExit(60000)) {
                try { $uninstallProcess.Kill(); [void]$uninstallProcess.WaitForExit(10000) } catch { }
                $cleanupErrors.Add('Test uninstaller timed out')
            } else {
                if ($uninstallProcess.ExitCode -ne 0) {
                    $cleanupErrors.Add("Test uninstaller exited with code $($uninstallProcess.ExitCode)")
                }
                $timer = [Diagnostics.Stopwatch]::StartNew()
                while (Test-Path -LiteralPath $appPath) {
                    if ($timer.Elapsed.TotalSeconds -gt 20) { $cleanupErrors.Add('Test installation was not removed'); break }
                    Start-Sleep -Milliseconds 50
                }
            }
        } catch {
            $cleanupErrors.Add("Test uninstaller failed: $($_.Exception.Message)")
        } finally {
            if ($uninstallProcess) { $uninstallProcess.Dispose() }
        }
    }
    if ($cleanupErrors.Count -gt 0) {
        if ($null -eq $failure) { throw ($cleanupErrors -join '; ') }
        Write-Output ("Installer cleanup warning: " + ($cleanupErrors -join '; '))
    }
}
$results.Add('uninstall')
if (Compare-Object @($expected.cases) @($results)) { throw 'Installer results differ from expected behavior' }
$results | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $OutputDirectory 'results.json') -Encoding UTF8
$results | ForEach-Object { Write-Output "PASS: $_" }
