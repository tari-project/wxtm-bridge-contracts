# Changelog

## Unreleased

### Breaking changes

- **Sepolia (11155111) has no wXTM entries until the SEC-65 redeploy is exported.** Removed: `wXTM`, `wXTMController`, `wXTMBridge`, their proxies and implementations, and `DefaultProxyAdmin`. That stack is retired: its token and controller are upgraded only by a key we no longer hold (SEC-49, SEC-65). The release that ships the redeploy (SEC-65 phase 2) adds the new Sepolia addresses back.
- **`WxtmChain` no longer includes 11155111.** It is now `1`. `getDeployments(11155111)` returns `Partial<Deployments>`, with `wXTM`, `wXTMBridge` and `wXTMController` undefined, until phase 2 restores both.

## 0.3.0

Built and published by `.github/workflows/npm-publish.yml` (renamed from `publish.yml`) from the tag `@tari-project/wxtm-bridge-contracts@v0.3.0`, with npm provenance. This is a minor bump because the release breaks consumers, so `^0.2.x` ranges do not pick it up.

### Breaking changes

- **Base Sepolia (84532) has no wXTM entries any more, only wTARI.** Removed: `wXTM`, `wXTMController`, their proxies and implementations, and `DefaultProxyAdmin`. 0.2.0 and 0.2.1 also shipped `wXTMBridge` `0x52610316B50238d0f6259691762179A3d8E87908`, a retired testnet bridge with no deployment record. The bridge doesn't use the Base Sepolia wXTM stack, and its admin keys are not ours (SEC-49).
- **`WxtmChain` no longer includes 84532.** It is now `1 | 11155111`. `getDeployments(84532)` returns `Partial<Deployments>`, with `wXTM`, `wXTMBridge` and `wXTMController` undefined. Code that reads any of them as an address for 84532 no longer compiles.
- **A union chain id gets `Partial<Deployments>`.** A caller passing a union such as `1 | 84532` to `getDeployments` does not match the `WxtmChain` overload, so it gets `Partial<Deployments>`: `wXTM`, `wXTMBridge` and `wXTMController` become optional.
- **`DefaultProxyAdmin` changed on Ethereum and Sepolia, and is removed on Base Sepolia.** 0.2.0 and 0.2.1 shipped LayerZero's `DefaultProxyAdmin` instead of ours:
  - mainnet: `0x67d3d893ce36D9628B82Be2860Cd5c021227B3bE` (was `0x87D8Ee0bAe7d352bc05C90B2d3fA3467D6c2357b`);
  - Sepolia: `0x9955F709e17c7476904CaF3229061db938CE71Bf` (was `0xe4BA40cF8A8B9d0FefC76Dc594A58AEDa574Cb45`);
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
