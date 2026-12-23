import type { ClientEvmSigner } from "@x402/evm";
import type { EvmWallet, SolanaAgentKit } from "solana-agent-kit";
import { privateKeyToAccount } from "viem/accounts";
import { BiqError } from "./errors.js";

/**
 * Adapt the kit's `evmWallet` slot (ethers-style `_signTypedData(domain, types, message)`) to the
 * signer shape @x402/evm expects. ethers derives the primary type itself and rejects an explicit
 * EIP712Domain entry, so that entry is removed.
 */
export function evmWalletToSigner(wallet: EvmWallet): ClientEvmSigner {
  const sign = wallet._signTypedData;
  if (typeof sign !== "function") {
    throw new BiqError("BAD_CONFIG", "agent.evmWallet has no _signTypedData; EIP-3009 payments need typed-data signing");
  }
  if (!/^0x[0-9a-fA-F]{40}$/.test(wallet.address)) throw new BiqError("BAD_CONFIG", "agent.evmWallet.address is not a 0x address");
  return {
    address: wallet.address as `0x${string}`,
    async signTypedData({ domain, types, message }) {
      const { EIP712Domain: _omit, ...rest } = types as Record<string, unknown>;
      const sig = await sign.call(wallet, domain, rest, message);
      if (typeof sig !== "string" || !/^0x[0-9a-fA-F]+$/.test(sig)) throw new BiqError("BAD_CONFIG", "evmWallet returned an invalid signature");
      return sig as `0x${string}`;
    },
  };
}

/**
 * Pick the Base payer, in order: an explicit signer, the agent's `evmWallet`, then the agent's
 * `config.ETHEREUM_PRIVATE_KEY`. Returns undefined when none is set (free resources still work).
 */
export function resolveSigner(explicit: ClientEvmSigner | undefined, agent?: Pick<SolanaAgentKit, "evmWallet" | "config">): ClientEvmSigner | undefined {
  if (explicit) return explicit;
  if (agent?.evmWallet) return evmWalletToSigner(agent.evmWallet);
  const pk = agent?.config?.ETHEREUM_PRIVATE_KEY;
  if (pk) {
    const hex = pk.startsWith("0x") ? pk : `0x${pk}`;
    if (!/^0x[0-9a-fA-F]{64}$/.test(hex)) throw new BiqError("BAD_CONFIG", "config.ETHEREUM_PRIVATE_KEY is not a 32-byte hex key");
    return privateKeyToAccount(hex as `0x${string}`);
  }
  return undefined;
}
