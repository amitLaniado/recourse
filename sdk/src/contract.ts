import { contract, Keypair, rpc } from "@stellar/stellar-sdk";
import type { Receipt, SignedReceipt } from "./receipt.ts";

export interface Terms {
  price: bigint;
  cover: bigint;
  max_age: bigint;
  min_value: bigint;
  max_value: bigint;
  respond_within: bigint;
  answer_within: bigint;
  claim_within: bigint;
  claim_deposit: bigint;
}

export interface Offer {
  provider: string;
  signer: Uint8Array;
  terms: Terms;
  free_bond: bigint;
  reserved: bigint;
  paused: boolean;
}

export const CallState = { Paid: 0, Silent: 1, Closed: 2, Compensated: 3 } as const;

export interface Call {
  offer_id: bigint;
  buyer: string;
  signer: Uint8Array;
  request_hash: Uint8Array;
  terms: Terms;
  paid_at: bigint;
  silent_at: bigint;
  state: number;
}

export interface Network {
  rpcUrl: string;
  networkPassphrase: string;
}

type Assembled = contract.AssembledTransaction<contract.Result<unknown>>;
type Methods = Record<string, (args: object) => Promise<Assembled>>;

/** Typed access to one deployed Recourse contract, acting as one account. */
export class RecourseContract {
  readonly id: string;
  readonly address: string;
  private readonly methods: Methods;
  private readonly server: rpc.Server;
  /** Stellar accounts have one sequence number, so writes go one at a time. */
  private queue: Promise<unknown> = Promise.resolve();

  private constructor(id: string, address: string, methods: Methods, server: rpc.Server) {
    this.id = id;
    this.address = address;
    this.methods = methods;
    this.server = server;
  }

  static async connect(id: string, account: Keypair, network: Network): Promise<RecourseContract> {
    const allowHttp = network.rpcUrl.startsWith("http://");
    const client = await contract.Client.from({
      ...network,
      ...contract.basicNodeSigner(account, network.networkPassphrase),
      contractId: id,
      publicKey: account.publicKey(),
      allowHttp,
    });
    const server = new rpc.Server(network.rpcUrl, { allowHttp });
    return new RecourseContract(id, account.publicKey(), client as unknown as Methods, server);
  }

  getOffer(offerId: bigint): Promise<Offer> {
    return this.read<Offer>("offer", { offer_id: offerId });
  }

  getCall(callId: bigint): Promise<Call> {
    return this.read<Call>("call", { call_id: callId });
  }

  createOffer(signer: Buffer, terms: Terms, bond: bigint): Promise<bigint> {
    return this.write<bigint>("create_offer", { provider: this.address, signer, terms, bond });
  }

  pay(offerId: bigint, requestHash: Buffer, expected: Terms): Promise<bigint> {
    return this.write<bigint>("pay", {
      buyer: this.address,
      offer_id: offerId,
      request_hash: requestHash,
      expected,
    });
  }

  claimBreach(signed: SignedReceipt): Promise<number> {
    return this.write<number>("claim_breach", {
      call_id: signed.receipt.callId,
      receipt: toContract(signed.receipt),
      signature: signed.signature,
    });
  }

  async claimEquivocation(first: SignedReceipt, second: SignedReceipt): Promise<void> {
    await this.write("claim_equivocation", {
      call_id: first.receipt.callId,
      first: toContract(first.receipt),
      first_signature: first.signature,
      second: toContract(second.receipt),
      second_signature: second.signature,
    });
  }

  async reportSilence(callId: bigint): Promise<void> {
    await this.write("report_silence", { call_id: callId });
  }

  async resolveSilence(callId: bigint): Promise<void> {
    await this.write("resolve_silence", { call_id: callId });
  }

  async answer(body: Buffer, signed: SignedReceipt): Promise<void> {
    await this.write("answer", {
      call_id: signed.receipt.callId,
      body,
      receipt: toContract(signed.receipt),
      signature: signed.signature,
    });
  }

  async release(callId: bigint): Promise<void> {
    await this.write("release", { call_id: callId });
  }

  /** Close time of the latest ledger. The contract measures every window with it. */
  async now(): Promise<bigint> {
    const ledger = await this.server.getLatestLedger();
    return BigInt(ledger.closeTime);
  }

  private async read<T>(method: string, args: object): Promise<T> {
    const tx = await this.method(method)(args);
    return tx.result.unwrap() as T;
  }

  private write<T>(method: string, args: object): Promise<T> {
    const run = async (): Promise<T> => {
      const tx = await this.method(method)(args);
      // Surfaces a contract error from simulation before anything is signed.
      tx.result.unwrap();
      const sent = await tx.signAndSend();
      return sent.result.unwrap() as T;
    };
    const result = this.queue.then(run, run);
    this.queue = result.catch(() => undefined);
    return result;
  }

  private method(name: string): (args: object) => Promise<Assembled> {
    const method = this.methods[name];
    if (!method) throw new Error(`Contract ${this.id} has no method "${name}"`);
    return method.bind(this.methods);
  }
}

function toContract(r: Receipt): object {
  return {
    contract: r.contract,
    call_id: r.callId,
    request_hash: r.requestHash,
    response_hash: r.responseHash,
    observed_at: r.observedAt,
    value: r.value,
  };
}
