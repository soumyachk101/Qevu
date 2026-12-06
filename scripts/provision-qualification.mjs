/**
 * [INPUT]: Reads pinned text and runtime metadata from runtime/gemma-e2b.json.
 * [OUTPUT]: Publishes verified qualification inputs or supplies a private runtime-only tree.
 * [POS]: Node 22 build-time entry point for qualification on macOS arm64 and Windows x64.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import {
  link, lstat, mkdir, mkdtemp, readFile, readdir, readlink, rename, rm, writeFile,
} from "node:fs/promises";
import { basename, join, relative, resolve, sep } from "node:path";
import { Transform, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const manifestPath = new URL("../runtime/gemma-e2b.json", import.meta.url);
const legacyDirectory = fileURLToPath(new URL("../.private/", import.meta.url));
const deadlineMs = 60 * 60 * 1000;

async function statIfPresent(path) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return null;
  }
}

async function transfer(source, artifact, destination, signal) {
  let bytes = 0;
  const hash = createHash("sha256");
  const checksum = new Transform({
    transform(chunk, encoding, callback) {
      bytes += chunk.length;
      if (bytes > artifact.bytes) return callback(new Error("Artifact exceeds pinned size"));
      hash.update(chunk);
      callback(null, chunk);
    },
  });
  const sink = destination
    ? createWriteStream(destination, { flags: "wx", mode: 0o600 })
    : new Writable({ write(chunk, encoding, callback) { callback(); } });
  await pipeline(source, checksum, sink, { signal });
  if (bytes !== artifact.bytes) throw new Error("Artifact differs from pinned size");
  if (hash.digest("hex") !== artifact.sha256) throw new Error("Artifact SHA-256 mismatch");
}

async function acquire({ artifact, directory, staging, legacy, snapshot, fetchArtifact }) {
  const cache = join(directory, artifact.name);
  const partial = join(staging, artifact.name);
  const signal = AbortSignal.timeout(deadlineMs);
  for (const path of [cache, legacy].filter(Boolean)) {
    const info = await statIfPresent(path);
    if (!info) continue;
    if (!info.isFile() || info.size !== artifact.bytes) {
      throw new Error(`Invalid cached artifact type or size: ${artifact.name}`);
    }
    await transfer(createReadStream(path), artifact, snapshot && partial, signal);
    return snapshot ? partial : path;
  }

  const response = await fetchArtifact(artifact.url, {
    signal, headers: { "Accept-Encoding": "identity" },
  });
  try {
    if (response.status !== 200 || !response.body) {
      throw new Error(`Artifact download failed (HTTP ${response.status})`);
    }
    const length = response.headers.get("content-length");
    if (length !== null && length !== String(artifact.bytes)) {
      throw new Error("HTTP length differs from pinned size");
    }
    await transfer(response.body, artifact, partial, signal);
  } finally {
    await response.body?.cancel().catch(() => {});
  }

  try {
    await link(partial, cache);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    throw new Error("Another file appeared at the artifact destination. Retry to revalidate it.");
  }
  return snapshot ? partial : cache;
}

async function extractArchive(archive, directory, serverName) {
  const tar = process.platform === "win32"
    ? join(process.env.SystemRoot, "System32", "tar.exe")
    : "/usr/bin/tar";
  await promisify(execFile)(tar, ["-xf", archive, "-C", directory], {
    timeout: 120_000, windowsHide: true,
  });
  const entries = await readdir(directory, { recursive: true });
  const matches = entries.filter((path) => basename(path) === serverName);
  if (matches.length !== 1 || !(await lstat(join(directory, matches[0]))).isFile()) {
    throw new Error("Verified archive must contain exactly one server executable");
  }
  return matches[0];
}

// Compare the entire tree: additional DLLs and changed dylib links affect what the server loads.
export async function compareRuntime(expected, actual) {
  if (!(await lstat(actual)).isDirectory()) throw new Error("Invalid runtime directory");
  const names = (await readdir(expected)).sort();
  const installed = (await readdir(actual)).sort();
  if (names.length !== installed.length || names.some((name, i) => name !== installed[i])) {
    throw new Error("Installed runtime entries differ from the verified archive");
  }
  for (const name of names) {
    const source = join(expected, name);
    const target = join(actual, name);
    const info = await lstat(source);
    const other = await lstat(target);
    if (info.isDirectory()) {
      await compareRuntime(source, target);
    } else if (info.isSymbolicLink() && other.isSymbolicLink()) {
      if (await readlink(source) === await readlink(target)) continue;
      throw new Error("Installed runtime link differs from the verified archive");
    } else if (!info.isFile() || !other.isFile() || info.size !== other.size ||
        (info.mode & 0o111) !== (other.mode & 0o111) ||
        !(await readFile(source)).equals(await readFile(target))) {
      throw new Error("Installed runtime file differs from the verified archive");
    }
  }
}

async function nativeArchive(options) {
  const manifest = options.manifest ?? JSON.parse(await readFile(manifestPath, "utf8"));
  const platform = options.platform ?? process.platform;
  const target = `${platform}-${options.arch ?? process.arch}`;
  const archive = manifest.runtime.archives[target];
  if (!["darwin-arm64", "win32-x64"].includes(target) || !archive) {
    throw new Error(`Unsupported qualification target: ${target}`);
  }
  const legacy = options.legacy === undefined ? legacyDirectory : options.legacy;
  return {
    manifest, target, archive, legacy,
    archiveSource: {
      artifact: archive, snapshot: true, fetchArtifact: options.fetchArtifact ?? fetch,
      legacy: legacy && platform === "darwin" && join(legacy, "runtime", "b12359-macos.tar.gz"),
    },
  };
}

// The callback can only consume the fresh extraction before its staging directory is removed.
export async function withVerifiedRuntime(directory, consume, options = {}) {
  const { manifest, target, archive, archiveSource } = await nativeArchive(options);
  directory = resolve(directory);
  await mkdir(directory, { recursive: true });
  const staging = await mkdtemp(join(directory, ".qevu-stage-"));
  try {
    const bundle = await acquire({ directory, staging, ...archiveSource });
    const tree = join(staging, "runtime");
    await mkdir(tree);
    const server = await extractArchive(bundle, tree, archive.server);
    return await consume({ tree, server, target, runtime: manifest.runtime, archive });
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

export async function provision(directory, options = {}) {
  const { manifest, archive, legacy, archiveSource } = await nativeArchive(options);
  const model = manifest.files.find((file) => file.role === "text");
  directory = resolve(directory);
  await mkdir(directory, { recursive: true });
  const staging = await mkdtemp(join(directory, ".qevu-stage-"));
  let generation;
  try {
    const source = { directory, staging, fetchArtifact: archiveSource.fetchArtifact };
    const bundle = await acquire({ ...source, ...archiveSource });
    const modelPath = await acquire({
      ...source, artifact: model, legacy: legacy && join(legacy, "models", model.name),
    });
    const tree = join(staging, "runtime");
    await mkdir(tree);
    const serverPath = await extractArchive(bundle, tree, archive.server);
    const output = join(directory, "inputs.json");
    const common = {
      model: modelPath, runtimeRevision: manifest.runtime.revision, modelSha256: model.sha256,
    };
    const existing = await statIfPresent(output);
    if (existing) {
      if (!existing.isFile() || existing.size > 65536) throw new Error("Invalid existing inputs.json");
      const previous = JSON.parse(await readFile(output, "utf8"));
      if (!previous || typeof previous.server !== "string" ||
          Object.entries(common).some(([key, value]) => previous[key] !== value)) {
        throw new Error("Existing inputs.json describes different inputs");
      }
      const [folder] = relative(directory, previous.server).split(sep);
      const installed = join(directory, folder);
      if (!/^qevu-runtime-[a-zA-Z0-9]{6}$/.test(folder) ||
          previous.server !== join(installed, "runtime", serverPath) ||
          !(await lstat(installed)).isDirectory()) throw new Error("Unexpected installed server path");
      await compareRuntime(tree, join(installed, "runtime"));
      return previous;
    }

    generation = await mkdtemp(join(directory, "qevu-runtime-"));
    const installed = join(generation, "runtime");
    await rename(tree, installed);
    const inputs = { server: join(installed, serverPath), ...common };
    const descriptor = join(staging, "inputs.json");
    await writeFile(descriptor, JSON.stringify(inputs, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    await link(descriptor, output);
    generation = undefined;
    return inputs;
  } finally {
    if (generation) await rm(generation, { recursive: true, force: true });
    await rm(staging, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [flag, directory, ...rest] = process.argv.slice(2);
    if (flag !== "--directory" || !directory || rest.length) {
      throw new Error("Usage: node scripts/provision-qualification.mjs --directory DIR");
    }
    await provision(directory);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
