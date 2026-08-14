import { describe, expect, test } from "bun:test";
import { contracts } from "@ssv-labs/ssv-sdk";
import { eoaRegistrar, safeRegistrar } from "./submitter";
import type { ReceiptWaiter, SafeClient } from "./safe";
import type { KeyShareObj } from "./types";

const SAFE = "0x26FF72cb6142210915C31Aa6B15F0Fe6Fa88189D" as const;
const EOA = "0x0c7C715F6E2dCEE6EAC0Af01EE23661e67885339" as const;
const HOODI = 560048;

const keyshares: KeyShareObj[] = [
  { publicKey: "0xaa", sharesData: "0xbb", operatorIds: [1, 2, 3, 4] },
];

const receipts: ReceiptWaiter = {
  waitForTransactionReceipt: async () => ({ status: "success" }),
};

function safeStub() {
  const seen = { transactions: [] as unknown[] };
  const safe: SafeClient = {
    async createTransaction({ transactions }) {
      seen.transactions.push(...transactions);
      return { data: transactions[0] } as never;
    },
    async getTransactionHash() {
      return "0xsafetx";
    },
    async getThreshold() {
      return 1;
    },
    async getOwnersWhoApprovedTx() {
      return [];
    },
    async approveTransactionHash() {
      return { hash: "0xapproval" };
    },
    async executeTransaction() {
      return { hash: "0xexecution" };
    },
    async isSafeDeployed() {
      return true;
    },
    async getOwners() {
      return [EOA];
    },
    async getBalance() {
      return 0n;
    },
    async getAddress() {
      return "0xsafe";
    },
    async signHash() {
      return { data: "0xsignature" };
    },
    getContractVersion() {
      return "1.4.1" as never;
    },
    getSafeProvider() {
      return { getSignerAddress: async () => EOA };
    },
  };
  return { safe, seen };
}

function sdkStub(overrides: Record<string, unknown> = {}) {
  const seen = { rawDataArgs: undefined as unknown, registerArgs: undefined as unknown };
  const sdk = {
    clusters: {
      async registerValidatorsRawData(props: unknown) {
        seen.rawDataArgs = props;
        return "0xcalldata";
      },
      async registerValidators(props: unknown) {
        seen.registerArgs = props;
        return {
          wait: async () => ({
            status: "success",
            transactionHash: "0xeoatx",
            ...overrides,
          }),
        };
      },
    },
  };
  return { sdk: sdk as never, seen };
}

describe("eoaRegistrar", () => {
  test("reports the executed transaction", async () => {
    const { sdk } = sdkStub();
    const result = await eoaRegistrar(sdk, EOA).register(keyshares, 5n);

    expect(result).toEqual({ executed: true, txHash: "0xeoatx" });
  });

  test("treats a reverted receipt as a failure", async () => {
    const { sdk } = sdkStub({ status: "reverted" });
    await expect(
      eoaRegistrar(sdk, EOA).register(keyshares, 0n),
    ).rejects.toThrow(/reverted/);
  });

  test("exposes the EOA as the cluster owner", () => {
    const { sdk } = sdkStub();
    expect(eoaRegistrar(sdk, EOA)).toMatchObject({
      mode: "eoa",
      ownerAddress: EOA,
    });
  });
});

describe("safeRegistrar", () => {
  function build() {
    const { safe, seen: safeSeen } = safeStub();
    const { sdk, seen: sdkSeen } = sdkStub();
    const registrar = safeRegistrar({
      sdk,
      safe,
      publicClient: receipts,
      chainId: HOODI,
      safeAddress: SAFE,
    });
    return { registrar, safeSeen, sdkSeen };
  }

  // The whole point of Safe mode: registerValidators would silently bind the
  // cluster to the signer EOA, leaving keyshares that the operators reject.
  test("binds the registration to the Safe, not the signing EOA", async () => {
    const { registrar, sdkSeen } = build();
    await registrar.register(keyshares, 0n);

    expect(sdkSeen.rawDataArgs).toEqual({
      args: { keyshares, ownerAddress: SAFE },
    });
  });

  test("never uses the signing registerValidators path", async () => {
    const { registrar, sdkSeen } = build();
    await registrar.register(keyshares, 0n);

    expect(sdkSeen.registerArgs).toBeUndefined();
  });

  test("sends the calldata to the chain's SSV contract, with the deposit as value", async () => {
    const { registrar, safeSeen } = build();
    await registrar.register(keyshares, 100n);

    expect(safeSeen.transactions[0]).toMatchObject({
      to: contracts[HOODI].setter,
      value: "100",
      data: "0xcalldata",
    });
  });

  test("reports the executed transaction for a 1-of-1 Safe", async () => {
    const { registrar } = build();
    const result = await registrar.register(keyshares, 0n);

    expect(result).toEqual({
      executed: true,
      txHash: "0xexecution",
      pending: undefined,
    });
  });

  test("reports approval progress while below the threshold", async () => {
    const { safe } = safeStub();
    safe.getThreshold = async () => 3;
    const { sdk } = sdkStub();
    const result = await safeRegistrar({
      sdk,
      safe,
      publicClient: receipts,
      chainId: HOODI,
      safeAddress: SAFE,
    }).register(keyshares, 0n);

    expect(result.executed).toBe(false);
    expect(result.pending).toEqual({
      safeTxHash: "0xsafetx",
      approvals: 1,
      threshold: 3,
    });
  });

  test("refuses a chain with no known SSV contracts", () => {
    const { safe } = safeStub();
    const { sdk } = sdkStub();
    expect(() =>
      safeRegistrar({
        sdk,
        safe,
        publicClient: receipts,
        chainId: 999,
        safeAddress: SAFE,
      }),
    ).toThrow(/No SSV contract addresses known for chain 999/);
  });
});
