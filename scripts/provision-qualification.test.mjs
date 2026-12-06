/**
 * [INPUT]: Uses tiny local artifacts and injected HTTP responses with Node's test runner.
 * [OUTPUT]: Exercises transfer integrity, offline reuse and desktop resource selection.
 * [POS]: Build-time fixtures for qualification and desktop runtime provisioning.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { prepareDesktopRuntime } from "./prepare-desktop-runtime.mjs";
import { provision } from "./provision-qualification.mjs";

const tar = process.platform === "win32" ? join(process.env.SystemRoot, "System32", "tar.exe") : "/usr/bin/tar";

function artifact(name, content) {
  return {
    name, url: `https://qualification.invalid/${name}`, bytes: content.length,
    sha256: createHash("sha256").update(content).digest("hex"),
  };
}

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "qevu-fixture-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, "inputs");
  const archiveBytes = Buffer.from("fixture archive");
  const modelBytes = Buffer.from("fixture model");
  const archive = { ...artifact("fixture.tar", archiveBytes), server: "fixture-server" };
  const model = { ...artifact("fixture.gguf", modelBytes), role: "text" };
  const manifest = {
    runtime: { revision: "fixture-revision", archives: { "darwin-arm64": archive } },
    files: [model, { role: "projector", url: "https://qualification.invalid/optional" }],
  };
  async function run(fetchArtifact) {
    return provision(directory, { manifest, platform: "darwin", arch: "arm64", legacy: null, fetchArtifact });
  }
  return { root, directory, archive, archiveBytes, model, modelBytes, run };
}

for (const [label, body, length, error] of [
  ["short body", "abc", null, /size/],
  ["oversized body", "this fixture exceeds the expected size", null, /size/],
  ["incorrect HTTP size", "fixture archive", "1", /length/],
  ["incorrect SHA-256", "fixture Archive", null, /SHA-256/],
]) {
  test(label, async (t) => {
    const { directory, run } = await fixture(t);
    await assert.rejects(run(() => new Response(body, {
      headers: length === null ? {} : { "content-length": length },
    })), error);
    assert.deepEqual(await readdir(directory), []);
  });
}

test("interrupted model stream leaves the verified archive available for retry", async (t) => {
  const { directory, archive, archiveBytes, run } = await fixture(t);
  let pulls = 0;
  const interrupted = new ReadableStream({
    pull(controller) {
      if (pulls++ === 0) controller.enqueue(Buffer.from("part"));
      else controller.error(new Error("fixture connection lost"));
    },
  });
  await assert.rejects(run((url) => new Response(url === archive.url ? archiveBytes : interrupted)),
    /fixture connection lost/);
  assert.deepEqual(await readdir(directory), [archive.name]);
  assert.deepEqual(await readFile(join(directory, archive.name)), archiveBytes);
});

test("reuse rejects a corrupted cached archive without modifying it", async (t) => {
  const { directory, archive, run } = await fixture(t);
  await mkdir(directory);
  const path = join(directory, archive.name);
  await writeFile(path, "fixture Archive");
  await assert.rejects(run(() => assert.fail("unexpected request")), /SHA-256/);
  assert.equal(await readFile(path, "utf8"), "fixture Archive");
});

test("publishes a complete server tree and revalidates sibling libraries on offline reuse", async (t) => {
  const { root, directory, archive, model, modelBytes, run } = await fixture(t);
  const payload = join(root, "payload");
  await mkdir(payload);
  await writeFile(join(payload, archive.server), "fixture executable");
  await chmod(join(payload, archive.server), 0o755);
  await writeFile(join(payload, "fixture.library"), "library");
  const path = join(root, archive.name);
  await promisify(execFile)(tar, ["-cf", path, "-C", payload, archive.server, "fixture.library"]);
  const data = await readFile(path);
  Object.assign(archive, artifact(archive.name, data));

  const requests = [];
  const inputs = await run((url) => {
    requests.push(url);
    return new Response(url === archive.url ? data : modelBytes);
  });
  assert.deepEqual(requests, [archive.url, model.url]);
  assert.deepEqual(inputs, JSON.parse(await readFile(join(directory, "inputs.json"), "utf8")));
  assert.equal(inputs.model, join(directory, model.name));
  assert.equal(inputs.modelSha256, model.sha256);
  assert.equal(inputs.runtimeRevision, "fixture-revision");
  assert.equal(await readFile(inputs.server, "utf8"), "fixture executable");
  if (process.platform !== "win32") assert.ok((await stat(inputs.server)).mode & 0o100);
  const offline = () => assert.fail("unexpected request");
  assert.deepEqual(await run(offline), inputs);

  const sibling = join(dirname(inputs.server), "fixture.library");
  await writeFile(sibling, "changed");
  await assert.rejects(run(offline), /differs from the verified archive/);
  assert.equal(await readFile(sibling, "utf8"), "changed");
});

async function desktopFixture(t, target, alias) {
  const root = await mkdtemp(join(tmpdir(), "qevu-desktop-fixture-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, "inputs");
  const payload = join(root, "payload");
  const destination = join(root, "gen", "runtime");
  const windows = target === "win32-x64";
  const server = windows ? "llama-server.exe" : "llama-server";
  const library = windows ? "ggml-cpu-x64.dll" : "libllama.1.dylib";
  const notice = windows ? "LICENSE-LLVM-OpenMP" : "LICENSE";
  await mkdir(payload);
  await writeFile(join(payload, server), "fixture server", { mode: 0o755 });
  await writeFile(join(payload, library), "fixture library");
  await writeFile(join(payload, notice), "fixture notice");
  for (const excluded of ["fixture.gguf", "llama-cli.exe", "llama-cli", "token.txt"]) {
    await writeFile(join(payload, excluded), "fixture excluded");
  }
  if (alias) await symlink(alias, join(payload, "libllama.dylib"));
  const archivePath = join(root, "runtime.tar");
  await promisify(execFile)(tar, ["-cf", archivePath, "-C", payload, "."]);
  const bytes = await readFile(archivePath);
  const archive = { ...artifact("runtime.tar", bytes), server };
  const [platform, arch] = target.split("-");
  const manifest = { runtime: { revision: "fixture-revision", archives: { [target]: archive } } };
  const run = (fetchArtifact) => prepareDesktopRuntime(directory, destination, {
    manifest, platform, arch, legacy: null, fetchArtifact,
  });
  return { directory, destination, library, notice, archive, bytes, run };
}

for (const target of ["darwin-arm64", "win32-x64"]) {
  test(`runtime-only preparation selects native resources and reuses a verified cache: ${target}`, async (t) => {
    const { directory, destination, library, notice, archive, bytes, run } = await desktopFixture(t, target);
    const requests = [];
    const inventory = await run((url) => {
      requests.push(url);
      return new Response(bytes);
    });
    assert.deepEqual(requests, [archive.url]);
    assert.deepEqual(await readdir(directory), [archive.name]);
    assert.deepEqual((await readdir(destination)).sort(), ["inventory.json", archive.server, library, "notices"].sort());
    assert.equal(inventory.target, target);
    assert.equal(inventory.revision, "fixture-revision");
    assert.equal(inventory.archiveSha256, archive.sha256);
    assert.equal(inventory.server, archive.server);
    const paths = [archive.server, library, `notices/${notice}`];
    if (target === "win32-x64") paths.push("notices/LICENSE-llama");
    assert.deepEqual(inventory.files.map((file) => file.path), paths.sort());
    for (const { path, sha256 } of inventory.files) {
      assert.equal(createHash("sha256").update(await readFile(join(destination, path))).digest("hex"), sha256);
    }
    if (process.platform !== "win32") assert.ok((await stat(join(destination, inventory.server))).mode & 0o100);
    const offline = () => assert.fail("unexpected network request");
    await rm(destination, { recursive: true });
    assert.deepEqual(await run(offline), inventory);
    assert.deepEqual(await run(offline), inventory);

    const corrupt = Buffer.from(bytes);
    corrupt[0] ^= 1;
    await writeFile(join(directory, archive.name), corrupt);
    await assert.rejects(run(offline), /SHA-256/);
    assert.deepEqual(JSON.parse(await readFile(join(destination, "inventory.json"), "utf8")), inventory);
    assert.equal(await readFile(join(destination, inventory.server), "utf8"), "fixture server");
  });
}

test("materializes internal dylib aliases", { skip: process.platform === "win32" }, async (t) => {
  const { destination, bytes, run } = await desktopFixture(t, "darwin-arm64", "libllama.1.dylib");
  await run(() => new Response(bytes));
  const alias = join(destination, "libllama.dylib");
  assert.ok((await lstat(alias)).isFile());
  assert.equal(await readFile(alias, "utf8"), "fixture library");
});

test("rejects a library alias outside the extraction and preserves the previous resources",
  { skip: process.platform === "win32" }, async (t) => {
    const { destination, bytes, run } = await desktopFixture(t, "darwin-arm64", process.execPath);
    await mkdir(destination, { recursive: true });
    await writeFile(join(destination, "previous"), "previous resources");
    await assert.rejects(run(() => new Response(bytes)), /outside/);
    assert.deepEqual(await readdir(destination), ["previous"]);
  });
