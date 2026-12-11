# Builds the obfuscated .NET fixtures (Windows only), for the integration tests.
#
#   pwsh test/fixtures/bytecode/dotnet/build.ps1 -Out <folder> -ConfuserEx <ConfuserEx CLI folder>
#
# Bank.exe: Bank.cs compiled with the .NET Framework C# compiler that ships with Windows.
# Bank-confused.exe: the same, renamed by ConfuserEx (its "rename" protection only, plus
# the watermark ConfuserEx always adds), so the strings stay readable.
param(
    [Parameter(Mandatory)] [string] $Out,
    [Parameter(Mandatory)] [string] $ConfuserEx
)
$ErrorActionPreference = 'Stop'

New-Item -ItemType Directory -Force $Out | Out-Null
$Out = (Resolve-Path $Out).Path
# An absolute path: a relative one would be read as a module name ("build\...") and would
# break once the script moves into the work folder.
$confuser = Get-ChildItem -Path (Resolve-Path $ConfuserEx).Path -Recurse -Filter 'Confuser.CLI.exe' | Select-Object -First 1
if (-not $confuser) { throw "Confuser.CLI.exe is not under $ConfuserEx" }
$work = Join-Path $Out 'work'
New-Item -ItemType Directory -Force $work | Out-Null

$csc = Join-Path $env:WINDIR 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'
& $csc /nologo /optimize+ /target:exe "/out:$(Join-Path $Out 'Bank.exe')" (Join-Path $PSScriptRoot 'Bank.cs')
if ($LASTEXITCODE -ne 0) { throw "csc failed ($LASTEXITCODE)" }
Copy-Item (Join-Path $Out 'Bank.exe') $work

@"
<project outputDir="confused" baseDir="." xmlns="http://confuser.codeplex.com">
  <rule pattern="true" preset="none">
    <protection id="rename" />
  </rule>
  <module path="Bank.exe" />
</project>
"@ | Set-Content (Join-Path $work 'Bank.crproj')

Push-Location $work
try {
    & $confuser.FullName -n Bank.crproj
    if ($LASTEXITCODE -ne 0) { throw "ConfuserEx failed ($LASTEXITCODE)" }
} finally {
    Pop-Location
}
Copy-Item (Join-Path $work 'confused/Bank.exe') (Join-Path $Out 'Bank-confused.exe')
Remove-Item -Recurse -Force $work
Get-ChildItem $Out | Format-Table Name, Length -AutoSize | Out-String | Write-Host
