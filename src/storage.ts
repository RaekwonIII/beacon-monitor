import type { BeaconValidatorState } from "@ssv-labs/ssv-sdk";
import { StoredState } from "./types";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const STORAGE_FILE = path.join(__dirname, "..", "validators.json");

export async function loadValidatorStatuses(): Promise<StoredState> {
  try {
    const fileExists = await Bun.file(STORAGE_FILE).exists();
    if (!fileExists) {
      return {};
    }

    const content = await Bun.file(STORAGE_FILE).text();
    const data = JSON.parse(content) as StoredState;

    return data || {};
  } catch (error) {
    console.error("Failed to read validators.json:", error);
    return {};
  }
}

export async function saveValidatorStatuses(statuses: StoredState): Promise<void> {
  try {
    const jsonString = JSON.stringify(statuses, null, 2);
    await Bun.write(STORAGE_FILE, jsonString);
    console.log("💾 Saved validator statuses to validators.json");
  } catch (error) {
    throw new Error(`Failed to write validators.json: ${error}`);
  }
}

/**
 * Fold a beacon read into the stored state.
 *
 * Entries are `null` for validators the beacon node does not know yet — a
 * deposit that has not been picked up still has no beacon record. Those are
 * left untouched rather than recorded, so they stay pending and are asked about
 * again on the next poll.
 */
export function processFetchedValidators(
  states: Array<BeaconValidatorState | null>,
  storedState: StoredState
): StoredState {
  if (!Array.isArray(states)) {
    console.warn("⚠️  No valid validator data in response");
    return storedState;
  }

  const newFetchedState: StoredState = { ...storedState };

  for (const state of states) {
    if (!state?.publicKey) {
      continue;
    }

    // rawStatus, not status: the SDK's `status` collapses the nine beacon
    // statuses into five stages, and registration ordering turns on
    // `active_ongoing` specifically.
    newFetchedState[state.publicKey] = state.rawStatus;

    if (state.rawStatus === "active_ongoing") {
      console.log(
        `✅ Activated: pubkey: ${state.publicKey}, activation_epoch: ${state.activationEpoch ?? 0}`,
      );
    }
  }

  return newFetchedState;
}

export function filterPendingOnly(storedState: StoredState): `0x${string}`[] {
  return Object.entries(storedState).filter(([_, status]) => status !== "active_ongoing").map(([pubkey, status]) => pubkey as `0x${string}`)
}
