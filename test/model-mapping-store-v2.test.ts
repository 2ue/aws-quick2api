import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  DEFAULT_MODEL_MAPPINGS,
  ModelMappingStore,
} from "../src/services/model-mapping-store.js";

const dirs: string[] = [];
function makeStore() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "quick-model-mapping-v2-"));
  dirs.push(dir);
  return { dir, file: path.join(dir, "model-mappings.json") };
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("full-table model mapping persistence", () => {
  it("seeds five public Claude rows in model-config order", () => {
    const { file } = makeStore();
    const store = new ModelMappingStore({ filePath: file });
    assert.deepEqual(store.view().mappings.map((row) => [row.external, row.target]), [
      ["claude-haiku-5-5", "quick-fast"],
      ["claude-sonnet-5-5", "quick-balanced"],
      ["claude-sonnet-5-5-think", "quick-balanced-think"],
      ["claude-opus-5-5", "quick-smart"],
      ["claude-opus-5-5-think", "quick-smart-think"],
    ]);
  });

  it("persists an empty full table and does not reseed after restart", () => {
    const { file } = makeStore();
    const store = new ModelMappingStore({ filePath: file });
    assert.deepEqual(store.replace([]).mappings, []);
    const disk = JSON.parse(readFileSync(file, "utf8")) as { v: number; mappings: unknown[] };
    assert.equal(disk.v, 2);
    assert.deepEqual(disk.mappings, []);
    assert.deepEqual(new ModelMappingStore({ filePath: file }).view().mappings, []);
  });

  it("migrates a v1 override table once, then preserves the complete v2 table", () => {
    const { file } = makeStore();
    writeFileSync(file, JSON.stringify({
      v: 1,
      mappings: [{ external: "claude-opus-5-5", target: "quick-smart", enabled: false }],
      updatedAt: "2026-12-17T00:00:00.000Z",
    }));
    const migrated = new ModelMappingStore({ filePath: file });
    assert.equal(migrated.view().mappings.length, DEFAULT_MODEL_MAPPINGS.length);
    assert.equal(migrated.lookup("claude-opus-5-5")?.mapping.enabled, false);
    assert.equal((JSON.parse(readFileSync(file, "utf8")) as { v: number }).v, 2);
    migrated.replace([]);
    assert.deepEqual(new ModelMappingStore({ filePath: file }).view().mappings, []);
  });

  it("reset restores the seed only when explicitly requested", () => {
    const { file } = makeStore();
    const store = new ModelMappingStore({ filePath: file });
    store.replace([{ external: "custom", target: "quick-fast" }]);
    assert.equal(store.lookup("claude-opus-5-5"), undefined);
    const restored = store.reset();
    assert.deepEqual(restored.mappings, DEFAULT_MODEL_MAPPINGS);
    assert.ok(existsSync(file));
  });
});
