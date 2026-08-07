import { KeyShareObj } from "./types";

interface KeysharePayload {
  sharesData: string;
  publicKey: string;
  operatorIds: number[];
}

function isKeysharePayload(value: unknown): value is KeysharePayload {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.sharesData === "string" &&
    typeof candidate.publicKey === "string" &&
    Array.isArray(candidate.operatorIds)
  );
}

interface LoadedEntry {
  keyshare: KeyShareObj;
  /** Present only in the standard format, which records it under `data`. */
  ownerNonce?: number;
}

/**
 * Standard SSV keyshares files wrap each entry as `{ data, payload }`, while
 * this repo's `generate` output is the bare payload.
 */
function normalizeKeyshare(share: unknown, index: number): LoadedEntry {
  const wrapped =
    typeof share === "object" && share !== null && "payload" in share;
  const payload = wrapped ? (share as { payload: unknown }).payload : share;

  if (!isKeysharePayload(payload)) {
    throw new Error(
      `Keyshare at index ${index} is missing sharesData, publicKey or operatorIds`,
    );
  }

  const ownerNonce = wrapped
    ? (share as { data?: { ownerNonce?: unknown } }).data?.ownerNonce
    : undefined;

  return {
    keyshare: {
      sharesData: payload.sharesData as `0x${string}`,
      publicKey: payload.publicKey as `0x${string}`,
      operatorIds: payload.operatorIds,
    },
    ownerNonce: typeof ownerNonce === "number" ? ownerNonce : undefined,
  };
}

/**
 * Put the entries in owner-nonce order.
 *
 * Everything downstream treats position as nonce order, which holds by
 * construction for `generate` output but not for a hand-assembled standard
 * file. When the file records nonces they are the ground truth, so order by
 * them — and refuse a set with gaps, since the missing nonce can never be
 * filled and every later share would land at the wrong position.
 */
function orderByOwnerNonce(entries: LoadedEntry[]): LoadedEntry[] {
  if (entries.length === 0 || entries.some((e) => e.ownerNonce === undefined)) {
    return entries;
  }

  const ordered = [...entries].sort((a, b) => a.ownerNonce! - b.ownerNonce!);
  for (let i = 1; i < ordered.length; i += 1) {
    const previous = ordered[i - 1]!.ownerNonce!;
    const current = ordered[i]!.ownerNonce!;
    if (current !== previous + 1) {
      throw new Error(
        `Keyshares file has a gap in owner nonces: ${previous} is followed by ` +
          `${current}. Registrations consume nonces consecutively, so this file ` +
          `cannot be registered as-is. Regenerate the keyshares for these ` +
          `validators against the owner's current nonce. (A gap can be ` +
          `legitimate if the missing nonce was consumed by a registration made ` +
          `elsewhere; the monitor errs on the side of refusing rather than ` +
          `risking shares the operators would reject.)`,
      );
    }
  }
  return ordered;
}

/**
 * The owner the keyshares were generated for, when the file records it.
 *
 * Standard SSV files carry it under each entry's `data`; the bare array this
 * repo's `generate` writes does not, so this returns undefined for those and
 * the binding cannot be checked.
 */
export async function readKeysharesOwner(
  keysharesFile: string,
): Promise<string | undefined> {
  const data: unknown = JSON.parse(await Bun.file(keysharesFile).text());
  const shares = Array.isArray(data)
    ? data
    : (data as { shares?: unknown } | null)?.shares;
  if (!Array.isArray(shares)) {
    return undefined;
  }

  const recorded = shares.map((share) =>
    typeof share === "object" && share !== null && "data" in share
      ? (share as { data?: { ownerAddress?: unknown } }).data?.ownerAddress
      : undefined,
  );

  // All or nothing: reporting the one owner a partially annotated file happens
  // to record would vouch for the bare entries too, and those may well have
  // been generated for somebody else.
  if (recorded.some((owner) => typeof owner !== "string")) {
    return undefined;
  }

  const owners = new Set(
    (recorded as string[]).map((owner) => owner.toLowerCase()),
  );
  if (owners.size > 1) {
    throw new Error(
      `Keyshares file mixes owner addresses: ${[...owners].join(", ")}`,
    );
  }
  return owners.values().next().value;
}

export interface RegistrationPrefix {
  /** Keyshares that may be registered now, in file order. */
  toRegister: KeyShareObj[];
  /** The validator that is not ready yet and therefore blocks the ones after it. */
  blockedBy?: string;
  /** How many activated validators are being held back by that gap. */
  deferred: number;
  /**
   * Set when registrations already happened out of order, consuming nonces the
   * remaining keyshares were signed for. Nothing more can be registered from
   * this file; it has to be regenerated against the owner's current nonce.
   */
  outOfOrder?: string;
}

/**
 * Choose which keyshares may be registered, preserving nonce order.
 *
 * `generateKeyShares` stamps each entry with `ownerNonce + i`, so a keyshares
 * file is an ordered sequence, and SSV validates each registration against the
 * owner's nonce at that position. Registering entry 1 before entry 0 therefore
 * lands shares the operators reject — the transaction succeeds, but the
 * validator never attests. Only an unbroken prefix is safe to submit: stop at
 * the first entry that is neither already registered nor activated.
 */
export function selectRegistrationPrefix(
  keyshares: KeyShareObj[],
  isRegistered: (pubkey: string) => boolean,
  isActivated: (pubkey: string) => boolean,
): RegistrationPrefix {
  // Skipping registered entries is only sound while they form the leading run.
  // Each registration consumes the owner's next nonce, so one sitting after an
  // unregistered entry means the on-chain sequence has already diverged from
  // what the remaining shares were signed for — registering more would just
  // mint further validators the operators reject.
  //
  // A later entry can occasionally still be valid, if a registration made
  // outside this file consumed the missing nonce. Establishing that needs the
  // owner's live nonce compared against each recorded one; the monitor instead
  // stops and asks for regeneration, which is cheap and always correct.
  let start = 0;
  while (start < keyshares.length && isRegistered(keyshares[start]!.publicKey)) {
    start += 1;
  }
  const stray = keyshares
    .slice(start)
    .find((keyshare) => isRegistered(keyshare.publicKey));
  if (stray) {
    return { toRegister: [], deferred: 0, outOfOrder: stray.publicKey };
  }

  const toRegister: KeyShareObj[] = [];
  let blockedAt = -1;
  for (let index = start; index < keyshares.length; index += 1) {
    const keyshare = keyshares[index]!;
    if (!isActivated(keyshare.publicKey)) {
      blockedAt = index;
      break;
    }
    toRegister.push(keyshare);
  }

  if (blockedAt === -1) {
    return { toRegister, deferred: 0 };
  }
  // Nothing past `start` is registered, so activation alone decides deferral.
  const deferred = keyshares
    .slice(blockedAt + 1)
    .filter((keyshare) => isActivated(keyshare.publicKey)).length;

  return { toRegister, blockedBy: keyshares[blockedAt]!.publicKey, deferred };
}

export async function loadKeyshares(
  keysharesFile: string,
): Promise<KeyShareObj[]> {
  const file = Bun.file(keysharesFile);
  if (!(await file.exists())) {
    throw new Error(`Keyshares file not found: ${keysharesFile}`);
  }

  let data: unknown;
  try {
    data = JSON.parse(await file.text());
  } catch (error) {
    throw new Error(
      `Keyshares file is not valid JSON (${keysharesFile}): ` +
        `${error instanceof Error ? error.message : String(error)}`,
    );
  }

  // Accept both a bare array (this repo's `generate` output) and the standard
  // SSV keyshares file object `{ version, createdAt, shares: [...] }`.
  const shares = Array.isArray(data)
    ? data
    : (data as { shares?: unknown } | null)?.shares;

  if (!Array.isArray(shares)) {
    throw new Error(
      `Keyshares file must be an array, or an object with a "shares" array ` +
        `(${keysharesFile})`,
    );
  }

  const entries = shares.map(normalizeKeyshare);

  // A repeated pubkey cannot be registered twice, so a batch containing both
  // copies would revert on every poll forever.
  const seen = new Set<string>();
  for (const { keyshare } of entries) {
    const pubkey = keyshare.publicKey.toLowerCase();
    if (seen.has(pubkey)) {
      throw new Error(
        `Keyshares file contains ${keyshare.publicKey} more than once`,
      );
    }
    seen.add(pubkey);
  }

  return orderByOwnerNonce(entries).map(({ keyshare }) => keyshare);
}
