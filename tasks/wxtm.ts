import { execFileSync } from 'child_process'

import { getStorageUpgradeReport, withValidationDefaults } from '@openzeppelin/upgrades-core'
import { ethers } from 'ethers'
import { task, types } from 'hardhat/config'
import { HardhatRuntimeEnvironment } from 'hardhat/types'
import { mergeABIs } from 'hardhat-deploy/dist/src/utils'

import {
    EIP1967_ADMIN_SLOT,
    EIP1967_IMPLEMENTATION_SLOT,
    assertUpgraded,
    getAdmin,
    getGuardian,
    implementationOptions,
    slotAddress,
} from '../utils/admin'
import verify from '../utils/verify'

type Name = 'wXTMBridge' | 'wXTMController'

/** ProxyAdmin.upgradeAndCall calldata that upgrades `proxy` to `implementation` and runs initializeV2. */
export function upgradeCalldata(name: Name, proxy: string, implementation: string, admin: string, guardian: string) {
    const [signature, args] = {
        wXTMController: ['function initializeV2(address guardian)', [guardian]],
        wXTMBridge: ['function initializeV2(address admin, address guardian)', [admin, guardian]],
    }[name] as [string, string[]]
    const setup = new ethers.utils.Interface([signature]).encodeFunctionData('initializeV2', args)
    const data = new ethers.utils.Interface([
        'function upgradeAndCall(address proxy, address implementation, bytes data)',
    ]).encodeFunctionData('upgradeAndCall', [proxy, implementation, setup])
    return { setup, data }
}

type Args = { contract: string; deployImplementation: boolean; check: boolean }

// OpenZeppelin v5 Initializable's ERC-7201 slot (uint64 _initialized in the low bytes), and the reinitializer version
// initializeV2 sets.
export const INITIALIZABLE_SLOT = '0xf0c57e16840df040f15088dc2f81fe391c3923bec73e23a9662efc9c229c6a00'
// hardhat-deploy's default deterministic deployment factory (hardhat.config.ts sets no deterministicDeployment).
const CREATE2_FACTORY = '0x4e59b44847b379578588920ca78fbf26c0b4956c'
export const SETUP_VERSION: { [name in Name]: bigint } = { wXTMBridge: 102n, wXTMController: 12n }

/**
 * The upgrade-calldata:wxtm action; returns the transaction it prints (print mode). Exported so a test can run it
 * with its own named accounts.
 */
export async function upgradeCalldataAction(args: Args, hre: HardhatRuntimeEnvironment) {
    if (args.check && args.deployImplementation) {
        throw new Error('--check and --deploy-implementation are mutually exclusive')
    }
    if (!['wXTMController', 'wXTMBridge'].includes(args.contract)) {
        throw new Error('--contract must be wXTMController or wXTMBridge')
    }
    const name = args.contract as Name
    // Build from the current sources, so the printed commit is what the artifacts were compiled from.
    if (!args.check) await hre.run('compile')
    const admin = await getAdmin(hre)
    const guardianSafe = await getGuardian(hre, { deploying: args.deployImplementation })
    const { guardian } = guardianSafe
    const records = [name, `${name}_Implementation`, `${name}_Proxy`]
    const missing = []
    for (const record of records) if (!(await hre.deployments.getOrNull(record))) missing.push(record)
    if (missing.length > 0) {
        throw new Error(
            `Missing ${missing.map((record) => `deployments/${hre.network.name}/${record}.json`).join(', ')}: ` +
                `import the records of the deployed proxy first.`
        )
    }
    const proxy = await hre.deployments.get(name)
    const proxyAdmin = await slotAddress(hre, proxy.address, EIP1967_ADMIN_SLOT)
    const owner: string = await new ethers.Contract(
        proxyAdmin,
        ['function owner() view returns (address)'],
        hre.ethers.provider
    ).owner()
    if (owner.toLowerCase() !== admin.toLowerCase()) {
        throw new Error(
            `ProxyAdmin ${proxyAdmin} of ${name} is owned by ${owner}, not the configured admin ${admin}: ` +
                `transfer its ownership to the admin or fix namedAccounts.admin before signing anything.`
        )
    }
    const running = await slotAddress(hre, proxy.address, EIP1967_IMPLEMENTATION_SLOT)
    const initialized = BigInt(await hre.ethers.provider.getStorageAt(proxy.address, INITIALIZABLE_SLOT)) % 2n ** 64n
    if (!args.check && initialized >= SETUP_VERSION[name]) {
        // Once initializeV2 has run, another upgradeAndCall with it is certain to revert, whatever the proxy runs:
        // refuse before deploying anything, naming the failed checks if any.
        await assertUpgraded(hre, name, { address: proxy.address, implementation: running }, admin, guardian)
        throw new Error(`${name} ${proxy.address} already runs ${running} and is set up (--check updates the records)`)
    }
    const git = (...gitArgs: string[]) => execFileSync('git', gitArgs, { cwd: hre.config.paths.root }).toString().trim()
    // Signers compare the commit with an independent build; on a local network nobody signs.
    if (!args.check && hre.network.live && git('status', '--porcelain', 'contracts') !== '') {
        throw new Error('contracts/ has uncommitted changes: build the upgrade from a committed checkout')
    }
    // Always the CREATE2 implementation deploy/wxtm would use, so the records match what the scripts compute. Computed
    // here, so print and --check need no deployer key (a second person can reproduce the output).
    const { deterministicDeployment: salt, ...options } = implementationOptions(name)
    const artifact = await hre.deployments.getExtendedArtifact(name)
    // hardhat-deploy does not check storage: refuse an implementation whose layout breaks the recorded one's.
    const recordedImplementation = await hre.deployments.get(`${name}_Implementation`)
    const recorded = recordedImplementation.address
    const recordedLayout = recordedImplementation.storageLayout
    if (!recordedLayout) {
        throw new Error(
            `deployments/${hre.network.name}/${name}_Implementation.json has no storageLayout to check against`
        )
    }
    const layout = getStorageUpgradeReport(recordedLayout, artifact.storageLayout, withValidationDefaults({}))
    if (!layout.pass) {
        throw new Error(`${name} storage layout cannot upgrade the recorded implementation:\n${layout.explain(false)}`)
    }
    const initCodeHash = ethers.utils.keccak256(artifact.bytecode)
    const implementation = ethers.utils.getCreate2Address(CREATE2_FACTORY, salt, initCodeHash)
    if (
        !args.check &&
        running.toLowerCase() !== recorded.toLowerCase() &&
        running.toLowerCase() !== implementation.toLowerCase()
    ) {
        throw new Error(
            `${name} ${proxy.address} runs ${running}, which differs from recorded implementation ${recorded}: ` +
                `reconcile deployments/${hre.network.name}/${name}_Implementation.json before upgrading`
        )
    }
    if (args.deployImplementation) {
        const { deployer } = await hre.getNamedAccounts()
        const create2 = await hre.deployments.deterministic(`${name}_Implementation`, {
            ...options,
            salt,
            from: deployer,
            log: true,
            waitConfirmations: hre.network.live ? 5 : 1,
        })
        if (create2.address.toLowerCase() !== implementation.toLowerCase()) {
            throw new Error(`hardhat-deploy would deploy ${create2.address}, not CREATE2 address ${implementation}`)
        }
        // deploy() records it as <name>_Implementation; only --check may, once the proxy runs it.
        const previous = await hre.deployments.getOrNull(`${name}_Implementation`)
        await create2.deploy()
        if (previous) await hre.deployments.save(`${name}_Implementation`, previous)
        else await hre.deployments.delete(`${name}_Implementation`)
        await verify(hre, implementation, [])
    }
    const code = await hre.ethers.provider.getCode(implementation)
    if (code.toLowerCase() !== artifact.deployedBytecode?.toLowerCase()) {
        throw new Error(`${implementation} is not the compiled ${name}: pass --deploy-implementation`)
    }

    if (args.check) {
        await assertUpgraded(hre, name, { address: proxy.address, implementation }, admin, guardian)
        if (initialized < SETUP_VERSION[name]) {
            throw new Error(
                `${name} ${proxy.address} has initialized version ${initialized}, expected at least ` +
                    `${SETUP_VERSION[name]} (initializeV2 has not run)`
            )
        }
        // Record the upgrade the way hardhat-deploy would have, so later deploys and --check see it.
        const proxyAbi = (await hre.deployments.get(`${name}_Proxy`)).abi
        const abi = mergeABIs([proxyAbi, artifact.abi], { check: false, skipSupportsInterface: true })
            .filter((fragment) => fragment.type !== 'constructor')
            .concat(proxyAbi.filter((fragment) => fragment.type === 'constructor'))
        if (implementation.toLowerCase() !== recorded.toLowerCase()) {
            await hre.deployments.save(`${name}_Implementation`, {
                ...artifact,
                address: implementation,
                args: options.args,
            })
        }
        await hre.deployments.save(name, { ...proxy, abi, implementation })
        console.log(`${name} ${proxy.address} runs ${implementation} and is set up; recorded`)
        return
    }

    // What a second person reproduces from the same commit before anyone signs (GUIDE.md, "Before signing").
    const commit = git('rev-parse', 'HEAD')
    console.log(
        `Commit: ${commit} (remote branches containing it: ${git('branch', '-r', '--contains', commit).split(/\s+/).join(' ') || 'none'})`
    )
    console.log(`${name} init-code hash: ${initCodeHash}`)
    console.log(`CREATE2 factory ${CREATE2_FACTORY}, salt ${salt} => implementation ${implementation}`)

    // The proxy may already run it after a plain upgrade() without the setup: upgradeAndCall finishes that.
    const { setup, data } = upgradeCalldata(name, proxy.address, implementation, admin, guardian)
    console.log(`${name} ${proxy.address} runs ${running}`)
    console.log(
        `Guardian Safe ${guardian}: ${guardianSafe.threshold} of ${guardianSafe.owners.join(', ')}; ` +
            `official SafeProxy and singleton, no modules, no guards`
    )
    console.log(`ProxyAdmin owner ${owner} sends to ProxyAdmin ${proxyAdmin} (value 0):`)
    console.log(`upgradeAndCall(proxy ${proxy.address}, implementation ${implementation}, ${setup})`)
    console.log(
        name === 'wXTMBridge'
            ? `  with initializeV2(admin ${admin}, guardian ${guardian})`
            : `  with initializeV2(guardian ${guardian})`
    )
    console.log(`calldata: ${data}`)
    return { from: owner, to: proxyAdmin, data, commit, initCodeHash, salt, factory: CREATE2_FACTORY, implementation }
}

// Manual upgrade (sends no upgrade itself), npx hardhat --network <net> upgrade-calldata:wxtm --contract <name>:
// 1. --deploy-implementation  2. the ProxyAdmin owner sends the printed transaction  3. --check (records it)
task(
    'upgrade-calldata:wxtm',
    'Print the ProxyAdmin.upgradeAndCall transaction for the admin to sign; --check verifies and records it'
)
    .addParam('contract', 'wXTMController or wXTMBridge', undefined, types.string)
    .addFlag('deployImplementation', 'First deploy the CREATE2 implementation from the deployer, as deploy/wxtm would')
    .addFlag(
        'check',
        'Verify the proxy runs the implementation and admin and guardian hold their roles, then record it'
    )
    .setAction(upgradeCalldataAction)
