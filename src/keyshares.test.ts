import { afterEach, describe, expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadKeyshares, readKeysharesOwner } from "./keyshares";
import { KeyShareObj } from "./types";

const written: string[] = [];

async function writeFixture(name: string, contents: string): Promise<string> {
  const path = join(tmpdir(), `beacon-monitor-${name}-${written.length}.json`);
  await Bun.write(path, contents);
  written.push(path);
  return path;
}

afterEach(async () => {
  await Promise.all(written.splice(0).map((p) => rm(p, { force: true })));
});

const payload: KeyShareObj = {
  publicKey: "0xaa",
  sharesData: "0xbb",
  operatorIds: [1, 2, 3, 4],
};

describe("loadKeyshares", () => {
  test("reads this repo's bare-array `generate` output", async () => {
    const path = await writeFixture("bare", JSON.stringify([payload]));
    expect(await loadKeyshares(path)).toEqual([payload]);
  });

  // The format the SSV web app writes; a previous fix added support for it, so
  // it stays covered.
  test("reads the standard SSV { version, shares: [{ data, payload }] } file", async () => {
    const path = await writeFixture(
      "standard",
      JSON.stringify({
        version: "v1.1.0",
        createdAt: "2026-05-08T09:31:10.268Z",
        shares: [{ data: { ownerAddress: "0xowner", ownerNonce: 369 }, payload }],
      }),
    );
    expect(await loadKeyshares(path)).toEqual([payload]);
  });

  test("keeps only the fields the registration call needs", async () => {
    const path = await writeFixture(
      "extra",
      JSON.stringify([{ ...payload, somethingElse: "ignored" }]),
    );
    expect(await loadKeyshares(path)).toEqual([payload]);
  });

  test("preserves order across multiple shares", async () => {
    const second = { ...payload, publicKey: "0xcc" };
    const path = await writeFixture("multi", JSON.stringify([payload, second]));
    expect((await loadKeyshares(path)).map((k) => k.publicKey)).toEqual([
      "0xaa",
      "0xcc",
    ]);
  });

  // A bare entry may have been generated for a different owner, so one recorded
  // owner must not be taken to vouch for the whole file.
  test("reports no owner when only some entries record one", async () => {
    const path = await writeFixture(
      "partial-owner",
      JSON.stringify({
        version: "v1.1.0",
        shares: [{ data: { ownerAddress: "0xowner" }, payload }, payload],
      }),
    );
    expect(await readKeysharesOwner(path)).toBeUndefined();
  });

  test("reports the owner when every entry records the same one", async () => {
    const path = await writeFixture(
      "full-owner",
      JSON.stringify({
        version: "v1.1.0",
        shares: [
          { data: { ownerAddress: "0xOwner" }, payload },
          { data: { ownerAddress: "0xowner" }, payload },
        ],
      }),
    );
    expect(await readKeysharesOwner(path)).toBe("0xowner");
  });

  test("reports a missing file by path", async () => {
    await expect(loadKeyshares("/definitely/not/here.json")).rejects.toThrow(
      /Keyshares file not found: \/definitely\/not\/here\.json/,
    );
  });

  test("distinguishes malformed JSON from a bad shape", async () => {
    const path = await writeFixture("broken", "{ not json");
    await expect(loadKeyshares(path)).rejects.toThrow(/not valid JSON/);
  });

  test("rejects a top-level shape that is neither array nor { shares }", async () => {
    const path = await writeFixture("object", JSON.stringify({ foo: "bar" }));
    await expect(loadKeyshares(path)).rejects.toThrow(/must be an array/);
  });

  test("names the offending index when an entry is malformed", async () => {
    const path = await writeFixture(
      "partial",
      JSON.stringify([payload, { publicKey: "0xcc" }]),
    );
    await expect(loadKeyshares(path)).rejects.toThrow(/index 1/);
  });

  test("rejects an entry whose operatorIds is not an array", async () => {
    const path = await writeFixture(
      "badops",
      JSON.stringify([{ ...payload, operatorIds: 4 }] as unknown[]),
    );
    await expect(loadKeyshares(path)).rejects.toThrow(/index 0/);
  });
});
