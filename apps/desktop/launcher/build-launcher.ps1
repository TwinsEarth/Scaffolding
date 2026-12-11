# Build the Windows elevation launcher with the .NET Framework compiler.
# Keep this file ASCII-only: electron-builder invokes Windows PowerShell 5.1,
# which reads BOM-less scripts as ANSI. The Chinese output name is decoded
# from UTF-8 base64 so the script stays portable.
$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path -LiteralPath $csc)) { throw "csc.exe not found: $csc" }
$source = Get-ChildItem -LiteralPath $here -Filter '*.cs' | Select-Object -First 1
$icon = Get-ChildItem -LiteralPath $here -Filter '*.ico' | Select-Object -First 1
if ($null -eq $source) { throw 'launcher source not found' }
$name = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('5oCn6IO95qih5byP4oCU5ZCv5Yqo5ZmoLmV4ZQ=='))
$output = Join-Path $here $name
$arguments = @('/nologo', '/target:winexe', '/platform:x64', '/optimize+', "/out:$output", $source.FullName,
  '/reference:System.Windows.Forms.dll', '/reference:System.Drawing.dll')
if ($null -ne $icon) { $arguments += "/win32icon:$($icon.FullName)" }
& $csc @arguments
if ($LASTEXITCODE -ne 0) { throw "csc exited $LASTEXITCODE" }
Get-Item -LiteralPath $output | Select-Object FullName, Length, LastWriteTime
