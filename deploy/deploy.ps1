# First install: deploy.ps1 -Server user@host -Bootstrap -Email user@example.org
param(
    [Parameter(Mandatory=$true)][string]$Server,
    [int]$Port=22,
    [switch]$Bootstrap,
    [string]$Email="",
    [string]$Domain="",
    [string]$AppDir="/opt/bratstvo",
    [switch]$DryRun
)
$ErrorActionPreference="Stop"
$options=@($Server, "--port", $Port, "--app-dir", $AppDir)
if ($Bootstrap) { $options+="--bootstrap" }
if ($Email) { $options+=@("--email",$Email) }
if ($Domain) { $options+=@("--domain",$Domain) }
if ($DryRun) { $options+="--dry-run" }
python "$PSScriptRoot/update_vps.py" @options
exit $LASTEXITCODE
