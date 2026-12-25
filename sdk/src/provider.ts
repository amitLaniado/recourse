import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import type { IncomingMessage, RequestListener, ServerResponse } from "node:http";
import { join } from "node:path";
import type { Keypair } from "@stellar/stellar-sdk";
import { CallState, type RecourseContract } from "./contract.ts";
import {
  CALL_HEADER,
  hashRequest,
  NONCE_HEADER,
  RECEIPT_HEADER,
  receiptFromHeader,
  receiptToHeader,
  sha256,
  signReceipt,
  type SignedReceipt,
} from "./receipt.ts";

/** What an API returns for one paid call. */
export interface Reading {
  /** The number the offer's bounds apply to. */
  value: bigint;
  /** When the data was observed, in Unix seconds. */
  observedAt: bigint;
  data?: unknown;
}

export interface Served {
  body: Buffer;
  signed: SignedReceipt;
}

/**
 * Remembers what was signed for each call. Signing two different answers to one
 * call costs the provider its cover, so this must outlive a restart.
 */
export interface ServedStore {
  get(callId: bigint): Promise<Served | undefined>;
  put(callId: bigint, served: Served): Promise<void>;
}

export class FileStore implements ServedStore {
  private readonly directory: string;

  constructor(directory: string) {
    this.directory = directory;
  }

  async get(callId: bigint): Promise<Served | undefined> {
    let text: string;
    try {
      text = await readFile(this.path(callId), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    const saved = JSON.parse(text) as { body: string; receipt: string };
    return { body: Buffer.from(saved.body, "base64"), signed: receiptFromHeader(saved.receipt) };
  }

  async put(callId: bigint, { body, signed }: Served): Promise<void> {
    await mkdir(this.directory, { recursive: true });
    const temporary = `${this.path(callId)}.tmp`;
    const saved = { body: body.toString("base64"), receipt: receiptToHeader(signed) };
    await writeFile(temporary, JSON.stringify(saved));
    await rename(temporary, this.path(callId));
  }

  private path(callId: bigint): string {
    return join(this.directory, `${callId}.json`);
  }
}

export interface ProviderOptions {
  contract: RecourseContract;
  offerId: bigint;
  /** Signs receipts. Must match the offer's `signer`. Holds no funds. */
  signer: Keypair;
  store: ServedStore;
  read(url: URL): Promise<Reading>;
}

export class Provider {
  private readonly options: ProviderOptions;
  private readonly inFlight = new Map<bigint, Promise<Served>>();

  constructor(options: ProviderOptions) {
    this.options = options;
  }

  /** Serves the API over HTTP. Unpaid requests get a 402 naming the offer. */
  readonly listener: RequestListener = (request, response) => {
    this.handle(request, response).catch((error: unknown) => {
      console.error("Request failed:", error);
      if (!response.headersSent) reply(response, 500, { error: "Internal error" });
    });
  };

  /** Answers a silence report with the response already signed for the call. */
  async answer(callId: bigint): Promise<void> {
    const served = await this.options.store.get(callId);
    if (!served) throw new Error(`Nothing was served for call ${callId}`);
    await this.options.contract.answer(served.body, served.signed);
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const { contract, offerId } = this.options;
    const callHeader = request.headers[CALL_HEADER];
    const nonce = request.headers[NONCE_HEADER];
    if (typeof callHeader !== "string" || typeof nonce !== "string") {
      reply(response, 402, { contract: contract.id, offerId: offerId.toString() });
      return;
    }
    if (!/^\d{1,20}$/.test(callHeader)) {
      reply(response, 400, { error: "Invalid call id" });
      return;
    }

    const callId = BigInt(callHeader);
    const url = new URL(request.url ?? "/", "http://provider.invalid");
    const requestHash = hashRequest(nonce, request.method ?? "GET", url);
    const call = await contract.getCall(callId).catch(() => undefined);
    if (
      !call ||
      call.offer_id !== offerId ||
      !requestHash.equals(Buffer.from(call.request_hash)) ||
      (call.state !== CallState.Paid && call.state !== CallState.Silent)
    ) {
      reply(response, 402, { error: "This request is not covered by that call" });
      return;
    }

    const { body, signed } = await this.serveOnce(callId, requestHash, url);
    response.writeHead(200, {
      "content-type": "application/json",
      [RECEIPT_HEADER]: receiptToHeader(signed),
    });
    response.end(body);
  }

  private serveOnce(callId: bigint, requestHash: Buffer, url: URL): Promise<Served> {
    const pending = this.inFlight.get(callId);
    if (pending) return pending;
    const work = this.serve(callId, requestHash, url).finally(() => this.inFlight.delete(callId));
    this.inFlight.set(callId, work);
    return work;
  }

  private async serve(callId: bigint, requestHash: Buffer, url: URL): Promise<Served> {
    const { contract, signer, store, read } = this.options;
    const earlier = await store.get(callId);
    if (earlier) return earlier;

    const { value, observedAt, data } = await read(url);
    const body = Buffer.from(
      JSON.stringify({ value: value.toString(), observedAt: observedAt.toString(), data }),
    );
    const signed = signReceipt(
      { contract: contract.id, callId, requestHash, responseHash: sha256(body), observedAt, value },
      signer,
    );
    // Saved before it leaves the server, so a crash cannot lead to a second answer.
    await store.put(callId, { body, signed });
    return { body, signed };
  }
}

function reply(response: ServerResponse, status: number, body: object): void {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}
