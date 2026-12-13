// Todoist Comms ids. At the API an id is a UUIDv7's 16 bytes as one big integer in base58 (Bitcoin alphabet, one '1'
// per leading zero byte), as Doist's comms-sdk-typescript src/utils/uuidv7.ts makes them. base58 is case-sensitive and
// openclaw lowercases peer ids, so outside the API a conversation is its peer: the same bytes as 32 lowercase hex
// characters (Stacksbot's docs/contracts/comms-channel.md §4).
import { getRandomValues } from "node:crypto";

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const PEER = /^[0-9a-f]{32}$/;
const V7_HEX = /^[0-9a-f]{12}7[0-9a-f]{3}[89ab][0-9a-f]{15}$/;

/** @param {string} base58 an API id @returns {string} its peer, 32 lowercase hex characters */
export function toPeer(base58) {
  if (typeof base58 !== "string" || base58.length === 0 || base58.length > 22) {
    throw new TypeError("comms: not a base58 id");
  }
  let n = 0n;
  for (const ch of base58) {
    const digit = ALPHABET.indexOf(ch);
    if (digit < 0) throw new TypeError("comms: not a base58 id");
    n = n * 58n + BigInt(digit);
  }
  const hex = n.toString(16).padStart(32, "0");
  // One spelling per id: a missing or extra leading '1', or a value past 16 bytes, is no id.
  if (hex.length !== 32 || fromPeer(hex) !== base58) throw new TypeError("comms: not a base58 id");
  return hex;
}

/** @param {string} peer 32 lowercase hex characters @returns {string} the API's base58 id */
export function fromPeer(peer) {
  if (typeof peer !== "string" || !PEER.test(peer)) throw new TypeError("comms: not a peer (32 lowercase hex characters)");
  let n = BigInt(`0x${peer}`);
  let out = "";
  while (n > 0n) {
    out = ALPHABET[Number(n % 58n)] + out;
    n /= 58n;
  }
  const zeroBytes = /^(?:00)*/.exec(peer)[0].length / 2;
  return "1".repeat(zeroBytes) + out;
}

/** True for a base58 UUIDv7, the only id the API takes for a new post (409, error_code 217, otherwise). */
export function isPostId(id) {
  try {
    return V7_HEX.test(toPeer(id));
  } catch {
    return false;
  }
}

/** RFC 9562 UUIDv7 as 32 hex characters: 48-bit Unix ms, version 7, variant 10, the rest random. */
function uuidV7Hex() {
  const b = getRandomValues(new Uint8Array(16));
  b.set(Buffer.from(Date.now().toString(16).padStart(12, "0"), "hex"));
  b[6] = (b[6] & 0x0f) | 0x70;
  b[8] = (b[8] & 0x3f) | 0x80;
  return Buffer.from(b).toString("hex");
}

/**
 * A new post's id. Make one per post and pass it to addConversationMessage: a retry of the same post must carry the
 * same id, so the client never makes one itself.
 * @param {string} [uuid] a UUIDv7 to encode instead of a fresh one
 */
export function newPostId(uuid) {
  if (uuid === undefined) return fromPeer(uuidV7Hex());
  const hex = String(uuid).replaceAll("-", "").toLowerCase();
  if (!V7_HEX.test(hex)) throw new TypeError("comms: not a UUIDv7");
  return fromPeer(hex);
}
