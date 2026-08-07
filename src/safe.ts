import Safe, { SafeFeature, hasSafeFeature } from "@safe-global/protocol-kit";
import {
  OperationType,
  type MetaTransactionData,
  type SafeMultisigTransactionResponse,
  type SafeTransaction,
  type SafeTransactionData,
  type SafeVersion,
} from "@safe-global/types-kit";

/**
 * The part of the Protocol Kit this module uses. Narrowing it keeps the
 * dependency surface explicit and lets the flow be tested without a chain; a
 * real `Safe` instance satisfies it.
 */
export interface SafeClient {
  createTransaction(props: {
    transactions: MetaTransactionData[];
  }): Promise<SafeTransaction>;
  getTransactionHash(safeTransaction: SafeTransaction): Promise<string>;
  getThreshold(): Promise<number>;
  getOwnersWhoApprovedTx(safeTxHash: string): Promise<string[]>;
  approveTransactionHash(safeTxHash: string): Promise<{ hash: string }>;
  executeTransaction(
    safeTransaction: SafeTransaction | SafeMultisigTransactionResponse,
  ): Promise<{ hash: string }>;
  getSafeProvider(): { getSignerAddress(): Promise<string | undefined> };
  isSafeDeployed(): Promise<boolean>;
  getOwners(): Promise<string[]>;
  getBalance(): Promise<bigint>;
  getContractVersion(): SafeVersion;
  getAddress(): Promise<string>;
  signHash(hash: string): Promise<{ data: string }>;
}

/**
 * The part of the Safe Transaction Service this module uses.
 *
 * With a service, co-signers approve in the Safe app for free; without one the
 * only way to collect approvals is on-chain, which costs gas per approver and
 * is invisible to the app.
 */
export interface SafeTxService {
  getTransaction(safeTxHash: string): Promise<SafeMultisigTransactionResponse>;
  proposeTransaction(props: {
    safeAddress: string;
    safeTransactionData: SafeTransactionData;
    safeTxHash: string;
    senderAddress: string;
    senderSignature: string;
  }): Promise<void>;
  confirmTransaction(safeTxHash: string, signature: string): Promise<unknown>;
}

/** api-kit reports HTTP failures as an error carrying the status code. */
function isNotFound(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { statusCode?: unknown }).statusCode === 404
  );
}

/**
 * Look up an existing proposal, treating only "never seen it" as absence.
 *
 * Swallowing every failure here would be worse than useless: an auth,
 * rate-limit or outage response would look like "no proposal yet", so we would
 * propose a duplicate and lose sight of the confirmations already collected.
 */
async function findProposal(
  service: SafeTxService,
  safeTxHash: string,
): Promise<SafeMultisigTransactionResponse | undefined> {
  try {
    return await service.getTransaction(safeTxHash);
  } catch (error) {
    if (isNotFound(error)) {
      return undefined;
    }
    throw error;
  }
}

export interface SafeReadiness {
  threshold: number;
  owners: string[];
  signer: string;
  balance: bigint;
}

/**
 * Check the Safe can actually be used before the monitor starts polling.
 *
 * Everything here fails at transaction time otherwise — potentially hours
 * later, after a validator activates and gas has already been spent.
 */
export async function assertSafeUsable(
  safe: SafeClient,
  safeAddress: string,
): Promise<SafeReadiness> {
  if (!(await safe.isSafeDeployed())) {
    throw new Error(
      `No Safe deployed at ${safeAddress} on this chain. Check SAFE_ADDRESS and CHAIN.`,
    );
  }

  // Below 1.3.0 the Protocol Kit has to supply a non-zero safeTxGas, and Safe
  // then absorbs a failing inner call into an ExecutionFailure event while the
  // outer transaction still succeeds. A successful receipt would no longer mean
  // the registration happened, so refuse rather than report false successes.
  const version = safe.getContractVersion();
  if (!hasSafeFeature(SafeFeature.SAFE_TX_GAS_OPTIONAL, version)) {
    throw new Error(
      `Safe ${safeAddress} is version ${version}; 1.3.0 or newer is required, ` +
        `because older versions can report a failed registration as successful.`,
    );
  }

  const [owners, signer, threshold, balance] = await Promise.all([
    safe.getOwners(),
    safe.getSafeProvider().getSignerAddress(),
    safe.getThreshold(),
    safe.getBalance(),
  ]);

  if (!signer) {
    throw new Error("Safe client has no signer configured");
  }
  if (!owners.some((owner) => owner.toLowerCase() === signer.toLowerCase())) {
    throw new Error(
      `PRIVATE_KEY address ${signer} is not an owner of Safe ${safeAddress}. ` +
        `Owners: ${owners.join(", ")}`,
    );
  }

  return { threshold, owners, signer, balance };
}

/** The part of viem this module uses, for the same reason. */
export interface ReceiptWaiter {
  waitForTransactionReceipt(args: {
    hash: `0x${string}`;
  }): Promise<{ status: "success" | "reverted" }>;
}

export interface SafeSubmission {
  /** False when our approval is recorded but the Safe still needs co-signers. */
  executed: boolean;
  /** The Ethereum transaction sent this round, if one was needed. */
  txHash?: `0x${string}`;
  /** Identifies the Safe transaction; stable across polls while it is pending. */
  safeTxHash: string;
  approvals: number;
  threshold: number;
}

export interface SafeCall {
  to: `0x${string}`;
  value: bigint;
  data: `0x${string}`;
}

export async function connectSafe(params: {
  rpcUrl: string;
  signerPrivateKey: string;
  safeAddress: `0x${string}`;
}): Promise<Safe> {
  const safe = await Safe.init({
    provider: params.rpcUrl,
    signer: params.signerPrivateKey,
    safeAddress: params.safeAddress,
  });
  // Assigning through SafeClient here means a Protocol Kit upgrade that drifts
  // from the narrowed interface fails to compile at the source, not at a call
  // site. The full Safe is still returned, since preflight checks need more.
  const _: SafeClient = safe;
  return safe;
}

// protocol-kit types its own transactionResponse as `unknown`, so receipts are
// awaited through our viem client rather than cast out of the SDK's result.
async function awaitSuccess(
  publicClient: ReceiptWaiter,
  hash: string,
  label: string,
): Promise<`0x${string}`> {
  const txHash = hash as `0x${string}`;
  const receipt = await publicClient.waitForTransactionReceipt({ hash: txHash });
  if (receipt.status !== "success") {
    throw new Error(`Safe ${label} transaction reverted (tx: ${txHash})`);
  }
  return txHash;
}

/**
 * Put one call through a Safe.
 *
 * Executes when the connected owner alone satisfies the threshold — the common
 * 1-of-1 case, which costs a single transaction because `executeTransaction`
 * supplies a pre-validated signature for the connected owner. Otherwise records
 * an on-chain approval and reports the transaction as still pending, leaving
 * the caller to retry once the remaining owners have approved.
 */
export async function submitViaSafe(
  safe: SafeClient,
  publicClient: ReceiptWaiter,
  call: SafeCall,
  service?: SafeTxService,
): Promise<SafeSubmission> {
  const metaTransaction: MetaTransactionData = {
    to: call.to,
    value: call.value.toString(),
    data: call.data,
    operation: OperationType.Call,
  };

  const safeTransaction = await safe.createTransaction({
    transactions: [metaTransaction],
  });
  const safeTxHash = await safe.getTransactionHash(safeTransaction);

  const [threshold, approvers, signerAddress] = await Promise.all([
    safe.getThreshold(),
    safe.getOwnersWhoApprovedTx(safeTxHash),
    safe.getSafeProvider().getSignerAddress(),
  ]);

  if (!signerAddress) {
    throw new Error("Safe client has no signer configured");
  }

  const signer = signerAddress.toLowerCase();

  // Signatures already gathered: on-chain approvals, plus the Safe app's
  // off-chain confirmations when a Transaction Service is configured.
  const proposal = service ? await findProposal(service, safeTxHash) : undefined;
  const gathered = new Set([
    ...approvers.map((owner) => owner.toLowerCase()),
    ...(proposal?.confirmations ?? []).map((c) => c.owner.toLowerCase()),
  ]);
  // Our own pre-validated signature counts at execution time whether or not it
  // was recorded first, so include it without double-counting.
  const signatures = new Set(gathered).add(signer);

  if (signatures.size >= threshold) {
    // Off-chain confirmations exist only in the service's record, so execute
    // from that whenever there is one: protocol-kit imports its signatures and
    // still adds pre-validated ones for on-chain approvers and for us. Building
    // from the local transaction instead would silently drop every off-chain
    // signature and fail as "signatures missing".
    const executable = proposal ?? safeTransaction;
    const execution = await safe.executeTransaction(executable);
    return {
      executed: true,
      txHash: await awaitSuccess(publicClient, execution.hash, "execution"),
      safeTxHash,
      approvals: signatures.size,
      threshold,
    };
  }

  if (gathered.has(signer)) {
    // Already signed and waiting. Re-signing every poll would achieve nothing,
    // and on the on-chain path would burn gas each time.
    return { executed: false, safeTxHash, approvals: signatures.size, threshold };
  }

  if (service) {
    // Sign off-chain and publish, so the remaining owners can approve in the
    // Safe app for free rather than paying for an on-chain approval.
    const signature = await safe.signHash(safeTxHash);
    if (proposal) {
      await service.confirmTransaction(safeTxHash, signature.data);
    } else {
      await service.proposeTransaction({
        safeAddress: await safe.getAddress(),
        safeTransactionData: safeTransaction.data,
        safeTxHash,
        senderAddress: signerAddress,
        senderSignature: signature.data,
      });
    }
    return { executed: false, safeTxHash, approvals: signatures.size, threshold };
  }

  // No Transaction Service for this chain: fall back to an on-chain approval,
  // which co-signers must match by calling approveHash themselves.
  const txHash = await awaitSuccess(
    publicClient,
    (await safe.approveTransactionHash(safeTxHash)).hash,
    "approval",
  );

  return {
    executed: false,
    txHash,
    safeTxHash,
    approvals: signatures.size,
    threshold,
  };
}
