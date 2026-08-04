import {
  SSVSDK,
  chains,
  registerValidatorsByClusterSizeLimits,
} from "@ssv-labs/ssv-sdk";
import { http, createPublicClient, createWalletClient } from "viem";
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
    const rpcUrl = process.env.RPC_URL?.trim();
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


export async function initializeSSV(): Promise<SSVSDK> {
  try {
    const subgraphEndpoint = findEnvVariable(process.env.SUBGRAPH_ENDPOINT, "SUBGRAPH_ENDPOINT");
    const subgraphApiKey = findEnvVariable(process.env.SUBGRAPH_API_KEY, "SUBGRAPH_API_KEY");

    const {publicClient, walletClient} = getViemClients()

    // Initialize SDK with viem clients
    const sdk = new SSVSDK({
      publicClient,
      walletClient,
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
