import { describe, expect, test } from "bun:test";
import type { BeaconValidatorState } from "@ssv-labs/ssv-sdk";
import { filterPendingOnly, processFetchedValidators } from "./storage";
import type { StoredState } from "./types";

function state(
  publicKey: string,
  rawStatus: BeaconValidatorState["rawStatus"],
  status: BeaconValidatorState["status"] = "pending",
): BeaconValidatorState {
  return {
    publicKey,
    validatorIndex: 1,
    status,
    rawStatus,
    balanceGwei: 32_000_000_000n,
    effectiveBalanceGwei: 32_000_000_000n,
    slashed: false,
    activationEligibilityEpoch: 10,
    activationEpoch: 20,
    exitEpoch: null,
    withdrawableEpoch: null,
  };
}

describe("processFetchedValidators", () => {
  // The SDK's `status` collapses the nine beacon statuses into five stages, so
  // reading it instead of `rawStatus` would store "active" and never match the
  // `active_ongoing` comparison that gates registration.
  test("records the raw beacon status, not the SDK's collapsed stage", () => {
    const result = processFetchedValidators(
      [state("0xaa", "active_ongoing", "active")],
      {},
    );
    expect(result).toEqual({ "0xaa": "active_ongoing" });
  });

  test("distinguishes the statuses that collapse to the same stage", () => {
    const result = processFetchedValidators(
      [
        state("0xaa", "active_ongoing", "active"),
        state("0xbb", "active_exiting", "active"),
        state("0xcc", "active_slashed", "active"),
      ],
      {},
    );
    expect(result).toEqual({
      "0xaa": "active_ongoing",
      "0xbb": "active_exiting",
      "0xcc": "active_slashed",
    });
  });

  // A validator whose deposit has not been picked up yet has no beacon record,
  // and the SDK reports that as null. Recording anything for it would be a
  // guess; leaving it out keeps it pending so the next poll asks again.
  test("skips validators the beacon node does not know yet", () => {
    const result = processFetchedValidators(
      [null, state("0xbb", "pending_queued")],
      {},
    );
    expect(result).toEqual({ "0xbb": "pending_queued" });
  });

  test("leaves an unknown validator's previous status untouched", () => {
    const previous: StoredState = { "0xaa": "pending_initialized" };
    expect(processFetchedValidators([null], previous)).toEqual({
      "0xaa": "pending_initialized",
    });
  });

  test("merges onto existing state rather than replacing it", () => {
    const previous: StoredState = { "0xaa": "pending_queued" };
    const result = processFetchedValidators(
      [state("0xbb", "active_ongoing", "active")],
      previous,
    );
    expect(result).toEqual({
      "0xaa": "pending_queued",
      "0xbb": "active_ongoing",
    });
  });

  test("advances a status that changed since the last poll", () => {
    const previous: StoredState = { "0xaa": "pending_queued" };
    const result = processFetchedValidators(
      [state("0xaa", "active_ongoing", "active")],
      previous,
    );
    expect(result).toEqual({ "0xaa": "active_ongoing" });
  });

  test("does not mutate the state it was given", () => {
    const previous: StoredState = { "0xaa": "pending_queued" };
    processFetchedValidators([state("0xaa", "active_ongoing", "active")], previous);
    expect(previous).toEqual({ "0xaa": "pending_queued" });
  });

  test("returns the previous state unchanged for an empty read", () => {
    const previous: StoredState = { "0xaa": "pending_queued" };
    expect(processFetchedValidators([], previous)).toEqual(previous);
  });
});

describe("filterPendingOnly", () => {
  // Anything not yet active_ongoing is still worth polling, including the
  // exited and slashed statuses — they simply never become active.
  test("returns every validator that is not active_ongoing", () => {
    const stored: StoredState = {
      "0xaa": "active_ongoing",
      "0xbb": "pending_queued",
      "0xcc": "pending_initialized",
    };
    expect(filterPendingOnly(stored).sort()).toEqual(["0xbb", "0xcc"]);
  });

  test("returns nothing once every validator is active", () => {
    expect(filterPendingOnly({ "0xaa": "active_ongoing" })).toEqual([]);
  });
});
