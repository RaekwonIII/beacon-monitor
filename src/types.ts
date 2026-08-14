import type { RawBeaconValidatorStatus } from "@ssv-labs/ssv-sdk";

/**
 * The beacon chain's own validator status strings.
 *
 * Aliased to the SDK's type rather than restated, so the two cannot drift: the
 * stored state is compared against these values (`active_ongoing` in
 * particular) to decide what is safe to register.
 */
export type Status = RawBeaconValidatorStatus;

export interface StoredState {
  [pubkey: string]: Status;
}

export interface KeyShareObj {
  sharesData: `0x${string}`
  publicKey: `0x${string}`
  operatorIds: number[]
}

export interface KeyShareMapping {
  [key: string]: KeyShareObj;
}

export interface DepositFileItem {
        pubkey: string;
        withdrawal_credentials: string;
        amount: number
        signature: string;
        deposit_message_root: string;
        deposit_data_root: string;
        fork_version: string;
        network_name: "hoodi" | "mainnet" | "sepolia";
        deposit_cli_version: string;
}