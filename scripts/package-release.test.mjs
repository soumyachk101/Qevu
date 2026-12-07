/**
 * [INPUT]: Synthetic macOS and Windows bundle trees plus repository notice files.
 * [OUTPUT]: Tests notice coverage, weight exclusion, signing-channel gating, and SHA-256 manifests.
 * [POS]: Unit verification for release packaging and checksum generation.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  packageRelease,
  taggedArtifactName,
  verifyBundleNotices,
  verifyChecksums,
} from "./package-release.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

async function writeRuntimeFixture(runtimeDir, serverName, libName) {
  await mkdir(join(runtimeDir, "notices"), { recursive: true });
  const serverContent = Buffer.from("fixture server binary");
  const libContent = Buffer.from("fixture library binary");
  const noticeContent = Buffer.from("fixture upstream notice");
  await writeFile(join(runtimeDir, serverName), serverContent);
  if (process.platform !== "win32") await chmod(join(runtimeDir, serverName), 0o755);
  await writeFile(join(runtimeDir, libName), libContent);
  await writeFile(join(runtimeDir, "notices", "LICENSE"), noticeContent);
  const files = [
    { path: libName, sha256: createHash("sha256").update(libContent).digest("hex") },
    { path: "notices/LICENSE", sha256: createHash("sha256").update(noticeContent).digest("hex") },
    { path: serverName, sha256: createHash("sha256").update(serverContent).digest("hex") },
  ].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  await writeFile(
    join(runtimeDir, "inventory.json"),
    `${JSON.stringify({
      target: serverName.endsWith(".exe") ? "win32-x64" : "darwin-arm64",
      revision: "b1b770d90d94cad9e9ea5b993bdbc383a522fb28",
      archiveSha256: "0".repeat(64),
      server: serverName,
      files,
    })}\n`,
  );
}

async function copyNoticesFixture(noticesDir) {
  await mkdir(noticesDir, { recursive: true });
  await copyFile(join(repoRoot, "runtime", "LICENSE-llama"), join(noticesDir, "LICENSE-llama"));
  await copyFile(
    join(repoRoot, "THIRD_PARTY_NOTICES.md"),
    join(noticesDir, "THIRD_PARTY_NOTICES.md"),
  );
}

test("repository third-party notices cover pinned runtime, model, and direct dependencies", async () => {
  const summary = await verifyBundleNotices(repoRoot);
  assert.equal(summary.runtimeTag, "b12359");
  assert.equal(summary.modelId, "google/gemma-4-E2B-it-qat-q4_0-gguf");
});

test("taggedArtifactName distinguishes unsigned and signed filenames", () => {
  assert.equal(
    taggedArtifactName("Qevu_0.1.0_aarch64.dmg", "unsigned"),
    "Qevu_0.1.0_aarch64-unsigned.dmg",
  );
  assert.equal(
    taggedArtifactName("Qevu_0.1.0_aarch64.app.tar.gz", "unsigned"),
    "Qevu_0.1.0_aarch64-unsigned.app.tar.gz",
  );
  assert.equal(
    taggedArtifactName("Qevu_0.1.0_x64-setup-unsigned.exe", "signed"),
    "Qevu_0.1.0_x64-setup.exe",
  );
  assert.throws(() => taggedArtifactName("Qevu.zip", "unsigned"), /Unsupported/);
});

test("packages macOS unsigned bundle, generates checksums, and rejects signed channel without Developer ID", async (t) => {
  const pkg = JSON.parse(await readFile(join(repoRoot, "apps", "desktop", "package.json"), "utf8"));
  const ver = pkg.version;
  const root = await mkdtemp(join(tmpdir(), "qevu-pkg-mac-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bundleDir = join(root, "release", "bundle");
  const appDir = join(bundleDir, "macos", "Qevu.app");
  await mkdir(join(appDir, "Contents", "MacOS"), { recursive: true });
  await writeFile(join(appDir, "Contents", "Info.plist"), "<plist/>");
  await writeFile(join(appDir, "Contents", "MacOS", "qevu-desktop"), "bin");
  await writeRuntimeFixture(
    join(appDir, "Contents", "Resources", "runtime"),
    "llama-server",
    "libllama.dylib",
  );
  await copyNoticesFixture(join(appDir, "Contents", "Resources", "notices"));
  await mkdir(join(bundleDir, "dmg"), { recursive: true });
  await writeFile(join(bundleDir, "dmg", `Qevu_${ver}_aarch64.dmg`), "dmg fixture bytes");

  const fakeRun = async (cmd, args) => {
    if (cmd === "/usr/bin/codesign" && args[0] === "-dv") {
      return { stdout: "", stderr: "Signature=adhoc\nTeamIdentifier=not set\n" };
    }
    if (cmd === "/usr/bin/codesign" && args[0] === "--verify") {
      return { stdout: "", stderr: "" };
    }
    if (cmd === "/usr/bin/tar") {
      await writeFile(args[1], "tar fixture bytes");
      return { stdout: "", stderr: "" };
    }
    throw new Error(`Unexpected command: ${cmd}`);
  };

  const outDir = join(root, "out-unsigned");
  const metadata = await packageRelease({
    target: "aarch64-apple-darwin",
    bundleDir,
    outDir,
    channel: "unsigned",
    commit: "deadbeef",
    repoRoot,
    run: fakeRun,
  });
  assert.equal(metadata.signingStatus, "unsigned");
  assert.equal(metadata.notarizationStatus, "not_notarized");
  assert.equal(metadata.bundledWeights, false);
  const names = metadata.artifacts.map((entry) => entry.name);
  assert.ok(names.includes(`Qevu_${ver}_aarch64-unsigned.dmg`));
  assert.ok(names.includes(`Qevu_${ver}_aarch64-unsigned.app.tar.gz`));
  assert.ok(names.includes("THIRD_PARTY_NOTICES.md"));
  assert.ok(names.includes("LICENSE-llama"));
  const verified = await verifyChecksums(outDir);
  assert.ok(verified.some((entry) => entry.name === "RELEASE_METADATA.json"));

  // Tampering fails verification
  await writeFile(join(outDir, `Qevu_${ver}_aarch64-unsigned.dmg`), "tampered");
  await assert.rejects(verifyChecksums(outDir), /Checksum mismatch/);

  // Signed channel rejects ad-hoc/unsigned bundle
  await assert.rejects(
    packageRelease({
      target: "aarch64-apple-darwin",
      bundleDir,
      outDir: join(root, "out-signed"),
      channel: "signed",
      repoRoot,
      run: fakeRun,
    }),
    /Developer ID/,
  );

  // Bundled weights are rejected
  await writeFile(join(appDir, "Contents", "Resources", "bad.gguf"), "weights");
  await assert.rejects(
    packageRelease({
      target: "aarch64-apple-darwin",
      bundleDir,
      outDir: join(root, "out-weights"),
      channel: "unsigned",
      repoRoot,
      run: fakeRun,
    }),
    /must not contain model weights/,
  );
});

test("packages Windows unsigned MSI/NSIS bundle and enforces Authenticode on signed channel", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "qevu-pkg-win-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const releaseDir = join(root, "release");
  const bundleDir = join(releaseDir, "bundle");
  await writeRuntimeFixture(join(releaseDir, "runtime"), "llama-server.exe", "ggml-cpu.dll");
  await copyNoticesFixture(join(releaseDir, "notices"));
  await mkdir(join(bundleDir, "msi"), { recursive: true });
  await mkdir(join(bundleDir, "nsis"), { recursive: true });
  await writeFile(join(bundleDir, "msi", "Qevu_0.1.0_x64_en-US.msi"), "msi fixture bytes");
  await writeFile(join(bundleDir, "nsis", "Qevu_0.1.0_x64-setup.exe"), "nsis fixture bytes");

  const unsignedRun = async () => ({
    stdout: JSON.stringify({ status: "NotSigned", thumbprint: "" }),
    stderr: "",
  });
  const outDir = join(root, "out-win");
  const metadata = await packageRelease({
    target: "x86_64-pc-windows-msvc",
    bundleDir,
    outDir,
    channel: "unsigned",
    commit: "cafebabe",
    repoRoot,
    run: unsignedRun,
  });
  assert.equal(metadata.signingStatus, "unsigned");
  assert.equal(metadata.authenticodeStatus, "unsigned");
  const names = metadata.artifacts.map((entry) => entry.name);
  assert.ok(names.includes("Qevu_0.1.0_x64_en-US-unsigned.msi"));
  assert.ok(names.includes("Qevu_0.1.0_x64-setup-unsigned.exe"));
  await verifyChecksums(outDir);

  await assert.rejects(
    packageRelease({
      target: "x86_64-pc-windows-msvc",
      bundleDir,
      outDir: join(root, "out-win-signed-fail"),
      channel: "signed",
      repoRoot,
      run: unsignedRun,
    }),
    /Authenticode/,
  );

  const signedOut = join(root, "out-win-signed-ok");
  const signedMetadata = await packageRelease({
    target: "x86_64-pc-windows-msvc",
    bundleDir,
    outDir: signedOut,
    channel: "signed",
    repoRoot,
    run: async () => ({
      stdout: JSON.stringify({ status: "Valid", thumbprint: "AABBCCDD" }),
      stderr: "",
    }),
  });
  assert.equal(signedMetadata.signingStatus, "signed");
  assert.ok(
    signedMetadata.artifacts.some((entry) => entry.name === "Qevu_0.1.0_x64_en-US.msi"),
  );
  assert.ok(
    signedMetadata.artifacts.some((entry) => entry.name === "Qevu_0.1.0_x64-setup.exe"),
  );
});
