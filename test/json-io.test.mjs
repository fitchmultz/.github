import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs, {
  chmodSync,
  closeSync,
  lstatSync,
  mkdirSync,
  mkdtempDisposableSync,
  openSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  readJson,
  readObject,
  sha256,
  sha256Hex,
  sha512Sri,
  writeJson,
} from "../scripts/json-io.mjs";

await test("readJson and readObject enforce JSON shape, UTF-8 decoding, BOM, and byte bounds", () => {
  using directory = mkdtempDisposableSync(join(tmpdir(), "pi-json-read-"));
  const file = join(directory.path, "metadata.json");

  writeFileSync(file, "{");
  assert.throws(
    () => readJson(file),
    (error) => {
      assert.ok(error instanceof SyntaxError && error.cause instanceof SyntaxError);
      assert.ok(error.message.includes(file));
      return true;
    },
  );

  writeFileSync(file, "[1]");
  assert.throws(() => readObject(file), { message: `${file}: Expected a JSON object` });

  writeFileSync(file, '\ufeff{"value":true}');
  assert.deepEqual(readJson(file), { value: true });

  // Split a 4-byte emoji across the 64 KiB streaming read boundary.
  const emoji = "👋";
  writeFileSync(file, `${" ".repeat(64 * 1024 - 7)}{"a":"${emoji}"}`);
  assert.deepEqual(readJson(file), { a: emoji });

  writeFileSync(
    file,
    Buffer.concat([Buffer.from('{"a":"'), Buffer.from([0xff]), Buffer.from('"}')]),
  );
  assert.throws(() => readJson(file), /metadata\.json: Invalid UTF-8/);

  writeFileSync(file, "{}");
  truncateSync(file, 32 * 1024 * 1024 + 1);
  assert.throws(() => readJson(file), /metadata\.json: Text exceeds 33554432 bytes/);
});

await test("readJson rejects a FIFO without waiting for a writer", () => {
  using directory = mkdtempDisposableSync(join(tmpdir(), "pi-json-fifo-"));
  const file = join(directory.path, "metadata.json");
  execFileSync("mkfifo", [file], { stdio: "pipe" });
  const jsonIo = new URL("../scripts/json-io.mjs", import.meta.url);
  const result = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { readJson } from ${JSON.stringify(jsonIo.href)}; readJson(process.argv[1]);`,
      file,
    ],
    { encoding: "utf8", timeout: 2_000 },
  );
  assert.equal(result.error, undefined);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /metadata\.json: Expected a regular file/);
});

await test("writeJson replaces atomically, preserves modes under umask, unlinks symlinks, and cleans up failures", () => {
  using directory = mkdtempDisposableSync(join(tmpdir(), "pi-json-write-"));
  const file = join(directory.path, "metadata.json");

  writeJson(file, [1]);
  chmodSync(file, 0o600);
  const before = openSync(file, "r");
  try {
    writeJson(file, { value: 2 });
    assert.equal(readFileSync(before, "utf8"), "[\n  1\n]\n");
    assert.deepEqual(readObject(file), { value: 2 });
    assert.equal(lstatSync(file).mode & 0o777, 0o600);
  } finally {
    closeSync(before);
  }

  const target = join(directory.path, "target.json");
  const link = join(directory.path, "link.json");
  const previousUmask = process.umask(0o022);
  try {
    chmodSync(file, 0o664);
    writeJson(file, { updated: true });
    assert.equal(lstatSync(file).mode & 0o777, 0o664);

    writeJson(target, { old: true });
    symlinkSync("target.json", link);
    writeJson(link, { new: true });
    const replacement = lstatSync(link);
    assert.ok(replacement.isFile());
    assert.equal(replacement.mode & 0o777, 0o644);
    assert.deepEqual(readObject(link), { new: true });
    assert.deepEqual(readObject(target), { old: true });
  } finally {
    process.umask(previousUmask);
  }

  assert.throws(() => writeJson(file, undefined), /Cannot serialize JSON.*metadata\.json/);
  /** @type {{ self?: unknown }} */
  const circular = {};
  circular.self = circular;
  for (const value of [1n, circular]) {
    assert.throws(
      () => writeJson(file, value),
      (error) => {
        assert.ok(error instanceof TypeError && error.cause instanceof TypeError);
        assert.equal(error.message, `Cannot serialize JSON for ${file}`);
        return true;
      },
    );
  }

  mkdirSync(join(directory.path, "blocked"));
  assert.throws(() => writeJson(join(directory.path, "blocked"), { value: 3 }));
  assert.deepEqual(readdirSync(directory.path).sort(), [
    "blocked",
    "link.json",
    "metadata.json",
    "target.json",
  ]);
});

await test("writeJson fsyncs temp file and parent directory and preserves original errors when cleanup fails", (t) => {
  using directory = mkdtempDisposableSync(join(tmpdir(), "pi-json-durability-"));
  const file = join(directory.path, "durable.json");
  /** @type {string[]} */
  const events = [];
  const nativeFsync = fs.fsyncSync;
  const nativeRename = fs.renameSync;
  const nativeRm = fs.rmSync;
  const fsyncMock = t.mock.method(fs, "fsyncSync", (/** @type {number} */ fd) => {
    events.push("fsync");
    nativeFsync(fd);
  });
  const renameMock = t.mock.method(
    fs,
    "renameSync",
    (/** @type {fs.PathLike} */ oldPath, /** @type {fs.PathLike} */ newPath) => {
      events.push("rename");
      nativeRename(oldPath, newPath);
    },
  );
  syncBuiltinESMExports();
  try {
    writeJson(file, { durable: true });
    assert.deepEqual(events, ["fsync", "rename", "fsync"]);
    assert.deepEqual(readObject(file), { durable: true });
  } finally {
    fsyncMock.mock.restore();
    renameMock.mock.restore();
    syncBuiltinESMExports();
  }

  const originalFailure = new Error("simulated rename failure");
  const failingRename = t.mock.method(fs, "renameSync", () => {
    throw originalFailure;
  });
  const failingRm = t.mock.method(fs, "rmSync", () => {
    throw new Error("cleanup failed");
  });
  syncBuiltinESMExports();
  try {
    assert.throws(
      () => writeJson(file, { durable: false }),
      (error) => error === originalFailure,
    );
  } finally {
    failingRename.mock.restore();
    failingRm.mock.restore();
    syncBuiltinESMExports();
    for (const entry of readdirSync(directory.path)) {
      if (entry.startsWith(".json-")) {
        nativeRm(join(directory.path, entry), { force: true });
      }
    }
  }
});

await test("digest helpers hash empty and multi-chunk files and reject missing paths", () => {
  using directory = mkdtempDisposableSync(join(tmpdir(), "pi-sha-"));
  const file = join(directory.path, "bytes");
  assert.throws(() => sha256(file), { code: "ENOENT" });
  const multiChunk = Buffer.concat([
    Buffer.alloc(65_536, 1),
    Buffer.alloc(65_536, 2),
    Buffer.alloc(17, 3),
  ]);
  for (const input of [Buffer.alloc(0), multiChunk]) {
    writeFileSync(file, input);
    assert.equal(sha256(file), createHash("sha256").update(input).digest("hex"));
    assert.equal(sha256Hex(input), sha256(file));
    assert.equal(sha512Sri(input), `sha512-${createHash("sha512").update(input).digest("base64")}`);
  }
});
