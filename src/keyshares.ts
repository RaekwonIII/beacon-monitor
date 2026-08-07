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

/**
 * Standard SSV keyshares files wrap each entry as `{ data, payload }`, while
 * this repo's `generate` output is the bare payload.
 */
function normalizeKeyshare(share: unknown, index: number): KeyShareObj {
  const payload =
    typeof share === "object" && share !== null && "payload" in share
      ? (share as { payload: unknown }).payload
      : share;

  if (!isKeysharePayload(payload)) {
    throw new Error(
      `Keyshare at index ${index} is missing sharesData, publicKey or operatorIds`,
    );
  }

  return {
    sharesData: payload.sharesData as `0x${string}`,
    publicKey: payload.publicKey as `0x${string}`,
    operatorIds: payload.operatorIds,
  };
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

  return shares.map(normalizeKeyshare);
}
