param(
    [Parameter(Mandatory = $true)][string]$Tag,
    [Parameter(Mandatory = $true)][string]$Commit,
    [string]$Repository = 'XiangZi7/MiraiHub'
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$projectDir = Split-Path -Parent $PSScriptRoot
Push-Location $projectDir
try {
    node scripts/release-version.mjs $Tag --check
    if ($LASTEXITCODE -ne 0) { throw 'Release version check failed.' }
    if ($Commit -cnotmatch '\A[0-9a-f]{40}\z') { throw 'Commit must be a full Git SHA.' }
    $version = $Tag.Substring(1)
    $buildDir = Join-Path $projectDir 'src-tauri/target/release'
    $appExe = Join-Path $buildDir 'miraihub.exe'
    $installer = Join-Path $buildDir "bundle/nsis/MiraiHub_${version}_x64-setup.exe"
    # 皮肤目录由 tauri-build 从 src-tauri/skins 复制到 exe 旁边（bundle.resources）。
    $skinsDir = Join-Path $buildDir 'skins'
    $frontendDir = Join-Path $buildDir 'dist'
    $frontendManifest = Join-Path $frontendDir 'frontend.ini'
    foreach ($file in @($appExe, $installer, "$installer.sig", $frontendManifest)) {
        if (!(Test-Path -LiteralPath $file -PathType Leaf) -or (Get-Item -LiteralPath $file).Length -eq 0) {
            throw "Missing build output: $file"
        }
    }
    if (!(Test-Path -LiteralPath $skinsDir -PathType Container)) {
        throw "Missing build output: $skinsDir"
    }
    # 仅加入本次编译清单列出的资源，排除增量构建遗留的旧文件。
    $frontendFiles = [ordered]@{ 'frontend.ini' = $frontendManifest }
    $frontendLines = Get-Content -LiteralPath $frontendManifest
    if ($frontendLines[0] -cne '[Files]') { throw "Invalid frontend manifest: $frontendManifest" }
    foreach ($line in ($frontendLines | Select-Object -Skip 1)) {
        $name, $digest = $line -split '=', 2
        if ($name -notmatch '^[^/\\:*?"<>|]+(?:/[^/\\:*?"<>|]+)*$' -or
            $name -match '(^|/)\.{1,2}(/|$)' -or $digest -cnotmatch '^[0-9a-f]{64}$') {
            throw "Invalid frontend manifest entry: $line"
        }
        $file = Join-Path $frontendDir $name
        if (!(Test-Path -LiteralPath $file -PathType Leaf) -or
            (Get-FileHash -Algorithm SHA256 -LiteralPath $file).Hash.ToLowerInvariant() -ne $digest) {
            throw "Missing or mismatched frontend file: $file"
        }
        $frontendFiles.Add($name, $file)
    }
    if (!$frontendFiles.Contains('index.html') -or !$frontendFiles.Contains('splash.html')) {
        throw "Missing frontend entry pages: $frontendManifest"
    }
    # Refuse stale binaries from a different version in a local build/cache.
    $binaryVersion = (Get-Item -LiteralPath $appExe).VersionInfo.ProductVersion
    if ($binaryVersion -ne $version) { throw "Binary version $binaryVersion does not match $version" }

    $outputDir = Join-Path $projectDir 'release-output'
    if (Test-Path -LiteralPath $outputDir) {
        throw 'release-output already exists. Move it away before packaging a new release.'
    }
    New-Item -ItemType Directory -Path $outputDir | Out-Null
    $setupName = "MiraiHub_${version}_windows_x64_setup.exe"
    $zipName = "MiraiHub_${version}_windows_x64_portable.zip"
    Copy-Item -LiteralPath $installer -Destination (Join-Path $outputDir $setupName)
    Copy-Item -LiteralPath "$installer.sig" -Destination (Join-Path $outputDir "$setupName.sig")
    node scripts/updater-manifest.mjs $Tag $Repository $outputDir
    if ($LASTEXITCODE -ne 0) { throw 'Updater manifest generation failed.' }

    # 便携版解压后得到与安装版相同的前端散文件及目录。
    $portableFiles = [ordered]@{ 'miraihub.exe' = $appExe }
    foreach ($skin in (Get-ChildItem -LiteralPath $skinsDir -File -Recurse)) {
        $name = [IO.Path]::GetRelativePath($buildDir, $skin.FullName).Replace('\', '/')
        $portableFiles.Add($name, $skin.FullName)
    }
    foreach ($name in $frontendFiles.Keys) {
        $portableFiles.Add("dist/$name", $frontendFiles[$name])
    }
    $zipPath = Join-Path $outputDir $zipName
    $portableZip = [IO.Compression.ZipFile]::Open($zipPath, 'Create')
    try {
        foreach ($name in $portableFiles.Keys) {
            [IO.Compression.ZipFileExtensions]::CreateEntryFromFile(
                $portableZip, $portableFiles[$name], $name, 'Optimal'
            ) | Out-Null
        }
    } finally {
        $portableZip.Dispose()
    }
    $manifest = [ordered]@{
        name = 'MiraiHub'
        version = $version
        tag = $Tag
        commit = $Commit
        platform = 'windows'
        arch = 'x64'
        prerelease = $version.Contains('-')
    }
    $manifest | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $outputDir 'version.json') -Encoding utf8NoBOM
    $checksums = foreach ($name in @($setupName, "$setupName.sig", $zipName, 'version.json', 'latest.json')) {
        $hash = (Get-FileHash -LiteralPath (Join-Path $outputDir $name) -Algorithm SHA256).Hash.ToLowerInvariant()
        "$hash  $name"
    }
    [System.IO.File]::WriteAllText((Join-Path $outputDir 'SHA256SUMS.txt'), ($checksums -join "`n") + "`n")
    Get-ChildItem -LiteralPath $outputDir | Select-Object Name, Length
} finally {
    Pop-Location
}
