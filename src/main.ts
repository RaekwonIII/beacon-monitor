#!/usr/bin/env bun

import {
  loadValidatorStatuses,
  saveValidatorStatuses,
  processFetchedValidators,
  filterPendingOnly,
} from "./storage";
import { findEnvVariable, initializeSSV } from "./utils";
import { fetchValidators } from "./beacon-client";
import { parseEther } from "viem";
import path from "path";
import { fileURLToPath } from "url";
import { KeyShareMapping, KeyShareObj } from "./types";
import { KeySharesPayload } from "@ssv-labs/ssv-sdk/dist/libs/ssv-keys/KeyShares/KeySharesData/KeySharesPayload";

const __filename = fileURLToPath(import.meta.url);
export const __dirname = path.dirname(__filename);
const EPOCH_LENGHT_MILLISECONDS = 32 * 12 * 1000;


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
    let pubkeys = keyshares.map((k) => k.publicKey);

    console.log("📊 beacon-monitor starting...");
    console.log("🔗 Beacon node:", beaconUrl);

    let storedState = await loadValidatorStatuses();

    if (pubkeys.length > 0) {
      console.log(`📋 Initial pubkeys: ${pubkeys.length}`);
      console.log("🔍 Searching for last stored validators state");

      for (const pubkey of pubkeys) {
        if (!storedState.hasOwnProperty(pubkey)) {
          console.log(`✨ Added new validator to monitoring: ${pubkey}`);
          storedState[pubkey] = "pending_queued";
        }
      }

      await saveValidatorStatuses(storedState);
    } else {
      console.log("🔍 No pubkeys provided via CLI");
    }

    while (true) {
      try {
        pubkeys = filterPendingOnly(storedState);
        console.log(
          `📈 Total pending validators to monitor: ${pubkeys.length}`,
        );
        console.log("⏱️  Polling for new validator activations...");
        // Snapshot the state before this poll so we can detect transitions
        const previousState = { ...storedState };
        const response = await fetchValidators(beaconUrl, pubkeys);
        storedState = processFetchedValidators(response, storedState);
        await saveValidatorStatuses(storedState);

        // Check for newly activated validators and register them
        let keysharesToRegister: KeySharesPayload[] = [];
        for (const [pubkey, status] of Object.entries(storedState)) {
          // verify if any previously pending key has now become active
          if (
            status === "active_ongoing" &&
            previousState[pubkey] !== "active_ongoing"
          ) {
            // add these to the set of validators that need to be registered
            const keysharesPayload = pubkeyToKeyshares[pubkey];
            if (!keysharesPayload) {
              console.log(`⚠️  No keyshares found for pubkey: ${pubkey}`);
              continue;
            }
            keysharesToRegister.push(keysharesPayload as unknown as KeySharesPayload);
          }
        }

        // if there's any validators that need to be registered
        if (keysharesToRegister.length > 0) {
          console.log(
            `✅ Found ${keysharesToRegister.length} activated validators to register`,
          );

          try {
            console.log(
              `🔄 Registering ${keysharesToRegister.length} validators with SSV network...`,
            );

            // Register the validators in bulk
            const txnReceipt = await sdk.clusters
              .registerValidators({
                args: {
                  keyshares: keysharesToRegister,
                  depositAmount,
                },
              })
              .then((tx) => tx.wait());

            console.log(
              `✅ Successfully registered validators, tx hash: ${txnReceipt.transactionHash}`,
            );
          } catch (regError) {
            console.error(
              `❌ Failed to register validators:`,
              regError instanceof Error ? regError.message : String(regError),
            );
          }
        }

        // if after this last polling there are no remaining non-activated validators, exit
        if (filterPendingOnly(storedState).length === 0) {
          console.log("✅ All pending validators have been activated!");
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
