import {
  SSVSDK,
  chains,
  registerValidatorsByClusterSizeLimits,
} from "@ssv-labs/ssv-sdk";
import {
  http,
  createPublicClient,
  createWalletClient,
  getAddress,
  isAddress,
  type PublicClient,
  type WalletClient,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { KeyShareObj } from "./types";


export function findEnvVariable(variable: string | undefined, varName: string): string {
  const envVarValue = variable;
  if (envVarValue) {
    return envVarValue;
  }

  throw new Error(
    `Error: ${varName} environment variable is required. Please set it and try again.`
  );
}

export function chunk<T>(items: T[], size: number): T[][] {
  if (!Number.isInteger(size) || size < 1) {
    throw new Error(`chunk size must be a positive integer, got ${size}`);
  }
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

type ClusterSize = keyof typeof registerValidatorsByClusterSizeLimits;

/**
 * How many validators may be registered in one transaction, for the cluster the
 * keyshares belong to. Returns 0 for an empty list, since there is nothing to
 * register. Throws if the keyshares do not all share one supported cluster.
 */
export function resolveRegistrationBatchLimit(
  keyshares: KeyShareObj[],
): number {
  const first = keyshares[0];
  if (!first) {
    return 0;
  }

  // The SDK reads the operator set off the first keyshare and applies it to the
  // whole batch, so a file mixing cluster sizes would register some validators
  // against the wrong operators.
  const operatorIds = first.operatorIds.join(",");
  const mismatched = keyshares.find(
    (keyshare) => keyshare.operatorIds.join(",") !== operatorIds,
  );
  if (mismatched) {
    throw new Error(
      `All keyshares must share one operator set, but ${mismatched.publicKey} ` +
        `has [${mismatched.operatorIds.join(", ")}] instead of [${operatorIds}].`,
    );
  }

  const limit =
    registerValidatorsByClusterSizeLimits[
      first.operatorIds.length as ClusterSize
    ];
  if (!limit) {
    throw new Error(
      `Unsupported cluster size ${first.operatorIds.length}. Supported sizes: ` +
        `${Object.keys(registerValidatorsByClusterSizeLimits).join(", ")}.`,
    );
  }
  return limit;
}

interface ValidatorIndexReader {
  api: {
    getValidators: (args: {
      ids: `0x${string}`[];
    }) => Promise<{ validators: { id: string }[] }>;
  };
}

/**
 * Record which tracked validators the subgraph already knows are registered.
 *
 * Deliberately covers every tracked validator, not just the activated ones: SSV
 * registration does not require beacon-chain activation, so an entry can be
 * registered while still pending. Mistaking that for an unregistered gap would
 * stall nonce ordering and hold back every validator behind it.
 */
export async function refreshRegistrations(
  sdk: ValidatorIndexReader,
  tracked: `0x${string}`[],
  registered: Set<string>,
  pageSize = 100,
): Promise<void> {
  const unknown = tracked.filter(
    (pubkey) => !registered.has(pubkey.toLowerCase()),
  );
  for (const ids of chunk(unknown, pageSize)) {
    const { validators } = await sdk.api.getValidators({ ids });
    for (const validator of validators) {
      registered.add(validator.id.toLowerCase());
    }
  }
}

/**
 * Wait until the subgraph reports the given validators as registered.
 *
 * `registerValidators` re-reads the cluster snapshot from the subgraph on every
 * call, and the contract rejects a snapshot that no longer matches on-chain
 * state. Consecutive registration transactions therefore must not outrun
 * indexing. Returns false if the deadline passes, leaving the caller to retry.
 */
export async function waitForRegistrationsIndexed(
  sdk: ValidatorIndexReader,
  pubkeys: `0x${string}`[],
  { timeoutMs = 60_000, pollMs = 3_000 } = {},
): Promise<boolean> {
  // Keyed by lowercased pubkey so subgraph casing cannot cause a false miss,
  // while the values stay in the form the query expects. Callers pass one
  // transaction's worth of validators, and every per-cluster limit is below the
  // subgraph's page size, so this needs no paging.
  const pending = new Map(
    pubkeys.map((pubkey) => [pubkey.toLowerCase(), pubkey] as const),
  );
  const deadline = Date.now() + timeoutMs;

  while (pending.size > 0) {
    const { validators } = await sdk.api.getValidators({
      ids: [...pending.values()],
    });
    for (const validator of validators) {
      pending.delete(validator.id.toLowerCase());
    }
    if (pending.size === 0) {
      break;
    }
    if (Date.now() >= deadline) {
      return false;
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }

  return true;
}

type SupportedChainName = keyof typeof chains;

function isSupportedChainName(name: string): name is SupportedChainName {
  // Own keys only: `in` would also match inherited names like `constructor`.
  return Object.hasOwn(chains, name);
}

// The SDK's Hoodi definition carries no block explorer, so fill that gap while
// deferring to viem's own metadata wherever it exists.
const EXPLORERS: Record<number, string> = {
  560048: "https://hoodi.etherscan.io",
};

export function explorerTxUrl(
  chain: { id: number; blockExplorers?: { default: { url: string } } },
  txHash: string,
): string | undefined {
  const base = chain.blockExplorers?.default.url ?? EXPLORERS[chain.id];
  return base ? `${base}/tx/${txHash}` : undefined;
}

export function resolveChain() {
  const name = findEnvVariable(process.env.CHAIN, "CHAIN").trim();
  if (!isSupportedChainName(name)) {
    throw new Error(
      `Unsupported CHAIN "${name}". Supported values: ${Object.keys(chains).join(", ")}.`,
    );
  }
  return chains[name];
}

export function getViemClients() {
    const privateKey = findEnvVariable(process.env.PRIVATE_KEY, "PRIVATE_KEY");
    const formattedPrivateKey = privateKey.startsWith('0x') ? privateKey : `0x${privateKey}`;
    const chain = resolveChain();

    // When RPC_URL is unset viem falls back to the chain's default public
    // endpoint, which is rate-limited and unsuitable for sustained polling.
    // Normalised to undefined so that a blank value — the shipped
    // .env.example default — reads as unset for `??` callers too.
    const rpcUrl = process.env.RPC_URL?.trim() || undefined;
    const transport = rpcUrl ? http(rpcUrl) : http();

    const publicClient = createPublicClient({
      chain,
      transport,
    });

    const account = privateKeyToAccount(formattedPrivateKey as `0x${string}`);
    const walletClient = createWalletClient({
      account,
      chain,
      transport,
    });

    return {publicClient, walletClient, chain, rpcUrl}
}


/**
 * The Safe that owns the cluster, or undefined when registering from the EOA.
 */
export function resolveSafeAddress(): `0x${string}` | undefined {
  const raw = process.env.SAFE_ADDRESS?.trim();
  if (!raw) {
    return undefined;
  }
  if (!isAddress(raw)) {
    throw new Error(`SAFE_ADDRESS is not a valid address: ${raw}`);
  }
  return getAddress(raw);
}

/**
 * Safe Transaction Service URL for this chain, or undefined when there is none.
 *
 * Safe's own service covers mainnet but not Hoodi, so testnet deployments point
 * at a community-run one. With no service, co-signers can only approve
 * on-chain, which costs gas and never appears in the Safe app.
 */
export function resolveSafeTxServiceUrl(chainId: number): string | undefined {
  const configured = process.env.SAFE_TX_SERVICE_URL?.trim();
  if (configured) {
    return configured;
  }
  return chainId === 1 ? "https://api.safe.global/tx-service/eth/api" : undefined;
}

export async function initializeSSV(clients: {
  publicClient: PublicClient;
  walletClient?: WalletClient;
}): Promise<SSVSDK> {
  try {
    const subgraphEndpoint = findEnvVariable(process.env.SUBGRAPH_ENDPOINT, "SUBGRAPH_ENDPOINT");
    const subgraphApiKey = findEnvVariable(process.env.SUBGRAPH_API_KEY, "SUBGRAPH_API_KEY");

    const sdk = new SSVSDK({
      publicClient: clients.publicClient,
      walletClient: clients.walletClient,
      extendedConfig: {
        subgraph: {
          apiKey: subgraphApiKey,
          endpoint: subgraphEndpoint,
        }
      }
    });

    console.log("✅ SSV SDK initialized successfully");
    return sdk;
  } catch (error) {
    throw new Error(`Failed to initialize SSV SDK: ${error instanceof Error ? error.message : String(error)}`);
  }
}
