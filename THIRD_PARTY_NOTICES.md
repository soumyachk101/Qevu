# Third-Party Notices

Qevu bundles a pinned native inference runtime, Rust host dependencies, and React/TypeScript frontend packages. Model weights are **not** bundled in Qevu installers and must be downloaded or imported explicitly by the user.

## 1. Bundled Inference Runtime

### llama.cpp (`b12359`)

- **Upstream repository:** <https://github.com/ggml-org/llama.cpp>
- **Pinned tag / commit:** `b12359` (`b1b770d90d94cad9e9ea5b993bdbc383a522fb28`)
- **License:** MIT
- **Bundled notice files:** `runtime/LICENSE-llama` (copied to `notices/LICENSE-llama` in desktop bundles) and upstream archive notices under `runtime/notices/`.

```text
MIT License

Copyright (c) 2023-2026 The ggml authors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

### Windows Runtime Sibling Libraries (Windows x64 bundles)

- **LLVM OpenMP (`libomp.dll`):** Included in `llama-b12359-bin-win-cpu-x64.zip` under `Apache-2.0 WITH LLVM-exception`. Its upstream license notice (`LICENSE-LLVM-OpenMP`) is bundled under `runtime/notices/`.

## 2. Separately Provisioned Model Weights (Not Bundled)

The default model is available by explicit download or offline import.

- **Model ID:** `google/gemma-4-E2B-it-qat-q4_0-gguf`
- **Pinned repository revision:** `675cff42a74c774d6cb76f76d8eacb49b48c9b93`
- **Model card:** <https://huggingface.co/google/gemma-4-E2B-it-qat-q4_0-gguf/blob/675cff42a74c774d6cb76f76d8eacb49b48c9b93/README.md>
- **License:** `Apache-2.0` (per `runtime/gemma-e2b.json` and the upstream model card; see also <https://ai.google.dev/gemma/docs/gemma_4_license>)

Optional text models are available separately. The catalog in `runtime/models.json` pins the exact GGUF files and checksums.

- [Qwen2.5 1.5B Instruct](https://huggingface.co/Qwen/Qwen2.5-1.5B-Instruct-GGUF/blob/91cad51170dc346986eccefdc2dd33a9da36ead9/README.md) · [Apache-2.0](https://huggingface.co/Qwen/Qwen2.5-1.5B-Instruct-GGUF/blob/91cad51170dc346986eccefdc2dd33a9da36ead9/LICENSE)
- [Microsoft Phi-3 Mini 4K Instruct](https://huggingface.co/microsoft/Phi-3-mini-4k-instruct-gguf/blob/a64113399c2f6b8ad3e11c394733a2ddadaa7f33/README.md) · [MIT](https://huggingface.co/microsoft/Phi-3-mini-4k-instruct-gguf/blob/a64113399c2f6b8ad3e11c394733a2ddadaa7f33/LICENSE) · [Notices](https://huggingface.co/microsoft/Phi-3-mini-4k-instruct-gguf/blob/a64113399c2f6b8ad3e11c394733a2ddadaa7f33/NOTICE.md)

## 3. Rust Workspace Dependencies (`Cargo.lock`)

Direct runtime dependencies of the Qevu desktop host and workspace crates:

| Crate | Version | License |
|---|---|---|
| `argon2` | 0.6.0 | MIT OR Apache-2.0 |
| `base64` | 0.23.1 | MIT OR Apache-2.0 |
| `bytes` | 1.12.2 | MIT |
| `chacha20poly1305` | 0.11.0 | Apache-2.0 OR MIT |
| `chrono` | 0.4.45 | MIT OR Apache-2.0 |
| `flate2` | 1.1.11 | MIT OR Apache-2.0 |
| `fs2` | 0.4.3 | MIT/Apache-2.0 |
| `futures-util` | 0.3.34 | MIT OR Apache-2.0 |
| `getrandom` | 0.4.3 | MIT OR Apache-2.0 |
| `glob` | 0.3.4 | MIT OR Apache-2.0 |
| `hex` | 0.4.3 | MIT OR Apache-2.0 |
| `http-body-util` | 0.1.5 | MIT |
| `hyper` | 1.13.0 | MIT |
| `hyper-util` | 0.1.21 | MIT |
| `libc` | 0.2.191 | MIT OR Apache-2.0 |
| `png` | 0.18.1 | MIT OR Apache-2.0 |
| `quick-xml` | 0.42.0 | MIT |
| `regex` | 1.13.2 | MIT OR Apache-2.0 |
| `reqwest` | 0.13.5 | MIT OR Apache-2.0 |
| `rfd` | 0.18.0 | MIT |
| `rusqlite` (with bundled SQLite, Public Domain) | 0.38.0 | MIT |
| `serde` | 1.0.229 | MIT OR Apache-2.0 |
| `serde_json` | 1.0.154 | MIT OR Apache-2.0 |
| `sha2` | 0.11.3 | MIT OR Apache-2.0 |
| `tauri` | 2.13.0 | Apache-2.0 OR MIT |
| `tauri-build` (build-time) | 2.8.0 | Apache-2.0 OR MIT |
| `thiserror` | 2.0.21 | MIT OR Apache-2.0 |
| `tokio` | 1.54.1 | MIT |
| `url` | 2.5.9 | MIT OR Apache-2.0 |
| `uuid` | 1.29.3 | Apache-2.0 OR MIT |
| `windows-sys` | 0.61.2 | MIT OR Apache-2.0 |
| `zeroize` | 1.9.2 | Apache-2.0 OR MIT |

Transitive dependencies in `Cargo.lock` (450 external crates total) use permissive licenses (`MIT`, `Apache-2.0`, `BSD-2-Clause`, `BSD-3-Clause`, `ISC`, `Zlib`, `Unicode-3.0`, `CC0-1.0`, `0BSD`, `Unlicense`, `Apache-2.0 WITH LLVM-exception`) plus the following `MPL-2.0` / multi-licensed crates:

- **MPL-2.0 crates (source-available under MPL-2.0 from upstream repositories):**
  - `cssparser` 0.38.0 (<https://github.com/servo/rust-cssparser>)
  - `cssparser-macros` 0.7.1 (<https://github.com/servo/rust-cssparser>)
  - `dtoa-short` 0.3.5 (<https://github.com/upsuper/dtoa-short>)
  - `option-ext` 0.2.0 (<https://github.com/soc/option-ext.git>)
  - `selectors` 0.41.0 (<https://github.com/servo/stylo>)
- **Dual/tri-licensed crates used under permissive terms:**
  - `r-efi` 5.3.0 / 6.0.0 (`MIT OR Apache-2.0 OR LGPL-2.1-or-later`, used under `MIT OR Apache-2.0`)

## 4. Frontend Dependencies (`apps/desktop/package-lock.json`)

Direct runtime dependencies bundled into the desktop frontend:

| Package | Version | License |
|---|---|---|
| `@lezer/highlight` | 1.2.5 | MIT |
| `@lezer/javascript` | 1.5.7 | MIT |
| `@lezer/python` | 1.1.21 | MIT |
| `@lezer/rust` | 1.0.3 | MIT |
| `@tauri-apps/api` | 2.13.0 | Apache-2.0 OR MIT |
| `mdast-util-from-markdown` | 2.1.0 | MIT |
| `react` | 19.1.10 | MIT |
| `react-dom` | 19.1.10 | MIT |

All 208 locked npm packages in `apps/desktop/package-lock.json` use permissive licenses (`MIT`, `Apache-2.0`, `BSD-2-Clause`, `BSD-3-Clause`, `ISC`, `MIT-0`).
