/**
 * [INPUT]: Built macOS .dmg installer and repository notice/manifest sources.
 * [OUTPUT]: Clean-install, resource-integrity, upgrade data-preservation, and uninstall verification.
 * [POS]: Automated macOS arm64 installer lifecycle check (local and macOS CI).
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { execFile } from "node:child_process";
import {
  access, lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { inspectMacSigning, sha256File, verifyMacAppResources } from "./package-release.mjs";

const execFileAsync = promisify(execFile);
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

async function exists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function mountDmg(dmgPath, mountPoint) {
  await mkdir(mountPoint, { recursive: true });
  await execFileAsync("/usr/bin/hdiutil", [
    "attach",
    dmgPath,
    "-nobrowse",
    "-readonly",
    "-mountpoint",
    mountPoint,
  ]);
}

async function detachDmg(mountPoint) {
  try {
    await execFileAsync("/usr/bin/hdiutil", ["detach", mountPoint]);
  } catch {
    await execFileAsync("/usr/bin/hdiutil", ["detach", "-force", mountPoint]).catch(() => {});
  }
}

async function readPlistJson(plistPath) {
  const { stdout } = await execFileAsync("/usr/bin/plutil", ["-convert", "json", "-o", "-", plistPath]);
  return JSON.parse(stdout);
}

async function installFromDmg(dmgPath, applicationsDir, mountPoint) {
  await mountDmg(dmgPath, mountPoint);
  try {
    const sourceApp = join(mountPoint, "Qevu.app");
    if (!(await lstat(sourceApp)).isDirectory()) {
      throw new Error(`Mounted DMG does not contain Qevu.app: ${dmgPath}`);
    }
    const targetApp = join(applicationsDir, "Qevu.app");
    await rm(targetApp, { recursive: true, force: true });
    await execFileAsync("/usr/bin/ditto", [sourceApp, targetApp]);
    return targetApp;
  } finally {
    await detachDmg(mountPoint);
  }
}

async function launchSmoke(appPath, isolatedHome) {
  const executable = join(appPath, "Contents", "MacOS", "qevu-desktop");
  const { spawn } = await import("node:child_process");
  const dataDir = join(isolatedHome, "Library", "Application Support", "app.qevu.desktop");
  const dbPath = join(dataDir, "workspace", "conversations.sqlite3");

  await new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(executable, [], {
      env: { ...process.env, HOME: isolatedHome },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let settled = false;
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    const finish = (err) => {
      if (settled) return;
      settled = true;
      clearInterval(poll);
      clearTimeout(deadline);
      if (!child.killed) child.kill("SIGTERM");
      setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      }, 1500);
      if (err) rejectPromise(err);
      else resolvePromise();
    };
    const poll = setInterval(async () => {
      if (await exists(dbPath)) finish(null);
    }, 150);
    const deadline = setTimeout(() => {
      finish(new Error(`Timed out waiting for clean-launch workspace DB at ${dbPath}${stderr ? `: ${stderr}` : ""}`));
    }, 15_000);
    child.on("exit", (code, signal) => {
      if (!settled) {
        finish(new Error(`App exited before initializing workspace (code=${code}, signal=${signal})${stderr ? `: ${stderr}` : ""}`));
      }
    });
  });
}

export async function verifyMacosInstaller({
  dmgPath,
  expectedChannel = "unsigned",
  launch = false,
}) {
  if (process.platform !== "darwin") {
    throw new Error("verify-macos-installer.mjs requires macOS");
  }
  const pkg = JSON.parse(await readFile(join(repoRoot, "apps", "desktop", "package.json"), "utf8"));
  const resolvedDmg = resolve(dmgPath);
  const sandbox = await realpath(await mkdtemp(join(tmpdir(), "qevu-macos-install-")));
  const mountPoint = join(sandbox, "mnt");
  const applicationsDir = join(sandbox, "Applications");
  const isolatedHome = join(sandbox, "home");

  try {
    await mkdir(applicationsDir, { recursive: true });
    await mkdir(isolatedHome, { recursive: true });

    // 1. Clean install from .dmg
    const installedApp = await installFromDmg(resolvedDmg, applicationsDir, mountPoint);
    const plist = await readPlistJson(join(installedApp, "Contents", "Info.plist"));
    if (plist.CFBundleIdentifier !== "app.qevu.desktop") {
      throw new Error(`Unexpected CFBundleIdentifier: ${plist.CFBundleIdentifier}`);
    }
    if (plist.CFBundleShortVersionString !== pkg.version) {
      throw new Error(`Unexpected CFBundleShortVersionString: ${plist.CFBundleShortVersionString}`);
    }
    if (plist.LSMinimumSystemVersion !== "13.3") {
      throw new Error(`Unexpected LSMinimumSystemVersion: ${plist.LSMinimumSystemVersion}`);
    }

    const inventory = await verifyMacAppResources(installedApp, repoRoot);
    const signing = await inspectMacSigning(installedApp, resolvedDmg);
    if (signing.signingStatus !== expectedChannel) {
      throw new Error(`Expected ${expectedChannel} signing status, got ${signing.signingStatus}`);
    }

    if (launch) {
      await launchSmoke(installedApp, isolatedHome);
    }

    // 2. Seed user workspace + models and verify upgrade preserves user data
    const appSupportDir = join(isolatedHome, "Library", "Application Support", "app.qevu.desktop");
    const workspaceDir = join(appSupportDir, "workspace");
    const modelsDir = join(appSupportDir, "models");
    await mkdir(workspaceDir, { recursive: true });
    await mkdir(modelsDir, { recursive: true });
    const dbSentinel = join(workspaceDir, "conversations.sqlite3");
    const modelSentinel = join(modelsDir, "user-sentinel.txt");
    if (!(await exists(dbSentinel))) {
      await writeFile(dbSentinel, "qevu-upgrade-db-sentinel\n", "utf8");
    }
    await writeFile(modelSentinel, "qevu-upgrade-model-sentinel\n", "utf8");
    const dbDigestBefore = await sha256File(dbSentinel);
    const modelDigestBefore = await sha256File(modelSentinel);

    const upgradedApp = await installFromDmg(resolvedDmg, applicationsDir, mountPoint);
    await verifyMacAppResources(upgradedApp, repoRoot);
    if ((await sha256File(dbSentinel)) !== dbDigestBefore) {
      throw new Error("Upgrade modified or removed user conversation database");
    }
    if ((await sha256File(modelSentinel)) !== modelDigestBefore) {
      throw new Error("Upgrade modified or removed user model files");
    }

    // 3. Uninstall removes application bundle cleanly while leaving user data intact
    await rm(upgradedApp, { recursive: true, force: false });
    if (await exists(upgradedApp)) {
      throw new Error("Uninstall failed to remove Qevu.app");
    }
    if (!(await exists(dbSentinel)) || !(await exists(modelSentinel))) {
      throw new Error("Uninstall unexpectedly deleted user data");
    }

    return {
      dmg: resolvedDmg,
      bundleIdentifier: plist.CFBundleIdentifier,
      version: plist.CFBundleShortVersionString,
      minimumSystemVersion: plist.LSMinimumSystemVersion,
      runtimeRevision: inventory.revision,
      signingStatus: signing.signingStatus,
      notarizationStatus: signing.notarizationStatus,
      launchVerified: launch,
      cleanInstall: true,
      upgradePreservedUserData: true,
      uninstallRemovedApp: true,
    };
  } finally {
    await detachDmg(mountPoint);
    await rm(sandbox, { recursive: true, force: true });
  }
}

async function defaultDmgPath() {
  const pkg = JSON.parse(await readFile(join(repoRoot, "apps", "desktop", "package.json"), "utf8"));
  const tripleDir = join(repoRoot, "target", "aarch64-apple-darwin", "release", "bundle", "dmg");
  const defaultDir = join(repoRoot, "target", "release", "bundle", "dmg");
  const candidate = `Qevu_${pkg.version}_aarch64.dmg`;
  if (await exists(join(tripleDir, candidate))) return join(tripleDir, candidate);
  return join(defaultDir, candidate);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2);
    let dmgPath;
    let expectedChannel = "unsigned";
    let launch = false;
    for (let i = 0; i < args.length; i += 1) {
      if (args[i] === "--dmg") dmgPath = args[++i];
      else if (args[i] === "--expect-channel") expectedChannel = args[++i];
      else if (args[i] === "--launch") launch = true;
      else {
        throw new Error(
          "Usage: node scripts/verify-macos-installer.mjs [--dmg <path>] [--expect-channel unsigned|signed] [--launch]",
        );
      }
    }
    const result = await verifyMacosInstaller({
      dmgPath: dmgPath || (await defaultDmgPath()),
      expectedChannel,
      launch,
    });
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
