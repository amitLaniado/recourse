import { createHash } from "node:crypto";
import { Address, Keypair, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import type { Call } from "./contract.ts";

/** The provider's signed statement about one response. Mirrors the contract. */
export interface Receipt {
  contract: string;
  callId: bigint;
  requestHash: Buffer;
  responseHash: Buffer;
  observedAt: bigint;
  value: bigint;
}

export interface SignedReceipt {
  receipt: Receipt;
  signature: Buffer;
}

export type Breach = "WrongRequest" | "Stale" | "OutOfBounds" | "Equivocation" | "Silence";

export const RECEIPT_HEADER = "recourse-receipt";
export const CALL_HEADER = "recourse-call";
export const NONCE_HEADER = "recourse-nonce";

export function sha256(data: string | Uint8Array): Buffer {
  return createHash("sha256").update(data).digest();
}

/**
 * Commits to a request without revealing it on-chain. The nonce stays between
 * buyer and provider, so watching the chain is not enough to collect a response
 * somebody else paid for.
 */
export function hashRequest(nonce: string, method: string, url: URL): Buffer {
  const query = new URLSearchParams(url.searchParams);
  query.sort();
  return sha256(JSON.stringify([nonce, method.toUpperCase(), url.pathname, query.toString()]));
}

/** The exact bytes the contract verifies: the XDR of the receipt as a sorted map. */
export function encodeReceipt(r: Receipt): Buffer {
  const fields: Record<string, xdr.ScVal> = {
    contract: new Address(r.contract).toScVal(),
    call_id: nativeToScVal(r.callId, { type: "u64" }),
    request_hash: nativeToScVal(r.requestHash, { type: "bytes" }),
    response_hash: nativeToScVal(r.responseHash, { type: "bytes" }),
    observed_at: nativeToScVal(r.observedAt, { type: "u64" }),
    value: nativeToScVal(r.value, { type: "i128" }),
  };
  const entries = Object.keys(fields)
    .sort()
    .map((key) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(key), val: fields[key]! }));
  return Buffer.from(xdr.ScVal.scvMap(entries).toXDR());
}

export function signReceipt(receipt: Receipt, signer: Keypair): SignedReceipt {
  return { receipt, signature: Buffer.from(signer.sign(encodeReceipt(receipt))) };
}

export function isSignedBy(signed: SignedReceipt, publicKey: Buffer): boolean {
  const key = new Keypair({ type: "ed25519", publicKey });
  return key.verify(encodeReceipt(signed.receipt), signed.signature);
}

/** The same checks, in the same order, as `find_breach` in the contract. */
export function findBreach(call: Call, receipt: Receipt): Breach | undefined {
  if (!receipt.requestHash.equals(Buffer.from(call.request_hash))) return "WrongRequest";
  if (receipt.observedAt + call.terms.max_age < call.paid_at) return "Stale";
  if (receipt.value < call.terms.min_value || receipt.value > call.terms.max_value) {
    return "OutOfBounds";
  }
  return undefined;
}

export function receiptToHeader({ receipt: r, signature }: SignedReceipt): string {
  const json = {
    contract: r.contract,
    callId: r.callId.toString(),
    requestHash: r.requestHash.toString("hex"),
    responseHash: r.responseHash.toString("hex"),
    observedAt: r.observedAt.toString(),
    value: r.value.toString(),
    signature: signature.toString("hex"),
  };
  return Buffer.from(JSON.stringify(json)).toString("base64url");
}

/** Throws if the header is malformed. Does not check the signature. */
export function receiptFromHeader(header: string): SignedReceipt {
  const json = JSON.parse(Buffer.from(header, "base64url").toString("utf8")) as Record<string, unknown>;
  const text = (key: string): string => {
    const value = json[key];
    if (typeof value !== "string") throw new Error(`Receipt field "${key}" is missing`);
    return value;
  };
  const bytes = (key: string, length: number): Buffer => {
    const value = Buffer.from(text(key), "hex");
    if (value.length !== length) throw new Error(`Receipt field "${key}" has the wrong length`);
    return value;
  };
  return {
    receipt: {
      contract: text("contract"),
      callId: BigInt(text("callId")),
      requestHash: bytes("requestHash", 32),
      responseHash: bytes("responseHash", 32),
      observedAt: BigInt(text("observedAt")),
      value: BigInt(text("value")),
    },
    signature: bytes("signature", 64),
  };
}
