import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  describeShape,
  diffParityCaptures,
  readUpstreamManifest,
} from "../../../../../tests/contracts/upstream-parity.js";

describe("upstreamParityContract helpers", () => {
  it("reads emulate.upstream from package.json and rejects incomplete manifests", () => {
    const dir = mkdtempSync(join(tmpdir(), "emulate-parity-"));
    try {
      const validPath = join(dir, "valid.json");
      writeFileSync(
        validPath,
        JSON.stringify({
          name: "@emulators/example",
          emulate: { upstream: { baseUrl: "https://api.example.com/", version: "v1", tokenEnv: "EXAMPLE_TOKEN" } },
        }),
      );
      expect(readUpstreamManifest(validPath)).toEqual({
        name: "@emulators/example",
        baseUrl: "https://api.example.com",
        version: "v1",
        tokenEnv: "EXAMPLE_TOKEN",
      });

      const invalidPath = join(dir, "invalid.json");
      writeFileSync(invalidPath, JSON.stringify({ name: "@emulators/bad" }));
      expect(() => readUpstreamManifest(invalidPath)).toThrow(/emulate\.upstream/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("catches dropped fields, unexpected nulls, malformed later array rows, and status or invariant diffs", () => {
    const diffs = diffParityCaptures(
      {
        statusAndInvariant: { status: 200, invariant: { ok: false } },
        droppedField: { status: 200, shape: { id: "string" } },
        nullBody: { status: 200, shape: "null" },
        unexpectedNull: { status: 200, shape: { id: "string", topic: "null" } },
        malformedRow: {
          status: 200,
          shape: { value: describeShape([{ id: "a", name: "Alice" }, { id: 123 }]) },
        },
        emptyArray: { status: 200, shape: { value: [] } },
      },
      {
        statusAndInvariant: { status: 201, invariant: { ok: true } },
        droppedField: { status: 200, shape: { id: "string", displayName: "string" } },
        nullBody: { status: 200, shape: { id: "string" } },
        unexpectedNull: { status: 200, shape: { id: "string", topic: "string" } },
        malformedRow: {
          status: 200,
          shape: { value: describeShape([{ id: "a", name: "Alice" }]) },
        },
        emptyArray: { status: 200, shape: { value: [{ id: "string" }] } },
      },
    );

    expect(diffs).toEqual(
      expect.arrayContaining([
        expect.stringContaining("statusAndInvariant.status"),
        expect.stringContaining("statusAndInvariant.invariant"),
        expect.stringContaining("droppedField.body.displayName: missing in emulate"),
        expect.stringContaining('nullBody.body: emulate has "null"'),
        expect.stringContaining("unexpectedNull.body.topic"),
        expect.stringContaining("malformedRow.body.value[].id"),
        expect.stringContaining("malformedRow.body.value[].name"),
        expect.stringContaining("emptyArray.body.value: emulate array length=0"),
      ]),
    );
  });

  it("honors explicit nullable and ignoreUpstream paths and normalizes undefined keys consistently", () => {
    const diffs = diffParityCaptures(
      {
        step: {
          status: 200,
          shape: { id: "string", topic: "null" },
          nullable: ["topic"],
          ignoreUpstream: ["extraField"],
          invariant: { a: 1, b: undefined },
        },
      },
      {
        step: {
          status: 200,
          shape: { id: "string", topic: "string", extraField: "number" },
          invariant: { a: 1 },
        },
      },
    );
    expect(diffs).toEqual([]);
  });
});
