/**
 * [INPUT]: Uses tiny local artifacts and injected HTTP responses with Node's test runner.
 * [OUTPUT]: Exercises integrity failures, interrupted transfers and offline reuse.
 * [POS]: Focused build-time tests for provision-qualification.mjs.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { provision } from "./provision-qualification.mjs";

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
  const tar = process.platform === "win32" ? join(process.env.SystemRoot, "System32", "tar.exe") : "/usr/bin/tar";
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
