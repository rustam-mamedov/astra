import { concat, getAddress, getContractAddress, keccak256, pad, toHex, type Hex } from "viem";
import type { Address } from "../types.js";
import { CONTRACTS } from "./constants.js";

/**
 * Deposit-wallet address derivation. The wallet is a CREATE2 proxy deployed by
 * the factory with salt `keccak256(abi.encode(factory, bytes32(signer)))`. Wallets created since
 * 2026-06-29 are ERC-1967 **beacon** proxies; older ones are **UUPS** proxies of a fixed implementation.
 * Init code reproduced from `polymarket_client` 0.11.0 (`wallet.py`), golden-tested.
 */

const BEACON_PREFIX_BASE = 0x6100523d8160233d3973n;
const BEACON_CONST3 = "0x60195155f3363d3d373d3d363d602036600436635c60da";
const BEACON_CONST2 = "0x1b60e01b36527fa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6c";
const BEACON_CONST1 = "0xb3582b35133d50545afa5036515af43d6000803e604d573d6000fd5b3d6000f3";

const UUPS_PREFIX_BASE = 0x61003d3d8160233d3973n;
const UUPS_CONST2 = "0x5155f3363d3d373d3d363d7f360894a13ba1a3210667c828492db98dca3e2076";
const UUPS_CONST1 = "0xcc3735a920a3ca505d382bbc545af43d6000803e6038573d6000fd5b3d6000f3";

export type DepositWalletKind = "beacon" | "uups";

/** `abi.encode(address factory, bytes32 walletId)` with `walletId = bytes32(uint256(uint160(signer)))`. */
function walletArgs(signer: Address, factory: Address): Hex {
  return concat([pad(factory.toLowerCase() as Hex), pad(signer.toLowerCase() as Hex)]);
}

/** 10-byte prefix: base + (args length << 56). */
function prefix(base: bigint, argsLen: number): Hex {
  return toHex(base + (BigInt(argsLen) << 56n), { size: 10 });
}

export interface DeriveOptions {
  factory?: Address;
  beacon?: Address;
  implementation?: Address;
}

export function deriveDepositWallet(signer: Address, kind: DepositWalletKind, opts: DeriveOptions = {}): Address {
  const factory = opts.factory ?? CONTRACTS.depositWalletFactory;
  const args = walletArgs(getAddress(signer), factory);
  const argsLen = (args.length - 2) / 2;
  const initCode =
    kind === "beacon"
      ? concat([
          prefix(BEACON_PREFIX_BASE, argsLen),
          (opts.beacon ?? CONTRACTS.depositWalletBeacon).toLowerCase() as Hex,
          BEACON_CONST3,
          BEACON_CONST2,
          BEACON_CONST1,
          args,
        ])
      : concat([
          prefix(UUPS_PREFIX_BASE, argsLen),
          (opts.implementation ?? CONTRACTS.depositWalletImplementation).toLowerCase() as Hex,
          "0x6009",
          UUPS_CONST2,
          UUPS_CONST1,
          args,
        ]);
  return getContractAddress({
    opcode: "CREATE2",
    from: factory,
    salt: keccak256(args),
    bytecodeHash: keccak256(initCode),
  });
}

/** Both candidate addresses of a signer — the one with code on-chain (or the configured one) is used. */
export function depositWalletCandidates(signer: Address, opts: DeriveOptions = {}): Record<DepositWalletKind, Address> {
  return { beacon: deriveDepositWallet(signer, "beacon", opts), uups: deriveDepositWallet(signer, "uups", opts) };
}

/** Which kind `wallet` is for `signer`, or `null` when it is not the signer's deposit wallet. */
export function classifyDepositWallet(
  signer: Address,
  wallet: Address,
  opts: DeriveOptions = {},
): DepositWalletKind | null {
  const w = getAddress(wallet);
  const c = depositWalletCandidates(signer, opts);
  if (w === c.beacon) return "beacon";
  if (w === c.uups) return "uups";
  return null;
}
