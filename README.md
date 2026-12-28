# Qevu

Qevu is a local-first desktop app foundation for Apple Silicon macOS and x64 Windows. A Tauri 2 window hosts a React and TypeScript interface built with Vite. The interface reads application metadata from Rust through typed IPC. The Rust host runs the bundled llama.cpp server on an authenticated loopback connection. Choose **New conversation** after installing the text model. Replies stream locally and Escape stops generation. Temporary mode holds conversation content in memory. The qualified per-request context is 4,096 tokens, with no cumulative provider quota.

Press **⌘K** on macOS or **Ctrl+K** on Windows to search the current conversation history. In temporary mode, search covers only conversations from that temporary session. Assistant replies support offline Markdown and code copying. Choose **System**, **Light** or **Dark** under **Appearance**.

Qevu also includes opt-in SQLite + FTS5 personal memory with rolling compaction, local project indexing with grounded verifiable citations (`PDF`, `DOCX`, source/text files), immutable conversation branching with sanitized Markdown/JSON export and encrypted `.qvbak` workspace backups (`Argon2id` + `XChaCha20-Poly1305`), host-gated deterministic tools, opt-in vision projector support (`gemma-4-E2B-it-mmproj.gguf`), capability-gated offline voice controls, and explicit-consent SSRF-guarded optional web retrieval.

## Install a model

Open **Settings → Local models**. Choose **Install** for one model and approve the filename and download size in the native dialog. Choose **Import GGUF** to use the matching file offline. Qevu checks its size and SHA-256 before installation. Choose **Resume** after an interrupted download.

Gemma 4 E2B is the default. Its optional image projector downloads separately. The catalog also includes two experimental text models, Qwen2.5 1.5B Instruct (1.12 GB) and Microsoft Phi-3 Mini 4K Instruct (2.39 GB). Their file pins are in `runtime/models.json`. Both require real-device qualification. Phi’s template cannot include project sources or saved memory.

Choose **Select** beside an installed model or use the chat toolbar. Qevu keeps the selection on this device. Switching models requires an idle chat. To remove a model in use, switch models or wait for the runtime to unload, then refresh the library.

## Set up a development machine

- **Apple Silicon macOS** — Run `xcode-select --install` to install Apple's Command Line Tools. Use a native arm64 terminal and the `aarch64-apple-darwin` Rust host.
- **Windows x64** — Install Visual Studio Build Tools with **Desktop development with C++**, the x64 MSVC tools and a Windows SDK. Install the Microsoft Edge WebView2 Runtime if it is missing. Select the `x86_64-pc-windows-msvc` Rust host.
- **Both platforms** — Install Node.js 22.22.3 LTS with its bundled npm, and install Rust through rustup. Run the commands below from the repository root so rustup selects the version in `rust-toolchain.toml`. [Node.js download](https://nodejs.org/dist/v22.22.3/) · [Rust installation](https://rustup.rs/) · [Tauri platform prerequisites](https://v2.tauri.app/start/prerequisites/)

## Run the desktop app

```sh
rustup show active-toolchain
rustup component add rustfmt clippy
cd apps/desktop
npm ci
npm run tauri dev
```

The development command starts Vite and opens the native window. Press Ctrl+C in the terminal to stop it.

Start each command block from the repository root.

## Run the checks

```sh
cd apps/desktop
npm run format:check
npm run lint
npm run typecheck
npm test
npm run build
cd ../..
node scripts/prepare-desktop-runtime.mjs
cargo fmt --all -- --check
cargo clippy --locked --workspace --all-targets -- -D warnings
cargo test --locked --workspace
```

## Build and package the desktop app

From the repository root, prepare the runtime on Apple Silicon macOS or x64 Windows with a native Node.js installation. The script downloads the matching llama.cpp b12359 archive from GitHub (16.9 MB on macOS, 25.1 MB on Windows). It verifies the byte count and SHA-256 from `runtime/gemma-e2b.json` before extraction. Installers never bundle GGUF model weights.

```sh
node scripts/prepare-desktop-runtime.mjs
cd apps/desktop
# Apple Silicon macOS (.app and .dmg, explicitly unsigned personal build):
npm run tauri -- build --bundles app,dmg --no-sign -- --locked
# Windows x64 (.msi and -setup.exe):
# npm run tauri -- build --bundles msi,nsis -- --locked
```

After building installers, stage checksums, signing-status metadata, and license notices:

```sh
node scripts/package-release.mjs --target aarch64-apple-darwin --bundle-dir target/release/bundle --out-dir dist-release --channel unsigned
```

On macOS, `node scripts/verify-macos-installer.mjs` mounts the built `.dmg` in a temporary sandbox and verifies clean installation, bundled runtime and notice integrity, unsigned status, upgrade data preservation, and clean `.app` removal.

Pull requests and pushes to `main` run the same checks and installer builds on each platform. CI builds are **unsigned personal/CI artifacts** (`-unsigned`, not notarized or Authenticode-signed) and are never labeled as signed public releases. See [RELEASE.md](RELEASE.md) for checksum verification, release qualification, signing gates, and rollback steps, and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for bundled runtime and dependency notices.

The default runtime cache is `.cache/qevu/runtime` under your home directory. For an offline build, set `QEVU_RUNTIME_CACHE` to a directory containing the matching archive under its original filename. A qualification cache containing that archive also works. Run `node scripts/prepare-desktop-runtime.mjs --offline` from the repository root to require a cache hit. Each run verifies the cached archive.

The generated `apps/desktop/src-tauri/gen/runtime/` directory contains the server, its sibling libraries, upstream notices and `inventory.json`. The inventory records the native target, runtime revision, archive digest, relative server path and SHA-256 of each payload file. Desktop bundles also include `notices/LICENSE-llama` and `notices/THIRD_PARTY_NOTICES.md`. Preparation reuses an identical tree. When changing pins or targets, remove the old generated runtime directory before preparing the new one.

## Qualify the standalone model

Use Node.js 22.22.3 and run these PowerShell commands from the repository root on Windows x64 or Apple Silicon macOS. The provisioner downloads and verifies the Gemma 4 E2B instruction-tuned Q4_0 text model (about 3.35 GB) and the pinned llama.cpp runtime for your platform. Node.js is a build and qualification tool.

```powershell
$directory = Join-Path ([System.IO.Path]::GetTempPath()) 'qevu-qualification'
node scripts/provision-qualification.mjs --directory $directory
```

After provisioning, you can disconnect from the network. Use the same shell to run the CPU probe with the verified local inputs.

```powershell
$inputs = Join-Path $directory 'inputs.json'
node scripts/qualify-inference.mjs --inputs $inputs --backend cpu --output (Join-Path $directory 'qualification-result-cpu.json')
```

Hosted CI runs the CPU probe on both platforms. To collect separate Metal evidence on a physical Apple Silicon Mac, use the same inputs.

```powershell
node scripts/qualify-inference.mjs --inputs $inputs --backend metal --output (Join-Path $directory 'qualification-result-metal.json')
```

Each result covers standalone text inference on the tested machine and backend. Google lists the model under Apache 2.0, and llama.cpp uses the MIT license. [Google model card](https://huggingface.co/google/gemma-4-E2B-it-qat-q4_0-gguf/blob/675cff42a74c774d6cb76f76d8eacb49b48c9b93/README.md) · [Apache 2.0 license](https://www.apache.org/licenses/LICENSE-2.0) · [llama.cpp license](https://github.com/ggml-org/llama.cpp/blob/b1b770d90d94cad9e9ea5b993bdbc383a522fb28/LICENSE)

## Measure local inference

After provisioning the pinned inputs, run the benchmark from the repository root. It records one process-cold generation, three warmups, five measured warm generations, a loaded idle interval and server-confirmed cancellation. The synthetic prompt fills roughly 98% of a 4K slot. Each generation requests fresh prompt evaluation.

```powershell
node scripts/benchmark-inference.mjs --inputs $inputs --backend cpu --context 4096 --output (Join-Path $directory 'benchmark-4k')
```

The output directory contains `benchmark-raw.csv` and `benchmark-summary.json`. Apple Silicon also accepts `--backend metal`. Larger context sizes are explicit experiments subject to local memory preflight. The pressure and memory estimates do not qualify a production context size. The RSS peak is sampled process memory. Process-attributable GPU memory is reported as unavailable.
