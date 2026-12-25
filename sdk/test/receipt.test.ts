import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair } from "@stellar/stellar-sdk";
import {
  type Call,
  checkDelivery,
  encodeReceipt,
  findBreach,
  hashRequest,
  isSignedBy,
  type Receipt,
  receiptFromHeader,
  receiptToHeader,
  sha256,
  signReceipt,
} from "../src/index.ts";

const CONTRACT = "CAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQC526";
const NOW = 1_800_000_000n;
const signer = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 7));
const publicKey = Buffer.from(signer.rawPublicKey());
const body = Buffer.from(JSON.stringify({ value: "42", observedAt: NOW.toString() }));

const receipt: Receipt = {
  contract: CONTRACT,
  callId: 7n,
  requestHash: Buffer.alloc(32, 2),
  responseHash: sha256(body),
  observedAt: NOW,
  value: 42n,
};

const call: Call = {
  offer_id: 0n,
  buyer: "",
  signer: publicKey,
  request_hash: Buffer.alloc(32, 2),
  terms: {
    price: 1n,
    cover: 2n,
    max_age: 60n,
    min_value: 1n,
    max_value: 100n,
    respond_within: 1n,
    answer_within: 1n,
    claim_within: 2n,
    claim_deposit: 0n,
  },
  paid_at: NOW,
  silent_at: 0n,
  state: 0,
};

// The contract test `receipt_encoding_matches_the_sdk` checks the same digest.
test("encodes a receipt to the bytes the contract verifies", () => {
  const encoded = encodeReceipt({ ...receipt, responseHash: Buffer.alloc(32, 3), value: -42n });
  assert.equal(
    sha256(encoded).toString("hex"),
    "42b92acc91166e992834d24229a864cdf9b5c48adba750bdde899d6c26db7f62",
  );
});

test("a receipt survives the HTTP header", () => {
  const signed = signReceipt(receipt, signer);
  assert.deepEqual(receiptFromHeader(receiptToHeader(signed)), signed);
});

test("malformed headers are rejected", () => {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  assert.throws(() => receiptFromHeader("not base64 json"));
  assert.throws(() => receiptFromHeader(encode({})), /missing/);
});

test("changing any signed field breaks the signature", () => {
  const signed = signReceipt(receipt, signer);
  assert.ok(isSignedBy(signed, publicKey));
  const edits: Partial<Receipt>[] = [
    { callId: 8n },
    { value: 43n },
    { observedAt: NOW + 1n },
    { requestHash: Buffer.alloc(32, 9) },
    { responseHash: Buffer.alloc(32, 9) },
  ];
  for (const edit of edits) {
    assert.ok(!isSignedBy({ ...signed, receipt: { ...receipt, ...edit } }, publicKey));
  }
});

test("finds the same breaches as the contract, at the same limits", () => {
  assert.equal(findBreach(call, receipt), undefined);
  assert.equal(findBreach(call, { ...receipt, observedAt: NOW - 60n }), undefined);
  assert.equal(findBreach(call, { ...receipt, observedAt: NOW - 61n }), "Stale");
  assert.equal(findBreach(call, { ...receipt, value: 1n }), undefined);
  assert.equal(findBreach(call, { ...receipt, value: 0n }), "OutOfBounds");
  assert.equal(findBreach(call, { ...receipt, value: 101n }), "OutOfBounds");
  assert.equal(findBreach(call, { ...receipt, requestHash: Buffer.alloc(32, 9) }), "WrongRequest");
});

test("a delivery counts only if body, receipt and signature agree", () => {
  const signed = signReceipt(receipt, signer);
  const check = (b: Buffer, s = signed) => checkDelivery(CONTRACT, 7n, call, b, s);
  assert.equal(check(body), undefined);
  assert.match(check(Buffer.from("{}"))!, /does not match/);
  assert.match(checkDelivery(CONTRACT, 8n, call, body, signed)!, /another call/);
  assert.match(check(body, signReceipt(receipt, Keypair.random()))!, /signature/);

  const lying = Buffer.from(JSON.stringify({ value: "41", observedAt: NOW.toString() }));
  const forLying = signReceipt({ ...receipt, responseHash: sha256(lying) }, signer);
  assert.match(check(lying, forLying)!, /different data/);
});

test("a request hash depends on the nonce but not on query order", () => {
  const a = hashRequest("n", "get", new URL("http://x/p?a=1&b=2"));
  assert.deepEqual(a, hashRequest("n", "GET", new URL("http://y/p?b=2&a=1")));
  assert.notDeepEqual(a, hashRequest("m", "GET", new URL("http://x/p?a=1&b=2")));
});
