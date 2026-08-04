#!/usr/bin/env bun

import {
  loadValidatorStatuses,
  saveValidatorStatuses,
  processFetchedValidators,
  filterPendingOnly,
} from "./storage";
import {
  chunk,
  findEnvVariable,
  initializeSSV,
  resolveRegistrationBatchLimit,
  waitForRegistrationsIndexed,
} from "./utils";
import { fetchValidators } from "./beacon-client";
import { parseEther } from "viem";
import path from "path";
import { fileURLToPath } from "url";
import { KeyShareMapping, KeyShareObj } from "./types";

const __filename = fileURLToPath(import.meta.url);
export const __dirname = path.dirname(__filename);
const EPOCH_LENGHT_MILLISECONDS = 32 * 12 * 1000;
// The Graph's default page size, which the SDK's validator query relies on.
const SUBGRAPH_PAGE_SIZE = 100;


function nextEpochTime(): string {
  const now = new Date();
  const nextEpoch = new Date(now.getTime() + EPOCH_LENGHT_MILLISECONDS);
  return nextEpoch.toLocaleTimeString();
}

function normalizeKeyshare(share: any): KeyShareObj {
  // Standard SSV keyshares file entries wrap the payload as { data, payload }.
  const payload = share && "payload" in share ? share.payload : share;
  if (
    !payload ||
    typeof payload.sharesData !== "string" ||
    typeof payload.publicKey !== "string" ||
    !Array.isArray(payload.operatorIds)
  ) {
    throw new Error("Unrecognized keyshare entry shape in keyshares file");
  }
  return {
    sharesData: payload.sharesData,
    publicKey: payload.publicKey,
    operatorIds: payload.operatorIds,
  };
}

async function loadKeyshares(keysharesFile: string): Promise<KeyShareObj[]> {
  try {
    const fileExists = await Bun.file(keysharesFile).exists();
    if (!fileExists) {
      throw new Error("keyshares.json file not found");
    }

    const content = await Bun.file(keysharesFile).text();
    const data = JSON.parse(content);

    // Accept both a bare array (this repo's `generate` output) and the standard
    // SSV keyshares file object `{ version, createdAt, shares: [...] }`.
    const shares = Array.isArray(data) ? data : data?.shares;
    if (!Array.isArray(shares)) {
      throw new Error(
        "keyshares file must be an array or an object with a `shares` array",
      );
    }

    return shares.map(normalizeKeyshare);
  } catch (error) {
    console.error("Failed to read keyshares.json:", error);
    throw new Error(
      "Failed to load keyshares. Please check keyshares.json exists and is valid.",
    );
  }
}

export async function main(): Promise<void> {
  try {
    const beaconUrl = findEnvVariable(
      process.env.BEACON_NODE_URL,
      "BEACON_NODE_URL",
    );
    const sdk = await initializeSSV();
    const keysharesFile = findEnvVariable(
      process.env.KEYSHARES_FILE,
      "KEYSHARES_FILE",
    );
    // Optional ETH deposit sent with each bulkRegisterValidator call. Since the
    // SSV protocol switched to ETH-denominated cluster balances, this is the
    // msg.value (in wei) forwarded to the payable registration call.
    // Prefer pre-funding the cluster separately and leaving this unset — see README.
    const depositAmountEth = process.env.REGISTRATION_DEPOSIT_ETH?.trim();
    const depositAmount = depositAmountEth
      ? parseEther(depositAmountEth)
      : 0n;
    if (depositAmount === 0n) {
      console.warn(
        "⚠️  REGISTRATION_DEPOSIT_ETH is unset — registering validators with a 0 ETH deposit. " +
          "Ensure the cluster is pre-funded; registering validators against an underfunded " +
          "cluster can lead to liquidation.",
      );
    }

    const keyshares = await loadKeyshares(keysharesFile);
    const pubkeyToKeyshares = keyshares.reduce<KeyShareMapping>(
      (acc, keyshare) => {
        acc[keyshare.publicKey] = keyshare;
        return acc;
      },
      {},
    );
    // Every pubkey we hold a keyshare for, deduplicated. Stable for the whole
    // run, unlike the per-poll list of validators still waiting to activate.
    const trackedPubkeys = Object.keys(pubkeyToKeyshares) as `0x${string}`[];
    const registrationBatchLimit = resolveRegistrationBatchLimit(keyshares);

    console.log("📊 beacon-monitor starting...");
    console.log("🔗 Beacon node:", beaconUrl);

    let storedState = await loadValidatorStatuses();

    if (trackedPubkeys.length > 0) {
      console.log(`📋 Initial pubkeys: ${trackedPubkeys.length}`);
      console.log("🔍 Searching for last stored validators state");

      for (const pubkey of trackedPubkeys) {
        if (!storedState.hasOwnProperty(pubkey)) {
          console.log(`✨ Added new validator to monitoring: ${pubkey}`);
          storedState[pubkey] = "pending_queued";
        }
      }

      await saveValidatorStatuses(storedState);
    } else {
      console.log("🔍 No keyshares found in keyshares file");
    }

    // Pubkeys confirmed registered on SSV. Kept in memory only: it is re-derived
    // from chain on the next poll, so a restart costs one extra query and there
    // is no on-disk state to migrate.
    const registeredOnSsv = new Set<string>();
    const isRegistered = (pubkey: string) =>
      registeredOnSsv.has(pubkey.toLowerCase());

    while (true) {
      try {
        const pendingPubkeys = filterPendingOnly(storedState);
        console.log(
          `📈 Total pending validators to monitor: ${pendingPubkeys.length}`,
        );

        if (pendingPubkeys.length > 0) {
          console.log("⏱️  Polling for new validator activations...");
          const response = await fetchValidators(beaconUrl, pendingPubkeys);
          storedState = processFetchedValidators(response, storedState);
          await saveValidatorStatuses(storedState);
        }

        // Which validators still need registering is derived from on-chain state
        // rather than from a local status transition, so a registration that
        // failed is retried on the next poll instead of being dropped.
        const activated = trackedPubkeys.filter(
          (pubkey) =>
            storedState[pubkey] === "active_ongoing" && !isRegistered(pubkey),
        );

        const keysharesToRegister: KeyShareObj[] = [];
        if (activated.length > 0) {
          // The subgraph query takes no `first` argument, so it returns at most
          // one default-sized page. Paging keeps ids beyond that page from
          // looking unregistered and being submitted again.
          for (const ids of chunk(activated, SUBGRAPH_PAGE_SIZE)) {
            const { validators } = await sdk.api.getValidators({ ids });
            for (const validator of validators) {
              registeredOnSsv.add(validator.id.toLowerCase());
            }
          }

          for (const pubkey of activated) {
            if (isRegistered(pubkey)) continue;
            keysharesToRegister.push(pubkeyToKeyshares[pubkey]!);
          }
        }

        // if there's any validators that need to be registered
        if (keysharesToRegister.length > 0) {
          console.log(
            `✅ Found ${keysharesToRegister.length} activated validators to register`,
          );

          // Split into transaction-sized batches. Each batch sends its own
          // REGISTRATION_DEPOSIT_ETH, so the total deposited scales with the
          // number of batches.
          const batches = chunk(keysharesToRegister, registrationBatchLimit);
          if (batches.length > 1) {
            console.log(
              `📦 Splitting into ${batches.length} transactions (max ${registrationBatchLimit} validators each)`,
            );
          }

          for (const [batchIndex, batch] of batches.entries()) {
            try {
              console.log(
                `🔄 Registering ${batch.length} validators with SSV network...`,
              );

              const txnReceipt = await sdk.clusters
                .registerValidators({
                  args: {
                    keyshares: batch,
                    depositAmount,
                  },
                })
                .then((tx) => tx.wait());

              // A reverted transaction still resolves the receipt, so an
              // explicit status check is the only thing separating success
              // from failure.
              if (txnReceipt.status !== "success") {
                throw new Error(
                  `transaction reverted (tx: ${txnReceipt.transactionHash})`,
                );
              }

              for (const keyshare of batch) {
                registeredOnSsv.add(keyshare.publicKey.toLowerCase());
              }

              console.log(
                `✅ Successfully registered validators, tx hash: ${txnReceipt.transactionHash}`,
              );

              // The next batch reads the cluster snapshot from the subgraph, and
              // the contract rejects it once this batch has changed on-chain
              // state, so wait for indexing to catch up before continuing.
              if (batchIndex < batches.length - 1) {
                const indexed = await waitForRegistrationsIndexed(
                  sdk,
                  batch.map((keyshare) => keyshare.publicKey),
                );
                if (!indexed) {
                  console.warn(
                    "⚠️  Subgraph has not indexed the last registration yet — " +
                      "deferring the remaining batches to the next poll.",
                  );
                  break;
                }
              }
            } catch (regError) {
              // Abandon the remaining batches rather than pressing on. Keyshares
              // are bound to sequential owner nonces, so a later batch cannot
              // land until this one does, and registering it out of order would
              // succeed on-chain while producing shares the operators reject.
              console.error(
                `❌ Failed to register validators (will retry on next poll):`,
                regError instanceof Error ? regError.message : String(regError),
              );
              break;
            }
          }
        }

        // Exit only once every tracked validator is both activated and registered.
        // Exiting on activation alone would strand validators whose registration
        // failed, since clearing validators.json loses the record of them.
        const unregistered = trackedPubkeys.filter(
          (pubkey) => !isRegistered(pubkey),
        );
        if (filterPendingOnly(storedState).length === 0 && unregistered.length === 0) {
          console.log("✅ All tracked validators are activated and registered!");
          console.log("💾 Clearing validators.json");
          await saveValidatorStatuses({});
          process.exit(0);
        }

        console.log("⏱️  Next poll in 12 minutes: ", nextEpochTime());
        await new Promise((resolve) =>
          setTimeout(resolve, EPOCH_LENGHT_MILLISECONDS),
        );
      } catch (error) {
        console.error(
          `❌ Error during polling: ${error instanceof Error ? error.message : String(error)}`,
        );
        console.log("⏱️  Waiting for next interval...");
        await new Promise((resolve) =>
          setTimeout(resolve, EPOCH_LENGHT_MILLISECONDS),
        );
      }
    }
  } catch (error) {
    console.error(
      `Fatal error: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  }
}

await main();
