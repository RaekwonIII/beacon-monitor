import { describe, expect, test } from "bun:test";
import { OperationType, type MetaTransactionData } from "@safe-global/types-kit";
import {
  assertSafeUsable,
  submitViaSafe,
  type ReceiptWaiter,
  type SafeCall,
  type SafeClient,
  type SafeTxService,
} from "./safe";

const SIGNER = "0xAAAAaaaaAAAAaaaaAAAAaaaaAAAAaaaaAAAAaaaa";
const OTHER_OWNER = "0xBBBBbbbbBBBBbbbbBBBBbbbbBBBBbbbbBBBBbbbb";
const SAFE_TX_HASH = "0xsafetx";

const call: SafeCall = {
  to: "0xcccccccccccccccccccccccccccccccccccccccc",
  value: 100n,
  data: "0xdeadbeef",
};

function makeSafe(options: {
  threshold: number;
  approvers?: string[];
  signer?: string | undefined;
}) {
  const calls = {
    approved: 0,
    executed: 0,
    created: [] as MetaTransactionData[][],
  };
  const safe: SafeClient = {
    async createTransaction({ transactions }) {
      calls.created.push(transactions);
      return { data: transactions[0] } as never;
    },
    async getTransactionHash() {
      return SAFE_TX_HASH;
    },
    async getThreshold() {
      return options.threshold;
    },
    async getOwnersWhoApprovedTx() {
      return options.approvers ?? [];
    },
    async approveTransactionHash() {
      calls.approved += 1;
      return { hash: "0xapproval" };
    },
    async executeTransaction() {
      calls.executed += 1;
      return { hash: "0xexecution" };
    },
    async isSafeDeployed() {
      return true;
    },
    async getOwners() {
      return [SIGNER];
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
      return {
        async getSignerAddress() {
          return "signer" in options ? options.signer : SIGNER;
        },
      };
    },
  };
  return { safe, calls };
}

function receipts(status: "success" | "reverted" = "success"): ReceiptWaiter {
  return { waitForTransactionReceipt: async () => ({ status }) };
}

describe("submitViaSafe", () => {
  test("a 1-of-1 Safe executes in a single transaction, with no approval", async () => {
    const { safe, calls } = makeSafe({ threshold: 1 });
    const result = await submitViaSafe(safe, receipts(), call);

    expect(result.executed).toBe(true);
    expect(result.txHash).toBe("0xexecution");
    expect(calls.executed).toBe(1);
    // The reference implementation always approved first; that second
    // transaction is pure waste when the signer alone meets the threshold.
    expect(calls.approved).toBe(0);
  });

  test("submits the call as Call, never DelegateCall", async () => {
    const { safe, calls } = makeSafe({ threshold: 1 });
    await submitViaSafe(safe, receipts(), call);

    expect(calls.created[0]).toEqual([
      {
        to: call.to,
        value: "100",
        data: call.data,
        operation: OperationType.Call,
      },
    ]);
  });

  test("an unmet threshold records an approval and reports pending", async () => {
    const { safe, calls } = makeSafe({ threshold: 2 });
    const result = await submitViaSafe(safe, receipts(), call);

    expect(result).toMatchObject({
      executed: false,
      txHash: "0xapproval",
      safeTxHash: SAFE_TX_HASH,
      approvals: 1,
      threshold: 2,
    });
    expect(calls.approved).toBe(1);
    expect(calls.executed).toBe(0);
  });

  test("executes once a co-signer's approval brings us to the threshold", async () => {
    const { safe, calls } = makeSafe({
      threshold: 2,
      approvers: [OTHER_OWNER],
    });
    const result = await submitViaSafe(safe, receipts(), call);

    expect(result.executed).toBe(true);
    expect(calls.executed).toBe(1);
    expect(calls.approved).toBe(0);
  });

  // Every poll rebuilds the same batch, so without this the monitor would pay
  // for a redundant approval every 12 minutes while waiting for co-signers.
  test("does not re-approve a transaction it has already approved", async () => {
    const { safe, calls } = makeSafe({ threshold: 3, approvers: [SIGNER] });
    const result = await submitViaSafe(safe, receipts(), call);

    expect(result.executed).toBe(false);
    expect(result.txHash).toBeUndefined();
    expect(calls.approved).toBe(0);
    expect(result.approvals).toBe(1);
  });

  test("counts our own prior approval only once", async () => {
    const { safe } = makeSafe({
      threshold: 2,
      approvers: [SIGNER.toLowerCase(), OTHER_OWNER],
    });
    const result = await submitViaSafe(safe, receipts(), call);

    expect(result.approvals).toBe(2);
    expect(result.executed).toBe(true);
  });

  test("matches owners case-insensitively", async () => {
    const { safe, calls } = makeSafe({
      threshold: 2,
      approvers: [SIGNER.toUpperCase()],
    });
    await submitViaSafe(safe, receipts(), call);

    // Same owner in different casing must not be counted as a second signature.
    expect(calls.executed).toBe(0);
    expect(calls.approved).toBe(0);
  });

  test("treats a reverted execution as a failure", async () => {
    const { safe } = makeSafe({ threshold: 1 });
    await expect(
      submitViaSafe(safe, receipts("reverted"), call),
    ).rejects.toThrow(/execution transaction reverted/);
  });

  test("treats a reverted approval as a failure", async () => {
    const { safe } = makeSafe({ threshold: 2 });
    await expect(
      submitViaSafe(safe, receipts("reverted"), call),
    ).rejects.toThrow(/approval transaction reverted/);
  });

  test("refuses to proceed without a signer", async () => {
    const { safe } = makeSafe({ threshold: 1, signer: undefined });
    await expect(submitViaSafe(safe, receipts(), call)).rejects.toThrow(
      /no signer configured/,
    );
  });
});

describe("assertSafeUsable", () => {
  test("returns the Safe's configuration when usable", async () => {
    const { safe } = makeSafe({ threshold: 2 });
    const readiness = await assertSafeUsable(safe, "0xsafe");

    expect(readiness).toEqual({
      threshold: 2,
      owners: [SIGNER],
      signer: SIGNER,
      balance: 0n,
    });
  });

  // Otherwise this surfaces hours later, when a validator finally activates.
  test("refuses an address with no Safe deployed on this chain", async () => {
    const { safe } = makeSafe({ threshold: 1 });
    safe.isSafeDeployed = async () => false;

    await expect(assertSafeUsable(safe, "0xsafe")).rejects.toThrow(
      /No Safe deployed at 0xsafe on this chain/,
    );
  });

  test("refuses a signer that is not an owner, since every tx would revert", async () => {
    const { safe } = makeSafe({ threshold: 1 });
    safe.getOwners = async () => [OTHER_OWNER];

    await expect(assertSafeUsable(safe, "0xsafe")).rejects.toThrow(
      /is not an owner of Safe 0xsafe/,
    );
  });

  // On Safe < 1.3.0 a failing inner call becomes an ExecutionFailure event while
  // the outer receipt still succeeds, so "receipt succeeded" would no longer mean
  // "validators registered".
  test("refuses a Safe older than 1.3.0", async () => {
    const { safe } = makeSafe({ threshold: 1 });
    safe.getContractVersion = () => "1.2.0" as never;

    await expect(assertSafeUsable(safe, "0xsafe")).rejects.toThrow(
      /is version 1\.2\.0; 1\.3\.0 or newer is required/,
    );
  });

  test("accepts 1.3.0", async () => {
    const { safe } = makeSafe({ threshold: 1 });
    safe.getContractVersion = () => "1.3.0" as never;

    expect((await assertSafeUsable(safe, "0xsafe")).threshold).toBe(1);
  });

  test("accepts an owner listed in different casing", async () => {
    const { safe } = makeSafe({ threshold: 1 });
    safe.getOwners = async () => [SIGNER.toLowerCase()];

    expect((await assertSafeUsable(safe, "0xsafe")).threshold).toBe(1);
  });
});

/** api-kit surfaces HTTP failures as an error carrying `statusCode`. */
function httpError(statusCode: number, message: string) {
  return Object.assign(new Error(message), { statusCode });
}

function txService(
  existing?: { confirmations: { owner: string }[] },
  failWith?: Error,
) {
  const calls = { proposed: 0, confirmed: 0 };
  const service: SafeTxService = {
    async getTransaction() {
      if (failWith) throw failWith;
      // The service 404s for a transaction it has never seen.
      if (!existing) throw httpError(404, "Not Found");
      return existing as never;
    },
    async proposeTransaction() {
      calls.proposed += 1;
    },
    async confirmTransaction() {
      calls.confirmed += 1;
      return {};
    },
  };
  return { service, calls };
}

describe("submitViaSafe with a Transaction Service", () => {
  // The point of the service: co-signers approve in the Safe app for free,
  // instead of each paying for an on-chain approveHash.
  test("proposes off-chain instead of approving on-chain", async () => {
    const { safe, calls } = makeSafe({ threshold: 2 });
    const { service, calls: svc } = txService();

    const result = await submitViaSafe(safe, receipts(), call, service);

    expect(result.executed).toBe(false);
    expect(svc.proposed).toBe(1);
    expect(calls.approved).toBe(0);
    expect(result.txHash).toBeUndefined();
  });

  test("confirms an existing proposal rather than re-proposing", async () => {
    const { safe } = makeSafe({ threshold: 3 });
    const { service, calls: svc } = txService({
      confirmations: [{ owner: OTHER_OWNER }],
    });

    const result = await submitViaSafe(safe, receipts(), call, service);

    expect(svc.confirmed).toBe(1);
    expect(svc.proposed).toBe(0);
    expect(result.approvals).toBe(2);
  });

  test("executes from the service record once it holds enough signatures", async () => {
    const { safe, calls } = makeSafe({ threshold: 2 });
    const { service, calls: svc } = txService({
      confirmations: [{ owner: OTHER_OWNER }, { owner: SIGNER }],
    });

    const result = await submitViaSafe(safe, receipts(), call, service);

    expect(result.executed).toBe(true);
    expect(calls.executed).toBe(1);
    expect(svc.proposed + svc.confirmed).toBe(0);
  });

  // The 2-of-2 case: the co-signer's signature lives only in the service, so
  // executing from the freshly built local transaction would drop it and fail
  // with "signatures missing" on every poll, forever.
  test("executes from the proposal when our signature completes the threshold", async () => {
    const { safe, calls } = makeSafe({ threshold: 2 });
    const { service } = txService({ confirmations: [{ owner: OTHER_OWNER }] });
    let executedWith: unknown;
    safe.executeTransaction = async (tx) => {
      executedWith = tx;
      calls.executed += 1;
      return { hash: "0xexecution" };
    };

    const result = await submitViaSafe(safe, receipts(), call, service);

    expect(result.executed).toBe(true);
    // Must be the service record, not the locally built transaction.
    expect(executedWith).toHaveProperty("confirmations");
  });

  test("does not sign again once it has already confirmed", async () => {
    const { safe } = makeSafe({ threshold: 3 });
    const { service, calls: svc } = txService({
      confirmations: [{ owner: SIGNER }],
    });

    const result = await submitViaSafe(safe, receipts(), call, service);

    expect(svc.proposed + svc.confirmed).toBe(0);
    expect(result.executed).toBe(false);
  });

  // Treating an outage or auth failure as "no proposal yet" would re-propose a
  // duplicate and lose sight of confirmations already collected.
  test.each([
    [401, "Unauthorized"],
    [429, "Too Many Requests"],
    [503, "Service Unavailable"],
  ])("propagates a %p from the service instead of assuming no proposal", async (code, msg) => {
    const { safe } = makeSafe({ threshold: 2 });
    const { service } = txService(undefined, httpError(code as number, msg as string));

    await expect(submitViaSafe(safe, receipts(), call, service)).rejects.toThrow(
      msg as string,
    );
  });

  test("a 1-of-1 Safe still executes directly, never touching the service", async () => {
    const { safe } = makeSafe({ threshold: 1 });
    const { service, calls: svc } = txService();

    expect((await submitViaSafe(safe, receipts(), call, service)).executed).toBe(true);
    expect(svc.proposed + svc.confirmed).toBe(0);
  });
});
