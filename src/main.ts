#!/usr/bin/env bun

import {
  loadValidatorStatuses,
  saveValidatorStatuses,
  processFetchedValidators,
  filterPendingOnly,
} from "./storage";
import {
  chunk,
  explorerTxUrl,
  findEnvVariable,
  getViemClients,
  initializeSSV,
  resolveRegistrationBatchLimit,
  resolveSafeAddress,
  refreshRegistrations,
  resolveSafeTxServiceUrl,
  waitForRegistrationsIndexed,
} from "./utils";
import { eoaRegistrar, safeRegistrar, type Registrar } from "./submitter";
import { assertSafeUsable, connectSafe, type SafeTxService } from "./safe";
import SafeApiKit from "@safe-global/api-kit";
import { getBeaconValidatorStates } from "@ssv-labs/ssv-sdk";
import {
  loadKeyshares,
  readKeysharesOwner,
  selectRegistrationPrefix,
} from "./keyshares";
import { formatEther, parseEther } from "viem";
import path from "path";
import { fileURLToPath, pathToFileURL } from "url";
import { KeyShareMapping, KeyShareObj } from "./types";

const __filename = fileURLToPath(import.meta.url);
export const __dirname = path.dirname(__filename);
const EPOCH_LENGTH_MILLISECONDS = 32 * 12 * 1000;
// The Graph's default page size, which the SDK's validator query relies on.
const SUBGRAPH_PAGE_SIZE = 100;


function nextEpochTime(): string {
  const now = new Date();
  const nextEpoch = new Date(now.getTime() + EPOCH_LENGTH_MILLISECONDS);
  return nextEpoch.toLocaleTimeString();
}

export async function main(): Promise<void> {
  try {
    const beaconUrl = findEnvVariable(
      process.env.BEACON_NODE_URL,
      "BEACON_NODE_URL",
    );
    const { publicClient, walletClient, chain, rpcUrl } = getViemClients();
    const safeAddress = resolveSafeAddress();

    // In Safe mode the SDK is given no wallet, so it cannot sign or send an
    // EOA transaction even if a future change reaches for a signing method.
    const sdk = await initializeSSV({
      publicClient,
      walletClient: safeAddress ? undefined : walletClient,
    });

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

    let registrar: Registrar;
    let coSignInSafeApp = false;
    if (safeAddress) {
      const safe = await connectSafe({
        rpcUrl: rpcUrl ?? chain.rpcUrls.default.http[0]!,
        signerPrivateKey: findEnvVariable(
          process.env.PRIVATE_KEY,
          "PRIVATE_KEY",
        ),
        safeAddress,
      });
      const readiness = await assertSafeUsable(safe, safeAddress);

      // A Transaction Service exists only to gather other owners' signatures,
      // so a Safe this signer satisfies alone never needs one. Building it
      // unconditionally would also break mainnet, where Safe's own service
      // refuses to construct without an API key.
      let service: SafeTxService | undefined;
      let txServiceUrl: string | undefined;
      if (readiness.threshold > 1) {
        txServiceUrl = resolveSafeTxServiceUrl(chain.id);
        if (txServiceUrl) {
          try {
            service = new SafeApiKit({
              chainId: BigInt(chain.id),
              txServiceUrl,
              apiKey: process.env.SAFE_API_KEY?.trim(),
            });
          } catch (error) {
            // Degrade to on-chain approvals rather than refusing to start.
            console.warn(
              `⚠️  Cannot use the Safe Transaction Service at ${txServiceUrl}: ` +
                `${error instanceof Error ? error.message : String(error)}`,
            );
            txServiceUrl = undefined;
          }
        }
      }

      coSignInSafeApp = Boolean(service);
      registrar = safeRegistrar({
        sdk,
        safe,
        publicClient,
        chainId: chain.id,
        safeAddress,
        service,
      });

      console.log(`🔐 Safe mode: registering as ${safeAddress}`);
      console.log(
        `   signer ${readiness.signer} · threshold ${readiness.threshold}/` +
          `${readiness.owners.length} · balance ${formatEther(readiness.balance)} ETH`,
      );
      if (readiness.threshold > 1) {
        console.log(
          `   Registrations need ${readiness.threshold} approvals, so each one ` +
            `waits for co-signers before it executes.`,
        );
        console.log(
          service
            ? `   Co-signers approve in the Safe app (${txServiceUrl})`
            : "   No Safe Transaction Service for this chain: approvals are " +
                "recorded on-chain and will not appear in the Safe app. Set " +
                "SAFE_TX_SERVICE_URL to enable app-based co-signing.",
        );
      }
      if (depositAmount > 0n && readiness.balance < depositAmount) {
        console.warn(
          `⚠️  The registration deposit is paid from the Safe, which holds ` +
            `${formatEther(readiness.balance)} ETH — less than the ` +
            `${formatEther(depositAmount)} ETH each registration sends.`,
        );
      }
    } else {
      registrar = eoaRegistrar(sdk, walletClient.account.address);
      console.log(`🔑 EOA mode: registering as ${registrar.ownerAddress}`);
    }

    // Keyshares are bound to an owner address; registering them from a
    // different owner succeeds on-chain but leaves shares the operators reject.
    const keysharesOwner = await readKeysharesOwner(keysharesFile);
    if (
      keysharesOwner &&
      keysharesOwner !== registrar.ownerAddress.toLowerCase()
    ) {
      throw new Error(
        `Keyshares in ${keysharesFile} are bound to owner ${keysharesOwner}, but ` +
          `registrations are sent as ${registrar.ownerAddress}. Regenerate the ` +
          `keyshares with OWNER_ADDRESS=${registrar.ownerAddress}.`,
      );
    }
    if (!keysharesOwner) {
      console.log(
        "ℹ️  Keyshares file records no owner address, so the owner binding " +
          "cannot be verified. Ensure it was generated for " +
          `${registrar.ownerAddress}.`,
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

    // Set while a Safe transaction is collecting approvals. In memory only, so
    // restarting the monitor mid-approval abandons that Safe transaction and
    // starts a new one; the operator can still execute the old one by hand.
    let pendingSafeBatch: KeyShareObj[] | undefined;
    let warnedOutOfOrder = false;

    while (true) {
      try {
        const pendingPubkeys = filterPendingOnly(storedState);
        console.log(
          `📈 Total pending validators to monitor: ${pendingPubkeys.length}`,
        );

        if (pendingPubkeys.length > 0) {
          console.log("⏱️  Polling for new validator activations...");
          // The SDK batches this for us: above 64 ids (the beacon spec's cap on
          // the GET id query) or a long URL it switches to the POST form, so a
          // large pending set no longer risks a 414.
          const states = await getBeaconValidatorStates(beaconUrl, {
            validatorIds: pendingPubkeys,
          });
          storedState = processFetchedValidators(states, storedState);
          await saveValidatorStatuses(storedState);
        }

        // Registration state comes from chain rather than a local status
        // transition, so a registration that failed is retried on the next poll
        // instead of being dropped.
        await refreshRegistrations(sdk, trackedPubkeys, registeredOnSsv, SUBGRAPH_PAGE_SIZE);

        // Nonce order, not activation order, decides what may be sent: see
        // selectRegistrationPrefix.
        const prefix = selectRegistrationPrefix(
          keyshares,
          isRegistered,
          (pubkey) => storedState[pubkey as `0x${string}`] === "active_ongoing",
        );
        if (prefix.outOfOrder && !warnedOutOfOrder) {
          warnedOutOfOrder = true;
          console.error(
            `❌ ${prefix.outOfOrder} is registered while an earlier keyshare is ` +
              `not. Each registration consumes the owner's next nonce, so the ` +
              `remaining shares in ${keysharesFile} no longer match the nonces ` +
              `they were signed for. Regenerate the keyshares for the ` +
              `unregistered validators against the owner's current nonce; ` +
              `nothing further will be registered from this file.`,
          );
        }
        const keysharesToRegister = prefix.toRegister;
        if (prefix.deferred > 0) {
          console.log(
            `⏳ Holding back ${prefix.deferred} activated validator(s): keyshares ` +
              `carry sequential owner nonces, so ${prefix.blockedBy} has to be ` +
              `registered first.`,
          );
        }

        // A co-signer can execute a pending Safe transaction elsewhere. Once any
        // of its validators is registered, resending it would only revert, so
        // release the batch and let this poll rebuild one from what is left.
        if (pendingSafeBatch?.some((keyshare) => isRegistered(keyshare.publicKey))) {
          console.log(
            "🔓 Pending Safe batch already registered on-chain — releasing it.",
          );
          pendingSafeBatch = undefined;
        }

        // if there's any validators that need to be registered
        if (keysharesToRegister.length > 0) {
          console.log(
            `✅ Found ${keysharesToRegister.length} activated validators to register`,
          );

          // A Safe transaction below its threshold must be re-submitted
          // unchanged: the batch is part of the Safe transaction hash, so
          // folding in newly activated validators would produce a different
          // hash and orphan the approvals already collected.
          //
          // Otherwise split into transaction-sized batches. Each batch sends its
          // own REGISTRATION_DEPOSIT_ETH, so the total deposited scales with the
          // number of batches.
          const batches = pendingSafeBatch
            ? [pendingSafeBatch]
            : chunk(keysharesToRegister, registrationBatchLimit);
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

              const result = await registrar.register(batch, depositAmount);

              if (!result.executed) {
                const { safeTxHash, approvals, threshold } = result.pending!;
                pendingSafeBatch = batch;
                const approvalLink = result.txHash
                  ? explorerTxUrl(chain, result.txHash)
                  : undefined;
                console.log(
                  `⏸️  Awaiting Safe co-signers: ${approvals}/${threshold} approvals.`,
                );
                console.log(`   Safe tx hash: ${safeTxHash}`);
                if (approvalLink) console.log(`   our approval: ${approvalLink}`);
                console.log(
                  coSignInSafeApp
                    ? "   Remaining owners can approve it in the Safe app; " +
                        "holding the batch unchanged until it executes."
                    : "   Remaining owners must approve this Safe tx hash " +
                        "on-chain; holding the batch unchanged until it executes.",
                );
                break;
              }

              pendingSafeBatch = undefined;
              for (const keyshare of batch) {
                registeredOnSsv.add(keyshare.publicKey.toLowerCase());
              }

              const link = explorerTxUrl(chain, result.txHash!);
              console.log(
                `✅ Successfully registered validators, tx: ${link ?? result.txHash}`,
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

        console.log("⏱️  Next poll at:", nextEpochTime());
        await new Promise((resolve) =>
          setTimeout(resolve, EPOCH_LENGTH_MILLISECONDS),
        );
      } catch (error) {
        console.error(
          `❌ Error during polling: ${error instanceof Error ? error.message : String(error)}`,
        );
        console.log("⏱️  Waiting for next interval...");
        await new Promise((resolve) =>
          setTimeout(resolve, EPOCH_LENGTH_MILLISECONDS),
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

// Only run when executed directly, so the module can be imported under test.
// Compares URLs rather than using import.meta.main, which Node 20 lacks.
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  await main();
}
