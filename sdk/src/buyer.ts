import { randomBytes } from "node:crypto";
import type { Call, RecourseContract } from "./contract.ts";
import {
  type Breach,
  CALL_HEADER,
  findBreach,
  hashRequest,
  isSignedBy,
  NONCE_HEADER,
  RECEIPT_HEADER,
  receiptFromHeader,
  sha256,
  type SignedReceipt,
} from "./receipt.ts";

export interface Limits {
  maxPrice: bigint;
  /** Refuse offers that would accept data older than this many seconds. */
  maxAge: bigint;
  /** Refuse offers whose bond pays less than this on a breach. */
  minCover: bigint;
  timeoutMs?: number;
}

export type Outcome =
  | { status: "delivered"; callId: bigint; body: unknown; signed: SignedReceipt }
  | { status: "compensated"; callId: bigint; breach: Breach; amount: bigint }
  | { status: "undelivered"; callId: bigint; reason: string };

/** Pays for API calls and claims compensation when a response breaks the terms. */
export class Buyer {
  private readonly contract: RecourseContract;

  constructor(contract: RecourseContract) {
    this.contract = contract;
  }

  async get(address: string | URL, limits: Limits): Promise<Outcome> {
    const url = new URL(address);
    const timeout = () => AbortSignal.timeout(limits.timeoutMs ?? 10_000);
    const offerId = await this.quote(url, timeout());

    // Terms come from the chain, never from the server that wants the money.
    const { terms } = await this.contract.getOffer(offerId);
    if (terms.price > limits.maxPrice) throw new Error(`Price ${terms.price} is above the limit`);
    if (terms.max_age > limits.maxAge) throw new Error("The offer accepts data that is too old");
    if (terms.cover < limits.minCover) throw new Error(`Cover ${terms.cover} is below the limit`);

    const nonce = randomBytes(32).toString("hex");
    const callId = await this.contract.pay(offerId, hashRequest(nonce, "GET", url), terms);

    let signed: SignedReceipt;
    let body: Buffer;
    try {
      const response = await fetch(url, {
        headers: { [CALL_HEADER]: callId.toString(), [NONCE_HEADER]: nonce },
        signal: timeout(),
      });
      body = Buffer.from(await response.arrayBuffer());
      const header = response.headers.get(RECEIPT_HEADER);
      if (!response.ok || !header) {
        return { status: "undelivered", callId, reason: `HTTP ${response.status}, no receipt` };
      }
      signed = receiptFromHeader(header);
    } catch (error) {
      return { status: "undelivered", callId, reason: (error as Error).message };
    }

    const call = await this.contract.getCall(callId);
    const problem = checkDelivery(this.contract.id, callId, call, body, signed);
    if (problem) return { status: "undelivered", callId, reason: problem };

    const breach = findBreach(call, signed.receipt);
    if (breach) {
      await this.contract.claimBreach(signed);
      return { status: "compensated", callId, breach, amount: call.terms.cover };
    }
    return { status: "delivered", callId, body: JSON.parse(body.toString("utf8")), signed };
  }

  private async quote(url: URL, signal: AbortSignal): Promise<bigint> {
    const response = await fetch(url, { signal });
    const quote = (await response.json()) as { contract?: unknown; offerId?: unknown };
    if (response.status !== 402 || typeof quote.offerId !== "string") {
      throw new Error(`${url.origin} did not quote a Recourse offer`);
    }
    if (quote.contract !== this.contract.id) {
      throw new Error(`${url.origin} uses a different contract: ${String(quote.contract)}`);
    }
    return BigInt(quote.offerId);
  }
}

/**
 * Returns why the response cannot be relied on, if it cannot. The contract only
 * sees the receipt, so the body has to agree with it here.
 */
export function checkDelivery(
  contractId: string,
  callId: bigint,
  call: Call,
  body: Buffer,
  signed: SignedReceipt,
): string | undefined {
  const { receipt } = signed;
  if (receipt.contract !== contractId || receipt.callId !== callId) {
    return "The receipt is for another call";
  }
  if (!isSignedBy(signed, Buffer.from(call.signer))) return "The receipt signature is invalid";
  if (!sha256(body).equals(receipt.responseHash)) return "The body does not match the receipt";
  let stated: { value?: unknown; observedAt?: unknown };
  try {
    stated = JSON.parse(body.toString("utf8")) as typeof stated;
  } catch {
    return "The body is not JSON";
  }
  if (
    stated?.value !== receipt.value.toString() ||
    stated.observedAt !== receipt.observedAt.toString()
  ) {
    return "The body and the receipt state different data";
  }
  return undefined;
}
