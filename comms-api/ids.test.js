import "../test/no-network.js";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { fromPeer, isPostId, newPostId, toPeer } from "./ids.js";

const fixture = (name) => JSON.parse(fs.readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), "utf8"));
const triple = fixture("id-triple");
const conversationId = fixture("getone").request.query.id;
const ids = [triple.base58, conversationId, fixture("add-first").request.body.id];

// The 16 bytes of a base58 id by repeated byte arithmetic: no BigInt, so it shares no code path with ids.js.
function referenceHex(base58) {
  const bytes = new Array(16).fill(0);
  for (const ch of base58) {
    let carry = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz".indexOf(ch);
    for (let i = 15; i >= 0; i--) {
      carry += bytes[i] * 58;
      bytes[i] = carry % 256;
      carry = Math.floor(carry / 256);
    }
  }
  return bytes.map((b) => b.toString(16).padStart(2, "0")).join("");
}

test("I1 newPostId(uuid) gives the recorded triple's base58, and its peer is the recorded hex", () => {
  assert.equal(newPostId(triple.uuid), triple.base58);
  assert.equal(newPostId(triple.uuid.toUpperCase()), triple.base58, "a UUID's case carries nothing");
  assert.equal(toPeer(triple.base58), triple.hex);
});

test("I2 newPostId() makes a fresh UUIDv7 stamped with the current time", () => {
  const before = Date.now();
  const [a, b] = [newPostId(), newPostId()];
  const after = Date.now();
  assert.notEqual(a, b, "two calls differ");
  for (const id of [a, b]) {
    const hex = toPeer(id);
    assert.equal(hex[12], "7", "version 7");
    assert.match(hex[16], /[89ab]/, "variant 10");
    const ms = Number.parseInt(hex.slice(0, 12), 16);
    assert.ok(ms >= before && ms <= after, "the first 48 bits are the Unix ms");
  }
  assert.notEqual(toPeer(a).slice(17), toPeer(b).slice(17), "the random bits differ, not only the time");
});

test("I3 newPostId refuses a UUID that is not version 7", () => {
  for (const bad of ["", "nope", null, triple.uuid.slice(1), `${triple.uuid.slice(0, 14)}4${triple.uuid.slice(15)}`]) {
    assert.throws(() => newPostId(bad), { name: "TypeError", message: /not a UUIDv7/ }, String(bad));
  }
});

test("I4 toPeer and fromPeer round-trip the recorded ids", () => {
  for (const id of ids) {
    assert.equal(toPeer(id), referenceHex(id));
    assert.equal(fromPeer(toPeer(id)), id);
  }
  assert.equal(fromPeer(`${"0".repeat(31)}1`), `${"1".repeat(15)}2`, "one '1' per leading zero byte");
  for (const peer of ["0".repeat(32), `${"0".repeat(31)}1`, `000${"a".repeat(29)}`, "f".repeat(32)]) {
    assert.equal(toPeer(fromPeer(peer)), peer, "leading zero bytes survive");
    assert.equal(referenceHex(fromPeer(peer)), peer);
  }
});

test("I5 a peer is 32 hex characters and equals its own lowercase", () => {
  for (const id of [...ids, newPostId()]) {
    const peer = toPeer(id);
    assert.match(peer, /^[0-9a-f]{32}$/);
    assert.equal(peer, peer.toLowerCase());
  }
});

test("I6 toPeer refuses anything but one spelling of 16 bytes", () => {
  const id = triple.base58;
  for (const bad of [undefined, null, 1234567, "", id.slice(1), `1${id}`, `${id.slice(0, -1)}0`, `${id.slice(0, -1)}l`, `${id}\n`, "z".repeat(22), "z".repeat(23), triple.hex, triple.uuid]) {
    assert.throws(() => toPeer(bad), { name: "TypeError", message: "comms: not a base58 id" }, JSON.stringify(bad));
  }
});

test("I7 fromPeer refuses anything but 32 lowercase hex characters", () => {
  for (const bad of [undefined, null, "", "A".repeat(32), "a".repeat(31), "a".repeat(33), `${"a".repeat(32)}\n`, "g".repeat(32), triple.uuid, triple.base58, `conv:${triple.hex}`]) {
    assert.throws(() => fromPeer(bad), { name: "TypeError", message: /not a peer/ }, JSON.stringify(bad));
  }
});

test("I8 isPostId is true only for a base58 UUIDv7", () => {
  assert.equal(isPostId(triple.base58), true);
  const v4 = `${triple.hex.slice(0, 12)}4${triple.hex.slice(13)}`;
  const badVariant = `${triple.hex.slice(0, 16)}c${triple.hex.slice(17)}`;
  for (const bad of [undefined, "notanid", triple.uuid, triple.hex, fromPeer(v4), fromPeer(badVariant)]) {
    assert.equal(isPostId(bad), false, JSON.stringify(bad));
  }
});

test("I2 every fresh id carries version 7, variant 10 and its own random bits", () => {
  const peers = Array.from({ length: 200 }, () => toPeer(newPostId()));
  for (const hex of peers) {
    assert.equal(hex[12], "7", hex);
    assert.match(hex[16], /[89ab]/, hex);
  }
  assert.equal(new Set(peers.map((hex) => hex.slice(18))).size, peers.length, "the last seven bytes are random");
});

test("I3 newPostId refuses a version 7 UUID whose variant is not 10", () => {
  for (const v of "01234567cdef") {
    const bad = `${triple.uuid.slice(0, 19)}${v}${triple.uuid.slice(20)}`;
    assert.throws(() => newPostId(bad), { name: "TypeError", message: /not a UUIDv7/ }, bad);
  }
});

test("I7 fromPeer refuses a value that only reads as a peer when made a string", () => {
  for (const bad of [[triple.hex], { toString: () => triple.hex }]) {
    assert.throws(() => fromPeer(bad), { name: "TypeError", message: /not a peer/ });
  }
});

test("I8 isPostId refuses every variant but 10", () => {
  for (const v of "01234567cdef") {
    assert.equal(isPostId(fromPeer(`${triple.hex.slice(0, 16)}${v}${triple.hex.slice(17)}`)), false, v);
  }
});
