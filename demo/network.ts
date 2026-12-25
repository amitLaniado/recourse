import { readFile } from "node:fs/promises";
import {
  Asset,
  contract,
  Keypair,
  Networks,
  Operation,
  rpc,
  scValToNative,
  TransactionBuilder,
} from "@stellar/stellar-sdk";
import type { Network } from "../sdk/src/index.ts";

export interface DemoNetwork extends Network {
  friendbot: string;
}

export const NETWORKS: Record<string, DemoNetwork> = {
  local: {
    rpcUrl: "http://localhost:8000/rpc",
    networkPassphrase: Networks.STANDALONE,
    friendbot: "http://localhost:8000/friendbot",
  },
  testnet: {
    rpcUrl: "https://soroban-testnet.stellar.org",
    networkPassphrase: Networks.TESTNET,
    friendbot: "https://friendbot.stellar.org",
  },
};

export async function fundedAccount(network: DemoNetwork): Promise<Keypair> {
  const account = Keypair.random();
  const response = await fetch(`${network.friendbot}?addr=${account.publicKey()}`);
  if (!response.ok) throw new Error(`Friendbot refused: ${await response.text()}`);
  return account;
}

/** Uploads the contract and deploys one instance that uses XLM. */
export async function deploy(network: DemoNetwork, account: Keypair, wasmPath: URL): Promise<string> {
  const server = new rpc.Server(network.rpcUrl, { allowHttp: network.rpcUrl.startsWith("http://") });
  const token = Asset.native().contractId(network.networkPassphrase);
  if (!(await exists(server, token))) {
    await submit(server, network, account, Operation.createStellarAssetContract({ asset: Asset.native() }));
  }

  const wasm = await readFile(wasmPath);
  const uploaded = await submit(server, network, account, Operation.uploadContractWasm({ wasm }));
  const wasmHash = scValToNative(uploaded.returnValue!) as Uint8Array;
  const tx = await contract.Client.deploy(
    { token },
    {
      ...network,
      ...contract.basicNodeSigner(account, network.networkPassphrase),
      allowHttp: network.rpcUrl.startsWith("http://"),
      publicKey: account.publicKey(),
      wasmHash,
    },
  );
  const sent = await tx.signAndSend();
  return sent.result.options.contractId;
}

async function exists(server: rpc.Server, contractId: string): Promise<boolean> {
  try {
    await server.getContractInstance(contractId);
    return true;
  } catch {
    return false;
  }
}

async function submit(
  server: rpc.Server,
  network: DemoNetwork,
  account: Keypair,
  operation: ReturnType<typeof Operation.uploadContractWasm>,
): Promise<rpc.Api.GetSuccessfulTransactionResponse> {
  const source = await server.getAccount(account.publicKey());
  const draft = new TransactionBuilder(source, {
    fee: "100000",
    networkPassphrase: network.networkPassphrase,
  })
    .addOperation(operation)
    .setTimeout(60)
    .build();
  const tx = await server.prepareTransaction(draft);
  tx.sign(account);
  const { hash } = await server.sendTransaction(tx);
  const result = await server.pollTransaction(hash, { attempts: 60 });
  if (result.status !== rpc.Api.GetTransactionStatus.SUCCESS) {
    throw new Error(`Transaction ${hash} ended as ${result.status}`);
  }
  return result;
}
