import { contracts, type SSVSDK } from "@ssv-labs/ssv-sdk";
import { formatEther } from "viem";
import {
  submitViaSafe,
  type ReceiptWaiter,
  type SafeClient,
  type SafeTxService,
} from "./safe";
import type { KeyShareObj } from "./types";

export interface RegistrationResult {
  /** False when a Safe transaction is approved but still awaiting co-signers. */
  executed: boolean;
  /** The Ethereum transaction sent, when one was. */
  txHash?: `0x${string}`;
  /** Present while a Safe transaction is short of its threshold. */
  pending?: { safeTxHash: string; approvals: number; threshold: number };
}

export interface Registrar {
  readonly mode: "eoa" | "safe";
  /** The address the cluster is owned by, which keyshares must be bound to. */
  readonly ownerAddress: `0x${string}`;
  register(
    keyshares: KeyShareObj[],
    depositAmount: bigint,
  ): Promise<RegistrationResult>;
}

function ssvContractAddress(chainId: number): `0x${string}` {
  const known = contracts[chainId as keyof typeof contracts];
  if (!known) {
    throw new Error(`No SSV contract addresses known for chain ${chainId}`);
  }
  return known.setter;
}

/** Registers straight from the EOA, letting the SDK sign and send. */
export function eoaRegistrar(
  sdk: SSVSDK,
  ownerAddress: `0x${string}`,
): Registrar {
  return {
    mode: "eoa",
    ownerAddress,
    async register(keyshares, depositAmount) {
      const receipt = await sdk.clusters
        .registerValidators({ args: { keyshares, depositAmount } })
        .then((tx) => tx.wait());

      // A reverted transaction still resolves the receipt, so an explicit
      // status check is the only thing separating success from failure.
      if (receipt.status !== "success") {
        throw new Error(
          `transaction reverted (tx: ${receipt.transactionHash})`,
        );
      }
      return { executed: true, txHash: receipt.transactionHash };
    },
  };
}

/**
 * Registers through a Safe.
 *
 * The SSV SDK builds the calldata but must not send it, so this uses
 * `registerValidatorsRawData` — the only registration entry point that honours
 * an explicit `ownerAddress`. `registerValidators` would silently use the
 * wallet's address instead, binding the cluster to the wrong owner.
 */
export function safeRegistrar(params: {
  sdk: SSVSDK;
  safe: SafeClient;
  publicClient: ReceiptWaiter;
  chainId: number;
  safeAddress: `0x${string}`;
  /** When present, co-signers approve in the Safe app instead of on-chain. */
  service?: SafeTxService;
}): Registrar {
  const safe = params.safe;
  const to = ssvContractAddress(params.chainId);

  return {
    mode: "safe",
    ownerAddress: params.safeAddress,
    async register(keyshares, depositAmount) {
      const data = await params.sdk.clusters.registerValidatorsRawData({
        args: { keyshares, ownerAddress: params.safeAddress },
      });

      // Surface what is about to be spent before sending it. This is a daemon,
      // so it cannot stop to ask — the log is the operator's record instead.
      console.log(
        `📤 Safe tx: ${keyshares.length} validator(s) → ${to} · ` +
          `value ${formatEther(depositAmount)} ETH · from Safe ${params.safeAddress}`,
      );

      // registerValidatorsRawData returns calldata only, so the deposit has to
      // ride on the Safe transaction — meaning it leaves the Safe's balance,
      // not the signer's.
      const submission = await submitViaSafe(
        safe,
        params.publicClient,
        { to, value: depositAmount, data },
        params.service,
      );

      return {
        executed: submission.executed,
        txHash: submission.txHash,
        pending: submission.executed
          ? undefined
          : {
              safeTxHash: submission.safeTxHash,
              approvals: submission.approvals,
              threshold: submission.threshold,
            },
      };
    },
  };
}
