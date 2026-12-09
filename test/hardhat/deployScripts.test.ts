import { expect } from 'chai'
import { ethers } from 'ethers'
import hre, { deployments } from 'hardhat'
import { HardhatRuntimeEnvironment } from 'hardhat/types'

import deployWxtm from '../../deploy/wxtm/0_wXTM'
import deployController from '../../deploy/wxtm/1_wXTMController'
import deployBridge from '../../deploy/wxtm/2_wXTMBridge'

import { makeSafeProxy } from './safeMock'

describe('deploy/wxtm scripts', function () {
    this.timeout(120_000)

    it('deploy new proxies once; reruns send nothing and change no record, also after an admin rotation', async function () {
        await deployments.fixture(['none']) // empty in-memory deployments
        const [deployer, admin, newAdmin] = await hre.ethers.getSigners()
        const from = deployer.address
        const guardian = await makeSafeProxy(['0x7777777777777777777777777777777777777777'])
        // A proxy initialised with the admin as DEFAULT_ADMIN_ROLE stands in for wXTM (recorded as this repo's build, so
        // 0_wXTM only checks that role for the recorded admin, also after the rotation).
        const wxtm = (
            await deployments.deploy('wXTMStandIn', {
                contract: 'wTARIController',
                from,
                proxy: {
                    proxyContract: 'OpenZeppelinTransparentProxy',
                    owner: admin.address,
                    execute: {
                        init: { methodName: 'initialize', args: [from, from, from, admin.address, guardian, 0] },
                    },
                },
            })
        ).address
        await deployments.save('wXTM', {
            address: wxtm,
            abi: [],
            execute: { methodName: 'initializeV1', args: ['WrappedXTM', 'wXTM', '1', admin.address] },
        })

        const runAll = async (configuredAdmin: string) => {
            const scriptHre = Object.assign(Object.create(hre), {
                getNamedAccounts: async () => ({
                    // Mainnet's minters; any addresses other than the guardian's owners.
                    lowMinter: '0x7cC835597EADFa3C5A5d9f0B90c0491C289B8Eee',
                    highMinter: '0xFa2459708A9549C371963a3fCd239dd614E8D52C',
                    deployer: from,
                    admin: configuredAdmin,
                    guardian,
                }),
            }) as HardhatRuntimeEnvironment
            for (const script of [deployWxtm, deployController, deployBridge]) await script(scriptHre)
        }
        const records = async () =>
            Object.fromEntries(
                Object.entries(await deployments.all()).map(([name, d]) => [name, [d.address, d.implementation]])
            )
        const nonces = async () =>
            Promise.all([from, admin.address, newAdmin.address].map((a) => hre.ethers.provider.getTransactionCount(a)))

        // The scripts wait for 5 confirmations.
        await hre.network.provider.send('evm_setIntervalMining', [10])
        try {
            await runAll(admin.address)
            const bridge = await deployments.get('wXTMBridge')
            expect(bridge.implementation).to.not.equal(undefined)
            expect((await deployments.get('wXTM')).address).to.equal(wxtm)

            const [deployed, sent] = [await records(), await nonces()]
            await runAll(admin.address)
            expect(await nonces()).to.deep.equal(sent)
            expect(await records()).to.deep.equal(deployed)

            // Admin rotation: a rerun must not deploy a ProxyAdmin for the new admin.
            await deployments.execute(
                'DefaultProxyAdmin',
                { from: admin.address },
                'transferOwnership',
                newAdmin.address
            )
            for (const name of ['wXTMController', 'wXTMBridge']) {
                const adminRole = ethers.constants.HashZero
                await deployments.execute(name, { from: admin.address }, 'grantRole', adminRole, newAdmin.address)
            }
            const [rotated, sentRotated] = [await records(), await nonces()]
            await runAll(newAdmin.address)
            expect(await nonces()).to.deep.equal(sentRotated)
            expect(await records()).to.deep.equal(rotated)
        } finally {
            await hre.network.provider.send('evm_setIntervalMining', [0])
        }
    })

    it('0_wXTM refuses its own recorded build whose admin lacks DEFAULT_ADMIN_ROLE, not an older build', async function () {
        await deployments.fixture(['none'])
        const [deployer, admin] = await hre.ethers.getSigners()
        // As after a deploy whose proxy was not initialised: the record exists, the role does not.
        const wxtm = (await deployments.deploy('wXTMStandIn', { contract: 'wXTMBridge', from: deployer.address }))
            .address
        const record = (methodName: string) =>
            deployments.save('wXTM', {
                address: wxtm,
                abi: [],
                execute: { methodName, args: ['WrappedXTM', 'wXTM', '1', admin.address] },
            })
        const scriptHre = Object.assign(Object.create(hre), {
            getNamedAccounts: async () => ({ deployer: deployer.address, admin: admin.address }),
        }) as HardhatRuntimeEnvironment
        let error: Error | undefined
        await record('initializeV1')
        await deployWxtm(scriptHre).catch((e: Error) => (error = e))
        expect(error?.message).to.match(
            /wXTM proxy 0x[0-9a-fA-F]{40}: admin 0x[0-9a-fA-F]{40} lacks DEFAULT_ADMIN_ROLE \(not initialised to the admin\)/
        )

        // An older test build (the testnet records) is not this repo's: it is left alone, not refused.
        await record('initializeV7')
        await deployWxtm(scriptHre)
    })

    it('0_wXTM refuses a recorded deployment with no on-chain bytecode, missing execute metadata, or bad initialAdmin', async function () {
        await deployments.fixture(['none'])
        const [deployer, admin] = await hre.ethers.getSigners()
        const scriptHre = Object.assign(Object.create(hre), {
            getNamedAccounts: async () => ({ deployer: deployer.address, admin: admin.address }),
        }) as HardhatRuntimeEnvironment

        // Recorded address with no deployed bytecode on-chain (even for legacy initializeV7).
        const emptyAddress = '0x' + '9'.repeat(40)
        await deployments.save('wXTM', {
            address: emptyAddress,
            abi: [],
            execute: { methodName: 'initializeV7', args: ['WrappedXTM', 'wXTM', '7', admin.address] },
        })
        let noCodeError: Error | undefined
        await deployWxtm(scriptHre).catch((e: Error) => (noCodeError = e))
        expect(noCodeError?.message).to.match(/wXTM.*has no contract code/)

        // Recorded contract with code, but missing `execute` metadata (incomplete/corrupt record).
        const deployedStandIn = (
            await deployments.deploy('wXTMCodeStandIn', { contract: 'wXTMBridge', from: deployer.address })
        ).address
        await deployments.save('wXTM', {
            address: deployedStandIn,
            abi: [],
        })
        let missingExecError: Error | undefined
        await deployWxtm(scriptHre).catch((e: Error) => (missingExecError = e))
        expect(missingExecError?.message).to.match(/wXTM.*missing valid initializer metadata/)

        // initializeV1 record with malformed/zero initialAdmin argument.
        await deployments.save('wXTM', {
            address: deployedStandIn,
            abi: [],
            execute: { methodName: 'initializeV1', args: ['WrappedXTM', 'wXTM', '1', ethers.constants.AddressZero] },
        })
        let zeroAdminError: Error | undefined
        await deployWxtm(scriptHre).catch((e: Error) => (zeroAdminError = e))
        expect(zeroAdminError?.message).to.match(/wXTM.*invalid initial admin/)
    })

    it('0_wXTM refuses a fresh deploy when network config lacks eid or EndpointV2 has no code', async function () {
        await deployments.fixture(['none'])
        const [deployer, admin] = await hre.ethers.getSigners()

        const noEidHre = Object.assign(Object.create(hre), {
            network: { ...hre.network, name: 'custom-no-eid', config: { ...hre.network.config, eid: undefined } },
            getNamedAccounts: async () => ({ deployer: deployer.address, admin: admin.address }),
        }) as HardhatRuntimeEnvironment
        let noEidError: Error | undefined
        await deployWxtm(noEidHre).catch((e: Error) => (noEidError = e))
        expect(noEidError?.message).to.match(/No LayerZero eid configured for network "custom-no-eid"/)

        // Known eid (Sepolia 40161), but EndpointV2 has no code on local Hardhat chain.
        const noEndpointCodeHre = Object.assign(Object.create(hre), {
            network: { ...hre.network, name: 'local-sepolia-fork', config: { ...hre.network.config, eid: 40161 } },
            getNamedAccounts: async () => ({ deployer: deployer.address, admin: admin.address }),
        }) as HardhatRuntimeEnvironment
        let noEndpointCodeError: Error | undefined
        await deployWxtm(noEndpointCodeHre).catch((e: Error) => (noEndpointCodeError = e))
        expect(noEndpointCodeError?.message).to.match(/LayerZero EndpointV2.*has no contract code/)
    })
})
