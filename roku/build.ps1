param(
    [string]$Output = (Join-Path $PSScriptRoot 'nerdflix-roku.zip')
)

$ErrorActionPreference = 'Stop'
$source = @('manifest', 'source', 'components') | ForEach-Object {
    Join-Path $PSScriptRoot $_
}
Compress-Archive -LiteralPath $source -DestinationPath $Output -Force
Get-Item -LiteralPath $Output
