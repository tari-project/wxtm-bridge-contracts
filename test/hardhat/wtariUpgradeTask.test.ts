import fs from 'fs'
import { rejects } from 'node:assert/strict'
import os from 'os'
import path from 'path'

import { expect } from 'chai'
import { Contract, ContractFactory, ethers } from 'ethers'
import hre from 'hardhat'

import {
    CREATE2_FACTORY,
    REFERENCE_SAFES,
    SALTS,
    WTARI_RECORD_NAMES,
    checkWtariDeployment,
    create2,
    expectedWtariCreations,
    minterGrantTransaction,
    officialLzEndpoint,
    proxyCreationCode,
    readWtariConfig,
    tokenInitializeArgs,
    wtariPackageProblems,
} from '../../tasks/wtari'
import * as upgrade from '../../tasks/wtari-upgrade'

const address = (n: number) => ethers.utils.getAddress(ethers.utils.hexZeroPad(ethers.utils.hexlify(n), 20))

describe('wTARI upgrade calldata', function () {
    for (const name of ['wTARIBridge', 'wTARIController'] as const) {
        it(`test_${name}_reproducible_proxy_admin_transaction`, function () {
            const tx = upgrade.wtariUpgradeCalldata(name, address(1), address(2), address(3), address(4))
            const iface = new ethers.utils.Interface(['function upgradeAndCall(address,address,bytes)'])
            const decoded = iface.decodeFunctionData('upgradeAndCall', tx.data)
            expect(decoded[0]).to.equal(address(1))
            expect(decoded[1]).to.equal(address(2))
            const setup = new ethers.utils.Interface([
                name === 'wTARIBridge' ? 'function initializeV2(address,address)' : 'function initializeV2(address)',
            ])
            expect([...setup.decodeFunctionData('initializeV2', decoded[2])]).to.deep.equal(
                name === 'wTARIBridge' ? [address(3), address(4)] : [address(4)]
            )
            expect(upgrade.wtariUpgradeCalldata(name, address(1), address(2), address(3), address(4))).to.deep.equal(tx)
        })
    }

    it('test_upgrade_rejects_placeholder_before_any_provider_access', async function () {
        await rejects(
            upgrade.upgradeWtariCalldataAction(
                { chain: 8453, contract: 'wTARIBridge', deployImplementation: false, check: false },
                hre,
                { ...readWtariConfig(8453), guardian: ethers.constants.AddressZero }
            ),
            /guardian must be a nonzero official Safe/
        )
    })

    it('rejects a production implementation deployment without an explicit RPC', async function () {
        const config = readWtariConfig(8453)
        const rpcUrlEnv = 'WTARI_UPGRADE_TEST_UNSET_RPC'
        await rejects(
            upgrade.upgradeWtariCalldataAction(
                { chain: 8453, contract: 'wTARIBridge', deployImplementation: true, check: false },
                hre,
                { ...config, guardian: address(4), network: { ...config.network, rpcUrlEnv } }
            ),
            { message: `${rpcUrlEnv} must be set for a production chain` }
        )
    })
})

describe('wTARI legacy proxy upgrade task integration', function () {
    this.timeout(120000)
    it('test_both_legacy_upgrades_preserve_creation_and_record_only_after_execution', async function () {
        const { deployments } = hre
        const snapshot = await hre.ethers.provider.send('evm_snapshot', [])
        const records = await deployments.all()
        const { makeSafeProxy } = await import('./safeMock')
        const { legacyWtariArtifact } = await import('./legacyWtari')
        const { CREATE2_FACTORY, REFERENCE_SAFES, SALTS, expectedWtariCreations } = await import('../../tasks/wtari')
        const originalSalts = { ...SALTS }
        SALTS.wTARIBridge = ethers.utils.id('SEC18 isolated bridge fixture')
        SALTS.wTARIController = ethers.utils.id('SEC18 isolated controller fixture')
        const ProxyAdmin = await import('hardhat-deploy/extendedArtifacts/ProxyAdmin.json')
        const signers = await hre.ethers.getSigners()
        const [deployer, owner, otherOwner, token, guardianOwner, implementationDeployer] = signers
        try {
            for (const name of Object.keys(records)) await deployments.delete(name)
            const admin = await makeSafeProxy([owner.address, otherOwner.address], 2)
            const low = await makeSafeProxy([owner.address])
            const high = await makeSafeProxy([owner.address])
            const guardian = await makeSafeProxy([guardianOwner.address])
            const deployerGuardian = await makeSafeProxy([deployer.address])
            REFERENCE_SAFES[31337] = { mintLowSafe: low, mintHighSafe: high }
            const config = {
                network: { name: 'hardhat', rpcUrlEnv: 'UNUSED_RPC_URL', defaultRpcUrl: '', eid: 1 },
                production: false,
                lowMintDailyLimit: '500000',
                mintLowSafe: low,
                mintHighSafe: high,
                proxyAdminOwner: admin,
                guardian,
                ootleHrp: 'otl_esm_',
                confirmations: 1,
                referenceChainId: 31337,
                referenceRpcUrlEnv: 'UNUSED_RPC_URL',
            }
            await deployments.save('wTARI', { address: token.address, abi: [] })
            await hre.ethers.provider.send('hardhat_setCode', [token.address, '0x600160005260206000f3'])
            const safe = new ethers.Contract(admin, ['function exec(address,bytes) returns(bytes)'], owner)
            for (const name of ['wTARIBridge', 'wTARIController'] as const) {
                const legacy = legacyWtariArtifact(name)
                const old = await deployments.deploy(name, {
                    contract: legacy,
                    from: deployer.address,
                    args: [],
                    deterministicDeployment: SALTS[name],
                    proxy: {
                        proxyContract: 'OpenZeppelinTransparentProxy',
                        owner: admin,
                        viaAdminContract: (await deployments.getOrNull('wTARIProxyAdmin'))
                            ? { name: 'wTARIProxyAdmin' }
                            : { name: 'wTARIProxyAdmin', artifact: ProxyAdmin.default },
                        execute: {
                            init: {
                                methodName: 'initialize',
                                args:
                                    name === 'wTARIBridge'
                                        ? [token.address]
                                        : [token.address, low, high, admin, ethers.utils.parseEther('500000')],
                            },
                        },
                    },
                })
                const original = await deployments.get(`${name}_Proxy`)
                const oldImplementation = await deployments.get(`${name}_Implementation`)
                const args = { chain: 31337, contract: name, deployImplementation: true, check: false }
                if (name === 'wTARIBridge') {
                    const wrongStartBlock = (await hre.ethers.provider.getBlockNumber()) + 1
                    await rejects(
                        upgrade.upgradeWtariCalldataAction(
                            { ...args, deployImplementation: false },
                            hre,
                            { ...config, bridgeStartBlock: wrongStartBlock },
                            hre.ethers.provider
                        ),
                        /differs from configured bridgeStartBlock/
                    )
                }
                const tokenSlot = name === 'wTARIBridge' ? '0x1' : '0x0'
                const tokenState = await hre.ethers.provider.getStorageAt(old.address, tokenSlot)
                await hre.ethers.provider.send('hardhat_setStorageAt', [
                    old.address,
                    tokenSlot,
                    ethers.utils.hexZeroPad(owner.address, 32),
                ])
                await deployments.save('wTARI', { address: owner.address, abi: [] })
                try {
                    await rejects(
                        upgrade.upgradeWtariCalldataAction(
                            { ...args, deployImplementation: false },
                            hre,
                            config,
                            hre.ethers.provider
                        ),
                        /token pointer differs from original token proxy/
                    )
                } finally {
                    await hre.ethers.provider.send('hardhat_setStorageAt', [old.address, tokenSlot, tokenState])
                    await deployments.save('wTARI', { address: token.address, abi: [] })
                }
                await rejects(
                    upgrade.upgradeWtariCalldataAction(
                        { ...args, deployImplementation: false },
                        hre,
                        { ...config, guardian: deployerGuardian },
                        hre.ethers.provider
                    ),
                    /guardian must have plain-key owners with no overlap/
                )
                await deployments.save(`${name}_Implementation`, {
                    ...oldImplementation,
                    address: token.address,
                })
                await rejects(
                    upgrade.upgradeWtariCalldataAction(args, hre, config, hre.ethers.provider),
                    /running implementation differs from the storage layout record/
                )
                await deployments.save(`${name}_Implementation`, {
                    ...oldImplementation,
                    deployedBytecode: '0x00',
                })
                await rejects(
                    upgrade.upgradeWtariCalldataAction(args, hre, config, hre.ethers.provider),
                    /recorded legacy implementation bytecode differs/
                )
                await deployments.save(`${name}_Implementation`, oldImplementation)
                if (name === 'wTARIController') {
                    const snapshot = await hre.ethers.provider.send('evm_snapshot', [])
                    const access = new ethers.utils.Interface(['function revokeRole(bytes32,address)'])
                    await (
                        await safe.exec(
                            old.address,
                            access.encodeFunctionData('revokeRole', [ethers.utils.id('LOW_MINTER_ROLE'), low])
                        )
                    ).wait()
                    try {
                        await rejects(
                            upgrade.upgradeWtariCalldataAction(args, hre, config, hre.ethers.provider),
                            /no RoleGranted event for LOW_MINTER_ROLE/
                        )
                    } finally {
                        await hre.ethers.provider.send('evm_revert', [snapshot])
                    }
                }
                const artifact = await deployments.getExtendedArtifact(name)
                const constructorArgs = name === 'wTARIBridge' ? [config.ootleHrp] : []
                const factory = new ethers.ContractFactory(artifact.abi, artifact.bytecode)
                const initCode = factory.getDeployTransaction(...constructorArgs).data as string
                const address = ethers.utils.getCreate2Address(
                    CREATE2_FACTORY,
                    SALTS[name],
                    ethers.utils.keccak256(initCode)
                )
                const stagedName = `${name}_Pending_${address}`
                if (name === 'wTARIController') {
                    let sent = false
                    const wrongFactoryHre = Object.assign(Object.create(hre), {
                        deployments: {
                            ...deployments,
                            deterministic: async () => ({
                                address: ethers.constants.AddressZero,
                                deploy: async () => {
                                    sent = true
                                },
                            }),
                        },
                    })
                    await rejects(
                        upgrade.upgradeWtariCalldataAction(args, wrongFactoryHre, config, hre.ethers.provider),
                        /hardhat-deploy would deploy to/
                    )
                    expect(sent).to.equal(false)
                }
                // Resume after the implementation was deployed but before the task saved its pending metadata.
                const staged =
                    name === 'wTARIBridge'
                        ? await deployments.deploy(stagedName, {
                              contract: name,
                              args: constructorArgs,
                              deterministicDeployment: SALTS[name],
                              from: implementationDeployer.address,
                          })
                        : undefined
                if (staged) {
                    const overlappingGuardian = await makeSafeProxy([implementationDeployer.address])
                    await rejects(
                        upgrade.upgradeWtariCalldataAction(
                            args,
                            hre,
                            { ...config, guardian: overlappingGuardian },
                            hre.ethers.provider
                        ),
                        /guardian or guardian owner overlaps implementation deployer/
                    )
                    expect((await deployments.get(stagedName)).transactionHash).to.equal(staged.transactionHash)
                    expect((await deployments.get(name)).linkedData?.wtari?.pendingImplementation).to.be.undefined
                }
                const tx = await upgrade.upgradeWtariCalldataAction(args, hre, config, hre.ethers.provider)
                const pending = (await deployments.get(name)).linkedData.wtari.pendingImplementation
                expect(pending.transactionHash).to.be.a('string')
                if (staged) expect(pending.transactionHash).to.equal(staged.transactionHash)
                expect(await deployments.getOrNull(stagedName)).to.not.be.ok
                const pendingRecord = await deployments.get(name)
                await deployments.save(name, {
                    ...pendingRecord,
                    linkedData: {
                        ...pendingRecord.linkedData,
                        wtari: { pendingImplementation: { ...pending, transactionHash: original.transactionHash } },
                    },
                })
                await rejects(
                    upgrade.upgradeWtariCalldataAction(
                        { ...args, deployImplementation: false },
                        hre,
                        config,
                        hre.ethers.provider
                    ),
                    /did not create/
                )
                await deployments.save(name, pendingRecord)
                expect(await upgrade.upgradeWtariCalldataAction(args, hre, config, hre.ethers.provider)).to.deep.equal(
                    tx
                )
                expect((await deployments.get(name)).linkedData.wtari.pendingImplementation).to.deep.equal(pending)
                expect((await deployments.get(name)).implementation).to.equal(old.implementation)
                expect((await deployments.get(`${name}_Implementation`)).address).to.equal(oldImplementation.address)
                await rejects(
                    upgrade.upgradeWtariCalldataAction(
                        { ...args, deployImplementation: false, check: true },
                        hre,
                        config,
                        hre.ethers.provider
                    ),
                    /implementation or initialization version differs/
                )
                const state = await Promise.all(
                    [0, 1, 2, 3].map((slot) => hre.ethers.provider.getStorageAt(old.address, slot))
                )
                const provider = hre.ethers.provider
                const beforeUpgrade = await provider.getBlock('latest')
                await (await safe.exec(tx?.to, tx?.data)).wait()
                const laggingProvider = new Proxy(provider, {
                    get(target, property) {
                        if (property === 'getBlock')
                            return (tag: ethers.providers.BlockTag) =>
                                tag === 'finalized' ? Promise.resolve(beforeUpgrade) : target.getBlock(tag)
                        const value = Reflect.get(target, property)
                        return typeof value === 'function' ? value.bind(target) : value
                    },
                })
                const laggingHre = Object.assign(Object.create(hre), {
                    ethers: { ...hre.ethers, provider: laggingProvider },
                })
                await rejects(
                    upgrade.upgradeWtariCalldataAction(
                        { ...args, deployImplementation: false, check: true },
                        laggingHre,
                        config,
                        provider
                    ),
                    /upgrade is not finalized/
                )
                expect((await deployments.get(name)).implementation).to.equal(old.implementation)
                const cleanRoles = await provider.send('evm_snapshot', [])
                const access = new ethers.utils.Interface(['function grantRole(bytes32,address)'])
                await (
                    await safe.exec(
                        old.address,
                        access.encodeFunctionData('grantRole', [ethers.utils.id('PAUSER_ROLE'), deployer.address])
                    )
                ).wait()
                await rejects(
                    upgrade.upgradeWtariCalldataAction(
                        { ...args, deployImplementation: false, check: true },
                        hre,
                        config,
                        provider
                    ),
                    /PAUSER_ROLE was granted to/
                )
                expect((await deployments.get(name)).implementation).to.equal(old.implementation)
                await provider.send('evm_revert', [cleanRoles])
                await upgrade.upgradeWtariCalldataAction(
                    { ...args, deployImplementation: false, check: true },
                    hre,
                    config,
                    hre.ethers.provider
                )
                expect((await deployments.get(name)).implementation).to.equal(tx?.implementation)
                expect(await deployments.get(`${name}_Proxy`)).to.deep.equal(original)
                expect(
                    await Promise.all([0, 1, 2, 3].map((slot) => hre.ethers.provider.getStorageAt(old.address, slot)))
                ).to.deep.equal(state)
                const expected = await expectedWtariCreations(hre, config, token.address)
                expect(expected[name].address).to.equal(old.address)
            }
        } finally {
            Object.assign(SALTS, originalSalts)
            delete REFERENCE_SAFES[31337]
            for (const name of Object.keys(await deployments.all())) await deployments.delete(name)
            for (const [name, record] of Object.entries(records)) await deployments.save(name, record)
            await hre.ethers.provider.send('evm_revert', [snapshot])
        }
    })

    it('promotes and cleans up a staged implementation when rerun without --deploy-implementation after finality', async function () {
        const { deployments } = hre
        const provider = hre.ethers.provider
        const snapshot = await provider.send('evm_snapshot', [])
        const records = await deployments.all()
        const { makeSafeProxy } = await import('./safeMock')
        const { legacyWtariArtifact } = await import('./legacyWtari')
        const ProxyAdmin = await import('hardhat-deploy/extendedArtifacts/ProxyAdmin.json')
        const originalSalts = { ...SALTS }
        SALTS.wTARIBridge = ethers.utils.id('SEC18 staged finality bridge fixture')
        const [deployer, owner, otherOwner, token, guardianOwner] = await hre.ethers.getSigners()
        try {
            for (const name of Object.keys(records)) await deployments.delete(name)
            const admin = await makeSafeProxy([owner.address, otherOwner.address], 2)
            const low = await makeSafeProxy([owner.address])
            const high = await makeSafeProxy([owner.address])
            const guardian = await makeSafeProxy([guardianOwner.address])
            REFERENCE_SAFES[31337] = { mintLowSafe: low, mintHighSafe: high }
            const config = {
                network: { name: 'hardhat', rpcUrlEnv: 'UNUSED_RPC_URL', defaultRpcUrl: '', eid: 1 },
                production: false,
                lowMintDailyLimit: '500000',
                mintLowSafe: low,
                mintHighSafe: high,
                proxyAdminOwner: admin,
                guardian,
                ootleHrp: 'otl_esm_',
                confirmations: 1,
                referenceChainId: 31337,
                referenceRpcUrlEnv: 'UNUSED_RPC_URL',
            }
            await deployments.save('wTARI', { address: token.address, abi: [] })
            await provider.send('hardhat_setCode', [token.address, '0x600160005260206000f3'])
            await deployments.deploy('wTARIBridge', {
                contract: legacyWtariArtifact('wTARIBridge'),
                from: deployer.address,
                args: [],
                deterministicDeployment: SALTS.wTARIBridge,
                proxy: {
                    proxyContract: 'OpenZeppelinTransparentProxy',
                    owner: admin,
                    viaAdminContract: { name: 'wTARIProxyAdmin', artifact: ProxyAdmin.default },
                    execute: { init: { methodName: 'initialize', args: [token.address] } },
                },
            })

            const artifact = await deployments.getExtendedArtifact('wTARIBridge')
            const initCode = new ContractFactory(artifact.abi, artifact.bytecode).getDeployTransaction(config.ootleHrp)
                .data as string
            const implementation = create2(SALTS.wTARIBridge, initCode).address
            const pendingName = `wTARIBridge_Pending_${implementation}`

            const finalizedBeforeDeploy = await provider.getBlock('latest')
            const laggingProvider = new Proxy(provider, {
                get(target, property) {
                    if (property === 'getBlock')
                        return (tag: ethers.providers.BlockTag) =>
                            tag === 'finalized' ? Promise.resolve(finalizedBeforeDeploy) : target.getBlock(tag)
                    const value = Reflect.get(target, property)
                    return typeof value === 'function' ? value.bind(target) : value
                },
            })
            const laggingHre = Object.assign(Object.create(hre), {
                ethers: { ...hre.ethers, provider: laggingProvider },
            })

            await rejects(
                upgrade.upgradeWtariCalldataAction(
                    { chain: 31337, contract: 'wTARIBridge', deployImplementation: true, check: false },
                    laggingHre,
                    config,
                    provider
                ),
                /is not finalized/
            )
            expect(await deployments.getOrNull(pendingName)).to.be.ok
            expect((await deployments.get('wTARIBridge')).linkedData?.wtari?.pendingImplementation).to.be.undefined

            // Rerun without --deploy-implementation (and without deployer keys) once finalized.
            const readOnlyHre = Object.assign(Object.create(hre), {
                getNamedAccounts: async () => ({}),
            })
            const tx = await upgrade.upgradeWtariCalldataAction(
                { chain: 31337, contract: 'wTARIBridge', deployImplementation: false, check: false },
                readOnlyHre,
                config,
                provider
            )
            expect(tx?.implementation).to.equal(implementation)
            expect(await deployments.getOrNull(pendingName)).to.not.be.ok
            expect((await deployments.get('wTARIBridge')).linkedData?.wtari?.pendingImplementation?.address).to.equal(
                implementation
            )

            // Subsequent print-mode runs on an independent machine reproduce the same tx from pendingImplementation.
            expect(
                await upgrade.upgradeWtariCalldataAction(
                    { chain: 31337, contract: 'wTARIBridge', deployImplementation: false, check: false },
                    readOnlyHre,
                    config,
                    provider
                )
            ).to.deep.equal(tx)
        } finally {
            Object.assign(SALTS, originalSalts)
            delete REFERENCE_SAFES[31337]
            for (const name of Object.keys(await deployments.all())) await deployments.delete(name)
            for (const [name, record] of Object.entries(records)) await deployments.save(name, record)
            await provider.send('evm_revert', [snapshot])
        }
    })

    it('rejects malformed or non-initialize original proxy calldata in assertWtariProxyIdentity', async function () {
        const { deployments } = hre
        const provider = hre.ethers.provider
        const snapshot = await provider.send('evm_snapshot', [])
        const records = await deployments.all()
        const { makeSafeProxy } = await import('./safeMock')
        const { legacyWtariArtifact } = await import('./legacyWtari')
        const ProxyAdmin = await import('hardhat-deploy/extendedArtifacts/ProxyAdmin.json')
        const originalSalts = { ...SALTS }
        SALTS.wTARIController = ethers.utils.id('SEC18 proxy init check controller fixture')
        const [deployer, owner, otherOwner, token, guardianOwner] = await hre.ethers.getSigners()
        try {
            for (const name of Object.keys(records)) await deployments.delete(name)
            const admin = await makeSafeProxy([owner.address, otherOwner.address], 2)
            const low = await makeSafeProxy([owner.address])
            const high = await makeSafeProxy([owner.address])
            const guardian = await makeSafeProxy([guardianOwner.address])
            REFERENCE_SAFES[31337] = { mintLowSafe: low, mintHighSafe: high }
            const config = {
                network: { name: 'hardhat', rpcUrlEnv: 'UNUSED_RPC_URL', defaultRpcUrl: '', eid: 1 },
                production: false,
                lowMintDailyLimit: '500000',
                mintLowSafe: low,
                mintHighSafe: high,
                proxyAdminOwner: admin,
                guardian,
                ootleHrp: 'otl_esm_',
                confirmations: 1,
                referenceChainId: 31337,
                referenceRpcUrlEnv: 'UNUSED_RPC_URL',
            }
            await deployments.save('wTARI', { address: token.address, abi: [] })
            await provider.send('hardhat_setCode', [token.address, '0x600160005260206000f3'])
            const legacy = legacyWtariArtifact('wTARIController')
            const impl = await deployments.deploy('wTARIController_ImplStandIn', {
                contract: legacy,
                from: deployer.address,
                args: [],
            })
            const proxyAdmin = await deployments.deploy('wTARIProxyAdmin', {
                contract: ProxyAdmin.default,
                from: deployer.address,
                args: [admin],
                deterministicDeployment: SALTS.wTARI,
            })

            const badInitCases = [
                new ethers.utils.Interface([
                    'function initialize(address,address,address,address,uint256)',
                ]).encodeFunctionData('initialize', [
                    token.address,
                    low,
                    owner.address,
                    admin,
                    ethers.utils.parseEther('500000'),
                ]),
                '0x',
            ]
            for (const [i, badInit] of badInitCases.entries()) {
                SALTS.wTARIController = ethers.utils.id(`SEC18 bad init case ${i}`)
                const proxyArgs = [impl.address, proxyAdmin.address, badInit]
                const expectedProxy = create2(SALTS.wTARIController, proxyCreationCode(proxyArgs))
                const tx = await deployer.sendTransaction({
                    to: CREATE2_FACTORY,
                    data: ethers.utils.hexConcat([expectedProxy.salt, expectedProxy.initCode]),
                })
                await tx.wait()
                // Populate token pointer slot 0 so only original.args[2] validation can catch the mismatch.
                await provider.send('hardhat_setStorageAt', [
                    expectedProxy.address,
                    '0x0',
                    ethers.utils.hexZeroPad(token.address, 32),
                ])
                await deployments.save('wTARIController', { address: expectedProxy.address, abi: legacy.abi })
                await deployments.save('wTARIController_Proxy', {
                    address: expectedProxy.address,
                    abi: [],
                    args: proxyArgs,
                    transactionHash: tx.hash,
                })
                await deployments.save('wTARIController_Implementation', {
                    ...impl,
                    storageLayout: legacy.storageLayout,
                })
                await rejects(
                    upgrade.upgradeWtariCalldataAction(
                        { chain: 31337, contract: 'wTARIController', deployImplementation: false, check: false },
                        hre,
                        config,
                        provider
                    ),
                    /original proxy initializer differs/
                )
            }
        } finally {
            Object.assign(SALTS, originalSalts)
            delete REFERENCE_SAFES[31337]
            for (const name of Object.keys(await deployments.all())) await deployments.delete(name)
            for (const [name, record] of Object.entries(records)) await deployments.save(name, record)
            await provider.send('evm_revert', [snapshot])
        }
    })

    it('wtariPackageProblems validates upgraded proxy args offline and rejects forged or malformed records', async function () {
        const tempDeployments = fs.mkdtempSync(path.join(os.tmpdir(), 'wtari-pkg-upgraded-'))
        const configFile = path.join(__dirname, '../../deploy/wtari/84532.json')
        const originalConfig = fs.readFileSync(configFile, 'utf8')
        try {
            fs.writeFileSync(configFile, JSON.stringify({ ...JSON.parse(originalConfig), bridgeStartBlock: 1234 }))
            const config = readWtariConfig(84532)
            const networkDir = path.join(tempDeployments, config.network.name)
            fs.mkdirSync(networkDir, { recursive: true })
            const tempHre = Object.assign(Object.create(hre), {
                config: { ...hre.config, paths: { ...hre.config.paths, deployments: tempDeployments } },
            })
            const fresh = await expectedWtariCreations(tempHre, config, officialLzEndpoint(config.network.eid, 84532))

            const legacyBridgeInit = new ethers.utils.Interface(['function initialize(address)']).encodeFunctionData(
                'initialize',
                [fresh.wTARI.address]
            )
            const legacyControllerInit = new ethers.utils.Interface([
                'function initialize(address,address,address,address,uint256)',
            ]).encodeFunctionData('initialize', [
                fresh.wTARI.address,
                config.mintLowSafe,
                config.mintHighSafe,
                config.proxyAdminOwner,
                ethers.utils.parseEther(config.lowMintDailyLimit),
            ])
            const honestBridgeArgs = [address(0x11), fresh.wTARIProxyAdmin.address, legacyBridgeInit]
            const honestControllerArgs = [address(0x12), fresh.wTARIProxyAdmin.address, legacyControllerInit]
            const honestBridgeProxy = create2(SALTS.wTARIBridge, proxyCreationCode(honestBridgeArgs)).address
            const honestControllerProxy = create2(
                SALTS.wTARIController,
                proxyCreationCode(honestControllerArgs)
            ).address

            const writeRecords = (bridgeArgs: unknown, controllerArgs: unknown) => {
                fs.writeFileSync(
                    path.join(networkDir, 'wTARIBridge.json'),
                    JSON.stringify({ address: honestBridgeProxy, linkedData: { wtari: { upgraded: true } } })
                )
                fs.writeFileSync(
                    path.join(networkDir, 'wTARIBridge_Proxy.json'),
                    JSON.stringify({ address: honestBridgeProxy, args: bridgeArgs })
                )
                fs.writeFileSync(
                    path.join(networkDir, 'wTARIController.json'),
                    JSON.stringify({ address: honestControllerProxy, linkedData: { wtari: { upgraded: true } } })
                )
                fs.writeFileSync(
                    path.join(networkDir, 'wTARIController_Proxy.json'),
                    JSON.stringify({ address: honestControllerProxy, args: controllerArgs })
                )
            }

            const baseEntry = () => {
                const entry: { [key: string]: string | number } = {}
                for (const name of WTARI_RECORD_NAMES) entry[name] = fresh[name].address
                entry.wTARIBridge = honestBridgeProxy
                entry.wTARIBridge_Proxy = honestBridgeProxy
                entry.wTARIController = honestControllerProxy
                entry.wTARIController_Proxy = honestControllerProxy
                entry.wTARIBridgeStartBlock = config.bridgeStartBlock as number
                return entry
            }

            writeRecords(honestBridgeArgs, honestControllerArgs)
            expect(await wtariPackageProblems(tempHre, { '84532': baseEntry() })).to.deep.equal([])

            // Forged ProxyAdmin in upgraded bridge proxy args must be rejected even if the entry matches its CREATE2 address.
            const wrongAdminArgs = [address(0x11), address(0x99), legacyBridgeInit]
            const wrongAdminProxy = create2(SALTS.wTARIBridge, proxyCreationCode(wrongAdminArgs)).address
            writeRecords(wrongAdminArgs, honestControllerArgs)
            expect(
                (
                    await wtariPackageProblems(tempHre, {
                        '84532': {
                            ...baseEntry(),
                            wTARIBridge: wrongAdminProxy,
                            wTARIBridge_Proxy: wrongAdminProxy,
                        },
                    })
                ).join('\n')
            ).to.include('wTARIBridge: original ProxyAdmin')

            // Forged initializer (wrong token or non-initialize selector) in upgraded proxy args must be rejected.
            const wrongTokenInit = new ethers.utils.Interface(['function initialize(address)']).encodeFunctionData(
                'initialize',
                [address(0x88)]
            )
            const wrongInitArgs = [address(0x11), fresh.wTARIProxyAdmin.address, wrongTokenInit]
            const wrongInitProxy = create2(SALTS.wTARIBridge, proxyCreationCode(wrongInitArgs)).address
            writeRecords(wrongInitArgs, honestControllerArgs)
            expect(
                (
                    await wtariPackageProblems(tempHre, {
                        '84532': {
                            ...baseEntry(),
                            wTARIBridge: wrongInitProxy,
                            wTARIBridge_Proxy: wrongInitProxy,
                        },
                    })
                ).join('\n')
            ).to.include('wTARIBridge: original proxy initializer')

            for (const badArgs of [
                [ethers.constants.AddressZero, fresh.wTARIProxyAdmin.address, legacyBridgeInit],
                undefined,
                ['not-three-args'],
            ]) {
                writeRecords(badArgs, honestControllerArgs)
                const problems = await wtariPackageProblems(tempHre, { '84532': baseEntry() })
                expect(problems.length).to.be.greaterThan(0)
            }
        } finally {
            fs.writeFileSync(configFile, originalConfig)
            fs.rmSync(tempDeployments, { recursive: true, force: true })
        }
    })

    it('checkWtariDeployment accepts Safe-upgraded legacy proxies and rejects unapproved upgrades or altered role admins', async function () {
        const { deployments } = hre
        const provider = hre.ethers.provider
        const snapshot = await provider.send('evm_snapshot', [])
        const records = await deployments.all()
        const { makeSafeProxy, SAFE_SINGLETON } = await import('./safeMock')
        const { legacyWtariArtifact } = await import('./legacyWtari')
        const ProxyAdmin = await import('hardhat-deploy/extendedArtifacts/ProxyAdmin.json')
        const originalSalts = { ...SALTS }
        SALTS.wTARI = ethers.utils.id('SEC18 full check token fixture')
        SALTS.wTARIBridge = ethers.utils.id('SEC18 full check bridge fixture')
        SALTS.wTARIController = ethers.utils.id('SEC18 full check controller fixture')
        const [deployer, safeOwner, otherOwner, , guardianOwner] = await hre.ethers.getSigners()
        try {
            for (const name of Object.keys(records)) await deployments.delete(name)
            const endpointArtifact = JSON.parse(
                fs.readFileSync(
                    path.join(
                        __dirname,
                        '../../node_modules/@layerzerolabs/oapp-evm/artifacts/EndpointV2Mock.sol/EndpointV2Mock.json'
                    ),
                    'utf8'
                )
            )
            const endpoint = await new ContractFactory(
                endpointArtifact.abi,
                endpointArtifact.bytecode.object,
                deployer
            ).deploy(1, deployer.address)
            const safeArtifact = JSON.parse(
                fs.readFileSync(path.join(__dirname, '../../out/SafeMock.sol/SafeMock.json'), 'utf8')
            )
            const template = await new ContractFactory(safeArtifact.abi, safeArtifact.bytecode.object, deployer).deploy(
                SAFE_SINGLETON,
                [],
                0
            )
            await provider.send('hardhat_setCode', [SAFE_SINGLETON, await provider.getCode(template.address)])

            const owners = [safeOwner.address, otherOwner.address]
            const adminSafe = new Contract(await makeSafeProxy(owners, 2), safeArtifact.abi, safeOwner)
            const lowSafe = await makeSafeProxy(owners, 2)
            const highSafe = await makeSafeProxy(owners, 2)
            const guardian = await makeSafeProxy([guardianOwner.address], 1)
            REFERENCE_SAFES[31337] = {
                mintLowSafe: await makeSafeProxy(owners, 2),
                mintHighSafe: await makeSafeProxy(owners, 2),
            }
            const config = {
                network: { name: 'hardhat', rpcUrlEnv: 'UNUSED_RPC_URL', defaultRpcUrl: '', eid: 1 },
                production: false,
                lowMintDailyLimit: '500000',
                mintLowSafe: lowSafe,
                mintHighSafe: highSafe,
                proxyAdminOwner: adminSafe.address,
                guardian,
                ootleHrp: 'otl_esm_',
                confirmations: 1,
                referenceChainId: 31337,
                referenceRpcUrlEnv: 'UNUSED_RPC_URL',
            }

            const token = await deployments.deploy('wTARI', {
                from: deployer.address,
                args: [endpoint.address],
                deterministicDeployment: SALTS.wTARI,
                proxy: {
                    proxyContract: 'OpenZeppelinTransparentProxy',
                    owner: adminSafe.address,
                    viaAdminContract: { name: 'wTARIProxyAdmin', artifact: ProxyAdmin.default },
                    execute: { init: { methodName: 'initialize', args: tokenInitializeArgs(config) } },
                },
            })
            const legacyController = await deployments.deploy('wTARIController', {
                contract: legacyWtariArtifact('wTARIController'),
                from: deployer.address,
                args: [],
                deterministicDeployment: SALTS.wTARIController,
                proxy: {
                    proxyContract: 'OpenZeppelinTransparentProxy',
                    owner: adminSafe.address,
                    viaAdminContract: { name: 'wTARIProxyAdmin' },
                    execute: {
                        init: {
                            methodName: 'initialize',
                            args: [
                                token.address,
                                lowSafe,
                                highSafe,
                                adminSafe.address,
                                ethers.utils.parseEther(config.lowMintDailyLimit),
                            ],
                        },
                    },
                },
            })
            await deployments.deploy('wTARIBridge', {
                contract: legacyWtariArtifact('wTARIBridge'),
                from: deployer.address,
                args: [],
                deterministicDeployment: SALTS.wTARIBridge,
                proxy: {
                    proxyContract: 'OpenZeppelinTransparentProxy',
                    owner: adminSafe.address,
                    viaAdminContract: { name: 'wTARIProxyAdmin' },
                    execute: { init: { methodName: 'initialize', args: [token.address] } },
                },
            })

            const grant = minterGrantTransaction(token.address, legacyController.address)
            await (await adminSafe.exec(grant.to, grant.data)).wait()

            for (const name of ['wTARIBridge', 'wTARIController'] as const) {
                const tx = await upgrade.upgradeWtariCalldataAction(
                    { chain: 31337, contract: name, deployImplementation: true, check: false },
                    hre,
                    config,
                    provider
                )
                await (await adminSafe.exec(tx?.to, tx?.data)).wait()
                await upgrade.upgradeWtariCalldataAction(
                    { chain: 31337, contract: name, deployImplementation: false, check: true },
                    hre,
                    config,
                    provider
                )
            }

            // Honest Safe-upgraded legacy deployment passes checkWtariDeployment.
            await checkWtariDeployment(hre, config, provider, { expectedLzEndpoint: endpoint.address })

            // Attack 1: hidden non-default AccessControl adminRole in storage is rejected.
            const roleAdminSnap = await provider.send('evm_snapshot', [])
            try {
                // ERC-7201 AccessControlStorage slot: mapping(bytes32 role => RoleData) at base, adminRole at +1.
                const acBase = '0x02dd7bc7dec4dceedda775e58dd541e08a116c6c53815c0bd028192f7b626800'
                const roleDataSlot = ethers.utils.keccak256(
                    ethers.utils.defaultAbiCoder.encode(
                        ['bytes32', 'uint256'],
                        [ethers.utils.id('HIGH_MINTER_ROLE'), acBase]
                    )
                )
                const adminRoleSlot = ethers.BigNumber.from(roleDataSlot).add(1).toHexString()
                await provider.send('hardhat_setStorageAt', [
                    legacyController.address,
                    adminRoleSlot,
                    ethers.utils.id('BACKDOOR_ADMIN_ROLE'),
                ])
                await rejects(
                    checkWtariDeployment(hre, config, provider, { expectedLzEndpoint: endpoint.address }),
                    /role admin/i
                )
            } finally {
                await provider.send('evm_revert', [roleAdminSnap])
            }

            // Attack 2: an Upgraded event outside a proxyAdminOwner Safe execution (e.g. before ProxyAdmin ownership
            // reached the Safe, or via a self-upgrading implementation) is rejected.
            const unapprovedUpgradeSnap = await provider.send('evm_snapshot', [])
            try {
                const proxyAdminAddress = (await deployments.get('wTARIProxyAdmin')).address
                const bridgeImpl = (await deployments.get('wTARIBridge_Implementation')).address
                const bridgeProxy = (await deployments.get('wTARIBridge')).address
                // Transfer ProxyAdmin to deployer, run upgrade(), and transfer back to adminSafe so current state looks clean.
                const paIface = new ethers.utils.Interface(ProxyAdmin.default.abi)
                await (
                    await adminSafe.exec(
                        proxyAdminAddress,
                        paIface.encodeFunctionData('transferOwnership', [deployer.address])
                    )
                ).wait()
                const paAsDeployer = new Contract(proxyAdminAddress, ProxyAdmin.default.abi, deployer)
                await (await paAsDeployer.upgrade(bridgeProxy, bridgeImpl)).wait()
                await (await paAsDeployer.transferOwnership(adminSafe.address)).wait()

                await rejects(
                    checkWtariDeployment(hre, config, provider, { expectedLzEndpoint: endpoint.address }),
                    /upgrade in transaction .* was not part of a proxyAdminOwner Safe execution/
                )
            } finally {
                await provider.send('evm_revert', [unapprovedUpgradeSnap])
            }

            // Attack 3: a proxy whose constructor _logic differs from the compiled implementation (e.g. a Trojan
            // initial _logic overwriting EIP-1967 implementation slot during construction) without a post-creation
            // proxyAdminOwner Safe upgrade to the compiled implementation is rejected.
            const trojanSnap = await provider.send('evm_snapshot', [])
            try {
                const legacyBridge = await deployments.deploy('wTARIBridge_LegacyTrojan', {
                    contract: legacyWtariArtifact('wTARIBridge'),
                    from: deployer.address,
                    args: [],
                })
                const proxyAdminAddress = (await deployments.get('wTARIProxyAdmin')).address
                const initData = new ethers.utils.Interface(['function initialize(address)']).encodeFunctionData(
                    'initialize',
                    [token.address]
                )
                const proxyArgs = [legacyBridge.address, proxyAdminAddress, initData]
                const created = create2(SALTS.wTARIBridge, proxyCreationCode(proxyArgs))
                const createTx = await (
                    await deployer.sendTransaction({
                        to: CREATE2_FACTORY,
                        data: ethers.utils.hexConcat([created.salt, created.initCode]),
                    })
                ).wait()

                const currentBridgeImpl = await deployments.get('wTARIBridge_Implementation')
                // Simulate a Trojan constructor setting up implementation slot, roles and emitted RoleGranted logs
                // without any proxyAdminOwner Safe upgrade transaction.
                await provider.send('hardhat_setStorageAt', [
                    created.address,
                    '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc',
                    ethers.utils.hexZeroPad(currentBridgeImpl.address, 32),
                ])
                // Seed PAUSER_ROLE and DEFAULT_ADMIN_ROLE via temporary Safe setup? Even before role replay, the
                // missing proxyAdminOwner Safe upgrade to currentBridgeImpl.address must be flagged.
                const acBase = '0x02dd7bc7dec4dceedda775e58dd541e08a116c6c53815c0bd028192f7b626800'
                for (const [role, holder] of [
                    [ethers.constants.HashZero, adminSafe.address],
                    [ethers.utils.id('PAUSER_ROLE'), guardian],
                ] as const) {
                    const roleSlot = ethers.utils.keccak256(
                        ethers.utils.defaultAbiCoder.encode(['bytes32', 'uint256'], [role, acBase])
                    )
                    const memberSlot = ethers.utils.keccak256(
                        ethers.utils.defaultAbiCoder.encode(['address', 'uint256'], [holder, roleSlot])
                    )
                    await provider.send('hardhat_setStorageAt', [
                        created.address,
                        memberSlot,
                        ethers.utils.hexZeroPad('0x01', 32),
                    ])
                }
                const currentBridgeRecord = await deployments.get('wTARIBridge')
                await deployments.save('wTARIBridge', {
                    ...currentBridgeRecord,
                    address: created.address,
                    linkedData: { wtari: { upgraded: true } },
                })
                await deployments.save('wTARIBridge_Proxy', {
                    address: created.address,
                    abi: [],
                    args: proxyArgs,
                    transactionHash: createTx.transactionHash,
                })
                await rejects(
                    checkWtariDeployment(hre, config, provider, { expectedLzEndpoint: endpoint.address }),
                    /wTARIBridge: upgraded proxy was not upgraded to .* by proxyAdminOwner/
                )
            } finally {
                await provider.send('evm_revert', [trojanSnap])
            }
        } finally {
            Object.assign(SALTS, originalSalts)
            delete REFERENCE_SAFES[31337]
            for (const name of Object.keys(await deployments.all())) await deployments.delete(name)
            for (const [name, record] of Object.entries(records)) await deployments.save(name, record)
            await provider.send('evm_revert', [snapshot])
        }
    })
})
