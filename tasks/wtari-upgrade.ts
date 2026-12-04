import { execFileSync } from 'child_process'

import { getStorageUpgradeReport, withValidationDefaults } from '@openzeppelin/upgrades-core'
import { ethers, providers } from 'ethers'
import { task, types } from 'hardhat/config'
import { HardhatRuntimeEnvironment } from 'hardhat/types'
import { mergeABIs } from 'hardhat-deploy/dist/src/utils'
import ProxyAdmin from 'hardhat-deploy/extendedArtifacts/ProxyAdmin.json'
import Proxy from 'hardhat-deploy/extendedArtifacts/TransparentUpgradeableProxy.json'
import { Deployment } from 'hardhat-deploy/types'

import { EIP1967_ADMIN_SLOT, EIP1967_IMPLEMENTATION_SLOT, slotAddress } from '../utils/admin'

import {
    CREATE2_FACTORY,
    SALTS,
    WtariChainConfig,
    assertGuardianConfigured,
    assertProductionRpc,
    checkSafes,
    compareRoleHolders,
    compiledContract,
    create2,
    creationTransaction,
    fetchLogs,
    finalizedBlockNumber,
    proxyCreationCode,
    readWtariConfig,
    referenceProviderFor,
    sameRuntimeCode,
    validOriginalProxyInitializers,
    withRedactedRpcUrls,
} from './wtari'
import { INITIALIZABLE_SLOT } from './wxtm'

type Name = 'wTARIBridge' | 'wTARIController'
type Args = { chain: number; contract: string; deployImplementation: boolean; check: boolean }
const VERSIONS = { wTARIBridge: 102n, wTARIController: 12n }

export function wtariUpgradeCalldata(
    name: Name,
    proxy: string,
    implementation: string,
    admin: string,
    guardian: string
) {
    const bridge = name === 'wTARIBridge'
    const iface = new ethers.utils.Interface([
        bridge ? 'function initializeV2(address,address)' : 'function initializeV2(address)',
    ])
    const setup = iface.encodeFunctionData('initializeV2', bridge ? [admin, guardian] : [guardian])
    const data = new ethers.utils.Interface(ProxyAdmin.abi).encodeFunctionData('upgradeAndCall', [
        proxy,
        implementation,
        setup,
    ])
    return { setup, data }
}

/** Prove original CREATE2 proxy identity and token wiring, and reconstruct bridge nonce continuity from burns. */
async function assertWtariProxyIdentity(hre: HardhatRuntimeEnvironment, name: Name, config: WtariChainConfig) {
    const provider = hre.ethers.provider
    const record = await hre.deployments.get(name)
    const original = await hre.deployments.get(`${name}_Proxy`)
    const admin = await hre.deployments.get('wTARIProxyAdmin')
    if (!original.args || record.address.toLowerCase() !== original.address.toLowerCase())
        throw new Error(`${name}: original proxy identity differs`)
    if (String(original.args[1]).toLowerCase() !== admin.address.toLowerCase())
        throw new Error(`${name}: original ProxyAdmin identity differs`)
    if (
        !(await sameRuntimeCode(
            provider,
            admin.address,
            ProxyAdmin.deployedBytecode,
            ProxyAdmin.evm.deployedBytecode.immutableReferences
        ))
    )
        throw new Error(`${name}: ProxyAdmin bytecode differs`)
    const expected = create2(SALTS[name], proxyCreationCode(original.args))
    if (expected.address.toLowerCase() !== original.address.toLowerCase())
        throw new Error(`${name}: original CREATE2 identity differs`)
    const creation = await creationTransaction(provider, name, original.transactionHash, expected)
    if ((await slotAddress(hre, record.address, EIP1967_ADMIN_SLOT)).toLowerCase() !== admin.address.toLowerCase())
        throw new Error(`${name}: ProxyAdmin identity differs`)
    if (
        !(await sameRuntimeCode(
            provider,
            record.address,
            Proxy.deployedBytecode,
            Proxy.evm.deployedBytecode.immutableReferences
        ))
    )
        throw new Error(`${name}: proxy bytecode differs`)
    const token = (await hre.deployments.get('wTARI')).address
    if (typeof original.args[2] !== 'string' || ethers.utils.hexDataLength(original.args[2]) < 36) {
        throw new Error(`${name}: original proxy initializer differs`)
    }
    // Both initializer signatures put the token address in the first ABI word.
    const [originalToken] = ethers.utils.defaultAbiCoder.decode(
        ['address'],
        ethers.utils.hexDataSlice(original.args[2], 4, 36)
    )
    const pointer = await slotAddress(hre, record.address, name === 'wTARIBridge' ? '0x1' : '0x0')
    if (pointer.toLowerCase() !== originalToken.toLowerCase() || token.toLowerCase() !== originalToken.toLowerCase())
        throw new Error(`${name}: token pointer differs from original token proxy`)
    if (!validOriginalProxyInitializers(name, config, token).includes(original.args[2].toLowerCase())) {
        throw new Error(`${name}: original proxy initializer differs`)
    }
    if (name === 'wTARIBridge') {
        if (config.bridgeStartBlock !== undefined && config.bridgeStartBlock !== creation.blockNumber) {
            throw new Error(
                `wTARIBridge: creation block ${creation.blockNumber} differs from configured bridgeStartBlock`
            )
        }
        const iface = new ethers.utils.Interface([
            'event TokensUnwrapped(address from,string targetTariAddress,uint256 amount,uint256 nonce)',
        ])
        const block = await provider.getBlockNumber()
        const logs = await fetchLogs(
            provider,
            [record.address],
            creation.blockNumber,
            [iface.getEventTopic('TokensUnwrapped')],
            block
        )
        logs.sort(
            (a, b) =>
                a.blockNumber - b.blockNumber || a.transactionIndex - b.transactionIndex || a.logIndex - b.logIndex
        )
        if (logs.some((log, index) => !iface.parseLog(log).args.nonce.eq(index)))
            throw new Error('wTARIBridge: historical nonce continuity differs')
        if (!ethers.BigNumber.from(await provider.getStorageAt(record.address, 0, block)).eq(logs.length))
            throw new Error('wTARIBridge: current nonce differs from burn history')
    }
    return { record, admin, creation }
}

export async function upgradeWtariCalldataAction(
    args: Args,
    hre: HardhatRuntimeEnvironment,
    config: WtariChainConfig = readWtariConfig(args.chain),
    referenceProvider?: providers.Provider
) {
    assertGuardianConfigured(config)
    if (args.check && args.deployImplementation)
        throw new Error('--check and --deploy-implementation are mutually exclusive')
    if (!['wTARIBridge', 'wTARIController'].includes(args.contract))
        throw new Error('--contract must be wTARIBridge or wTARIController')
    assertProductionRpc(config)
    if (args.deployImplementation && config.production && !(hre.network.config as { kmsKeyId?: string }).kmsKeyId) {
        throw new Error('A production implementation must be deployed with the KMS signer: set KMS_KEY_ID')
    }
    if (Number(await hre.getChainId()) !== args.chain) throw new Error('--chain does not match the selected network')
    const name = args.contract as Name
    if (!args.check) await hre.run('compile')
    const { deployer } = args.deployImplementation ? await hre.getNamedAccounts() : { deployer: undefined }
    const { record: proxy, admin, creation } = await assertWtariProxyIdentity(hre, name, config)
    const guardian = await checkSafes(
        hre.ethers.provider,
        referenceProvider ?? referenceProviderFor(config),
        config,
        deployer,
        creation.from
    )
    const owner = await new ethers.Contract(admin.address, ProxyAdmin.abi, hre.ethers.provider).owner()
    if (owner.toLowerCase() !== config.proxyAdminOwner.toLowerCase())
        throw new Error('ProxyAdmin owner differs from configured admin Safe')
    const running = await slotAddress(hre, proxy.address, EIP1967_IMPLEMENTATION_SLOT)
    const version = BigInt(await hre.ethers.provider.getStorageAt(proxy.address, INITIALIZABLE_SLOT)) % 2n ** 64n
    if (!args.check && version >= VERSIONS[name])
        throw new Error(`${name} already initialized; use --check to record the upgrade`)
    if (args.check && version < VERSIONS[name])
        throw new Error(`${name}: implementation or initialization version differs`)
    const git = (...argv: string[]) => execFileSync('git', argv, { cwd: hre.config.paths.root }).toString().trim()
    if (!args.check && hre.network.live && git('status', '--porcelain', 'contracts') !== '')
        throw new Error('contracts/ has uncommitted changes: build the upgrade from a committed checkout')
    const artifact = await hre.deployments.getExtendedArtifact(name)
    const provider = hre.ethers.provider
    const compiled = await compiledContract(hre, name)
    if (args.check && !(await sameRuntimeCode(provider, running, compiled.code, compiled.immutableReferences)))
        throw new Error(`${running} is not the compiled ${name}; use --deploy-implementation`)
    const upgraded = new ethers.Contract(proxy.address, artifact.abi, provider)
    const expectedRoles: [string, string][] = []
    if (args.check || name === 'wTARIController') {
        expectedRoles.push([ethers.constants.HashZero, config.proxyAdminOwner])
    }
    if (name === 'wTARIController') {
        expectedRoles.push(
            [ethers.utils.id('LOW_MINTER_ROLE'), config.mintLowSafe],
            [ethers.utils.id('HIGH_MINTER_ROLE'), config.mintHighSafe]
        )
    }
    if (args.check) expectedRoles.push([ethers.utils.id('PAUSER_ROLE'), config.guardian])
    const roleLogs = await fetchLogs(provider, [proxy.address], creation.blockNumber, [
        ['RoleGranted', 'RoleRevoked'].map((event) => upgraded.interface.getEventTopic(event)),
    ])
    roleLogs.sort((a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex)
    const roleFailures = compareRoleHolders(
        name,
        roleLogs.map((log) => upgraded.interface.parseLog(log)),
        expectedRoles
    )
    if (roleFailures.length) throw new Error(roleFailures.join('\n'))
    for (const [role, account] of expectedRoles) {
        if (!(await upgraded.hasRole(role, account))) {
            throw new Error(`${name}: expected role ${role} missing for ${account}`)
        }
    }
    const previous = await hre.deployments.get(`${name}_Implementation`)
    if (!previous.storageLayout) throw new Error(`${name}: missing recorded storage layout`)
    const layout = getStorageUpgradeReport(previous.storageLayout, artifact.storageLayout, withValidationDefaults({}))
    if (!layout.pass) throw new Error(`${name}: incompatible storage layout: ${layout.explain(false)}`)
    const constructorArgs = name === 'wTARIBridge' ? [config.ootleHrp] : []
    const initCode = ethers.utils.hexConcat([artifact.bytecode, upgraded.interface.encodeDeploy(constructorArgs)])
    const expectedCreation = create2(SALTS[name], initCode)
    const implementation = expectedCreation.address
    if (
        !args.check &&
        running.toLowerCase() !== previous.address.toLowerCase() &&
        running.toLowerCase() !== implementation.toLowerCase()
    )
        throw new Error(`${name}: running implementation differs from the storage layout record`)
    if (
        previous.address.toLowerCase() !== implementation.toLowerCase() &&
        (!previous.deployedBytecode ||
            previous.deployedBytecode === '0x' ||
            !(await sameRuntimeCode(provider, previous.address, previous.deployedBytecode, {})))
    )
        throw new Error(`${name}: recorded legacy implementation bytecode differs`)
    // Keep the live implementation record intact if deployment stops before the candidate is saved.
    const pendingName = `${name}_Pending_${implementation}`
    const pending = proxy.linkedData?.wtari?.pendingImplementation
    const savedCandidate = pending?.address?.toLowerCase() === implementation.toLowerCase() ? pending : undefined
    const staged = await hre.deployments.getOrNull(pendingName)
    let candidate: Deployment | null = savedCandidate ?? staged
    if (args.deployImplementation && !candidate) {
        const deployment = await hre.deployments.deterministic(pendingName, {
            contract: name,
            args: constructorArgs,
            salt: SALTS[name],
            from: deployer as string,
            log: true,
            waitConfirmations: config.confirmations,
        })
        if (deployment.address.toLowerCase() !== implementation.toLowerCase()) {
            throw new Error(`${name}: hardhat-deploy would deploy to ${deployment.address}, expected ${implementation}`)
        }
        await deployment.deploy()
        candidate = await hre.deployments.get(pendingName)
    }
    if (!(await sameRuntimeCode(hre.ethers.provider, implementation, compiled.code, compiled.immutableReferences)))
        throw new Error(`${implementation} is not the compiled ${name}; use --deploy-implementation`)
    if (
        name === 'wTARIBridge' &&
        (await new ethers.Contract(implementation, artifact.abi, hre.ethers.provider).ootleHrp()) !== config.ootleHrp
    )
        throw new Error('implementation Ootle HRP differs')
    const deployment = previous.address.toLowerCase() === implementation.toLowerCase() ? previous : candidate
    if (!deployment || deployment.address.toLowerCase() !== implementation.toLowerCase())
        throw new Error('missing implementation creation record; run --deploy-implementation first')
    const implementationCreation = await creationTransaction(
        hre.ethers.provider,
        `${name}_Implementation`,
        deployment.transactionHash,
        expectedCreation
    )
    if (
        [config.guardian, ...guardian.owners].some(
            (account) => account.toLowerCase() === implementationCreation.from.toLowerCase()
        )
    )
        throw new Error(`${name}: guardian or guardian owner overlaps implementation deployer`)
    const verifiedDeployment = { ...deployment, storageLayout: artifact.storageLayout }
    if (!args.check && candidate && !savedCandidate) {
        await hre.deployments.save(name, {
            ...proxy,
            linkedData: {
                ...proxy.linkedData,
                wtari: { ...proxy.linkedData?.wtari, pendingImplementation: verifiedDeployment },
            },
        })
    }
    if (!args.check && (args.deployImplementation || staged)) await hre.deployments.delete(pendingName)
    if (args.check) {
        if (running.toLowerCase() !== implementation.toLowerCase())
            throw new Error(`${name}: implementation or initialization version differs`)
        const blockTag = await finalizedBlockNumber(provider)
        const [finalizedImplementation, finalizedInitializer] = await Promise.all([
            provider.getStorageAt(proxy.address, EIP1967_IMPLEMENTATION_SLOT, blockTag),
            provider.getStorageAt(proxy.address, INITIALIZABLE_SLOT, blockTag),
        ])
        if (
            ethers.utils.hexDataSlice(finalizedImplementation, 12).toLowerCase() !== implementation.toLowerCase() ||
            BigInt(finalizedInitializer) % 2n ** 64n < VERSIONS[name]
        )
            throw new Error(`${name}: upgrade is not finalized`)
        for (const [role, account] of expectedRoles) {
            if (!(await upgraded.hasRole(role, account, { blockTag }))) {
                throw new Error(`${name}: expected role ${role} missing for ${account} at finalized block`)
            }
        }
        const proxyAbi = (await hre.deployments.get(`${name}_Proxy`)).abi
        const abi = mergeABIs([proxyAbi, artifact.abi], {
            check: false,
            skipSupportsInterface: true,
        })
            .filter((fragment) => fragment.type !== 'constructor')
            .concat(proxyAbi.filter((fragment) => fragment.type === 'constructor'))
        const updated: Deployment = {
            ...proxy,
            abi,
            implementation,
            linkedData: { ...proxy.linkedData, wtari: { upgraded: true } },
        }
        await hre.deployments.save(`${name}_Implementation`, verifiedDeployment)
        await hre.deployments.save(name, updated)
        if (staged) await hre.deployments.delete(pendingName)
        console.log(
            `${name} ${proxy.address}: verified original proxy, nonce, bytecode, admin and guardian; recorded ${implementation}`
        )
        return
    }
    const tx = wtariUpgradeCalldata(name, proxy.address, implementation, config.proxyAdminOwner, config.guardian)
    const commit = git('rev-parse', 'HEAD')
    const initCodeHash = ethers.utils.keccak256(initCode)
    console.log(`Commit ${commit}; ${name} runs ${running}; init-code hash ${initCodeHash}`)
    console.log(`CREATE2 factory ${CREATE2_FACTORY}, salt ${SALTS[name]} => implementation ${implementation}`)
    console.log(`Guardian ${config.guardian}: ${guardian.threshold} of ${guardian.owners.join(', ')}`)
    console.log(`ProxyAdmin owner ${owner} sends to ${admin.address}, value 0, operation CALL`)
    console.log(`initializeV2: ${tx.setup}\ncalldata: ${tx.data}`)
    return { from: owner, to: admin.address, value: '0', data: tx.data, commit, implementation, initCodeHash }
}

task(
    'upgrade-calldata:wtari',
    'Print reproducible ProxyAdmin.upgradeAndCall calldata; --check verifies and records the upgrade'
)
    .addParam('chain', 'Target chain id', undefined, types.int)
    .addParam('contract', 'wTARIBridge or wTARIController', undefined, types.string)
    .addFlag('deployImplementation', 'Deploy the implementation only; never sends an upgrade')
    .addFlag('check', 'Verify the completed upgrade and record it')
    .setAction(async (args: Args, hre) => {
        const config = readWtariConfig(args.chain)
        await withRedactedRpcUrls(config, async () => {
            await upgradeWtariCalldataAction(args, hre, config)
        })
    })
