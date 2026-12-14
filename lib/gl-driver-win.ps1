param(
    [Parameter(Mandatory = $true)]
    [string]$BatchPath,
    [Parameter(Mandatory = $true)]
    [string]$OutPath
)

$ErrorActionPreference = 'Stop'
$csPath = Join-Path $PSScriptRoot 'gl-driver-win.cs'
$csCode = Get-Content -LiteralPath $csPath -Raw -Encoding UTF8
Add-Type -TypeDefinition $csCode -ReferencedAssemblies 'System.Web.Extensions'
[GlDriverRunner]::RunBatch($BatchPath, $OutPath)
