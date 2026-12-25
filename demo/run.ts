/**
 * Runs Recourse end to end: five APIs sell the same reading, four of them
 * misbehave in different ways, and every buyer ends up with the data or the money.
 *
 *   npm run demo            against a local network
 *   npm run demo testnet    against Stellar testnet
 */
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Keypair } from "@stellar/stellar-sdk";
import {
  Buyer,
  CallState,
  FileStore,
  Provider,
  type Reading,
  RecourseContract,
  sha256,
  signReceipt,
  type Terms,
} from "../sdk/src/index.ts";
import { deploy, fundedAccount, NETWORKS } from "./network.ts";

const XLM = 10_000_000n;
const WASM = new URL("../target/wasm32v1-none/release/recourse.wasm", import.meta.url);

const terms: Terms = {
  price: XLM / 10n,
  cover: 2n * XLM,
  max_age: 60n,
  min_value: 1n,
  max_value: 1_000_000n,
  respond_within: 5n,
  answer_within: 15n,
  claim_within: 600n,
  claim_deposit: XLM / 2n,
};
const limits = { maxPrice: XLM, maxAge: 60n, minCover: XLM };

const unixNow = (): bigint => BigInt(Math.floor(Date.now() / 1000));
const xlm = (stroops: bigint): string => `${Number(stroops) / Number(XLM)} XLM`;
const fresh = async (): Promise<Reading> => ({ value: 2_741n, observedAt: unixNow() });

const name = process.argv[2] ?? "local";
const network = NETWORKS[name];
if (!network) throw new Error(`Unknown network "${name}". Use one of: ${Object.keys(NETWORKS).join(", ")}`);

console.log(`Deploying Recourse to ${name}...`);
const [providerAccount, buyerAccount] = await Promise.all([fundedAccount(network), fundedAccount(network)]);
const contractId = await deploy(network, providerAccount, WASM);
console.log(`Contract: ${contractId}\n`);

const asProvider = await RecourseContract.connect(contractId, providerAccount, network);
const asBuyer = await RecourseContract.connect(contractId, buyerAccount, network);
const buyer = new Buyer(asBuyer);
const signer = Keypair.random();
const stores = await mkdtemp(join(tmpdir(), "recourse-"));
const servers: Server[] = [];

async function sell(read: () => Promise<Reading>): Promise<{ provider: Provider; offerId: bigint }> {
  const offerId = await asProvider.createOffer(Buffer.from(signer.rawPublicKey()), terms, 10n * XLM);
  const store = new FileStore(join(stores, offerId.toString()));
  return { provider: new Provider({ contract: asProvider, offerId, signer, store, read }), offerId };
}

async function listen(listener: RequestListener): Promise<string> {
  const server = createServer(listener);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/price?pair=XLM-USD`;
}

/** Waits on ledger time, because that is the clock the contract uses. */
async function waitUntil(time: bigint): Promise<void> {
  while ((await asBuyer.now()) <= time) await sleep(1_000);
}

async function silenceDeadline(callId: bigint): Promise<bigint> {
  const call = await asBuyer.getCall(callId);
  return call.silent_at + call.terms.answer_within;
}

try {
  console.log("1. An honest API");
  const honest = await sell(fresh);
  const good = await buyer.get(await listen(honest.provider.listener), limits);
  assert.equal(good.status, "delivered");
  console.log(`   Delivered with a signed receipt: ${JSON.stringify(good.body)}\n`);

  console.log("2. An API whose feed froze an hour ago");
  const stale = await sell(async () => ({ value: 2_741n, observedAt: unixNow() - 3_600n }));
  const old = await buyer.get(await listen(stale.provider.listener), limits);
  assert.deepEqual([old.status, "breach" in old && old.breach], ["compensated", "Stale"]);
  console.log(`   Its own signature proved the breach. Buyer received ${xlm(terms.cover)}.\n`);

  console.log("3. An API that returns a zero price");
  const zero = await sell(async () => ({ value: 0n, observedAt: unixNow() }));
  const bad = await buyer.get(await listen(zero.provider.listener), limits);
  assert.deepEqual([bad.status, "breach" in bad && bad.breach], ["compensated", "OutOfBounds"]);
  console.log(`   Outside the promised range. Buyer received ${xlm(terms.cover)}.\n`);

  console.log("4. An API that takes the money and goes quiet");
  const silent = await sell(fresh);
  const url = await listen((request, response) => {
    if (request.headers["recourse-call"]) response.destroy();
    else silent.provider.listener(request, response);
  });
  const lost = await buyer.get(url, limits);
  assert.equal(lost.status, "undelivered");
  await waitUntil((await asBuyer.getCall(lost.callId)).paid_at + terms.respond_within);
  await asBuyer.reportSilence(lost.callId);
  console.log("   Silence reported. The provider has 15 seconds to deliver on-chain.");
  await waitUntil(await silenceDeadline(lost.callId));
  await asBuyer.resolveSilence(lost.callId);
  assert.equal((await asBuyer.getCall(lost.callId)).state, CallState.Compensated);
  console.log(`   No answer. Buyer received ${xlm(terms.cover)} and the deposit back.\n`);

  console.log("5. A buyer who claims silence after being served");
  await waitUntil((await asBuyer.getCall(good.callId)).paid_at + terms.respond_within);
  await asBuyer.reportSilence(good.callId);
  await honest.provider.answer(good.callId);
  assert.equal((await asBuyer.getCall(good.callId)).state, CallState.Closed);
  console.log(`   The provider delivered on-chain and kept the ${xlm(terms.claim_deposit)} deposit.\n`);

  console.log("6. An API that signs two different answers to one call");
  const forked = await sell(fresh);
  const first = await buyer.get(await listen(forked.provider.listener), limits);
  assert.equal(first.status, "delivered");
  const second = signReceipt(
    { ...first.signed.receipt, value: 9_999n, responseHash: sha256("another answer") },
    signer,
  );
  await asBuyer.claimEquivocation(first.signed, second);
  assert.equal((await asBuyer.getCall(first.callId)).state, CallState.Compensated);
  console.log(`   Two signatures, two answers. Buyer received ${xlm(terms.cover)}.\n`);

  for (const { offerId } of [honest, stale, zero, silent, forked]) {
    const offer = await asBuyer.getOffer(offerId);
    assert.equal(offer.reserved, 0n);
    console.log(`Offer ${offerId}: bond left ${xlm(offer.free_bond)}`);
  }
  console.log("\nAll six cases settled as expected.");
} finally {
  for (const server of servers) server.close();
}
