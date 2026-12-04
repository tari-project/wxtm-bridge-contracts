## Commands Examples

### **Scripts:**

#### **Deploy**

`npx hardhat lz:deploy`
`yarn hardhat lz:deploy --tags wXTMController`

#### **Upgrade wXTMBridge or wXTMController**

The deploy scripts only deploy new proxies. For a proxy that is already recorded they deploy nothing: wXTM is left
alone, and wXTMBridge/wXTMController are only checked (upgraded and set up). Upgrades go through this task:

1. `npx hardhat --network mainnet upgrade-calldata:wxtm --contract wXTMController --deploy-implementation` deploys the
   CREATE2 implementation (same salt as the deploy scripts) from the deployer and prints the `upgradeAndCall`
   transaction for the ProxyAdmin owner to sign.
2. After it is executed, `npx hardhat --network mainnet upgrade-calldata:wxtm --contract wXTMController --check`
   verifies the upgrade and records it in `deployments/mainnet`.

**Before signing**, a second person first confirms that the printed commit is the reviewed one: the commit recorded in
the reviewed PR, and on the protected default branch (`git fetch && git merge-base --is-ancestor <commit>
origin/development`; the task also prints the remote branches containing it). A reproducible build of an unreviewed
commit proves nothing. Then they check out that commit (ideally in the SEC-06 reproducible build image) and run the
task in print mode (no flags, read-only; it compiles first and needs no deployer key) against the same network, and
confirm the same commit, init-code hash, CREATE2 factory/salt and implementation address, and calldata; that the
implementation has the compiled code (the task refuses otherwise); and that the admin and the guardian Safe (its
owners and threshold) match the published addresses. Only then sign.

#### **Redeploy wXTM on Sepolia (SEC-65, dev only)**

The Sepolia stack in `deployments/sepolia-testnet-legacy` is retired: its token and controller are upgraded only by a
key we no longer hold. Its records are kept there for reference; no deploy or export script treats that folder as a network (it has
no `.chainId`), and only the storage-layout test still reads it (upgrade compatibility of the old implementations). The redeploy (2026-12-04) followed the steps below; its records are in `deployments/sepolia-testnet`
(addresses under Deployments below), so a rerun of the deploy scripts only checks them. `hardhat.config.ts` sets the Sepolia admin (dev admin Safe `0x7dC6…eE47`, 2 of 3), guardian
(dev guardian Safe `0xA37f…fB8B`, 1 of 3) and minters (dev small-mint Safe `0x6776…0c54`, large-mint Safe
`0x64fa…609f`).

1. The dev admin Safe and the dev guardian Safe exist on Sepolia: both need a fresh `dev-safe.mjs create` there
   (infra `docs/SAFE_SIGNERS.md`, SEC-65). The controller and bridge deploys refuse to run without the guardian.
2. From a clean environment (README, "Toolchain and deploy environment"), with `SEPOLIA_RPC_URL`, `ETHERSCAN_API_KEY`
   and `MNEMONIC` set to a throwaway deployer (`KMS_KEY_ID` and `PRIVATE_KEY` unset). Generate it for this deploy,
   fund its first address from a Sepolia faucet, and discard it afterwards: it gets no role. It must not be a
   `wxtm-dev-safe-signer` key (the guardian's owners: `getGuardian` refuses it). Deploy in this order, never with
   `--reset`:

   ```bash
   npx hardhat lz:deploy --networks sepolia-testnet --tags wXTM
   npx hardhat lz:deploy --networks sepolia-testnet --tags wXTMController
   npx hardhat lz:deploy --networks sepolia-testnet --tags wXTMBridge
   ```

   Each prints the proxy and implementation and verifies the implementation on Etherscan. If verification failed,
   rerun it with `npx hardhat verify --network sepolia-testnet <implementation> [constructor args]` (wXTM's one
   argument is the LayerZero endpoint `0x6EDCE65403992e310A62460808c4b910D972f10f`). A rerun of a deploy only checks
   what is already recorded. Each proxy gets a new ProxyAdmin at its own salt's CREATE2 address, owned by the admin Safe:
   wXTM `0xdb675FbFa8029A744531e5B2c2052939E8bfA277`, the controller `0x0AD800bab01fF6aa9C5c659cDEA7263ff33BD15b`,
   the bridge `0x58ba3e8EDe564CbC0E8Fa2D381bF1Ae7b5Cf12C0`. The `DefaultProxyAdmin` record names only the last one saved; the `cast admin <proxy>` checks confirm each.

3. The admin Safe grants the token's minter role to the controller, the only role the initialisers do not set,
   from the infra repo's `scripts/dev-safe`:

   ```bash
   DATA=$(cast calldata 'grantRole(bytes32,address)' $(cast keccak MINTER_ROLE) <wXTMController>)
   node dev-safe.mjs exec admin <sepolia rpc url> alias/wxtm-dev-safe-signer-1 <wXTM> "$DATA"
   ```

4. On-chain checks, with `export ETH_RPC_URL=<sepolia rpc url>`:
   - `cast call <c> 'paused()(bool)'` is `false` for the controller and the bridge.
   - `cast call <c> 'hasRole(bytes32,address)(bool)' <role> <account>`: the admin Safe holds `DEFAULT_ADMIN_ROLE`
     (`0x00…00`) on wXTM, the controller and the bridge; the guardian holds `$(cast keccak PAUSER_ROLE)` on the
     controller and the bridge; the small-mint Safe holds only `$(cast keccak LOW_MINTER_ROLE)` and the large-mint
     Safe only `$(cast keccak HIGH_MINTER_ROLE)` on the controller; the controller holds `$(cast keccak MINTER_ROLE)`
     on wXTM. The deployer, the dev proposer key `0x554498c7f1751942D7714aee6Fec976bf4BB72bB` and
     `0x226F0e896a78A1848e4Fa25ce901108F0d61c7f3` hold none of these anywhere.
   - `cast logs --address <c> --from-block <deploy block> 'RoleGranted(bytes32,address,address)'` on each of the
     three lists only the grants above, so the controller is wXTM's only minter.
   - Every ProxyAdmin is owned by the admin Safe: `cast call $(cast admin <proxy>) 'owner()(address)'` for each of
     the three proxies, and `wXTM`'s `owner()` is the admin Safe.
   - The infra repo's `scripts/check-controller-roles.sh` against the new controller, with the addresses above.
5. Commit the new `deployments/sepolia-testnet` records, then `npm run export-deployments-sepolia` and commit the
   package's `deployments.json` (its mainnet entries must not change). Release the package and repoint dev (SEC-65
   phase 2).

#### **Verify**

`npx hardhat run scripts/verify.ts --network sepolia-testnet`

#### **Set Peers - Create Connections Between Contracts**

Cross-chain is disabled and a peer is a second mint authority: read the README section "Cross-chain (LayerZero) is
disabled" before wiring anything.

`npx hardhat lz:oapp:wire --oapp-config layerzero.config.ts`
Setup info: https://docs.layerzero.network/v2/developers/evm/technical-reference/simple-config

#### **Ineract With Smartcontract**

`make call ARGS="--network sepolia"`

#### **Tests**

`npm run test:hardhat`
`npm run test:forge` || `forge test`

#### **Export Fresh Deployments**

`npm run export-deployments-mainnet`
`npm run export-deployments-sepolia`
`npm run export-deployments-base-sepolia`

### **LzEndpointId:**

SEPOLIA_V2_TESTNET = 40161
BASESEP_V2_TESTNET = 40245

### **ChainIds**

Sepolia: 11155111
Base Sepolia: 84532

### **Deployments**

Sepolia (SEC-65 redeploy, `deployments/sepolia-testnet`): wXTM 0x680E2DAe47cD59980aEeD18b2e8F4A195A6b3704, wXTMController
0x311967e953927A5db78832819Ec8eb8f09999128, wXTMBridge 0x54677B9F0EbFFB1531B52D83fE50a1F6Cb50dC83 (start block 12269837).
The retired Sepolia stack (records in `deployments/sepolia-testnet-legacy`): wXTM 0xcBe79AB990E0Ab45Cb9148db7d434477E49b7374,
wXTMController 0x31999d652476b9e2ef4DEbA560CD39b9Af1AccA5, wXTMBridge 0x4F31d7FC63FdBcfC119F9A0C0549150B00C356e8 (start
block 9010652).
The earlier testnet bridge 0x52610316B50238d0f6259691762179A3d8E87908 is retired: it has no deployment record and is not in the package.

### **Using Interactions Scripts**

#### **Prerequisites**

Ensure your `.env` file contains the required variables -> check `.env.example`.

#### **Simulation (dry-run, no on-chain execution)**

```bash
make simulateBridgeWithAuth
```

This runs the script against the network without broadcasting transactions. Useful for testing script logic and estimating gas costs.

In Makefile you can modify the RPC URL to target different blockchains:

```bash
# Simulate on Sepolia network
simulateBridgeWithAuth:
	@forge script scripts/solidity/Interactions.s.sol:ExecWithAuth --rpc-url $(SEPOLIA_RPC_URL) -vvvv

# Simulate on Mainnet
simulateBridgeWithAuth:
	@forge script scripts/solidity/Interactions.s.sol:ExecWithAuth --rpc-url $(MAINNET_RPC_URL) -vvvv
```

**Verbosity levels:**

- `-vvvv` - Full logs including stack traces
- `-vvv` - Detailed execution traces
- `-vv` - Function calls only
- `-v` - Basic output

#### **Broadcast (actual on-chain execution)**

```bash
# Local anvil
make bridgeWithAuth

# Sepolia testnet
make bridgeWithAuth ARGS="--network sepolia"

# Base Sepolia testnet
make bridgeWithAuth ARGS="--network base_sepolia"
```

Network configuration is determined by the RPC URL in your `.env` file. No changes to `hardhat.config.ts` are required for Makefile scripts.

#### **Available Commands**

| Command                       | Description                    | Script         |
| ----------------------------- | ------------------------------ | -------------- |
| `make call`                   | Call proxy contract            | `CallProxy`    |
| `make setPeer`                | Set peer configuration         | `SetPeer`      |
| `make setMinter`              | Set minter role                | `SetMinter`    |
| `make bridge`                 | Send tokens (standard)         | `SendTokens`   |
| `make bridgeWithAuth`         | Send tokens with EIP-3009 auth | `ExecWithAuth` |
| `make simulateBridgeWithAuth` | Dry-run bridge with auth       | `ExecWithAuth` |

#### **Creating Custom Simulation Targets**

To add a new simulation target, add to Makefile:

Write your script in `scripts/solidity/Interactions.s.sol` as:

```solidity
contract YourScript is Script {...}
```

```bash
simulateYourScript:
	@forge script scripts/solidity/Interactions.s.sol:YourScript --rpc-url $(YOUR_RPC_URL) -vvvv
```

To convert any broadcast command to simulation, remove `--broadcast` and `--verify` flags from `NETWORK_ARGS`.
