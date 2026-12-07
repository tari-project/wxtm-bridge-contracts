# wTARI internal review checklist (per chain)

Copy this file to `deployments/<network>/wtari-review-checklist.md` after `deploy:wtari` and fill it in. One copy per chain.

| Field                          | Value                                                                                       |
| ------------------------------ | ------------------------------------------------------------------------------------------- |
| Chain id / network             | 84532 / base-sepolia-testnet                                                                |
| Package version                | 0.2.1                                                                                       |
| wTARI (proxy / impl)           | `0x6602DF44Fbe038E0aaB2Ad7994Fc4e3e160E544E` / `0x32372fFC8aC383FdF183d79165774489dFFC85a7` |
| wTARIController (proxy / impl) | `0xDc9A42Fb12Ff0De7ac26E688AB47011Fea8cD452` / `0x2169d22b201b159514D7EedeD01023B6Bc7F533B` |
| wTARIBridge (proxy / impl)     | `0x8b21F505d9c0CeAb12A3a72Df4f808BaE9ef4F1a` / `0x8898570a52f02EEC155A9a4a20BcEf94f83D019C` |
| wTARIBridgeStartBlock          | 59577684                                                                                    |
| wTARIProxyAdmin                | `0x0CcfA16ADF63323972116f1363Ecb99439A74b8F`                                                |
| mint-low Safe                  | `0x6776eBB11d9d698F1B2A1DF8e89Aa4C08EB30c54`                                                |
| mint-high Safe                 | `0x64fa0cE14B9718fAF62648ab574970A3611D609f`                                                |
| proxy-admin Safe               | `0x7dC62F92f5D722BE995309Eb34A9BFF2eC25eE47`                                                |
| Guardian Safe                  | not created, zero placeholder                                                               |
| Ootle HRP                      | `otl_esm_`                                                                                  |
| Reviewed commit                |                                                                                             |
| Reviewer / date                | not reviewed yet                                                                            |

## Trust root

The proxy-admin Safe is the **sole trust root** for this chain: it owns `wTARIProxyAdmin` (can upgrade all three proxies), holds `DEFAULT_ADMIN_ROLE` on wTARI, wTARIController and wTARIBridge (can grant any role, set the low-tier daily budget and unpause), is the wTARI OApp owner, and is its LayerZero delegate. It must be a high-threshold Safe (`check:wtari` requires a threshold of at least 2 and a Safe different from both mint Safes). On production chains its owners must be plain keys and must not overlap mint Safe owners.

The deployer never holds any power: wTARI is initialized with the proxy-admin Safe as owner, LayerZero delegate and `DEFAULT_ADMIN_ROLE` from its first block, and both controller and bridge are initialized with the Safes directly. Only the guardian Safe receives `PAUSER_ROLE`; the admin Safe alone can unpause.

## Record the bridge start block

`check:wtari` prints `wTARIBridge proxy creation block (bridgeStartBlock): N`, read from the proven creation transaction. Commit it as `"bridgeStartBlock": N` to `deploy/wtari/<chainId>.json`. From then on `check:wtari` fails if it differs, `export-deployments` writes wTARI keys only when it is set and equal to the proven block (and for an already exported set, equal to the exported `wTARIBridgeStartBlock`), and `verify:wtari-package` requires the package value to equal it.

- [ ] `bridgeStartBlock` committed to `deploy/wtari/<chainId>.json` from `check:wtari`'s output (commit: )

## Post-deploy Safe transaction

Because only the proxy-admin Safe is wTARI admin, `deploy:wtari` cannot grant the controller `MINTER_ROLE`. It first runs the full check in pre-grant mode (only that grant may be missing, and `totalSupply()` must be 0), then prints the pending transaction (to = wTARI proxy, value 0, data = `grantRole(MINTER_ROLE, wTARIController)`) and finishes.

Before any Safe owner signs, a Safe signer runs `npm run check:wtari -- --chain <chainId> --pre-grant`, ideally on a second machine, and it must pass. After the Safe executes the transaction, run `check:wtari` without `--pre-grant`; it fails until the grant exists.

`check:wtari --pre-grant` prints the expected transaction only after the whole check passed: to, value 0, data, operation 0 (CALL), safeTxGas / baseGas / gasPrice 0, gasToken and refundReceiver 0x0, a decoded description, and with `--safe-nonce <n>` its EIP-712 `safeTxHash`. It is computed from the CREATE2-proven addresses rather than from deployment records.

- [ ] `check:wtari --pre-grant` passed on a Safe signer's machine, using its own RPC, before signing (who / when / RPC: )
- [ ] The queued Safe transaction matches the printed one in every field: `to`, `value` 0, `data`, `operation` 0 (CALL), and the zero `safeTxGas`, `baseGas`, `gasPrice`, `gasToken` and `refundReceiver` (checked by: )
- [ ] With `--safe-nonce <n>` (the Safe's current nonce; the tasks warn if it is below the on-chain nonce), the printed Domain hash, Message hash and `safeTxHash` are shown. Each signer compares whichever of them the hardware wallet displays (checked by: )

- [ ] Pending `grantRole(MINTER_ROLE, wTARIController)` Safe transaction executed (Safe tx hash: )

## Checks

`check:wtari` is a deploy-time review. Rotating a mint Safe or any role, setting OFT peers or enforced options, or retiring the chain (revoking `MINTER_ROLE`) makes it fail by design; each such Safe operation needs its own review.

All on-chain reads go through the compiled ABIs at the CREATE2-proven addresses, never through
deployment-record ABIs. `check:wtari` also proves how every contract was created: it recomputes each record's
CREATE2 address from the compiled creation code, the fixed salts, the pinned LayerZero endpoint and the config
(initializer calldata built by the same function `deploy:wtari` uses), uses the original `_Proxy` constructor arguments for bridge and controller proxies recorded by the upgrade check, requires the CREATE2 factory to have
the deterministic-deployment-proxy code, and requires the creation transactions of all 7 wTARI records (the 3
proxies, the 3 implementations and `wTARIProxyAdmin`) to be successful (receipt status 1) calls to that
factory with exactly that salt and init code, whose transaction and receipt name the same block (number and
hash), which is the canonical block at that height and finalized (RPC `finalized` tag, or 64 confirmations if
the RPC does not support it); otherwise the check fails and must be re-run. `deploy:wtari` waits for its last
block to be finalized before running the check. The bridge's start block exported to the package
(`wTARIBridgeStartBlock`) comes from that proven transaction, and `export-deployments` writes the wTARI
entries (every record named `wTARI*`, as one set) only if `check:wtari` passes for new or changed addresses;
if that check fails, it still writes the other entries, keeps the previously exported (already-checked) wTARI
keys for that chain including `wTARIBridgeStartBlock` (or omits them if none were exported before), warns, and
exits non-zero. An unchanged, already exported wTARI set is kept without re-checking. Only the exact set of
wTARI record names `deploy:wtari` creates is exported; a partial set or any other `wTARI*` record counts as a
failed check. Before publishing, the `build` job of `.github/workflows/npm-publish.yml` runs `npm run
verify:wtari-package` (offline, no RPC). The package's `deployments.json` must exactly match the committed
`deployments/<network>/*.json` records of every network with a `.chainId`, with `wTARIBridgeStartBlock` as the
only extra key. So a chain whose export kept a last-good wTARI set (or omitted it) while different wTARI
records are committed blocks the release until it is exported successfully. Every chain with wTARI keys must
also have a config with a `bridgeStartBlock`, exactly that key set at the recomputed CREATE2 addresses, and a
`wTARIBridgeStartBlock` equal to the config's. The workflow runs only for release tags, and its separate
publish job runs in the `npm-publish` environment; the required GitHub and npm settings are listed in the
package README. It also checks: every immutable of the implementations is on an explicit allow-list checked
via its getter (`endpoint`, `decimalConversionRate == 10^(decimals - sharedDecimals)`, and both Ootle HRP
immutables through `ootleHrp()`); `name()` `WrappedTARI`, `symbol()` `wTARI`, `decimals()` 18; the EIP-712
domain (`WrappedTARI`, `1`, this chain id, the wTARI proxy); `totalSupply()` 0 while the controller lacks
`MINTER_ROLE` (printed afterwards).

- [ ] The wTARI contracts differ from their wXTM counterparts by names, the `wTARI` symbol, and only these intentional changes (`test/hardhat/cloneParity.test.ts` pins them):
  - wTARIController: a budget for `mintLowAmount` per fixed 24h window (`block.timestamp / 1 days`), not a rolling one, so up to 2x the limit can be minted across a window boundary (`lowMintDailyLimit`, set at initialize from `lowMintDailyLimit` in `deploy/wtari/<chainId>.json`, a decimal string of whole tokens, changeable by `DEFAULT_ADMIN_ROLE` via `setLowMintDailyLimit`, event `LowMintDailyLimitSet`, error `LowMintDailyLimitExceeded`).
  - wTARIBridge: constructor-fixed Ootle HRP (`otl_esm_` on Base Sepolia, `otl_` on Base mainnet), separator `1`, lowercase bech32 alphabet and encoder bounds (118..220 Esmeralda, 114..216 mainnet). These cover 64 key bytes, an optional 1..64-byte destination tag and six checksum characters. Checksum, canonical padding, and Ristretto key validation remain off-chain.
  - Both wTARI value paths use `whenOperational`, so a plain proxy upgrade stays closed until `initializeV2` completes; the wXTM paths use `whenNotPaused`.
  - wTARI uses its own `extensions/EIP3009V2.sol` (wXTM keeps the deployed `extensions/EIP3009.sol`): an authorization is valid only while `validAfter < block.timestamp < validBefore`; signatures are checked with OpenZeppelin `SignatureChecker`, so the signer may be an EOA or an ERC-1271 contract wallet, but only with a 65-byte (r, s, v) signature; the EIP-712 domain name is the token name `WrappedTARI`, not the symbol.
  - The Base Sepolia records describe the legacy deployment. Its token uses the EIP-712 domain name `wTARI`, an inclusive `validAfter` and EOA signatures only. Package release remains blocked until the deployment records and package export pass verification.
  - Integrators, our frontend included, must sign wTARI authorizations with `validAfter = 0` or `now` minus a margin (e.g. 60 s): with the strict bound, `validAfter = now` reverts with `EIP3009_AuthorizationNotYetValid` in a same-second block or with a fast clock.
- [ ] Initializers cannot be re-run (`wTARITest.test_initializers_cannot_be_rerun`, hardhat "initializers cannot be re-run").
- [ ] Proxy admin and implementation addresses recorded above (printed by `check:wtari`).
- [ ] `npm run check:wtari -- --chain <chainId>` passes. It checks:
  - mint-low, mint-high and proxy-admin Safes: official SafeProxy runtime code (v1.3.0 / v1.4.1 / v1.5.0 code hashes), an official Safe singleton and either no fallback handler or an official `CompatibilityFallbackHandler` for this chain (from `@safe-global/safe-deployments`; `ExtensibleFallbackHandler`, `TokenCallbackHandler`, any other contract and a slot with non-address bits are rejected), no modules, no transaction or module guard; mint Safes have the owners and threshold of the reference Ethereum Safes (hard-coded in `tasks/wtari.ts` per `referenceChainId`) and are two different Safes; the proxy-admin Safe has threshold >= 2 and is neither mint Safe;
  - `hasRole` grants match this chain's Safes and every role holder has code on this chain;
  - every `RoleGranted` ever emitted on wTARI, wTARIController and wTARIBridge since creation is for an expected (role, account) pair, even if later revoked, every expected pair is held, and `MINTER_ROLE` was granted exactly once, to the controller;
  - every mint (`Transfer` from address 0) on wTARI happened in a transaction whose receipt contains an `ExecutionSuccess` event from the mint-low or mint-high Safe (so relayed Safe executions pass);
  - neither the deployer (the `from` of the creation transaction, read from the chain) nor the current signer holds any role or ownership;
  - `wTARI.endpoint()` is the official LayerZero EndpointV2 for the chain's eid, and `wTARI.owner()`, `wTARIProxyAdmin.owner()` and that endpoint's `delegates(wTARI)` are the proxy-admin Safe;
  - wTARIBridge's `wTARI` and wTARIController's `wtari` storage slots (from the compiler storage layout) hold the wTARI proxy address;
  - `msgInspector()` and `preCrime()` are unset, and no `PeerSet` or `EnforcedOptionSet` event was ever emitted (logs from the creation block, read from the chain);
  - every proxy, the implementation at each proxy's EIP-1967 implementation slot, and the `wTARIProxyAdmin` at the proxies' admin slot have the compiled runtime bytecode (immutables masked);
  - `lowMintDailyLimit` equals the config's `lowMintDailyLimit`;
  - every proxy's EIP-1967 admin is `wTARIProxyAdmin` and its implementation matches the record.
- [ ] `mintLowAmount` / `mintHighAmount` are callable only by the respective Safe (`wTARITest.test_mint_*_only_by_*_safe`; on testnets also one real mint-low Safe transaction). The low-tier daily budget printed by `check:wtari` is the intended value.
  - Testnet evidence (recorded 2026-11-25, not a review): four real mint-low Safe executions on Base Sepolia by the bridge processor, mint-low Safe `0x6776eBB1…0c54` nonces 0–3: [`0x9d389e82…fa2f`](https://sepolia.basescan.org/tx/0x9d389e82e1d6825a0848dca3418984dcd660c0f795b7f08aa97fc90afee9fa2f) (2026-11-19), [`0x5f0917bf…f6ca`](https://sepolia.basescan.org/tx/0x5f0917bf830731cf2e46d282b545146943dba02349896c8c7fc8cf496d54f6ca) (2026-11-20), [`0x96eed815…3a69`](https://sepolia.basescan.org/tx/0x96eed815fc5a892553fb285da7fcd0851d8b717e77603493c87bee9e309b3a69) and [`0x5e500802…d08d`](https://sepolia.basescan.org/tx/0x5e50080241fcef6578ef94cda680e321460c5dc3d88b313b29cd2aa773d3d08d) (2026-11-24). The unit tests and the daily budget still need the reviewer's check.
- [ ] Guardian is configured as a nonzero official Safe with plain-key owners, no modules or guards, and no overlap with admin, mint Safes or deployer. Zero placeholders deliberately block deploy, check and upgrade actions until separately reviewed guardian Safe creation.
- [ ] Pause drill on a testnet: guardian pauses both contracts; both unwrap entry points and both controller mint entry points revert; an unrelated account cannot pause; the guardian cannot unpause; the admin unpauses both; normal mint and unwrap resume. Record the drill transaction hashes and reviewer in the deployment review.
- [ ] Precision: both bridge entry points reject values below 1000 tokens or not divisible by `1e12` before transferring or burning. No sub-micro-token remainder can be burned.
- [ ] Mint then burn emits `TokensUnwrapped` with nonce 0 and an `otl_esm_…` address (`wTARITest.test_mint_then_bridge_*`; on testnets also one real `bridgeToTariWithAuthorization`).
  - Testnet evidence (recorded 2026-11-25, not a review): a real `bridgeToTariWithAuthorization` of 1,000 wTARI from `0x2E822E89…C9D6` with a bridge allowance of 0, [`0xa0767017…7151`](https://sepolia.basescan.org/tx/0xa0767017c9578735b0b49df26d735f213e2fefd336f6cb92df7c63da58b87151) (block 63106876, status 1, bridge nonce 3). The receipt has wTARI `AuthorizationUsed`, the burn transfers and wTARIBridge `TokensUnwrapped`, and the Ootle bridge paid it out to the `otl_esm_…` address on 2026-11-25. The sender had been turned into an EIP-7702 smart account by MetaMask, which relayed the call (tx `to` is MetaMask's contract, not the bridge); the bridge still saw the account as `msg.sender`. The first unwrap on this chain (nonce 0, `bridgeToTari`) was [`0x9e5c1f24…5b0e`](https://sepolia.basescan.org/tx/0x9e5c1f2485d202e43139d5bb360c67350fc93aeb07948bc0b8797065dec05b0e) on 2026-11-20. The unit tests still need the reviewer's check.
- [ ] Logical burn identity is `(chainId, bridge contract, nonce)`. Raw log identity is separately checked as `(chainId, transaction hash, log index)`. Nonces start at 0 per bridge and remain continuous through an upgrade. wXTMBridge and wTARIBridge retain the same `TokensUnwrapped(address,string,uint256,uint256)` signature and argument order.
- [ ] Known: tokens transferred directly to wTARIBridge (not via `bridgeToTari*`) are stuck; there is no rescue function.
- [ ] Production chains (`"production": true`) were deployed with `KMS_KEY_ID` and an explicit RPC env var.
- [ ] All 7 contracts verified on the explorer (`verify:wtari`: 3 implementations, 3 proxies, `wTARIProxyAdmin`; an "already verified" contract counts only if its published compiler and contract name match) and token metadata submitted.

## Review an upgrade

From a committed checkout with the guardian Safe configured, run `npm run upgrade-calldata:wtari -- --chain <chainId> --contract <contractName>` with `wTARIBridge` or `wTARIController`. The command prints the implementation init-code hash, CREATE2 address and `ProxyAdmin.upgradeAndCall` transaction. If the implementation is missing, add `--deploy-implementation` to deploy it. If the creation transaction is still awaiting finality, rerun without the flag once it finalizes to print the calldata. Production upgrade commands require an explicit RPC URL. Implementation deployment also requires `KMS_KEY_ID`. Submit the upgrade separately through the proxy-admin Safe. After execution, `--check` requires the implementation, initializer version and expected roles to be present in finalized state. It rejects unexpected role grants in the proxy history. It also checks the compiled implementation bytecode, original proxy creation proof, token pointer and bridge nonce history before recording the upgrade. The original `_Proxy` records and start block remain unchanged. Review this output from the intended commit on an independent machine before signing.

- [ ] Both `initializeV2` calls run through the EIP-1967 ProxyAdmin. After a plain upgrade, minting and unwrapping remain disabled until the ProxyAdmin completes setup.
- [ ] Bridge nonce and token address, and controller roles, token address, `lowMintDailyLimit`, `lowMintWindow` and `lowMintedInWindow`, are preserved. Storage checks cover every recorded implementation; `FOUNDRY_PROFILE=wtari-fork forge test --fork-url <Base Sepolia RPC URL>` selects `wTARIUpgradeForkTest` on a local fork. Without a Base Sepolia fork, the test skips; the default Foundry suite does not select it.

## Adding a chain

A new chain needs `deploy/wtari/<chainId>.json` plus these pinned trust anchors:

- The chain must be listed by the pinned `@safe-global/safe-deployments` devDependency (exact version). If it is not, `deploy:wtari` and `check:wtari` refuse with `not an official Safe singleton on chain <chainId>`; the fix is bumping that devDependency, not a code change.
- The chain's LayerZero EndpointV2 must be pinned in `LZ_ENDPOINTS` in `tasks/wtari.ts`, keyed by eid with its chain id; otherwise both tasks refuse with `pin the endpoint for eid <eid> in tasks/wtari.ts`. The pin must agree with the exactly pinned `@layerzerolabs/lz-evm-sdk-v2`, and the config's `network.eid` must belong to the chain. This is a reviewed code change.
- Safes on a SafeProxy version other than v1.3.0 / v1.4.1 / v1.5.0 need their proxy runtime code hash added to `SAFE_PROXY_CODE_HASHES` in `tasks/wtari.ts`.

## Accepted residual risks

- Validate Ristretto keys off-chain before authorizing a burn. Passing contract validation does not establish a payable destination; backend deposit-to-mint, burn-to-release and refund behavior are not verified by this repository's tests.
- Reference mint Safe owners are compared by address only. Production admin owners and every guardian owner must be plain keys; mint Safe contract owners still require their own review.
- An explorer's "already verified" result is accepted when the published compiler version and contract name match ours; the full published source is not compared.
- A genuine SafeProxy can still have been set up through a setup-time delegatecall that leaves hidden owner state; `check:wtari` cannot see storage the Safe does not expose (R2-3).
- Once the Safe sets OFT peers, inbound LayerZero messages mint wTARI outside the controller's tiered limits. Any peer configuration is a proxy-admin Safe decision, and `check:wtari`'s guarantees end once peers exist (it fails on any `PeerSet`).
- After a failed export, the package may keep serving the older, checked wTARI set that a new deployment was meant to replace, until an export passes.
- `npm audit` reports axios 0.21.4 advisories under the pinned hardhat-deploy. It is dev tooling, and axios is not reached by the wTARI tasks (they use `fetch` and ethers).
- Each check trusts the single RPC it is given. Signers should use an independent RPC on the second machine.

## Recovery: CREATE2 address already taken

All deployment inputs are public, so anyone can deploy the same implementation or proxy to the deterministic address first, and hardhat-deploy then stops with "already deployed". `check:wtari` accepts a contract only if its record's creation transaction is a direct, successful call to the CREATE2 factory with exactly the expected salt and init code, so a contract a squatter created through another contract can never pass. If the squatted contract was not created by such a direct factory transaction, do not import its record: bump the salt version in `SALTS` in `tasks/wtari.ts` (e.g. `wTARI-v0.0.2`) and deploy again.

Signed off by (name, date):
