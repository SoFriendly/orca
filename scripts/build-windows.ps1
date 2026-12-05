# Build script for Windows
# Usage: .\scripts\build-windows.ps1 [major|minor|patch]
# If bump type provided, version will be incremented before build

param(
    [string]$BumpType
)

$ErrorActionPreference = "Stop"

# Add Windows SDK to PATH for signtool (find latest installed version)
$sdkBase = "C:\Program Files (x86)\Windows Kits\10\bin"
$sdkPath = Get-ChildItem $sdkBase -Directory -Filter "10.*" -ErrorAction SilentlyContinue |
    Sort-Object Name -Descending | Select-Object -First 1
if ($sdkPath) {
    $sdkBin = Join-Path $sdkPath.FullName "x64"
    $env:PATH = "$sdkBin;$env:PATH"
    Write-Host "Added Windows SDK to PATH: $sdkBin"
} else {
    Write-Warning "Windows SDK not found at $sdkBase"
}

# Load environment variables from .env.local if it exists
if (Test-Path .env.local) {
    Get-Content .env.local | ForEach-Object {
        if ($_ -match '^([^#][^=]+)=(.*)$') {
            $name = $matches[1].Trim()
            $value = $matches[2].Trim('"')
            Set-Item -Path "env:$name" -Value $value
        }
    }
}

# Bump version if argument provided
if ($BumpType) {
    # Get current version
    $configContent = Get-Content "src-tauri\tauri.conf.json" -Raw
    if ($configContent -match '"version":\s*"(\d+)\.(\d+)\.(\d+)"') {
        $major = [int]$matches[1]
        $minor = [int]$matches[2]
        $patch = [int]$matches[3]
        $currentVersion = "$major.$minor.$patch"

        switch ($BumpType) {
            "major" { $major++; $minor = 0; $patch = 0 }
            "minor" { $minor++; $patch = 0 }
            "patch" { $patch++ }
            default { Write-Error "Invalid bump type. Use: major, minor, or patch"; exit 1 }
        }

        $newVersion = "$major.$minor.$patch"
        Write-Host "Bumping version: $currentVersion -> $newVersion"

        # Update tauri.conf.json
        $configContent = $configContent -replace '"version":\s*"[^"]+"', "`"version`": `"$newVersion`""
        Set-Content "src-tauri\tauri.conf.json" $configContent -NoNewline

        # Update Cargo.toml (only the package version, not dependencies)
        $cargoContent = Get-Content "src-tauri\Cargo.toml" -Raw
        $cargoContent = $cargoContent -replace '(\[package\][\s\S]*?\nversion\s*=\s*)"[^"]+"', "`$1`"$newVersion`""
        Set-Content "src-tauri\Cargo.toml" $cargoContent -NoNewline

        # Update package.json if exists
        if (Test-Path "package.json") {
            $pkgContent = Get-Content "package.json" -Raw
            $pkgContent = $pkgContent -replace '"version":\s*"[^"]+"', "`"version`": `"$newVersion`""
            Set-Content "package.json" $pkgContent -NoNewline
        }
    }
}

# Check for signing key (for Tauri update signatures)
if (-not $env:TAURI_SIGNING_PRIVATE_KEY) {
    Write-Warning "TAURI_SIGNING_PRIVATE_KEY not set - updates won't be signed"
}

# Verify code signing certificate is available (Sectigo USB token)
Write-Host "Checking for code signing certificate..."
$cert = Get-ChildItem Cert:\CurrentUser\My -CodeSigningCert | Where-Object { $_.Subject -like "*SoFriendly*" }
if ($cert) {
    Write-Host "Found code signing certificate: $($cert.Subject)" -ForegroundColor Green
    Write-Host "Thumbprint: $($cert.Thumbprint)"
    Write-Host "Expires: $($cert.NotAfter)"
} else {
    Write-Warning "Code signing certificate not found. Make sure your Sectigo USB token is connected."
    $response = Read-Host "Continue without code signing? (y/N)"
    if ($response -ne 'y') {
        exit 1
    }
}

Write-Host ""
Write-Host "Cleaning previous build artifacts..."
Remove-Item -Path "src-tauri\target\release\bundle\msi\*" -Force -ErrorAction SilentlyContinue
Remove-Item -Path "src-tauri\target\release\bundle\nsis\*" -Force -ErrorAction SilentlyContinue

Write-Host "Building Tailtop for Windows..."

# Build the app
npm run tauri -- build

Write-Host ""
Write-Host "Build complete!"

# Collect build artifacts
$msiFiles = Get-ChildItem -Path "src-tauri\target\release\bundle\msi\*.msi" -ErrorAction SilentlyContinue
$nsisFiles = Get-ChildItem -Path "src-tauri\target\release\bundle\nsis\*.exe" -ErrorAction SilentlyContinue

# Re-generate Tauri updater signatures first (before Authenticode signing).
# The build already generated .sig files, but we regenerate them here so the
# order is: (1) updater .sig for unsigned binary, (2) Authenticode sign,
# (3) re-generate .sig for signed binary.  By doing the Authenticode sign
# LAST we guarantee nothing can strip it afterward.
if ($env:TAURI_SIGNING_PRIVATE_KEY) {
    Write-Host ""
    Write-Host "Generating Tauri updater signatures (pre-codesign)..." -ForegroundColor Cyan
    foreach ($file in @($msiFiles) + @($nsisFiles)) {
        if (-not $file) { continue }
        Write-Host "Signing $($file.Name) for updater..."
        $sigArgs = @("signer", "sign")
        if ($env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD) {
            $sigArgs += "--password"
            $sigArgs += $env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD
        }
        $sigArgs += "--private-key"
        $sigArgs += $env:TAURI_SIGNING_PRIVATE_KEY
        $sigArgs += $file.FullName
        npx tauri @sigArgs
        if ($LASTEXITCODE -ne 0) {
            Write-Error "Failed to sign $($file.Name) for updater"
            exit 1
        }
    }
}

# Sign the installers with Authenticode (must be LAST step before upload)
if ($cert) {
    Write-Host ""
    Write-Host "Signing installers with Sectigo certificate..." -ForegroundColor Cyan
    Write-Host "(Your USB token will prompt for PIN)" -ForegroundColor Yellow
    $signtool = (Get-Command signtool.exe -ErrorAction SilentlyContinue).Source
    if (-not $signtool) {
        Write-Error "signtool.exe not found in PATH"
        exit 1
    }
    $thumbprint = $cert.Thumbprint

    foreach ($file in @($msiFiles) + @($nsisFiles)) {
        if (-not $file) { continue }
        Write-Host "Signing $($file.Name)..."
        & $signtool sign /sha1 $thumbprint /fd SHA256 /tr http://timestamp.sectigo.com /td SHA256 $file.FullName
        if ($LASTEXITCODE -ne 0) {
            Write-Error "signtool failed for $($file.Name)"
            exit 1
        }
    }

    Write-Host "Signing complete!" -ForegroundColor Green

    # Re-generate Tauri updater signatures for the code-signed binaries
    if ($env:TAURI_SIGNING_PRIVATE_KEY) {
        Write-Host ""
        Write-Host "Re-generating updater signatures for code-signed binaries..." -ForegroundColor Cyan
        foreach ($file in @($msiFiles) + @($nsisFiles)) {
            if (-not $file) { continue }
            Write-Host "Re-signing $($file.Name) for updater..."
            $sigArgs = @("signer", "sign")
            if ($env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD) {
                $sigArgs += "--password"
                $sigArgs += $env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD
            }
            $sigArgs += "--private-key"
            $sigArgs += $env:TAURI_SIGNING_PRIVATE_KEY
            $sigArgs += $file.FullName
            npx tauri @sigArgs
            if ($LASTEXITCODE -ne 0) {
                Write-Error "Failed to re-sign $($file.Name) for updater"
                exit 1
            }
        }
        Write-Host "Updater signatures regenerated!" -ForegroundColor Green
    }

    # Verify Authenticode signatures survived the Tauri re-signing
    Write-Host ""
    Write-Host "Verifying Authenticode signatures..." -ForegroundColor Cyan
    foreach ($file in @($msiFiles) + @($nsisFiles)) {
        if (-not $file) { continue }
        $authSig = Get-AuthenticodeSignature $file.FullName
        if ($authSig.Status -ne "Valid") {
            Write-Error "Authenticode signature MISSING on $($file.Name) after Tauri re-signing! Status: $($authSig.Status)"
            exit 1
        }
        Write-Host "  $($file.Name): $($authSig.Status) - $($authSig.SignerCertificate.Subject)" -ForegroundColor Green
    }
} else {
    Write-Warning "Code signing certificate not available - installers will show 'Unknown Publisher'"
}

Write-Host ""
Write-Host "Artifacts are in: src-tauri\target\release\bundle\"

# List the built artifacts
Write-Host ""
Write-Host "Built files:"
Get-ChildItem -Path "src-tauri\target\release\bundle\msi" -ErrorAction SilentlyContinue
Get-ChildItem -Path "src-tauri\target\release\bundle\nsis" -ErrorAction SilentlyContinue

# Upload to Cloudflare R2
Write-Host ""
Write-Host "Uploading to Cloudflare R2..." -ForegroundColor Cyan
& "$PSScriptRoot\upload-to-cloudflare.ps1"
