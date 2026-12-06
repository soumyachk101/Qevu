# Release Engineering & Verification Guide

This document defines Qevu's packaging, signing-status disclosure, checksum verification, clean-install/upgrade/uninstall checks, and rollback procedures for Apple Silicon macOS (`aarch64-apple-darwin`) and Windows x64 (`x86_64-pc-windows-msvc`).

## 1. Signing Status & Trust Boundaries

Qevu explicitly distinguishes **unsigned personal/CI builds** from **signed and notarized public releases**:

| Build channel | macOS status | Windows status | Intended use |
|---|---|---|---|
| `unsigned` (default CI & local developer builds) | Unsigned / ad-hoc (`signingIdentity: null`, not notarized) | Unsigned (no Authenticode certificate) | Personal builds, local verification, CI artifact inspection |
| `signed` (public release distribution) | Developer ID Application signed, hardened runtime, Apple notarized & stapled | Authenticode signed with RFC 3161 timestamping | Public end-user releases |

**Rules:**
- Unsigned builds must retain the `-unsigned` filename tag and `"signingStatus": "unsigned"` in `RELEASE_METADATA.json`.
- Unsigned personal builds trigger macOS Gatekeeper and Windows SmartScreen warnings. Never claim an unsigned build is trusted or notarized, and never instruct users or automation to disable OS security protections globally.
- `scripts/package-release.mjs --channel signed` fails closed unless valid OS code-signing and macOS notarization/stapling are actually verified on the packaged artifacts.

## 2. Release Artifacts & Checksums

Each platform package run produces:

- **macOS arm64 (`aarch64-apple-darwin`, minimum macOS 13.3):**
  - `Qevu_<version>_aarch64[-unsigned].dmg`
  - `Qevu_<version>_aarch64[-unsigned].app.tar.gz`
- **Windows x64 (`x86_64-pc-windows-msvc`):**
  - `Qevu_<version>_x64_en-US[-unsigned].msi`
  - `Qevu_<version>_x64-setup[-unsigned].exe`
- **Common notices & integrity files:**
  - `THIRD_PARTY_NOTICES.md`
  - `LICENSE-llama`
  - `RELEASE_METADATA.json` (commit SHA, version, target, runtime revision/digest, exact signing/notarization status, artifact list)
  - `SHA256SUMS.txt` (SHA-256 digests for all artifacts and notices)

### Verify Checksums

macOS:

```sh
shasum -a 256 -c SHA256SUMS.txt
```

Windows PowerShell:

```powershell
Get-Content SHA256SUMS.txt | Where-Object { $_ -and -not $_.StartsWith('#') } | ForEach-Object {
  $expected, $file = $_ -split '  ', 2
  $actual = (Get-FileHash -Algorithm SHA256 -LiteralPath $file).Hash.ToLowerInvariant()
  if ($actual -ne $expected) { throw "Checksum mismatch for $file" }
  "$file : OK"
}
```

## 3. Pre-Release Qualification Checklist

Run all checks from the repository root before cutting a release:

1. **Runtime & Notices Preparation**
   - Prepare the verified pinned runtime (`node scripts/prepare-desktop-runtime.mjs` or `--offline` with `QEVU_RUNTIME_CACHE` pointing to a directory holding the pinned archive).
   - Verify third-party notice coverage (`node --test scripts/*.test.mjs`).
2. **Code Quality, Lint & Tests**
   - Frontend: `npm --prefix apps/desktop ci`, `format:check`, `lint`, `typecheck`, `test`, `build`.
   - Rust: `cargo fmt --all -- --check`, `cargo clippy --locked --workspace --all-targets -- -D warnings`, `cargo test --locked --workspace`.
   - Workflows: `actionlint .github/workflows/ci.yml .github/workflows/model-qualification.yml`.
3. **Installers & Bundle Integrity**
   - macOS arm64: `npm --prefix apps/desktop run tauri -- build --bundles app,dmg --no-sign --target aarch64-apple-darwin -- --locked`, then `node scripts/verify-macos-installer.mjs`, then `node scripts/package-release.mjs`.
   - Windows x64: `npm --prefix apps/desktop run tauri -- build --bundles msi,nsis --target x86_64-pc-windows-msvc -- --locked`, then `node scripts/package-release.mjs`.
   - Confirm bundled resources inside the installed layout include `runtime/llama-server(.exe)`, sibling libraries, `runtime/inventory.json`, `runtime/notices/`, `notices/LICENSE-llama`, and `notices/THIRD_PARTY_NOTICES.md`.
   - Confirm no GGUF model weights are bundled in the installer.
4. **Offline Inference & Clean-Machine Qualification**
   - On a clean macOS arm64 host and a clean Windows x64 host without Rust/Node toolchains:
     1. Install from `.dmg` (macOS) or `.msi` / `-setup.exe` (Windows).
     2. Launch Qevu, provision `gemma-4-E2B_q4_0-it.gguf` via explicit download or offline GGUF import, and verify SHA-256 passes.
     3. Disconnect network interfaces and run multi-turn chat, stop/cancel, and restart recovery.
     4. Upgrade over the installed app and confirm user conversations and models remain intact.
     5. Uninstall and confirm program binaries are removed cleanly.
5. **Signed Public Release Gate (Credential-Gated)**
   - Supply platform signing credentials in a protected release environment (macOS Developer ID Application certificate + notarization API key/credentials; Windows Authenticode certificate + timestamp server).
   - Re-run packaging with `--channel signed`, verify `codesign --verify --deep --strict`, `spctl --assess --type execute`, `xcrun stapler validate` (macOS) and `Get-AuthenticodeSignature` (Windows), and publish signed artifacts with updated `SHA256SUMS.txt`.

## 4. User Data, Upgrade & Uninstall Behavior

- **User data locations (identifier `app.qevu.desktop`):**
  - macOS: `~/Library/Application Support/app.qevu.desktop/`
  - Windows: `%LOCALAPPDATA%\app.qevu.desktop\`
  - Inside app data: `workspace/conversations.sqlite3` (conversation history) and verified GGUF model files.
- **Upgrades:**
  - macOS drag-replace of `Qevu.app` in `/Applications` preserves `~/Library/Application Support/app.qevu.desktop/`.
  - Windows MSI uses a pinned `upgradeCode` (`b7de7836-f656-5231-9faf-05104cb6b6d1`) and `allowDowngrades: false` across both MSI and NSIS so in-place upgrades replace program files while preserving `%LOCALAPPDATA%\app.qevu.desktop\`.
- **Uninstall:**
  - Removing `Qevu.app` (macOS) or running the Windows MSI/NSIS uninstaller removes application binaries and bundled runtime resources without deleting user conversations or installed GGUF models. Users wishing to remove local data must delete their `app.qevu.desktop` data directory explicitly.

## 5. Rollback Procedure

1. **Halt distribution immediately:** Mark the faulty GitHub Release as pre-release/deprecated or remove its faulty installer assets; never overwrite previously published `SHA256SUMS.txt` files under an existing version tag.
2. **Preserve schema safety:** Because `qevu-storage` rejects opening a SQLite database whose `schema_migrations` version is newer than the running app supports, users who launched a newer version with a schema upgrade must **not** downgrade in place over a migrated database without restoring a pre-upgrade copy of `workspace/conversations.sqlite3` (or deleting/moving the newer workspace after exporting needed history).
3. **Issue a forward patch release:** Fix the regression on a new patch version (e.g. `0.1.1` -> `0.1.2`), re-run the full qualification checklist above, and publish new checksums and release notes explaining any migration caveats.
