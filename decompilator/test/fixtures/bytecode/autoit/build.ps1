# Compiles fixture.au3 with AutoIt's own Aut2Exe (Windows only), for the integration tests.
#
#   pwsh test/fixtures/bytecode/autoit/build.ps1 -Out <folder> -AutoIt33 <AutoIt 3.3 'install' folder> -AutoIt32 <AutoIt 3.2.4 folder>
#
# fixture-x86.exe and fixture-x64.exe: AutoIt 3.3 (EA06, tokenised script), no UPX.
# fixture.a3x: the same as a bare AutoIt archive.
# fixture-3.2.exe and fixture-3.2u.exe: AutoIt 3.2.4.9's ANSI and Unicode compilers
# (EA05, script stored as text).
# Each embeds payload.txt with FileInstall.
param(
    [Parameter(Mandatory)] [string] $Out,
    [Parameter(Mandatory)] [string] $AutoIt33,
    [Parameter(Mandatory)] [string] $AutoIt32
)
$ErrorActionPreference = 'Stop'

New-Item -ItemType Directory -Force $Out | Out-Null
$Out = (Resolve-Path $Out).Path
$src = Join-Path $Out 'src'
New-Item -ItemType Directory -Force $src | Out-Null
# Git checks the script out with LF endings; AutoIt's own scripts use CRLF.
$au3 = (Get-Content -Raw (Join-Path $PSScriptRoot 'fixture.au3')) -replace '\r?\n', "`r`n"
[IO.File]::WriteAllText((Join-Path $src 'fixture.au3'), $au3)
Copy-Item (Join-Path $PSScriptRoot 'payload.txt') $src

function Invoke-Aut2Exe([string] $Compiler, [string] $Target, [string[]] $Extra) {
    $file = Join-Path $Out $Target
    $arguments = @('/in', "`"$(Join-Path $src 'fixture.au3')`"", '/out', "`"$file`"", '/nopack') + $Extra
    Write-Host "$Compiler $($arguments -join ' ')"
    $p = Start-Process -FilePath $Compiler -ArgumentList $arguments -WorkingDirectory $src -PassThru -NoNewWindow
    # Aut2Exe shows a message box when something is wrong; do not wait for it forever.
    if (-not $p.WaitForExit(120000)) {
        $p.Kill()
        throw "$Compiler did not finish within 2 minutes (a message box?)"
    }
    if (-not (Test-Path $file)) { throw "$Compiler wrote no $Target (exit code $($p.ExitCode))" }
    Write-Host "$Target $((Get-Item $file).Length) bytes"
}

$aut2exe33 = Join-Path $AutoIt33 'Aut2Exe/Aut2exe.exe'
Invoke-Aut2Exe $aut2exe33 'fixture-x86.exe' @('/x86')
Invoke-Aut2Exe $aut2exe33 'fixture-x64.exe' @('/x64')
Invoke-Aut2Exe $aut2exe33 'fixture.a3x' @()
Invoke-Aut2Exe (Join-Path $AutoIt32 'Aut2Exe/Aut2exeA.exe') 'fixture-3.2.exe' @()
Invoke-Aut2Exe (Join-Path $AutoIt32 'Aut2Exe/Aut2exe.exe') 'fixture-3.2u.exe' @()
