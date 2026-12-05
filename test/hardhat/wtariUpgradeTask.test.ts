import { rejects } from 'node:assert/strict'

import { expect } from 'chai'
import { ethers } from 'ethers'
import hre from 'hardhat'

import { readWtariConfig } from '../../tasks/wtari'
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
})
