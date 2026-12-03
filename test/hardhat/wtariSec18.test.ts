import { rejects } from 'node:assert/strict'

import { bech32m } from '@scure/base'
import { expect } from 'chai'
import { Contract, ContractFactory } from 'ethers'
import { ethers } from 'hardhat'
import ProxyAdmin from 'hardhat-deploy/extendedArtifacts/ProxyAdmin.json'
import Proxy from 'hardhat-deploy/extendedArtifacts/TransparentUpgradeableProxy.json'

import { legacyWtariArtifact } from './legacyWtari'

const addressFor = (hrp: string, tagLength = 0) =>
    bech32m.encode(hrp, bech32m.toWords(new Uint8Array(64 + tagLength)), 222)

// Exercise the public proxy interfaces, including rejection before either token interaction.
describe('wTARI SEC-18 proxy contracts', function () {
    let bridge: Contract
    let controller: Contract
    let guardian: string
    let admin: string
    let deployer: string
    let user: string

    beforeEach(async function () {
        const signers = await ethers.getSigners()
        ;[deployer, admin, guardian, user] = signers.map((s) => s.address)
        await ethers.provider.send('hardhat_setCode', [guardian, '0x00'])
        const proxy = new ContractFactory(Proxy.abi, Proxy.bytecode, signers[0])
        const proxyAdmin = await new ContractFactory(ProxyAdmin.abi, ProxyAdmin.bytecode, signers[0]).deploy(admin)
        const bf = await ethers.getContractFactory('wTARIBridge')
        const bi = await bf.deploy('otl_esm_')
        bridge = bf.attach(
            (
                await proxy.deploy(
                    bi.address,
                    proxyAdmin.address,
                    bf.interface.encodeFunctionData('initialize', [user, admin, guardian])
                )
            ).address
        )
        const cf = await ethers.getContractFactory('wTARIController')
        const ci = await cf.deploy()
        controller = cf.attach(
            (
                await proxy.deploy(
                    ci.address,
                    proxyAdmin.address,
                    cf.interface.encodeFunctionData('initialize', [user, user, user, admin, guardian, 500000])
                )
            ).address
        )
    })

    afterEach(async function () {
        await ethers.provider.send('hardhat_setCode', [guardian, '0x'])
        await ethers.provider.send('hardhat_setCode', [user, '0x'])
    })

    it('test_fresh_roles_assign_only_configured_holders', async function () {
        for (const target of [bridge, controller]) {
            expect(await target.hasRole(ethers.constants.HashZero, admin)).to.equal(true)
            expect(await target.hasRole(ethers.constants.HashZero, deployer)).to.equal(false)
            expect(await target.hasRole(await target.PAUSER_ROLE(), guardian)).to.equal(true)
            expect(await target.hasRole(await target.PAUSER_ROLE(), deployer)).to.equal(false)
        }
        expect(await controller.LOW_MINTER_ROLE()).to.equal(ethers.utils.id('LOW_MINTER_ROLE'))
        expect(await controller.HIGH_MINTER_ROLE()).to.equal(ethers.utils.id('HIGH_MINTER_ROLE'))
        expect((await controller.lowMintDailyLimit()).toString()).to.equal('500000')
    })

    it('test_pause_stops_all_entry_points_and_only_admin_resumes', async function () {
        for (const target of [bridge, controller]) {
            await rejects(target.pause(), /AccessControlUnauthorizedAccount/)
            await target.connect(await ethers.getSigner(guardian)).pause()
            await rejects(
                target.connect(await ethers.getSigner(guardian)).unpause(),
                /AccessControlUnauthorizedAccount/
            )
        }
        await rejects(bridge.bridgeToTari(addressFor('otl_esm_'), 1000), /EnforcedPause/)
        await rejects(
            bridge.bridgeToTariWithAuthorization(
                '',
                0,
                0,
                0,
                ethers.constants.HashZero,
                0,
                ethers.constants.HashZero,
                ethers.constants.HashZero
            ),
            /EnforcedPause/
        )
        for (const method of ['mintLowAmount', 'mintHighAmount']) {
            await rejects(controller.connect(await ethers.getSigner(user))[method](user, 1), /EnforcedPause/)
        }
        for (const target of [bridge, controller]) {
            await target.connect(await ethers.getSigner(admin)).unpause()
            expect(await target.paused()).to.equal(false)
        }
        // The token is the stub at `user`, which is also both minters.
        await ethers.provider.send('hardhat_setCode', [user, '0x600160005260206000f3'])
        await controller.connect(await ethers.getSigner(user)).mintLowAmount(user, 1)
        const receipt = await (
            await bridge.bridgeToTari(addressFor('otl_esm_'), ethers.utils.parseEther('1000'))
        ).wait()
        expect(receipt.events.some((e: { event: string }) => e.event === 'TokensUnwrapped')).to.equal(true)
    })

    it('test_value_rejections_precede_token_calls_on_both_paths', async function () {
        for (const [value, error] of [
            [ethers.utils.parseEther('999'), 'InsufficientAmount'],
            [ethers.utils.parseEther('1000').add(1), 'InvalidAmountPrecision'],
        ] as const) {
            await rejects(bridge.bridgeToTari(addressFor('otl_esm_'), value), new RegExp(error))
            await rejects(
                bridge.bridgeToTariWithAuthorization(
                    addressFor('otl_esm_'),
                    value,
                    0,
                    0,
                    ethers.constants.HashZero,
                    0,
                    ethers.constants.HashZero,
                    ethers.constants.HashZero
                ),
                new RegExp(error)
            )
        }
    })

    it('test_ootle_rejects_malformed_encoding_before_either_burn', async function () {
        const valid = addressFor('otl_esm_')
        for (const address of [
            '',
            addressFor('otl_'),
            valid.toUpperCase(),
            `${valid.slice(0, -1)}b`,
            `${valid.slice(0, -1)}\0`,
            `${valid.slice(0, -1)} `,
            addressFor('otl_esm_', 65),
            valid.slice(0, -1),
            `${valid}qq`,
        ]) {
            const amount = ethers.utils.parseEther('1000')
            await rejects(bridge.bridgeToTari(address, amount), /InvalidTargetTariAddress/)
            await rejects(
                bridge.bridgeToTariWithAuthorization(
                    address,
                    amount,
                    0,
                    0,
                    ethers.constants.HashZero,
                    0,
                    ethers.constants.HashZero,
                    ethers.constants.HashZero
                ),
                /InvalidTargetTariAddress/
            )
        }
    })

    it('test_encoder_bounds_accept_mainnet_and_esmeralda_with_optional_tags', async function () {
        await ethers.provider.send('hardhat_setCode', [user, '0x600160005260206000f3'])
        const bf = await ethers.getContractFactory('wTARIBridge')
        const proxy = new ContractFactory(Proxy.abi, Proxy.bytecode, await ethers.getSigner(deployer))
        const pa = await new ContractFactory(
            ProxyAdmin.abi,
            ProxyAdmin.bytecode,
            await ethers.getSigner(deployer)
        ).deploy(admin)
        for (const hrp of ['otl_', 'otl_esm_']) {
            const implementation = await bf.deploy(hrp)
            const target = bf.attach(
                (
                    await proxy.deploy(
                        implementation.address,
                        pa.address,
                        bf.interface.encodeFunctionData('initialize', [user, admin, guardian])
                    )
                ).address
            )
            expect(await target.ootleHrp()).to.equal(hrp)
            let nonce = 0
            for (const tagLength of [0, 1, 64]) {
                const address = addressFor(hrp, tagLength)
                const receipt = await (await target.bridgeToTari(address, ethers.utils.parseEther('1000'))).wait()
                const event = receipt.events.find((e: { event: string }) => e.event === 'TokensUnwrapped')
                expect(event.args.targetTariAddress).to.equal(address)
                expect(event.args.nonce.toNumber()).to.equal(nonce++)
                await target.bridgeToTariWithAuthorization(
                    address,
                    ethers.utils.parseEther('1000'),
                    0,
                    0,
                    ethers.constants.HashZero,
                    0,
                    ethers.constants.HashZero,
                    ethers.constants.HashZero
                )
                nonce++
            }
        }
    })

    it('test_plain_upgrade_requires_proxy_admin_setup_and_preserves_linear_state', async function () {
        await ethers.provider.send('hardhat_setCode', [user, '0x600160005260206000f3'])
        const signer = await ethers.getSigner(deployer)
        const pa = await new ContractFactory(ProxyAdmin.abi, ProxyAdmin.bytecode, signer).deploy(admin)
        const proxy = new ContractFactory(Proxy.abi, Proxy.bytecode, signer)
        for (const name of ['wTARIBridge', 'wTARIController'] as const) {
            const old = legacyWtariArtifact(name)
            const oldFactory = new ContractFactory(old.abi, old.bytecode, signer)
            const legacy = await oldFactory.deploy()
            const args = name === 'wTARIBridge' ? [user] : [user, user, user, admin, 500000]
            const deployed = await proxy.deploy(
                legacy.address,
                pa.address,
                oldFactory.interface.encodeFunctionData('initialize', args)
            )
            const currentFactory = await ethers.getContractFactory(name)
            const implementation =
                name === 'wTARIBridge' ? await currentFactory.deploy('otl_esm_') : await currentFactory.deploy()
            const target = currentFactory.attach(deployed.address)
            if (name === 'wTARIBridge')
                await oldFactory.attach(deployed.address).bridgeToTari('legacy target', ethers.utils.parseEther('1000'))
            else
                await oldFactory
                    .attach(deployed.address)
                    .connect(await ethers.getSigner(user))
                    .mintLowAmount(user, 10)
            const slots = await Promise.all(
                [0, 1, 2, 3].map((slot) => ethers.provider.getStorageAt(deployed.address, slot))
            )
            await pa.connect(await ethers.getSigner(admin)).upgrade(deployed.address, implementation.address)
            const fresh = name === 'wTARIBridge' ? [user, admin, guardian] : [user, user, user, admin, guardian, 500000]
            if (name === 'wTARIBridge') {
                await rejects(target.bridgeToTari('legacy target', 0), /InvalidInitialization/)
                await rejects(
                    target.bridgeToTariWithAuthorization(
                        'legacy target',
                        0,
                        0,
                        0,
                        ethers.constants.HashZero,
                        27,
                        ethers.constants.HashZero,
                        ethers.constants.HashZero
                    ),
                    /InvalidInitialization/
                )
            } else {
                const minter = target.connect(await ethers.getSigner(user))
                await rejects(minter.mintLowAmount(user, 10), /InvalidInitialization/)
                await rejects(minter.mintHighAmount(user, 10), /InvalidInitialization/)
            }
            await rejects(target.initialize(...fresh), /InvalidInitialization/)
            const setup = name === 'wTARIBridge' ? [admin, guardian] : [guardian]
            await rejects(target.initializeV2(...setup), /NotProxyAdmin/)
            await pa
                .connect(await ethers.getSigner(admin))
                .upgradeAndCall(
                    deployed.address,
                    implementation.address,
                    currentFactory.interface.encodeFunctionData('initializeV2', setup)
                )
            expect(
                await Promise.all([0, 1, 2, 3].map((slot) => ethers.provider.getStorageAt(deployed.address, slot)))
            ).to.deep.equal(slots)
            expect(await target.hasRole(ethers.constants.HashZero, admin)).to.equal(true)
            expect(await target.hasRole(await target.PAUSER_ROLE(), guardian)).to.equal(true)
            await rejects(
                pa
                    .connect(await ethers.getSigner(admin))
                    .upgradeAndCall(
                        deployed.address,
                        implementation.address,
                        currentFactory.interface.encodeFunctionData('initializeV2', setup)
                    ),
                /InvalidInitialization/
            )
        }
    })

    it('test_upgrade_setup_rejects_every_non_proxy_admin', async function () {
        await rejects(bridge.initializeV2(admin, guardian), /NotProxyAdmin/)
        await rejects(controller.initializeV2(guardian), /NotProxyAdmin/)
    })
})
