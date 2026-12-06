# Qevu

Qevu is a local-first desktop app foundation for Apple Silicon macOS and x64 Windows. A Tauri 2 window hosts a React and TypeScript interface built with Vite. The interface reads application metadata from Rust through typed IPC. This foundation has no chat or model inference.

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
cargo fmt --all -- --check
cargo clippy --locked --workspace --all-targets -- -D warnings
cargo test --locked --workspace
```

## Build the desktop app

```sh
cd apps/desktop
npm run tauri -- build --no-bundle -- --locked
```

This embeds the production frontend in a native release executable. From the repository root, launch `target/release/qevu-desktop` on macOS or `target\release\qevu-desktop.exe` on Windows. Pull requests and pushes to `main` run the same checks and native build on each platform. Each CI job retains its step outcomes and successful builds for 14 days.
