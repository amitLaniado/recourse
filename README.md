# Recourse

**Money-back guarantees for paid API calls, enforced by the provider's own signature.**

Software agents can now pay per API call in stablecoins or XLM. The payment is final. If the
API returns hour-old data, a zero price, or nothing at all, the buyer has already paid and has
nobody to complain to. A chargeback needs an arbitrator, and nobody arbitrates a one-cent call.

Recourse makes the guarantee mechanical. A provider posts a bond on Stellar and publishes its
terms. Every payment reserves part of that bond *before* any money moves. Every response comes
with a signed receipt. If the receipt breaks the terms, the contract pays the buyer from the
bond, with no jury, oracle or support ticket.

## What the contract can prove

| What went wrong | Proof | Who decides |
|---|---|---|
| Data older than promised | The signed observation time | Contract arithmetic |
| Value outside the promised range | The signed value | Contract arithmetic |
| Answer to a different request | The signed request hash | Contract arithmetic |
| Two different answers to one call | Two valid signatures | Contract arithmetic |
| No answer | Silence after a public deadline | The ledger clock |

The last row is the interesting one, because "I got nothing" cannot normally be proved. The
buyer puts down a small deposit and reports silence. The provider can win only by posting the
signed response body on-chain, which delivers it. So an honest provider keeps the deposit, a
silent one loses its cover, and either way the buyer ends up with the data or the money.

## Try it

Needs Node.js 22.12+, Rust, [stellar-cli](https://github.com/stellar/stellar-cli) 30+ and Docker.

```sh
rustup target add wasm32v1-none
npm install
stellar contract build
docker run --rm -d -p 8000:8000 stellar/quickstart:latest --local   # allow about a minute
npm run demo              # or: npm run demo testnet (no Docker needed)
```

The demo deploys the contract, starts five HTTP APIs, and shows one honest sale, a frozen feed,
a zero price, a vanished provider, a buyer lying about silence, and a provider that signs two
answers. It checks every result against the chain and exits with an error if one is wrong.

A full testnet run on 25 December 2026 is recorded in contract
[`CDJL4APS…YZR2SL`](https://stellar.expert/explorer/testnet/contract/CDJL4APS6RE6E7R247Z4MYP3G6OPWBYXY77EA32H6WMOUYBEWOYZR2SL).

```sh
cargo test                # contract
npm test                  # SDK
```

## Use it

Buying:

```ts
const buyer = new Buyer(await RecourseContract.connect(contractId, keypair, network));
const result = await buyer.get("https://api.example/price?pair=XLM-USD", {
  maxPrice: 1_000_000n, maxAge: 60n, minCover: 10_000_000n,
});
// "delivered", "compensated" (the claim is already paid) or "undelivered"
```

Selling wraps the function that already produces your data:

```ts
const provider = new Provider({ contract, offerId, signer, store: new FileStore("./served"), read });
createServer(provider.listener).listen(8080);
```

## How a call works

1. The buyer asks for a URL and gets `402` with an offer number.
2. The buyer reads the terms from the chain, not from the server, and calls `pay` with the exact
   terms it read. If the provider changed them in between, the payment fails.
3. The contract reserves the cover and passes the price to the provider in one transaction. If the
   bond cannot cover the call, nothing is charged.
4. The buyer repeats the request with the call number and a secret nonce. Only a hash of both went
   on-chain, so watching the ledger is not enough to collect someone else's response.
5. The provider returns the body and a receipt signed with a key that cannot move funds.
6. The buyer's client checks the receipt and claims immediately if it proves a breach.
7. With no claim, the cover returns to the bond when the claim window ends.

Terms are copied into each call, so later edits never weaken a promise already sold.

## Limits, stated plainly

- **It proves broken promises, not wrong facts.** A provider that signs a plausible but false value
  with a fresh timestamp does not breach its terms.
- **The contract sees the receipt, not the JSON.** If the body and receipt disagree, the client
  treats the call as undelivered. A provider can still answer that report with the same bad body.
- **An on-chain answer is public** and limited to 4 KB. Recourse suits data feeds, not private data.
- **Cover is fully reserved**, so a provider needs bond for every call in its claim window. Short
  windows keep that cheap.
- **One value per receipt.** Bounds apply to a single integer.
- It uses its own small `402` exchange and is not yet compatible with the x402 protocol.
- The contract is unaudited. Use it on testnet.

## Layout

- `contracts/recourse`: the Soroban contract and its tests
- `sdk`: TypeScript client for buyers and providers
- `demo`: the end-to-end run

Built with substantial AI assistance (Claude) for design, code, tests and documentation.

MIT licensed.
