# Changelog

## 0.3.0

Built and published by `.github/workflows/npm-publish.yml` (renamed from `publish.yml`) from the tag `@tari-project/wxtm-bridge-contracts@v0.3.0`, with npm provenance. This is a minor bump because the release breaks consumers, so `^0.2.x` ranges do not pick it up.

### Breaking changes

- **Sepolia (11155111) wXTM entries are the SEC-65 redeploy.** `wXTM` `0x680E2DAe47cD59980aEeD18b2e8F4A195A6b3704`, `wXTMController` `0x311967e953927A5db78832819Ec8eb8f09999128` and `wXTMBridge` `0x54677B9F0EbFFB1531B52D83fE50a1F6Cb50dC83` (deployed at block 12269837), with their proxies and implementations, administered by the dev admin Safe. The stack 0.2.x shipped (`wXTM` `0xcBe79AB990E0Ab45Cb9148db7d434477E49b7374`, `wXTMController` `0x31999d652476b9e2ef4DEbA560CD39b9Af1AccA5`, `wXTMBridge` `0x4F31d7FC63FdBcfC119F9A0C0549150B00C356e8`) is retired: its token and controller are upgraded only by a key we no longer hold (SEC-49, SEC-65). A Sepolia consumer moves to the new contracts with this version; balances, pending unwraps and history stay on the old ones, and the new bridge's unwrap nonces start again at 0. Mainnet entries are unchanged.
- **Base Sepolia (84532) wTARI entries are the SEC-66 redeploy.** `wTARI` `0x9C41A5df1fE882B0c6Cbdd9Bb311E17b7dec503F`, `wTARIController` `0xe191fdF3CBCb8a9cd20cC1D876cF0b8ac452F52D` and `wTARIBridge` `0xc7FfD4109D95f930f2277f3a1814cb65Db3F5FE7` (`wTARIBridgeStartBlock` 68130631), with their implementations, administered by the dev admin Safe and paused only by the dev wTARI guardian Safe `0xEfaB5cFdB3F718a8D1a691C2d8b073c8841084F1`. The stack 0.2.1 shipped (`wTARI` `0x6602DF44Fbe038E0aaB2Ad7994Fc4e3e160E544E`, `wTARIController` `0xDc9A42Fb12Ff0De7ac26E688AB47011Fea8cD452`, `wTARIBridge` `0x8b21F505d9c0CeAb12A3a72Df4f808BaE9ef4F1a`, `wTARIBridgeStartBlock` 59577684) is retired, except `wTARIProxyAdmin` `0x0CcfA16ADF63323972116f1363Ecb99439A74b8F`, which both stacks share (same CREATE2 address and owner, the dev admin Safe), so it stays unchanged: it predates the SEC-41 wTARI changes and the SEC-18 pause, so its token is not at the current source's CREATE2 address. A Base Sepolia consumer moves to the new contracts with this version; balances, pending unwraps and history stay on the old ones, and the new bridge's unwrap nonces start again at 0.
- **Base Sepolia (84532) has no wXTM entries any more, only wTARI.** Removed: `wXTM`, `wXTMController`, their proxies and implementations, and `DefaultProxyAdmin`. 0.2.0 and 0.2.1 also shipped `wXTMBridge` `0x52610316B50238d0f6259691762179A3d8E87908`, a retired testnet bridge with no deployment record. The bridge doesn't use the Base Sepolia wXTM stack, and its admin keys are not ours (SEC-49).
- **`WxtmChain` no longer includes 84532.** It is now `1 | 11155111`. `getDeployments(84532)` returns `Partial<Deployments>`, with `wXTM`, `wXTMBridge` and `wXTMController` undefined. Code that reads any of them as an address for 84532 no longer compiles.
- **A union chain id gets `Partial<Deployments>`.** A caller passing a union such as `1 | 84532` to `getDeployments` does not match the `WxtmChain` overload, so it gets `Partial<Deployments>`: `wXTM`, `wXTMBridge` and `wXTMController` become optional.
- **`DefaultProxyAdmin` changed on Ethereum and Sepolia, and is removed on Base Sepolia.** 0.2.0 and 0.2.1 shipped LayerZero's `DefaultProxyAdmin` instead of ours:
  - mainnet: `0x67d3d893ce36D9628B82Be2860Cd5c021227B3bE` (was `0x87D8Ee0bAe7d352bc05C90B2d3fA3467D6c2357b`);
  - Sepolia: `0x58ba3e8EDe564CbC0E8Fa2D381bF1Ae7b5Cf12C0`, the SEC-65 bridge's ProxyAdmin (was `0xe4BA40cF8A8B9d0FefC76Dc594A58AEDa574Cb45`); the new wXTM and controller each have their own ProxyAdmin, which the package does not list;
  - Base Sepolia: removed (was `0xa78A78a13074eD93aD447a26Ec57121f29E8feC2`); the Base Sepolia wTARI contracts use `wTARIProxyAdmin`.
- **The 209 LayerZero keys are removed from `deployments.json`.** These were endpoints, libraries, executors and their proxy admins.
- **The `.ts` sources and `tsconfig.json` are no longer shipped.** The package contains only the compiled `.js` and `.d.ts` files, `deployments.json`, the README and this changelog.

### Changes

- The publish workflow is now `.github/workflows/npm-publish.yml`. A read-only job builds and packs the tarball. A second job, which installs nothing, checks the packed name, version and `deployments.json` against the tag and the committed file. A third job publishes exactly that tarball. The npm trusted publisher must be switched to the new file before the PR that adds it is merged, so the old `publish.yml` on earlier tags and commits can no longer publish through OIDC. The package's npm publishing access must also be set to require two-factor authentication and disallow tokens, so that only the trusted publisher can publish. Consumers should pin exact versions, run `npm audit signatures`, and confirm that the provenance attestation exists and names this repository, `.github/workflows/npm-publish.yml` and a `refs/tags/@tari-project/wxtm-bridge-contracts@v*` ref (see the README).
- `package.json` sets `"gypfile": false`, so npm never infers an `install` script (`node-gyp rebuild`) from a `binding.gyp` in the package.
- `deployments.json` now holds exactly the records committed in `deployments/<network>/*.json`, plus `wTARIBridgeStartBlock`. The build checks this before packing.

After publishing, the owner deprecates the earlier versions:

```sh
npm deprecate '@tari-project/wxtm-bridge-contracts@<0.3.0' 'wrong DefaultProxyAdmin and LayerZero entries; upgrade to >=0.3.0'
```

## 0.2.1 (2026-11-17)

Tag `@tari-project/wxtm-bridge-contracts@v0.2.1` (`d9970ce`), published with npm provenance.

- Adds the Base Sepolia (84532) wTARI entries: `wTARI`, `wTARIController`, `wTARIBridge`, their proxies and implementations, `wTARIProxyAdmin` and `wTARIBridgeStartBlock` 59577684.

## 0.2.0 (2026-11-10)

Published by hand, without provenance, and not tagged at publish time. Its contents are byte-identical to `a72ea382c8a0183fa736e8b19f42592a3995e3dd` (`development` when it was published). It is tagged afterwards as `release/wxtm-bridge-contracts-0.2.0` on that commit. That name deliberately does not match the publish workflow's tag pattern, so the tag cannot trigger a publish run.

- Adds the wTARI types and `getWtariChains()`; `getDeployments()` returns the optional wTARI fields.
