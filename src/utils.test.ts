import { afterEach, describe, expect, test } from "bun:test";
import {
  chunk,
  resolveChain,
  refreshRegistrations,
  resolveRegistrationBatchLimit,
  waitForRegistrationsIndexed,
} from "./utils";
import { KeyShareObj } from "./types";

/** Subgraph stub that reports the given validators from the Nth call onward. */
function indexReader(indexedFromCall: number, ids: string[]) {
  let calls = 0;
  return {
    get calls() {
      return calls;
    },
    api: {
      getValidators: async () => {
        calls += 1;
        return {
          validators:
            calls >= indexedFromCall ? ids.map((id) => ({ id })) : [],
        };
      },
    },
  };
}

function keyshare(
  publicKey: string,
  operatorIds: number[],
): KeyShareObj {
  return {
    publicKey: publicKey as `0x${string}`,
    sharesData: "0xdeadbeef",
    operatorIds,
  };
}

describe("chunk", () => {
  test("splits into batches no larger than the limit", () => {
    expect(chunk([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
  });

  test("returns a single batch when the input fits", () => {
    expect(chunk([1, 2], 5)).toEqual([[1, 2]]);
  });

  test("returns no batches for an empty input", () => {
    expect(chunk([], 10)).toEqual([]);
  });

  test("rejects a non-positive size rather than looping forever", () => {
    expect(() => chunk([1], 0)).toThrow(/positive integer/);
    expect(() => chunk([1], -1)).toThrow(/positive integer/);
  });
});

describe("resolveRegistrationBatchLimit", () => {
  test("returns the per-transaction limit for each supported cluster size", () => {
    expect(resolveRegistrationBatchLimit([keyshare("0xaa", [1, 2, 3, 4])])).toBe(
      80,
    );
    expect(
      resolveRegistrationBatchLimit([keyshare("0xaa", [1, 2, 3, 4, 5, 6, 7])]),
    ).toBe(40);
  });

  test("returns 0 when there is nothing to register", () => {
    expect(resolveRegistrationBatchLimit([])).toBe(0);
  });

  test("rejects a keyshares file mixing operator sets", () => {
    expect(() =>
      resolveRegistrationBatchLimit([
        keyshare("0xaa", [1, 2, 3, 4]),
        keyshare("0xbb", [5, 6, 7, 8]),
      ]),
    ).toThrow(/must share one operator set/);
  });

  test("rejects an unsupported cluster size", () => {
    expect(() =>
      resolveRegistrationBatchLimit([keyshare("0xaa", [1, 2, 3])]),
    ).toThrow(/Unsupported cluster size 3/);
  });
});

describe("waitForRegistrationsIndexed", () => {
  test("returns immediately when the subgraph already has them", async () => {
    const reader = indexReader(1, ["0xaa", "0xbb"]);
    expect(
      await waitForRegistrationsIndexed(reader, ["0xaa", "0xbb"]),
    ).toBe(true);
    expect(reader.calls).toBe(1);
  });

  test("polls until indexing catches up", async () => {
    const reader = indexReader(3, ["0xaa"]);
    expect(
      await waitForRegistrationsIndexed(reader, ["0xaa"], {
        timeoutMs: 5_000,
        pollMs: 1,
      }),
    ).toBe(true);
    expect(reader.calls).toBe(3);
  });

  test("gives up at the deadline so the caller can retry later", async () => {
    const reader = indexReader(Number.MAX_SAFE_INTEGER, []);
    expect(
      await waitForRegistrationsIndexed(reader, ["0xaa"], {
        timeoutMs: 0,
        pollMs: 1,
      }),
    ).toBe(false);
  });

  test("matches pubkeys case-insensitively", async () => {
    const reader = indexReader(1, ["0xaa"]);
    expect(await waitForRegistrationsIndexed(reader, ["0xAA"])).toBe(true);
  });

  test("does not query when there is nothing to wait for", async () => {
    const reader = indexReader(1, []);
    expect(await waitForRegistrationsIndexed(reader, [])).toBe(true);
    expect(reader.calls).toBe(0);
  });
});

describe("resolveChain", () => {
  const original = process.env.CHAIN;

  afterEach(() => {
    if (original === undefined) {
      delete process.env.CHAIN;
    } else {
      process.env.CHAIN = original;
    }
  });

  test("resolves the supported chain names", () => {
    process.env.CHAIN = "mainnet";
    expect(resolveChain().id).toBe(1);

    process.env.CHAIN = "hoodi";
    expect(resolveChain().id).toBe(560048);
  });

  test("tolerates surrounding whitespace", () => {
    process.env.CHAIN = " hoodi ";
    expect(resolveChain().id).toBe(560048);
  });

  // The previous implementation silently fell back to mainnet for any value
  // other than "hoodi", so a typo could point a testnet run at real funds.
  test("rejects an unknown chain instead of defaulting to mainnet", () => {
    process.env.CHAIN = "hoddi";
    expect(() => resolveChain()).toThrow(/Unsupported CHAIN "hoddi"/);
  });

  test("rejects a chain that only differs by case", () => {
    process.env.CHAIN = "Mainnet";
    expect(() => resolveChain()).toThrow(/Unsupported CHAIN/);
  });

  // `name in chains` would match these via the prototype chain and hand back an
  // Object.prototype member instead of throwing.
  test.each(["constructor", "toString", "__proto__", "hasOwnProperty"])(
    "rejects the inherited property name %p",
    (name) => {
      process.env.CHAIN = name;
      expect(() => resolveChain()).toThrow(/Unsupported CHAIN/);
    },
  );

  test("requires CHAIN to be set", () => {
    delete process.env.CHAIN;
    expect(() => resolveChain()).toThrow(/CHAIN environment variable/);
  });
});

describe("refreshRegistrations", () => {
  function reader(registeredIds: string[]) {
    const asked: string[][] = [];
    return {
      asked,
      api: {
        getValidators: async ({ ids }: { ids: `0x${string}`[] }) => {
          asked.push(ids);
          return {
            validators: ids
              .filter((id) => registeredIds.includes(id.toLowerCase()))
              .map((id) => ({ id })),
          };
        },
      },
    };
  }

  // The regression this guards: a validator can be registered on SSV before it
  // activates on the beacon chain. Querying only activated validators made that
  // look like an unregistered nonce gap, stalling everything behind it.
  test("asks about every tracked validator, not only the activated ones", async () => {
    const r = reader(["0xaa"]);
    const registered = new Set<string>();
    await refreshRegistrations(r, ["0xaa", "0xbb"], registered);

    expect(r.asked).toEqual([["0xaa", "0xbb"]]);
    expect([...registered]).toEqual(["0xaa"]);
  });

  test("does not re-ask about validators already known to be registered", async () => {
    const r = reader(["0xbb"]);
    const registered = new Set<string>(["0xaa"]);
    await refreshRegistrations(r, ["0xaa", "0xbb"], registered);

    expect(r.asked).toEqual([["0xbb"]]);
    expect([...registered].sort()).toEqual(["0xaa", "0xbb"]);
  });

  test("pages so ids beyond one page are not silently missed", async () => {
    const r = reader([]);
    await refreshRegistrations(
      r,
      ["0xaa", "0xbb", "0xcc"] as `0x${string}`[],
      new Set(),
      2,
    );
    expect(r.asked).toEqual([["0xaa", "0xbb"], ["0xcc"]]);
  });

  test("makes no query when everything is already known", async () => {
    const r = reader([]);
    await refreshRegistrations(r, ["0xaa"], new Set(["0xaa"]));
    expect(r.asked).toEqual([]);
  });
});
