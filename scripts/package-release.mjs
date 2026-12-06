/**
 * [INPUT]: Built Tauri desktop bundle directory, pinned manifest, and notice files.
 * [OUTPUT]: Verified release installers, third-party notices, signing metadata, and SHA256SUMS.txt.
 * [POS]: Release packaging and signing-status enforcement for macOS arm64 and Windows x64.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  copyFile, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile,
} from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const defaultRepoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ALLOWED_CHANNELS = new Set(["unsigned", "signed"]);
const ALLOWED_TARGETS = new Set(["aarch64-apple-darwin", "x86_64-pc-windows-msvc"]);

export async function sha256File(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk);
  }
  return hash.digest("hex");
}

function parseDirectCargoDeps(tomlText) {
  const deps = [];
  let inDeps = false;
  for (const rawLine of tomlText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("[")) {
      inDeps = line === "[dependencies]" || /^\[target\..+\.dependencies\]$/.test(line);
      continue;
    }
    if (!inDeps) continue;
    const match = /^([A-Za-z0-9_-]+)\s*=/.exec(line);
    if (!match) continue;
    if (!line.includes("path =")) {
      deps.push(match[1]);
    }
  }
  return deps;
}

export async function verifyBundleNotices(repoRoot = defaultRepoRoot) {
  const manifest = JSON.parse(await readFile(join(repoRoot, "runtime", "gemma-e2b.json"), "utf8"));
  const licenseLlama = await readFile(join(repoRoot, "runtime", "LICENSE-llama"), "utf8");
  if (!licenseLlama.includes("MIT License") || !licenseLlama.includes("ggml")) {
    throw new Error("runtime/LICENSE-llama does not contain the expected MIT license notice");
  }
  const notices = await readFile(join(repoRoot, "THIRD_PARTY_NOTICES.md"), "utf8");
  for (const token of [
    manifest.runtime.tag,
    manifest.runtime.revision,
    manifest.model_id,
    manifest.immutable_revision,
    "LICENSE-llama",
  ]) {
    if (!notices.includes(token)) {
      throw new Error(`THIRD_PARTY_NOTICES.md is missing required reference: ${token}`);
    }
  }
  const desktopPkg = JSON.parse(
    await readFile(join(repoRoot, "apps", "desktop", "package.json"), "utf8"),
  );
  for (const dep of Object.keys(desktopPkg.dependencies ?? {})) {
    if (!notices.includes(`\`${dep}\``)) {
      throw new Error(`THIRD_PARTY_NOTICES.md is missing direct npm dependency: ${dep}`);
    }
  }
  const cargoToml = await readFile(
    join(repoRoot, "apps", "desktop", "src-tauri", "Cargo.toml"),
    "utf8",
  );
  for (const dep of parseDirectCargoDeps(cargoToml)) {
    if (!notices.includes(`\`${dep}\``)) {
      throw new Error(`THIRD_PARTY_NOTICES.md is missing direct Cargo dependency: ${dep}`);
    }
  }
  return {
    runtimeTag: manifest.runtime.tag,
    runtimeRevision: manifest.runtime.revision,
    modelId: manifest.model_id,
    modelRevision: manifest.immutable_revision,
  };
}

async function assertNoModelWeights(root) {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  for (const entry of entries) {
    if (entry.name.toLowerCase().endsWith(".gguf")) {
      throw new Error(`Installer bundle must not contain model weights: ${entry.name}`);
    }
  }
}

export async function verifyStagedRuntimeDirectory(runtimeDir) {
  const info = await lstat(runtimeDir);
  if (!info.isDirectory()) {
    throw new Error(`Missing staged runtime directory: ${runtimeDir}`);
  }
  await assertNoModelWeights(runtimeDir);
  const inventory = JSON.parse(await readFile(join(runtimeDir, "inventory.json"), "utf8"));
  if (!inventory || !Array.isArray(inventory.files) || !inventory.files.length || !inventory.server) {
    throw new Error("Invalid runtime inventory.json");
  }
  const expectedFiles = new Set();
  for (const entry of inventory.files) {
    const filePath = join(runtimeDir, entry.path);
    const stat = await lstat(filePath);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new Error(`Runtime entry must be a regular file: ${entry.path}`);
    }
    const actual = await sha256File(filePath);
    if (actual !== entry.sha256) {
      throw new Error(`Runtime SHA-256 mismatch for ${entry.path}`);
    }
    expectedFiles.add(entry.path);
  }
  for (const entry of await readdir(runtimeDir, { withFileTypes: true })) {
    if (entry.name === "inventory.json" || entry.name === "notices") continue;
    if (!expectedFiles.has(entry.name)) {
      throw new Error(`Unexpected top-level entry in staged runtime: ${entry.name}`);
    }
  }
  return inventory;
}

async function assertFileMatches(actualPath, expectedPath, label) {
  const stat = await lstat(actualPath);
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error(`Missing bundled file: ${label}`);
  }
  const [actualHash, expectedHash] = await Promise.all([
    sha256File(actualPath),
    sha256File(expectedPath),
  ]);
  if (actualHash !== expectedHash) {
    throw new Error(`Bundled ${label} differs from repository source`);
  }
}

export async function verifyMacAppResources(appPath, repoRoot = defaultRepoRoot) {
  const infoPlist = join(appPath, "Contents", "Info.plist");
  const executable = join(appPath, "Contents", "MacOS", "qevu-desktop");
  const resources = join(appPath, "Contents", "Resources");
  if (!(await lstat(infoPlist)).isFile() || !(await lstat(executable)).isFile()) {
    throw new Error(`Incomplete macOS application bundle at ${appPath}`);
  }
  await assertNoModelWeights(resources);
  const inventory = await verifyStagedRuntimeDirectory(join(resources, "runtime"));
  await assertFileMatches(
    join(resources, "notices", "LICENSE-llama"),
    join(repoRoot, "runtime", "LICENSE-llama"),
    "notices/LICENSE-llama",
  );
  await assertFileMatches(
    join(resources, "notices", "THIRD_PARTY_NOTICES.md"),
    join(repoRoot, "THIRD_PARTY_NOTICES.md"),
    "notices/THIRD_PARTY_NOTICES.md",
  );
  return inventory;
}

export async function verifyWindowsReleaseResources(releaseDir, repoRoot = defaultRepoRoot) {
  await assertNoModelWeights(releaseDir);
  const inventory = await verifyStagedRuntimeDirectory(join(releaseDir, "runtime"));
  await assertFileMatches(
    join(releaseDir, "notices", "LICENSE-llama"),
    join(repoRoot, "runtime", "LICENSE-llama"),
    "notices/LICENSE-llama",
  );
  await assertFileMatches(
    join(releaseDir, "notices", "THIRD_PARTY_NOTICES.md"),
    join(repoRoot, "THIRD_PARTY_NOTICES.md"),
    "notices/THIRD_PARTY_NOTICES.md",
  );
  return inventory;
}

export async function inspectMacSigning(appPath, dmgPath, run = execFileAsync) {
  let details = "";
  let codesignValid = false;
  try {
    const result = await run("/usr/bin/codesign", ["-dv", "--verbose=2", appPath]);
    details = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
    await run("/usr/bin/codesign", ["--verify", "--deep", "--strict", appPath]);
    codesignValid = true;
  } catch (error) {
    details = `${error.stdout ?? ""}\n${error.stderr ?? ""}`;
  }
  const teamMatch = /^TeamIdentifier=(.+)$/m.exec(details);
  const signatureMatch = /^Signature=(.+)$/m.exec(details);
  const teamId = teamMatch ? teamMatch[1].trim() : "not set";
  const adhoc = signatureMatch ? signatureMatch[1].trim() === "adhoc" : true;
  const developerIdSigned = codesignValid && !adhoc && teamId !== "not set" && teamId.length > 0;

  let notarized = false;
  if (developerIdSigned) {
    try {
      await run("/usr/bin/xcrun", ["stapler", "validate", dmgPath]);
      await run("/usr/sbin/spctl", ["--assess", "--type", "execute", "--verbose", appPath]);
      notarized = true;
    } catch {
      notarized = false;
    }
  }
  return {
    signingStatus: developerIdSigned ? "signed" : "unsigned",
    notarizationStatus: notarized ? "notarized" : "not_notarized",
    signed: developerIdSigned,
    notarized,
    adhoc,
    teamIdentifier: developerIdSigned ? teamId : null,
  };
}

export async function inspectWindowsSigning(artifactPaths, run = execFileAsync) {
  const results = [];
  for (const artifactPath of artifactPaths) {
    try {
      const escaped = artifactPath.replace(/'/g, "''");
      const { stdout } = await run("pwsh", [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `$sig = Get-AuthenticodeSignature -LiteralPath '${escaped}'; [pscustomobject]@{ status = [string]$sig.Status; thumbprint = if ($sig.SignerCertificate) { $sig.SignerCertificate.Thumbprint } else { '' } } | ConvertTo-Json -Compress`,
      ]);
      const parsed = JSON.parse(stdout.trim());
      results.push({
        path: artifactPath,
        valid: parsed.status === "Valid" && Boolean(parsed.thumbprint),
      });
    } catch {
      results.push({ path: artifactPath, valid: false });
    }
  }
  const allSigned = results.length > 0 && results.every((entry) => entry.valid);
  return {
    signingStatus: allSigned ? "signed" : "unsigned",
    authenticodeStatus: allSigned ? "signed" : "unsigned",
    signed: allSigned,
  };
}

export function taggedArtifactName(originalName, channel) {
  if (!ALLOWED_CHANNELS.has(channel)) {
    throw new Error(`Unsupported release channel: ${channel}`);
  }
  if (channel === "signed") {
    return originalName.replace(/-unsigned(?=\.(?:app\.tar\.gz|dmg|msi|exe)$)/, "");
  }
  if (/-unsigned\.(?:app\.tar\.gz|dmg|msi|exe)$/.test(originalName)) {
    return originalName;
  }
  for (const suffix of [".app.tar.gz", ".dmg", ".msi", ".exe"]) {
    if (originalName.endsWith(suffix)) {
      return `${originalName.slice(0, -suffix.length)}-unsigned${suffix}`;
    }
  }
  throw new Error(`Unsupported release artifact extension: ${originalName}`);
}

export function formatChecksums(entries, metadata) {
  const lines = [
    `# Qevu SHA-256 checksums (target=${metadata.target} channel=${metadata.channel} signing_status=${metadata.signingStatus})`,
    ...entries.map((entry) => `${entry.sha256}  ${entry.name}`),
  ];
  return `${lines.join("\n")}\n`;
}

export async function verifyChecksums(directory, checksumFile = "SHA256SUMS.txt") {
  const content = await readFile(join(directory, checksumFile), "utf8");
  const verified = [];
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^([0-9a-f]{64})  ([^\r\n]+)$/.exec(line);
    if (!match) throw new Error(`Malformed checksum line: ${line}`);
    const [, expected, name] = match;
    const actual = await sha256File(join(directory, name));
    if (actual !== expected) {
      throw new Error(`Checksum mismatch for ${name}`);
    }
    verified.push({ name, sha256: actual });
  }
  if (!verified.length) throw new Error("Checksum manifest contains no entries");
  return verified;
}

async function singleFileWithSuffix(directory, suffix) {
  const entries = (await readdir(directory, { withFileTypes: true }))
    .filter((entry) => entry.isFile() && entry.name.endsWith(suffix))
    .map((entry) => entry.name)
    .sort();
  if (entries.length !== 1) {
    throw new Error(`Expected exactly 1 *${suffix} artifact in ${directory}, found ${entries.length}`);
  }
  return entries[0];
}

export async function packageRelease({
  target,
  bundleDir,
  outDir,
  channel = "unsigned",
  commit = process.env.GITHUB_SHA || "local",
  repoRoot = defaultRepoRoot,
  run = execFileAsync,
}) {
  if (!ALLOWED_TARGETS.has(target)) {
    throw new Error(`Unsupported release target: ${target}`);
  }
  if (!ALLOWED_CHANNELS.has(channel)) {
    throw new Error(`Unsupported release channel: ${channel}`);
  }

  const noticeSummary = await verifyBundleNotices(repoRoot);
  const pkg = JSON.parse(await readFile(join(repoRoot, "apps", "desktop", "package.json"), "utf8"));
  const resolvedBundleDir = resolve(bundleDir);
  const resolvedOutDir = resolve(outDir);
  await mkdir(dirname(resolvedOutDir), { recursive: true });
  const staging = await mkdtemp(join(dirname(resolvedOutDir), ".qevu-release-"));

  try {
    let signing;
    let runtimeInventory;
    if (target === "aarch64-apple-darwin") {
      const macosDir = join(resolvedBundleDir, "macos");
      const dmgDir = join(resolvedBundleDir, "dmg");
      const appPath = join(macosDir, "Qevu.app");
      const dmgName = await singleFileWithSuffix(dmgDir, ".dmg");
      const dmgPath = join(dmgDir, dmgName);
      runtimeInventory = await verifyMacAppResources(appPath, repoRoot);
      signing = await inspectMacSigning(appPath, dmgPath, run);
      if (channel === "signed" && (!signing.signed || !signing.notarized)) {
        throw new Error("Signed release channel requires valid Developer ID signature and notarization");
      }
      const appTarName = taggedArtifactName(`Qevu_${pkg.version}_aarch64.app.tar.gz`, channel);
      await run("/usr/bin/tar", ["-czf", join(staging, appTarName), "-C", macosDir, "Qevu.app"]);
      await copyFile(dmgPath, join(staging, taggedArtifactName(dmgName, channel)));
    } else {
      const releaseDir = dirname(resolvedBundleDir);
      const msiDir = join(resolvedBundleDir, "msi");
      const nsisDir = join(resolvedBundleDir, "nsis");
      const msiName = await singleFileWithSuffix(msiDir, ".msi");
      const exeName = await singleFileWithSuffix(nsisDir, "-setup.exe");
      const msiPath = join(msiDir, msiName);
      const exePath = join(nsisDir, exeName);
      runtimeInventory = await verifyWindowsReleaseResources(releaseDir, repoRoot);
      signing = await inspectWindowsSigning([msiPath, exePath], run);
      if (channel === "signed" && !signing.signed) {
        throw new Error("Signed release channel requires valid Authenticode signatures");
      }
      await copyFile(msiPath, join(staging, taggedArtifactName(msiName, channel)));
      await copyFile(exePath, join(staging, taggedArtifactName(exeName, channel)));
    }

    await copyFile(join(repoRoot, "THIRD_PARTY_NOTICES.md"), join(staging, "THIRD_PARTY_NOTICES.md"));
    await copyFile(join(repoRoot, "runtime", "LICENSE-llama"), join(staging, "LICENSE-llama"));

    const stagedNames = (await readdir(staging)).sort();
    const artifacts = [];
    for (const name of stagedNames) {
      const fullPath = join(staging, name);
      const stat = await lstat(fullPath);
      artifacts.push({
        name,
        bytes: stat.size,
        sha256: await sha256File(fullPath),
      });
    }

    const metadata = {
      productName: "Qevu",
      version: pkg.version,
      target,
      channel,
      commit,
      signingStatus: signing.signingStatus,
      ...(signing.notarizationStatus ? { notarizationStatus: signing.notarizationStatus } : {}),
      ...(signing.authenticodeStatus ? { authenticodeStatus: signing.authenticodeStatus } : {}),
      runtimeRevision: runtimeInventory.revision,
      runtimeArchiveSha256: runtimeInventory.archiveSha256,
      modelId: noticeSummary.modelId,
      modelRevision: noticeSummary.modelRevision,
      bundledWeights: false,
      artifacts,
    };

    const metadataPath = join(staging, "RELEASE_METADATA.json");
    await writeFile(metadataPath, `${JSON.stringify(metadata, null, 2)}\n`, "utf8");
    const checksumEntries = [
      ...artifacts.map(({ name, sha256 }) => ({ name, sha256 })),
      { name: "RELEASE_METADATA.json", sha256: await sha256File(metadataPath) },
    ].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    await writeFile(join(staging, "SHA256SUMS.txt"), formatChecksums(checksumEntries, metadata), "utf8");
    await rm(resolvedOutDir, { recursive: true, force: true });
    await rename(staging, resolvedOutDir);
    await verifyChecksums(resolvedOutDir);
    return metadata;
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

function parseCliArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (!flag?.startsWith("--") || !value) {
      throw new Error(
        "Usage: node scripts/package-release.mjs --target <triple> --bundle-dir <dir> --out-dir <dir> [--channel unsigned|signed] [--commit sha]",
      );
    }
    opts[flag.slice(2)] = value;
  }
  if (!opts.target || !opts["bundle-dir"] || !opts["out-dir"]) {
    throw new Error("Missing required flags: --target, --bundle-dir, --out-dir");
  }
  return {
    target: opts.target,
    bundleDir: opts["bundle-dir"],
    outDir: opts["out-dir"],
    channel: opts.channel ?? "unsigned",
    commit: opts.commit ?? process.env.GITHUB_SHA ?? "local",
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const metadata = await packageRelease(parseCliArgs(process.argv.slice(2)));
    console.log(JSON.stringify(metadata, null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
