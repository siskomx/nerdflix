param([Parameter(Mandatory)][string]$Check)
$ErrorActionPreference='Stop'
$cache=Join-Path $env:USERPROFILE '.gradle/caches/modules-2/files-2.1'
function Jar($group,$module,$version){
  $result=Get-ChildItem -LiteralPath (Join-Path $cache "$group/$module/$version") -Recurse -File -Filter "$module-$version.jar" | Select-Object -First 1
  if(!$result){throw "Gradle compiler dependency unavailable: $module $version"}
  $result.FullName
}
$std=Jar org.jetbrains.kotlin kotlin-stdlib 2.1.21
$coroutines=Jar org.jetbrains.kotlinx kotlinx-coroutines-core-jvm 1.8.0
$runtime="$std;$coroutines"
$compiler=@(
  (Jar org.jetbrains.kotlin kotlin-compiler-embeddable 2.1.21)
  $std
  (Jar org.jetbrains.kotlin kotlin-script-runtime 2.1.21)
  (Jar org.jetbrains.kotlin kotlin-reflect 2.0.21)
  $coroutines
  (Jar org.jetbrains annotations 23.0.0)
  (Jar org.jetbrains.intellij.deps trove4j 1.0.20200330)
) -join ';'
$repo=(Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
$output=Join-Path $env:TEMP ("nerdflix-hybrid-jvm-"+[guid]::NewGuid().ToString('N')+".jar")
$sources=@((Join-Path $repo 'android-shared/src/main/java/com/nerdflix/SourceConnection.kt'))
if($Check -eq 'CombinedCheck'){$sources+=(Join-Path $repo 'android-shared/src/main/java/com/nerdflix/CombinedSources.kt')}
$sources+=(Join-Path $PSScriptRoot "$Check.kt")
try {
    rtk proxy java -cp $compiler org.jetbrains.kotlin.cli.jvm.K2JVMCompiler -no-stdlib -no-reflect -classpath $runtime -d $output @sources
    if($LASTEXITCODE -ne 0){exit $LASTEXITCODE}
    rtk proxy java --add-modules jdk.httpserver -cp "$output;$runtime" "${Check}Kt"
    exit $LASTEXITCODE
} finally {
    if(Test-Path -LiteralPath $output){Remove-Item -LiteralPath $output -Force}
}
