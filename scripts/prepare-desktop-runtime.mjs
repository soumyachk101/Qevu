/**
 * [INPUT]: Consumes the native llama.cpp archive through withVerifiedRuntime.
 * [OUTPUT]: Stages the server, sibling libraries, upstream notices and inventory.json.
 * [POS]: Build-time resource preparation for the Tauri desktop host.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  chmod, copyFile, lstat, mkdir, mkdtemp, readdir, realpath, rename, rm, writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { compareRuntime, withVerifiedRuntime } from "./provision-qualification.mjs";

const resources = fileURLToPath(new URL("../apps/desktop/src-tauri/gen/runtime", import.meta.url));
const nativeTriples = {
  "darwin-arm64": "aarch64-apple-darwin",
  "win32-x64": "x86_64-pc-windows-msvc",
};

const upstreamLicense = fileURLToPath(new URL("../runtime/LICENSE-llama", import.meta.url));

function isLibrary(name, target) {
  if (target === "win32-x64") return /^(?:ggml(?:-[\w-]+)?|llama(?:-common|-server-impl)?|libomp|mtmd)\.dll$/i.test(name);
  return /^lib(?:ggml(?:-[\w-]+)?|llama(?:-common|-server-impl)?|mtmd)(?:\.\d+)*\.dylib$/.test(name);
}

const isNotice = (name) =>
  /^(?:licen[cs]e|notice|copying|copyright)(?:[-_][\w-]+)?(?:\.(?:txt|md))?$/i.test(name);

async function copyResource(source, boundary, destination, acceptsName) {
  const resolved = await realpath(source);
  const path = relative(boundary, resolved);
  if (!path || isAbsolute(path) || path === ".." || path.startsWith(`..${sep}`) ||
      !acceptsName(basename(resolved))) {
    throw new Error("Resource points outside its permitted archive entries");
  }
  const info = await lstat(resolved);
  if (!info.isFile()) throw new Error("Runtime resource must resolve to a regular file");
  await mkdir(dirname(destination), { recursive: true });
  await copyFile(resolved, destination);
  await chmod(destination, info.mode & 0o777);
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(destination)) hash.update(chunk);
  return hash.digest("hex");
}

async function stageRuntime({ tree, server, target, runtime, archive }, staged) {
  const root = await realpath(tree);
  const serverDir = dirname(join(root, server));
  const files = [];
  async function add(source, path, boundary, acceptsName) {
    const sha256 = await copyResource(source, boundary, join(staged, path), acceptsName);
    files.push({ path, sha256 });
  }
  await add(join(root, server), archive.server, root, (name) => name === archive.server);
  const library = (name) => isLibrary(name, target);
  const libraries = (await readdir(serverDir)).filter(library);
  if (!libraries.length) throw new Error("Verified archive contains no sibling libraries");
  for (const name of libraries) {
    await add(join(serverDir, name), name, serverDir, library);
  }

  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  const notices = entries.filter((entry) => !entry.isDirectory() && isNotice(entry.name));
  if (!notices.length) throw new Error("Verified archive contains no upstream notices");
  for (const entry of notices) {
    const source = join(entry.parentPath, entry.name);
    const path = relative(root, source).split(sep).join("/");
    await add(source, `notices/${path}`, root, isNotice);
  }
  // The Windows archive carries the OpenMP notice but omits llama.cpp's MIT license.
  if (target === "win32-x64") {
    await add(upstreamLicense, "notices/LICENSE-llama", await realpath(dirname(upstreamLicense)), isNotice);
  }
  files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  const inventory = {
    target, revision: runtime.revision, archiveSha256: archive.sha256, server: archive.server, files,
  };
  await writeFile(join(staged, "inventory.json"), JSON.stringify(inventory) + "\n", { flag: "wx" });
  return inventory;
}

export async function prepareDesktopRuntime(cache, destination = resources, options = {}) {
  return withVerifiedRuntime(cache, async (verified) => {
    const parent = dirname(destination);
    await mkdir(parent, { recursive: true });
    const staging = await mkdtemp(join(parent, ".qevu-runtime-"));
    try {
      const inventory = await stageRuntime(verified, staging);
      try {
        await rename(staging, destination);
      } catch (error) {
        if (!["EEXIST", "ENOTEMPTY", "EPERM", "EACCES"].includes(error.code)) throw error;
        await compareRuntime(staging, destination);
      }
      return inventory;
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }, options);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2);
    if (args.length && (args.length !== 1 || args[0] !== "--offline")) {
      throw new Error("Usage: node scripts/prepare-desktop-runtime.mjs [--offline]");
    }
    const triple = nativeTriples[`${process.platform}-${process.arch}`];
    if (!triple || [process.env.TAURI_ENV_TARGET_TRIPLE, process.env.CARGO_BUILD_TARGET]
      .some((target) => target && target !== triple)) {
      throw new Error("Build on native Apple Silicon macOS or Windows x64 with its native Rust target");
    }
    const cache = process.env.QEVU_RUNTIME_CACHE || join(homedir(), ".cache", "qevu", "runtime");
    const options = { legacy: null };
    if (args.includes("--offline")) {
      options.fetchArtifact = () => { throw new Error("Pinned archive missing from offline runtime cache"); };
    }
    await prepareDesktopRuntime(cache, resources, options);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
