# Builds the MSVC fixtures for test/integration/native.itest.ts, in a shell where
# cl.exe is on PATH (CI: ilammy/msvc-dev-cmd).
#
#   pwsh test/fixtures/native/build-msvc.ps1 <output folder>
#
# Writes <output>/native/:
#   msvc-pdb/hello.exe + hello.pdb     C, with a PDB (/Zi /DEBUG)
#   msvc-nopdb/hello.exe               C, no PDB and no symbols
#   msvc-cpp-pdb/shapes.exe + .pdb     C++ classes, virtual functions, RTTI, with a PDB
#   msvc-cpp-lost-pdb/shapes.exe       the same, naming a PDB that is not there (as most released programs do)
#   msvc-cpp-twins/twins.exe           C++ without a PDB, with different classes that share one name
# All link the C runtime dynamically (/MD) to keep the programs small.
param([Parameter(Mandatory = $true)][string]$Out)
$ErrorActionPreference = 'Stop'
$here = $PSScriptRoot
$root = Join-Path ([IO.Path]::GetFullPath($Out)) 'native'

function Build([string]$Part, [string[]]$ClArgs) {
  $dir = Join-Path $root $Part
  if (Test-Path $dir) { Remove-Item -Recurse -Force $dir }
  New-Item -ItemType Directory -Force $dir | Out-Null
  Push-Location $dir
  try {
    & cl.exe @ClArgs
    if ($LASTEXITCODE -ne 0) { throw "cl.exe failed for $Part ($LASTEXITCODE)" }
    Remove-Item -Force *.obj -ErrorAction SilentlyContinue
  } finally {
    Pop-Location
  }
  Write-Host "${Part}:"
  Get-ChildItem $dir | Format-Table Name, Length | Out-String | Write-Host
}

Build 'msvc-pdb' @('/nologo', '/MD', '/Od', '/Zi', (Join-Path $here 'hello.c'), '/Fehello.exe', '/link', '/DEBUG:FULL')
Build 'msvc-nopdb' @('/nologo', '/MD', '/O1', (Join-Path $here 'hello.c'), '/Fehello.exe', '/link', '/DEBUG:NONE')
Build 'msvc-cpp-pdb' @('/nologo', '/MD', '/O1', '/GR', '/EHsc', '/Zi', (Join-Path $here 'shapes.cpp'), '/Feshapes.exe', '/link', '/DEBUG:FULL')
Build 'msvc-cpp-lost-pdb' @('/nologo', '/MD', '/O1', '/GR', '/EHsc', '/Zi', (Join-Path $here 'shapes.cpp'), '/Feshapes.exe', '/link', '/DEBUG:FULL')
Remove-Item -Force (Join-Path $root 'msvc-cpp-lost-pdb/*.pdb')
Build 'msvc-cpp-twins' @('/nologo', '/MD', '/O1', '/GR', '/EHsc', '/std:c++20', '/Zc:lambda', (Join-Path $here 'twins.cpp'), (Join-Path $here 'twins_other.cpp'), '/Fetwins.exe', '/link', '/DEBUG:NONE')
