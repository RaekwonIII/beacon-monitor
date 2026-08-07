import { afterEach, describe, expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  loadKeyshares,
  readKeysharesOwner,
  selectRegistrationPrefix,
} from "./keyshares";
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

describe("selectRegistrationPrefix", () => {
  const ks = (publicKey: string): KeyShareObj => ({
    publicKey: publicKey as `0x${string}`,
    sharesData: "0xbb",
    operatorIds: [1, 2, 3, 4],
  });
  const file = [ks("0xa"), ks("0xb"), ks("0xc")];
  const none = () => false;
  const all = () => true;
  const only =
    (...keys: string[]) =>
    (pubkey: string) =>
      keys.includes(pubkey);

  test("registers everything when all are active and none registered", () => {
    const r = selectRegistrationPrefix(file, none, all);
    expect(r.toRegister.map((k) => k.publicKey)).toEqual(["0xa", "0xb", "0xc"]);
    expect(r.blockedBy).toBeUndefined();
  });

  // The case that motivated this: entry 1 carries ownerNonce+1, so registering
  // it while entry 0 is still unregistered lands shares at the wrong nonce and
  // the operators reject them.
  test("holds back a later validator that activates first", () => {
    const r = selectRegistrationPrefix(file, none, only("0xb"));
    expect(r.toRegister).toEqual([]);
    expect(r.blockedBy).toBe("0xa");
    expect(r.deferred).toBe(1);
  });

  test("registers the contiguous prefix and stops at the first gap", () => {
    const r = selectRegistrationPrefix(file, none, only("0xa", "0xc"));
    expect(r.toRegister.map((k) => k.publicKey)).toEqual(["0xa"]);
    expect(r.blockedBy).toBe("0xb");
    expect(r.deferred).toBe(1);
  });

  test("skips already-registered entries, which keep the prefix intact", () => {
    const r = selectRegistrationPrefix(file, only("0xa"), only("0xb", "0xc"));
    expect(r.toRegister.map((k) => k.publicKey)).toEqual(["0xb", "0xc"]);
    expect(r.blockedBy).toBeUndefined();
  });

  // A registration that happened out of order has already consumed the nonce an
  // earlier entry was signed for, so submitting that earlier entry would only
  // create a second validator the operators reject.
  test("refuses everything once a registration has happened out of order", () => {
    const r = selectRegistrationPrefix(file, only("0xc"), all);
    expect(r.toRegister).toEqual([]);
    expect(r.outOfOrder).toBe("0xc");
  });

  test("refuses even when the out-of-order entry is in the middle", () => {
    const r = selectRegistrationPrefix(file, only("0xb"), all);
    expect(r.toRegister).toEqual([]);
    expect(r.outOfOrder).toBe("0xb");
  });

  test("a leading run of registered entries is not out of order", () => {
    const r = selectRegistrationPrefix(file, only("0xa", "0xb"), all);
    expect(r.outOfOrder).toBeUndefined();
    expect(r.toRegister.map((k) => k.publicKey)).toEqual(["0xc"]);
  });

  test("reports nothing to do when everything is registered", () => {
    expect(selectRegistrationPrefix(file, all, all)).toEqual({
      toRegister: [],
      deferred: 0,
    });
  });

  test("handles an empty keyshares file", () => {
    expect(selectRegistrationPrefix([], none, none)).toEqual({
      toRegister: [],
      deferred: 0,
    });
  });
});

describe("loadKeyshares ordering and duplicates", () => {
  const entry = (publicKey: string, ownerNonce?: number) =>
    ownerNonce === undefined
      ? { ...payload, publicKey }
      : { data: { ownerAddress: "0xowner", ownerNonce }, payload: { ...payload, publicKey } };

  // Position is treated as nonce order downstream, so a standard file listed
  // out of nonce order has to be reordered or later shares land at the wrong
  // nonce and the operators reject them.
  test("orders a standard file by its recorded owner nonce", async () => {
    const path = await writeFixture(
      "unsorted",
      JSON.stringify({
        version: "v1.1.0",
        shares: [entry("0xbb", 6), entry("0xaa", 5), entry("0xcc", 7)],
      }),
    );
    expect((await loadKeyshares(path)).map((k) => k.publicKey)).toEqual([
      "0xaa",
      "0xbb",
      "0xcc",
    ]);
  });

  test("rejects a gap in the owner nonces", async () => {
    const path = await writeFixture(
      "nonce-gap",
      JSON.stringify({
        version: "v1.1.0",
        shares: [entry("0xaa", 5), entry("0xcc", 7)],
      }),
    );
    await expect(loadKeyshares(path)).rejects.toThrow(
      /gap in owner nonces: 5 is followed by 7/,
    );
  });

  test("keeps file order when no nonces are recorded", async () => {
    const path = await writeFixture(
      "bare-order",
      JSON.stringify([entry("0xbb"), entry("0xaa")]),
    );
    expect((await loadKeyshares(path)).map((k) => k.publicKey)).toEqual([
      "0xbb",
      "0xaa",
    ]);
  });

  // Previously deduplicated implicitly by the pubkey->keyshare map; without a
  // check both copies would land in one batch and revert on every poll.
  test("rejects a duplicated pubkey", async () => {
    const path = await writeFixture(
      "dupe",
      JSON.stringify([entry("0xaa"), entry("0xaa")]),
    );
    await expect(loadKeyshares(path)).rejects.toThrow(/more than once/);
  });

  test("treats differently-cased duplicates as duplicates", async () => {
    const path = await writeFixture(
      "dupe-case",
      JSON.stringify([entry("0xaa"), entry("0xAA")]),
    );
    await expect(loadKeyshares(path)).rejects.toThrow(/more than once/);
  });
});
