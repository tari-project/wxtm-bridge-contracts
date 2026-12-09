import fs from 'fs'
import http from 'http'
import { AddressInfo } from 'net'
import path from 'path'

import { SignerWithAddress } from '@nomiclabs/hardhat-ethers/signers'
import { expect } from 'chai'
import { Contract, ContractFactory } from 'ethers'
import hre, { deployments, ethers } from 'hardhat'
import { traverseMultipleDirectory } from 'hardhat-deploy/dist/src/utils'
import ProxyAdmin from 'hardhat-deploy/extendedArtifacts/ProxyAdmin.json'

import { networkForChain } from '../../scripts/wtari'
import {
    MIN_CREATION_CONFIRMATIONS,
    REFERENCE_SAFES,
    SALTS,
    WTARI_RECORD_NAMES,
    WtariChainConfig,
    checkSafes,
    checkWtariDeployment,
    creationTransaction,
    deployWtari,
    etherscanVerify,
    expectedWtariCreations,
    exportedChainEntry,
    fetchLogs,
    officialLzEndpoint,
    readWtariConfig,
    safeTxHashes,
    uncheckedImmutables,
    verifyWtariContracts,
    withRedactedRpcUrls,
    wtariPackageProblems,
} from '../../tasks/wtari'
import { upgradeWtariCalldataAction } from '../../tasks/wtari-upgrade'
import { safeFallbackHandlers, safeSingletons } from '../../utils/safe'
import { WagmiAddress, getDeployments, getWtariChains } from '../../wxtm-bridge-contracts-typechain/deployments'

import { SAFE_SINGLETON, makeSafeProxy } from './safeMock'

const ROOT = path.join(__dirname, '..', '..')
const OOTLE_ADDRESS =
    'otl_esm_1ute2uzn2h388r2yy49su2qz3tavwxzm25kpdmrdk5ev5tcyd94mw9u4wpf4tcnn34zz2jcw9qpg47k8rpd42tqka3km2vk29uzxj6as8vmecs'

async function expectRejection(promise: Promise<unknown>, message: string) {
    let error: Error | undefined
    try {
        await promise
    } catch (e) {
        error = e as Error
    }
    expect(error?.message).to.include(message)
}

describe('wTARI config files', function () {
    it('are not picked up by the hardhat-deploy script loader', function () {
        const scripts = traverseMultipleDirectory(hre.config.paths.deploy)
        expect(scripts.length).to.be.greaterThan(0)
        for (const script of scripts) {
            expect(script).to.not.include(path.join('deploy', 'wtari'))
            expect(script.endsWith('.ts')).to.equal(true)
        }
    })

    it('resolve the hardhat network for the npm run <task>:wtari wrapper', function () {
        expect(networkForChain('84532')).to.equal('base-sepolia-testnet')
        expect(networkForChain('8453')).to.equal('base-mainnet')
        expect(() => networkForChain('1')).to.throw('No wTARI config for chain 1')
        expect(() => networkForChain('0')).to.throw('Invalid chainId "0": must be a positive integer')
        expect(() => networkForChain('../../package')).to.throw(
            'Invalid chainId "../../package": must be a positive integer'
        )
    })

    it('point the Base explorers at the Etherscan V2 API', function () {
        for (const chainId of [84532, 8453]) {
            const explorer = readWtariConfig(chainId).explorer
            expect(explorer?.apiURL).to.equal(`https://api.etherscan.io/v2/api?chainid=${chainId}`)
        }
        expect(readWtariConfig(8453).production).to.equal(true)
        expect(readWtariConfig(84532).production).to.equal(false)
    })

    it('pin the LayerZero endpoint per eid and tie each eid to its chain', function () {
        expect(officialLzEndpoint(40245, 84532)).to.equal('0x6EDCE65403992e310A62460808c4b910D972f10f')
        expect(officialLzEndpoint(30184, 8453)).to.equal('0x1a44076050125825900e736c501f859c50fE728c')
        expect(() => officialLzEndpoint(40245, 8453)).to.throw(
            'LayerZero eid 40245 belongs to chain 84532, not chain 8453'
        )
        expect(() => officialLzEndpoint(40231, 421614)).to.throw('pin the endpoint for eid 40231 in tasks/wtari.ts')
    })

    it('flag immutables that check:wtari does not check through a getter', function () {
        expect(uncheckedImmutables('wTARI', ['endpoint', 'decimalConversionRate'])).to.deep.equal([])
        expect(uncheckedImmutables('wTARI', ['endpoint', 'rogue'])).to.deep.equal(['rogue'])
        expect(uncheckedImmutables('wTARIBridge', ['anything'])).to.deep.equal(['anything'])
    })

    it('take the allowed Safe singletons and fallback handlers for each chain from @safe-global/safe-deployments', function () {
        for (const chainId of [8453, 84532]) {
            const singletons = safeSingletons(chainId)
            // v1.3.0 canonical + eip155, v1.4.1, and v1.5.0 where listed.
            expect(singletons).to.include('0x69f4d1788e39c87893c980c06edf4b7f686e2938')
            expect(singletons).to.include('0xfb1bffc9d739b8d520daf37df666da4c687191ea')
            expect(singletons).to.include('0x29fcb43b46531bca003ddc8fcb67ffe91900c762')

            const handlers = safeFallbackHandlers(chainId)
            expect(handlers).to.include('0xf48f2b2d2a534e402487b3ee7c18c33aec0fe5e4')
            expect(handlers).to.include('0xfd0732dc9e303f09fcef3a7388ad10a83459ec99')
            expect(handlers).to.include('0x017062a1de2fe6b99be3d9d37841fed19f573804')
            // ExtensibleFallbackHandler and TokenCallbackHandler (v1.5.0) must not be allowed.
            expect(handlers).to.not.include('0x85a8ca358d388530ad0fb95d0cb89dd44fc242c3')
            expect(handlers).to.not.include('0x54e86d004d71a8d2112ec75face57d730b0433f3')
        }
        // Only CompatibilityFallbackHandler: v1.3.0 canonical + eip155, v1.4.1, v1.5.0 on Base mainnet.
        expect(safeFallbackHandlers(8453).sort()).to.deep.equal(
            [
                '0x017062a1de2fe6b99be3d9d37841fed19f573804',
                '0x3efcbb83a4a7afcb4f68d501e2c2203a38be77f4',
                '0xf48f2b2d2a534e402487b3ee7c18c33aec0fe5e4',
                '0xfd0732dc9e303f09fcef3a7388ad10a83459ec99',
            ].sort()
        )
        expect(safeSingletons(8453)).to.include('0xedd160febbd92e350d4d398fb636302fccd67c7e')
        expect(safeSingletons(999999)).to.deep.equal([])
        expect(safeFallbackHandlers(999999)).to.deep.equal([])
    })

    it('reject configs that could leak secrets or drop production protections', function () {
        // Scratch configs: 999999 is not a real chain; 42161 (Arbitrum) is on the built-in mainnet list.
        const testnet = { ...readWtariConfig(84532), explorer: undefined }
        const mainnet = { ...readWtariConfig(8453), explorer: undefined }
        const explorer = (apiURL: string) => ({ apiURL, browserURL: '' })
        const cases: [number, object, string][] = [
            [999999, { ...testnet, referenceRpcUrlEnv: 'PRIVATE_KEY' }, 'RPC env var PRIVATE_KEY must match'],
            [
                999999,
                { ...testnet, network: { ...testnet.network, rpcUrlEnv: 'KMS_KEY_ID' } },
                'RPC env var KMS_KEY_ID must match',
            ],
            [
                999999,
                { ...testnet, explorer: explorer('https://evil.example/v2/api?chainid=999999') },
                'explorer.apiURL must be https://api.etherscan.io',
            ],
            [
                999999,
                { ...testnet, explorer: explorer('http://api.etherscan.io/v2/api?chainid=999999') },
                'explorer.apiURL must be https://api.etherscan.io',
            ],
            [
                999999,
                { ...testnet, explorer: explorer('https://api.etherscan.io/v2/api?chainid=84532') },
                'explorer.apiURL must have chainid=999999',
            ],
            [999999, { ...testnet, production: undefined }, '"production" must be true or false'],
            [999999, { ...testnet, lowMintDailyLimit: 500000 }, '"lowMintDailyLimit" must be a string of whole tokens'],
            [999999, { ...testnet, bridgeStartBlock: 0 }, '"bridgeStartBlock" must be a positive integer'],
            [999999, { ...testnet, bridgeStartBlock: '5' }, '"bridgeStartBlock" must be a positive integer'],
            [999999, { ...testnet, lowMintDailyLimit: '1.5' }, '"lowMintDailyLimit" must be a string of whole tokens'],
            [999999, { ...testnet, production: true }, '"production" must be true exactly when referenceChainId is 1'],
            [999999, { ...mainnet, production: false }, '"production" must be true exactly when referenceChainId is 1'],
            [42161, { ...testnet, production: false }, 'chain 42161 is a mainnet, so "production" must be true'],
            [999999, { ...testnet, ootleHrp: 'otl_' }, '"ootleHrp" must be otl_esm_'],
        ]
        for (const [chainId, bad, message] of cases) {
            const file = path.join(ROOT, 'deploy', 'wtari', `${chainId}.json`)
            fs.writeFileSync(file, JSON.stringify(bad))
            try {
                expect(() => readWtariConfig(chainId)).to.throw(message)
            } finally {
                fs.rmSync(file, { force: true })
            }
        }
    })

    it('redact RPC URLs from errors', async function () {
        const config = readWtariConfig(84532)
        process.env.SEPOLIA_RPC_URL = 'https://sepolia.example/v2/SECRET_KEY'
        try {
            await expectRejection(
                withRedactedRpcUrls(config, async () => {
                    throw new Error(`could not detect network (url="${process.env.SEPOLIA_RPC_URL}")`)
                }),
                'could not detect network (url="<SEPOLIA_RPC_URL>")'
            )
        } finally {
            delete process.env.SEPOLIA_RPC_URL
        }
    })
})

// Local stand-in for the Etherscan V2 API: answers by `action` and records request URLs.
async function startExplorerStub(replies: { [action: string]: object }) {
    const urls: string[] = []
    const server = http.createServer((req, res) => {
        urls.push(`${req.method} ${req.url}`)
        const action =
            req.method === 'POST'
                ? 'verifysourcecode'
                : (new URL(req.url ?? '', 'http://stub').searchParams.get('action') ?? '')
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify(replies[action] ?? {}))
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const apiURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v2/api?chainid=84532`
    return { server, urls, apiURL }
}

describe('Etherscan V2 verification', function () {
    const form = { contractaddress: '0x01', contractname: 'contracts/wTARI.sol:wTARI', compilerversion: 'v0.8.22' }

    it('submits and polls with the chainid query kept', async function () {
        const stub = await startExplorerStub({
            verifysourcecode: { status: '1', result: 'guid-1' },
            checkverifystatus: { status: '1', result: 'Pass - Verified' },
        })
        await etherscanVerify(stub.apiURL, 'key', form)
        stub.server.close()

        expect(stub.urls[0]).to.equal('POST /v2/api?chainid=84532')
        expect(stub.urls[1]).to.match(/^GET \/v2\/api\?chainid=84532&.*action=checkverifystatus.*guid=guid-1/)
    })

    it('throws when the explorer rejects the submission', async function () {
        const stub = await startExplorerStub({
            verifysourcecode: { status: '0', message: 'NOTOK', result: 'Invalid API Key' },
        })
        await expectRejection(etherscanVerify(stub.apiURL, 'key', form), 'submit failed: NOTOK Invalid API Key')
        stub.server.close()
    })

    it('accepts "already verified" only when the published compiler and contract name match', async function () {
        const alreadyVerified = { status: '0', result: 'Contract source code already verified' }
        const matching = await startExplorerStub({
            verifysourcecode: alreadyVerified,
            getsourcecode: { status: '1', result: [{ ContractName: 'wTARI', CompilerVersion: 'v0.8.22' }] },
        })
        await etherscanVerify(matching.apiURL, 'key', form)
        matching.server.close()

        const different = await startExplorerStub({
            verifysourcecode: alreadyVerified,
            getsourcecode: { status: '1', result: [{ ContractName: 'Evil', CompilerVersion: 'v0.8.22' }] },
        })
        await expectRejection(etherscanVerify(different.apiURL, 'key', form), 'already verified with different source')
        different.server.close()
    })
})

describe('deploy:wtari dry run', function () {
    let deployer: SignerWithAddress
    let safeOwner: SignerWithAddress
    let user: SignerWithAddress
    let safeAbi: object[]
    let safeMockFactory: ContractFactory
    let endpoint: Contract
    let lowSafe: Contract
    let highSafe: Contract
    let adminSafe: Contract
    let config: WtariChainConfig

    const toQuantity = (value: string | number) => ethers.BigNumber.from(value).toHexString()
    const toWord = (value: string | number) => ethers.utils.hexZeroPad(ethers.BigNumber.from(value).toHexString(), 32)
    const setStorage = (address: string, slot: string | number, value: string | number) =>
        ethers.provider.send('hardhat_setStorageAt', [address, toQuantity(slot), toWord(value)])

    async function makeSafe(owners: string[], threshold: number, singleton?: string) {
        return new Contract(await makeSafeProxy(owners, threshold, singleton), safeAbi, safeOwner)
    }

    async function contracts() {
        return {
            token: await ethers.getContractAt('wTARI', (await deployments.get('wTARI')).address),
            controller: await ethers.getContractAt(
                'wTARIController',
                (await deployments.get('wTARIController')).address
            ),
            bridge: await ethers.getContractAt('wTARIBridge', (await deployments.get('wTARIBridge')).address),
        }
    }

    before(async function () {
        ;[deployer, safeOwner, user] = await ethers.getSigners()

        // This EndpointV2Mock keeps a public `delegates` mapping like the real EndpointV2.
        const endpointArtifact = JSON.parse(
            fs.readFileSync(
                path.join(
                    ROOT,
                    'node_modules/@layerzerolabs/oapp-evm/artifacts/EndpointV2Mock.sol/EndpointV2Mock.json'
                ),
                'utf8'
            )
        )
        endpoint = await new ContractFactory(endpointArtifact.abi, endpointArtifact.bytecode.object, deployer).deploy(
            1,
            deployer.address
        )

        // SafeMock is a test-only contract, so it is compiled by forge rather than hardhat.
        const safeArtifact = JSON.parse(fs.readFileSync(path.join(ROOT, 'out/SafeMock.sol/SafeMock.json'), 'utf8'))
        safeAbi = safeArtifact.abi
        safeMockFactory = new ContractFactory(safeAbi, safeArtifact.bytecode.object, deployer)
        const template = await safeMockFactory.deploy(SAFE_SINGLETON, [], 0)
        await ethers.provider.send('hardhat_setCode', [SAFE_SINGLETON, await ethers.provider.getCode(template.address)])

        const owners = [safeOwner.address, user.address]
        REFERENCE_SAFES[31337] = {
            mintLowSafe: (await makeSafe(owners, 2)).address,
            mintHighSafe: (await makeSafe(owners, 2)).address,
        }
        lowSafe = await makeSafe([user.address, safeOwner.address], 2)
        // Standard Safes deployed via the official factory configure CompatibilityFallbackHandler.
        await setStorage(
            lowSafe.address,
            ethers.utils.id('fallback_manager.handler.address'),
            '0xfd0732Dc9E303f09fCEf3a7388Ad10A83459Ec99'
        )
        highSafe = await makeSafe(owners, 2)
        adminSafe = await makeSafe(owners, 2)

        config = {
            network: { name: 'hardhat', rpcUrlEnv: 'UNUSED_RPC_URL', defaultRpcUrl: '', eid: 1 },
            production: false,
            lowMintDailyLimit: '500000',
            mintLowSafe: lowSafe.address,
            mintHighSafe: highSafe.address,
            proxyAdminOwner: adminSafe.address,
            guardian: await makeSafeProxy([(await ethers.getSigners())[4].address]),
            ootleHrp: 'otl_esm_',
            confirmations: 1,
            referenceChainId: 31337,
            referenceRpcUrlEnv: 'UNUSED_RPC_URL',
        }
    })

    after(function () {
        delete REFERENCE_SAFES[31337]
    })

    it('rejects a Base config with a placeholder guardian', async function () {
        for (const chainId of [84532, 8453]) {
            // Both Base configs have a guardian, so put the placeholder back.
            const placeholder = {
                ...readWtariConfig(chainId),
                referenceChainId: 31337,
                guardian: ethers.constants.AddressZero,
            }
            // Base mainnet is production; set its RPC env var so the Safe check is what rejects it.
            process.env[placeholder.network.rpcUrlEnv] = 'http://unused'
            try {
                await expectRejection(
                    deployWtari(hre, placeholder, endpoint.address, ethers.provider),
                    'guardian must be a nonzero official Safe'
                )
            } finally {
                delete process.env[placeholder.network.rpcUrlEnv]
            }
        }
    })

    it('rejects a Safe whose owners differ from the reference Safe', async function () {
        const otherSafe = await makeSafe([user.address], 1)
        await expectRejection(
            deployWtari(hre, { ...config, mintHighSafe: otherSafe.address }, endpoint.address, ethers.provider),
            'owners differ from reference Safe'
        )
    })

    it('rejects anything that is not a plain official Safe, and a weak or shared admin Safe', async function () {
        const owners = [safeOwner.address, user.address]
        const reject = (overrides: Partial<WtariChainConfig>, message: string) =>
            expectRejection(deployWtari(hre, { ...config, ...overrides }, endpoint.address, ethers.provider), message)

        const notAProxy = await safeMockFactory.deploy(SAFE_SINGLETON, owners, 2)
        await reject({ mintHighSafe: notAProxy.address }, 'is not an official SafeProxy (runtime code hash mismatch)')

        const withModule = await makeSafe(owners, 2)
        await withModule.addModule(user.address)
        await reject({ mintHighSafe: withModule.address }, 'has modules enabled')

        const withGuard = await makeSafe(owners, 2)
        await setStorage(withGuard.address, ethers.utils.id('guard_manager.guard.address'), user.address)
        await reject({ proxyAdminOwner: withGuard.address }, 'has a transaction guard set')

        const withModuleGuard = await makeSafe(owners, 2)
        await setStorage(withModuleGuard.address, ethers.utils.id('module_manager.module_guard.address'), user.address)
        await reject({ mintHighSafe: withModuleGuard.address }, 'has a module guard set')

        const withCustomFallback = await makeSafe(owners, 2)
        await setStorage(withCustomFallback.address, ethers.utils.id('fallback_manager.handler.address'), user.address)
        await reject(
            { mintHighSafe: withCustomFallback.address },
            'is not an official Safe fallback handler on chain 31337'
        )

        // ExtensibleFallbackHandler is official but can route calls to custom handlers.
        const withExtensibleFallback = await makeSafe(owners, 2)
        await setStorage(
            withExtensibleFallback.address,
            ethers.utils.id('fallback_manager.handler.address'),
            '0x85a8ca358D388530ad0fB95D0cb89Dd44Fc242c3'
        )
        await reject(
            { proxyAdminOwner: withExtensibleFallback.address },
            'is not an official Safe fallback handler on chain 31337'
        )

        // Non-address bits in the slot fail closed.
        const withDirtyFallback = await makeSafe(owners, 2)
        await setStorage(
            withDirtyFallback.address,
            ethers.utils.id('fallback_manager.handler.address'),
            ethers.utils.hexZeroPad('0x01' + 'fd0732dc9e303f09fcef3a7388ad10a83459ec99', 32)
        )
        await reject({ mintLowSafe: withDirtyFallback.address }, 'fallback handler slot')

        const fakeSingleton = await makeSafe(owners, 2, user.address)
        await reject({ mintHighSafe: fakeSingleton.address }, 'is not an official Safe singleton on chain 31337')

        await reject({ mintHighSafe: lowSafe.address }, 'mintLowSafe and mintHighSafe must be different Safes')
        await reject({ proxyAdminOwner: highSafe.address }, 'proxyAdminOwner must differ from both mint Safes')
        await reject(
            { proxyAdminOwner: (await makeSafe(owners, 1)).address },
            'proxyAdminOwner threshold 1 must be at least 2'
        )
    })

    it('test_guardian_safe_checks_reject_owner_overlap_delegation_modules_and_guards', async function () {
        const guardianOwner = (await ethers.getSigners())[4]
        const reject = (guardian: string, message: string, deploying?: string) =>
            expectRejection(checkSafes(ethers.provider, ethers.provider, { ...config, guardian }, deploying), message)
        await reject(user.address, 'has no code')
        await reject(
            (await safeMockFactory.deploy(SAFE_SINGLETON, [guardianOwner.address], 1)).address,
            'not an official SafeProxy'
        )
        for (const owner of [deployer.address, user.address, lowSafe.address, adminSafe.address]) {
            await reject(await makeSafeProxy([owner]), 'plain-key owners with no overlap', deployer.address)
        }
        const delegated = (await ethers.getSigners())[6].address
        await ethers.provider.send('hardhat_setCode', [delegated, `0xef0100${SAFE_SINGLETON.slice(2)}`])
        try {
            await reject(await makeSafeProxy([delegated]), 'plain-key owners with no overlap')
        } finally {
            await ethers.provider.send('hardhat_setCode', [delegated, '0x'])
        }
        const module = await makeSafe([guardianOwner.address], 1)
        await module.addModule(user.address)
        await reject(module.address, 'modules enabled')
        for (const slot of ['guard_manager.guard.address', 'module_manager.module_guard.address']) {
            const guarded = await makeSafeProxy([guardianOwner.address])
            await setStorage(guarded, ethers.utils.id(slot), user.address)
            await reject(guarded, 'guard set')
        }
    })

    it('test_production_admin_requires_plain_owners_disjoint_from_mint_owners', async function () {
        await expectRejection(
            checkSafes(ethers.provider, ethers.provider, { ...config, production: true }),
            'production proxyAdminOwner must have plain-key owners disjoint'
        )
        const signers = await ethers.getSigners()
        const disjoint = await makeSafeProxy([signers[7].address, signers[8].address], 2)
        await checkSafes(ethers.provider, ethers.provider, { ...config, production: true, proxyAdminOwner: disjoint })
        const contractOwner = await makeSafeProxy([lowSafe.address, signers[7].address], 2)
        await expectRejection(
            checkSafes(ethers.provider, ethers.provider, {
                ...config,
                production: true,
                proxyAdminOwner: contractOwner,
            }),
            'production proxyAdminOwner must have plain-key owners disjoint'
        )
    })

    it('refuses a production deploy without an explicit RPC before sending anything', async function () {
        const blockBefore = await ethers.provider.getBlockNumber()
        await expectRejection(
            deployWtari(hre, { ...config, production: true }, endpoint.address, ethers.provider),
            'UNUSED_RPC_URL must be set for a production chain'
        )
        expect(await ethers.provider.getBlockNumber()).to.equal(blockBefore)
        expect(await deployments.getOrNull('wTARI')).to.not.be.ok
    })

    it('rejects a reference provider on the wrong chain', async function () {
        await expectRejection(
            deployWtari(hre, { ...config, referenceChainId: 1 }, endpoint.address, ethers.provider),
            'Reference provider is not on chain 1'
        )
    })

    it('reuses an existing wTARIProxyAdmin only from its proven record, at its address and owned by the admin', async function () {
        const snapshot = await ethers.provider.send('evm_snapshot', [])
        // An earlier stack's ProxyAdmin: same salt and owner, so the same CREATE2 address, another deployer.
        const oldDeployer = (await ethers.getSigners())[9]
        try {
            await deployments.deploy('wTARIProxyAdmin', {
                from: oldDeployer.address,
                contract: ProxyAdmin,
                args: [adminSafe.address],
                deterministicDeployment: SALTS.wTARI,
            })
            const record = await deployments.get('wTARIProxyAdmin')
            const refused = async (message: string) => {
                const block = await ethers.provider.getBlockNumber()
                await expectRejection(deployWtari(hre, config, endpoint.address, ethers.provider), message)
                expect(await ethers.provider.getBlockNumber()).to.equal(block)
                expect(Object.keys(await deployments.all()).filter((name) => name.startsWith('wTARI'))).to.deep.equal(
                    (await deployments.getOrNull('wTARIProxyAdmin')) ? ['wTARIProxyAdmin'] : []
                )
            }

            await deployments.delete('wTARIProxyAdmin')
            await refused(`wTARIProxyAdmin ${record.address} already exists on chain: copy its deployment record`)

            await deployments.save('wTARIProxyAdmin', { ...record, address: user.address })
            await refused(`wTARIProxyAdmin: record address ${user.address} is not the expected CREATE2 address`)

            const otherTx = (await user.sendTransaction({ to: user.address })).hash
            await deployments.save('wTARIProxyAdmin', { ...record, transactionHash: otherTx })
            await refused(`wTARIProxyAdmin: transaction ${otherTx} did not create ${record.address}`)

            await deployments.save('wTARIProxyAdmin', record)
            await setStorage(record.address, 0, user.address)
            await refused(`wTARIProxyAdmin ${record.address}: owner ${user.address} is not proxyAdminOwner`)
            await setStorage(record.address, 0, adminSafe.address)

            const pending = await deployWtari(hre, config, endpoint.address, ethers.provider)
            expect((await deployments.get('wTARIProxyAdmin')).transactionHash).to.equal(record.transactionHash)
            // The old deployer is checked like the new one: it must hold nothing on the new stack.
            const preGrant = await checkWtariDeployment(hre, config, ethers.provider, {
                expectedLzEndpoint: endpoint.address,
                preGrant: true,
            })
            expect(preGrant.pendingSafeTransaction).to.deep.equal(pending)
            const { controller } = await contracts()
            await adminSafe.exec(
                controller.address,
                controller.interface.encodeFunctionData('grantRole', [
                    ethers.utils.id('PAUSER_ROLE'),
                    oldDeployer.address,
                ])
            )
            await expectRejection(
                checkWtariDeployment(hre, config, ethers.provider, {
                    expectedLzEndpoint: endpoint.address,
                    preGrant: true,
                }),
                `deployer ${oldDeployer.address} holds wTARIController PAUSER_ROLE`
            )
        } finally {
            await ethers.provider.send('evm_revert', [snapshot])
            for (const name of Object.keys(await deployments.all())) {
                if (name.startsWith('wTARI')) await deployments.delete(name)
            }
        }
    })

    it('deploys with the Safe in control and leaves one pending Safe transaction', async function () {
        const pending = await deployWtari(hre, config, endpoint.address, ethers.provider)
        const { token, controller } = await contracts()
        expect(pending?.to).to.equal(token.address)
        expect(pending?.value).to.equal('0')
        expect(pending?.data).to.equal(
            token.interface.encodeFunctionData('grantRole', [ethers.utils.id('MINTER_ROLE'), controller.address])
        )
        expect(await token.owner()).to.equal(adminSafe.address)

        await expectRejection(
            checkWtariDeployment(hre, config, ethers.provider, { expectedLzEndpoint: endpoint.address }),
            `the controller does not have MINTER_ROLE yet; execute this Safe transaction from proxyAdminOwner: to ${pending?.to}, value 0, data ${pending?.data}`
        )

        // Nothing can have been minted before the grant (ERC20Upgradeable's namespaced _totalSupply slot).
        const totalSupplySlot = ethers.BigNumber.from(
            '0x52c63247e1f47db19d5ce0460030c497f067ca4cebf71ba98eeadabe20bace00'
        ).add(2)
        await setStorage(token.address, totalSupplySlot.toHexString(), 1)
        await expectRejection(
            checkWtariDeployment(hre, config, ethers.provider, {
                expectedLzEndpoint: endpoint.address,
                preGrant: true,
            }),
            'wTARI: totalSupply 1 is not 0 before the controller holds MINTER_ROLE'
        )
        await setStorage(token.address, totalSupplySlot.toHexString(), 0)
        // What a Safe signer runs before signing: everything else must already pass, and only then is the
        // pending transaction (computed from the proven addresses) returned for printing.
        const preGrant = await checkWtariDeployment(hre, config, ethers.provider, {
            expectedLzEndpoint: endpoint.address,
            preGrant: true,
        })
        expect(preGrant.pendingSafeTransaction).to.deep.equal(pending)

        // Every caller of the check gets the production RPC rule, not only the tasks.
        await expectRejection(
            checkWtariDeployment(hre, { ...config, production: true }, ethers.provider, {
                expectedLzEndpoint: endpoint.address,
            }),
            'UNUSED_RPC_URL must be set for a production chain'
        )

        await adminSafe.exec(pending?.to, pending?.data)
        await checkWtariDeployment(hre, config, ethers.provider, { expectedLzEndpoint: endpoint.address })

        // Existing records must never be treated as a fresh deployment.
        await expectRejection(deployWtari(hre, config, endpoint.address, ethers.provider), 'already recorded')
        await checkWtariDeployment(hre, config, ethers.provider, { expectedLzEndpoint: endpoint.address })
    })

    it('test_upgrade_check_records_only_verified_identity_bytecode_and_roles', async function () {
        const { bridge, controller } = await contracts()
        for (const [name, target] of [
            ['wTARIBridge', bridge],
            ['wTARIController', controller],
        ] as const) {
            const args = { chain: 31337, contract: name, check: true, deployImplementation: false }
            const checkUpgrade = () => upgradeWtariCalldataAction(args, hre, config, ethers.provider)
            const recordedImplementation = await deployments.get(`${name}_Implementation`)
            await deployments.save(`${name}_Implementation`, {
                ...recordedImplementation,
                storageLayout: (await deployments.getExtendedArtifact(name)).storageLayout,
            })
            const record = await deployments.get(name)
            const implementation = (await deployments.get(`${name}_Implementation`)).address
            for (const [role, holder] of [
                [ethers.constants.HashZero, adminSafe.address],
                [ethers.utils.id('PAUSER_ROLE'), config.guardian],
            ]) {
                const snapshot = await ethers.provider.send('evm_snapshot', [])
                try {
                    await adminSafe.exec(
                        target.address,
                        target.interface.encodeFunctionData('revokeRole', [role, holder])
                    )
                    const roleName = role === ethers.constants.HashZero ? 'DEFAULT_ADMIN_ROLE' : 'PAUSER_ROLE'
                    await expectRejection(
                        checkUpgrade(),
                        `${name}: no RoleGranted event for ${roleName} to ${holder.toLowerCase()}`
                    )
                    expect(await deployments.get(name)).to.deep.equal(record)
                } finally {
                    await ethers.provider.send('evm_revert', [snapshot])
                }
            }
            const snapshot = await ethers.provider.send('evm_snapshot', [])
            try {
                await ethers.provider.send('hardhat_setCode', [implementation, '0x00'])
                await expectRejection(checkUpgrade(), 'is not the compiled')
                expect(await deployments.get(name)).to.deep.equal(record)
            } finally {
                await ethers.provider.send('evm_revert', [snapshot])
            }
            await deployments.save(name, { ...record, address: user.address })
            await expectRejection(checkUpgrade(), 'original proxy identity differs')
            await deployments.save(name, record)
            if (name === 'wTARIBridge') {
                await setStorage(bridge.address, 0, 1)
                await expectRejection(checkUpgrade(), 'current nonce differs from burn history')
                await setStorage(bridge.address, 0, 0)
            }
            await checkUpgrade()
            expect((await deployments.get(name)).implementation).to.equal(implementation)
            expect((await deployments.get(`${name}_Proxy`)).address).to.equal(target.address)
        }
        await checkWtariDeployment(hre, config, ethers.provider, { expectedLzEndpoint: endpoint.address })
    })

    it('requires every record at its recomputed CREATE2 address, created through the factory', async function () {
        const check = () => checkWtariDeployment(hre, config, ethers.provider, { expectedLzEndpoint: endpoint.address })
        const { token } = await contracts()

        // A bridge proxy with the real implementation and admin but different init args.
        const bridgeRecord = await deployments.get('wTARIBridge')
        const proxyArtifact = JSON.parse(
            fs.readFileSync(
                path.join(ROOT, 'node_modules/hardhat-deploy/extendedArtifacts/TransparentUpgradeableProxy.json'),
                'utf8'
            )
        )
        const bridgeInterface = new ethers.utils.Interface(bridgeRecord.abi)
        const impostor = await new ContractFactory(proxyArtifact.abi, proxyArtifact.bytecode, deployer).deploy(
            bridgeRecord.implementation,
            (await deployments.get('wTARIProxyAdmin')).address,
            bridgeInterface.encodeFunctionData('initialize', [user.address, adminSafe.address, config.guardian])
        )
        await deployments.save('wTARIBridge', { ...bridgeRecord, address: impostor.address })
        try {
            await expectRejection(
                check(),
                `wTARIBridge: record address ${impostor.address} is not the expected CREATE2 address ${bridgeRecord.address}`
            )
        } finally {
            await deployments.save('wTARIBridge', bridgeRecord)
        }

        // A forged creation transaction hash cannot move the deployer or the replay start block.
        const tokenProxyRecord = await deployments.get('wTARI_Proxy')
        const otherTx = (await deployments.get('wTARIController_Proxy')).transactionHash
        await deployments.save('wTARI_Proxy', { ...tokenProxyRecord, transactionHash: otherTx })
        try {
            await expectRejection(check(), `wTARI: transaction ${otherTx} did not create ${token.address}`)
        } finally {
            await deployments.save('wTARI_Proxy', tokenProxyRecord)
        }

        // Implementation and ProxyAdmin creation transactions are verified too, not just the 3 proxies.
        for (const recordName of ['wTARIProxyAdmin', 'wTARI_Implementation'] as const) {
            const record = await deployments.get(recordName)
            await deployments.save(recordName, { ...record, transactionHash: otherTx })
            try {
                await expectRejection(check(), `${recordName}: transaction ${otherTx} did not create ${record.address}`)
            } finally {
                await deployments.save(recordName, record)
            }
        }

        await check()
    })

    it('requires a recorded bridgeStartBlock to equal the proven bridge creation block', async function () {
        const check = (bridgeStartBlock: number) =>
            checkWtariDeployment(hre, { ...config, bridgeStartBlock }, ethers.provider, {
                expectedLzEndpoint: endpoint.address,
            })
        const creation = await ethers.provider.getTransaction(
            (await deployments.get('wTARIBridge_Proxy')).transactionHash as string
        )
        const provenBlock = creation.blockNumber as number
        expect((await check(provenBlock)).bridgeStartBlock).to.equal(provenBlock)
        await expectRejection(
            check(provenBlock + 1),
            `config bridgeStartBlock ${provenBlock + 1} is not the bridge proxy creation block ${provenBlock}`
        )
    })

    it('never gives the deployer any role or ownership', async function () {
        const { token, controller } = await contracts()
        for (const contract of [token, controller]) {
            expect(await contract.queryFilter(contract.filters.RoleGranted(null, deployer.address))).to.have.length(0)
        }
        expect(await token.queryFilter(token.filters.OwnershipTransferred(null, deployer.address))).to.have.length(0)
    })

    it('initializers cannot be re-run', async function () {
        const { token, controller, bridge } = await contracts()
        await expectRejection(token.initialize('x', 'x', '1', user.address), 'InvalidInitialization')
        await expectRejection(
            controller.initialize(user.address, user.address, user.address, user.address, config.guardian, 1),
            'InvalidInitialization'
        )
        await expectRejection(
            bridge.initialize(user.address, adminSafe.address, config.guardian),
            'InvalidInitialization'
        )
    })

    it('mints through the low Safe and burns via bridgeToTariWithAuthorization with nonce 0', async function () {
        const { token, controller, bridge } = await contracts()
        const amount = ethers.utils.parseEther('3000')

        await expectRejection(
            controller.connect(user).mintLowAmount(user.address, amount),
            'AccessControlUnauthorizedAccount'
        )
        const mintData = controller.interface.encodeFunctionData('mintLowAmount', [user.address, amount])
        await lowSafe.exec(controller.address, mintData)
        expect((await token.balanceOf(user.address)).toString()).to.equal(amount.toString())

        const validBefore = (await ethers.provider.getBlock('latest')).timestamp + 3600
        const authNonce = ethers.utils.id('auth-nonce')
        const signature = await user._signTypedData(
            { name: 'WrappedTARI', version: '1', chainId: 31337, verifyingContract: token.address },
            {
                ReceiveWithAuthorization: [
                    { name: 'from', type: 'address' },
                    { name: 'to', type: 'address' },
                    { name: 'value', type: 'uint256' },
                    { name: 'validAfter', type: 'uint256' },
                    { name: 'validBefore', type: 'uint256' },
                    { name: 'nonce', type: 'bytes32' },
                ],
            },
            { from: user.address, to: bridge.address, value: amount, validAfter: 0, validBefore, nonce: authNonce }
        )
        const { v, r, s } = ethers.utils.splitSignature(signature)

        const tx = await bridge
            .connect(user)
            .bridgeToTariWithAuthorization(OOTLE_ADDRESS, amount, 0, validBefore, authNonce, v, r, s)
        const receipt = await tx.wait()
        const event = receipt.events.find((e: { event?: string }) => e.event === 'TokensUnwrapped')
        expect(event.args.from).to.equal(user.address)
        expect(event.args.targetTariAddress).to.equal(OOTLE_ADDRESS)
        expect(event.args.amount.toString()).to.equal(amount.toString())
        expect(event.args.nonce.toNumber()).to.equal(0)
        expect((await token.balanceOf(user.address)).toNumber()).to.equal(0)
    })

    it('accepts a relayed mint Safe execution (transaction sent to a relayer, not the Safe)', async function () {
        const { controller } = await contracts()
        // A relayer contract (here a plain SafeMock) temporarily added as a third owner of the low Safe.
        const relayer = await safeMockFactory.connect(safeOwner).deploy(SAFE_SINGLETON, [safeOwner.address], 1)
        const ownersStart = ethers.BigNumber.from(ethers.utils.keccak256(toWord(1)))
        await setStorage(lowSafe.address, 1, 3)
        await setStorage(lowSafe.address, ownersStart.add(2).toHexString(), relayer.address)

        const mintData = controller.interface.encodeFunctionData('mintLowAmount', [user.address, 1])
        const relayed = await relayer.exec(
            lowSafe.address,
            lowSafe.interface.encodeFunctionData('exec', [controller.address, mintData])
        )
        expect((await relayed.wait()).to).to.equal(relayer.address)

        await setStorage(lowSafe.address, ownersStart.add(2).toHexString(), 0)
        await setStorage(lowSafe.address, 1, 2)
        await checkWtariDeployment(hre, config, ethers.provider, { expectedLzEndpoint: endpoint.address })
    })

    it('verifyWtariContracts fails loudly, listing every unverified contract', async function () {
        const stub = await startExplorerStub({
            verifysourcecode: { status: '0', message: 'NOTOK', result: 'Invalid API Key' },
        })
        const previousKey = process.env.ETHERSCAN_API_KEY
        process.env.ETHERSCAN_API_KEY = 'key'
        let message = ''
        try {
            await verifyWtariContracts(hre, { ...config, explorer: { apiURL: stub.apiURL, browserURL: '' } })
        } catch (e) {
            message = (e as Error).message
        }
        stub.server.close()
        process.env.ETHERSCAN_API_KEY = previousKey

        expect(message).to.include('Deployment is complete but these contracts are not verified')
        for (const name of [
            'wTARI_Implementation',
            'wTARIController_Implementation',
            'wTARIBridge_Implementation',
            'wTARI_Proxy',
            'wTARIController_Proxy',
            'wTARIBridge_Proxy',
            'wTARIProxyAdmin',
        ]) {
            expect(message).to.include(name)
        }
    })

    it('check:wtari catches changes it can undo: LZ settings, budget, bytecode and slots', async function () {
        const { token, controller } = await contracts()
        const asSafe = (contract: Contract, fn: string, args: unknown[]) =>
            adminSafe.exec(contract.address, contract.interface.encodeFunctionData(fn, args))
        const check = () => checkWtariDeployment(hre, config, ethers.provider, { expectedLzEndpoint: endpoint.address })

        await asSafe(token, 'setDelegate', [user.address])
        await expectRejection(check(), `wTARI: LayerZero delegate ${user.address} is not proxyAdminOwner`)
        await asSafe(token, 'setDelegate', [adminSafe.address])

        await asSafe(token, 'setMsgInspector', [user.address])
        await expectRejection(check(), `wTARI: msgInspector is set to ${user.address}`)
        await asSafe(token, 'setMsgInspector', [ethers.constants.AddressZero])

        await asSafe(token, 'setPreCrime', [user.address])
        await expectRejection(check(), `wTARI: preCrime is set to ${user.address}`)
        await asSafe(token, 'setPreCrime', [ethers.constants.AddressZero])

        await asSafe(controller, 'setLowMintDailyLimit', [1])
        await expectRejection(check(), 'wTARIController: lowMintDailyLimit 0.000000000000000001 is not 500000')
        await asSafe(controller, 'setLowMintDailyLimit', [ethers.utils.parseEther('500000')])

        const bridgeImplementation = (await deployments.get('wTARIBridge_Implementation')).address
        const bridgeCode = await ethers.provider.getCode(bridgeImplementation)
        await ethers.provider.send('hardhat_setCode', [bridgeImplementation, bridgeCode.slice(0, -2) + '00'])
        await expectRejection(
            check(),
            `wTARIBridge implementation ${bridgeImplementation.toLowerCase()}: runtime bytecode differs`
        )
        await ethers.provider.send('hardhat_setCode', [bridgeImplementation, bridgeCode])

        // The implementation bytecode is checked at the proxy's slot address, not the record's.
        const bridgeProxy = (await deployments.get('wTARIBridge')).address
        const implementationSlot = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc'
        const otherImplementation = (await deployments.get('wTARIController_Implementation')).address
        await setStorage(bridgeProxy, implementationSlot, otherImplementation)
        await expectRejection(
            check(),
            `wTARIBridge implementation ${otherImplementation.toLowerCase()}: runtime bytecode differs`
        )
        await setStorage(bridgeProxy, implementationSlot, bridgeImplementation)

        // Initializer state: the bridge and controller must point at this wTARI proxy.
        await setStorage(bridgeProxy, 1, user.address)
        await expectRejection(
            check(),
            `wTARIBridge: token pointer ${user.address.toLowerCase()} is not the wTARI proxy ${token.address}`
        )
        await setStorage(bridgeProxy, 1, token.address)
        await setStorage(controller.address, 0, user.address)
        await expectRejection(
            check(),
            `wTARIController: token pointer ${user.address.toLowerCase()} is not the wTARI proxy ${token.address}`
        )
        await setStorage(controller.address, 0, token.address)

        // A Safe fallback handler pointing at wTARIController would let anyone call mintHighAmount as the Safe.
        const fallbackSlot = ethers.utils.id('fallback_manager.handler.address')
        await setStorage(highSafe.address, fallbackSlot, controller.address)
        await controller.attach(highSafe.address).connect(user).callStatic.mintHighAmount(user.address, 1)
        await expectRejection(
            check(),
            `mintHighSafe ${highSafe.address} fallback handler ${controller.address.toLowerCase()} is not an official Safe fallback handler on chain 31337`
        )
        await setStorage(highSafe.address, fallbackSlot, ethers.constants.AddressZero)

        // An implementation built for another endpoint is not at the expected CREATE2 address.
        await expectRejection(
            checkWtariDeployment(hre, config, ethers.provider, { expectedLzEndpoint: user.address }),
            'is not the expected CREATE2 address'
        )

        await check()
    })

    it('rejects a creation record whose transaction reverted', async function () {
        const check = () => checkWtariDeployment(hre, config, ethers.provider, { expectedLzEndpoint: endpoint.address })
        const bridgeProxyRecord = await deployments.get('wTARIBridge_Proxy')
        const creation = await ethers.provider.getTransaction(bridgeProxyRecord.transactionHash as string)

        // Same factory call again: CREATE2 to an occupied address makes the factory revert.
        let revertedHash = ''
        try {
            await deployer.sendTransaction({ to: creation.to, data: creation.data, gasLimit: 3_000_000 })
        } catch {
            // hardhat mines the reverted transaction and then throws
        }
        revertedHash = (await ethers.provider.getBlock('latest')).transactions[0]
        expect((await ethers.provider.getTransactionReceipt(revertedHash)).status).to.equal(0)

        await deployments.save('wTARIBridge_Proxy', { ...bridgeProxyRecord, transactionHash: revertedHash })
        try {
            await expectRejection(check(), `wTARIBridge: creation transaction ${revertedHash} did not succeed`)
        } finally {
            await deployments.save('wTARIBridge_Proxy', bridgeProxyRecord)
        }
        await check()
    })

    it('check:wtari keeps failing after a peer, enforced option, extra grant or stray mint', async function () {
        const { token, controller } = await contracts()
        const asSafe = (fn: string, args: unknown[]) =>
            adminSafe.exec(token.address, token.interface.encodeFunctionData(fn, args))
        const check = () => checkWtariDeployment(hre, config, ethers.provider, { expectedLzEndpoint: endpoint.address })

        await asSafe('setPeer', [2, ethers.utils.hexZeroPad(user.address, 32)])
        await asSafe('setPeer', [2, ethers.constants.HashZero])
        await expectRejection(check(), 'wTARI: PeerSet emitted for eid 2')

        await asSafe('setEnforcedOptions', [[{ eid: 2, msgType: 1, options: '0x0003' }]])
        await expectRejection(check(), 'wTARI: EnforcedOptionSet emitted')

        // A grant that is later revoked still fails: grant, mint, revoke cannot leave a clean holder set.
        const minterRole = ethers.utils.id('MINTER_ROLE')
        await asSafe('grantRole', [minterRole, user.address])
        const strayMint = await token.connect(user).mint(user.address, 1)
        await asSafe('revokeRole', [minterRole, user.address])
        await expectRejection(
            check(),
            `wTARI: MINTER_ROLE was granted to ${user.address}, which is not an expected holder`
        )
        await expectRejection(
            check(),
            `wTARI: mint in transaction ${strayMint.hash} was not part of a mint Safe execution`
        )

        // A mint executed by a Safe that is not a mint Safe (here the admin Safe) is not a mint Safe execution.
        await asSafe('grantRole', [minterRole, adminSafe.address])
        const adminMint = await asSafe('mint', [user.address, 1])
        await asSafe('revokeRole', [minterRole, adminSafe.address])
        await expectRejection(
            check(),
            `wTARI: mint in transaction ${adminMint.hash} was not part of a mint Safe execution`
        )

        await asSafe('grantRole', [minterRole, deployer.address])
        await asSafe('revokeRole', [minterRole, deployer.address])
        await expectRejection(
            check(),
            `wTARI: MINTER_ROLE was granted to ${deployer.address}, which is not an expected holder`
        )

        // A mint above HIGH_MINT_THRESHOLD (100,000 wTARI) executed by lowSafe (without highSafe) fails.
        await asSafe('grantRole', [minterRole, lowSafe.address])
        const overThreshold = ethers.utils.parseEther('100001')
        const lowHighMint = await lowSafe.exec(
            token.address,
            token.interface.encodeFunctionData('mint', [user.address, overThreshold])
        )
        await asSafe('revokeRole', [minterRole, lowSafe.address])
        await expectRejection(
            check(),
            `wTARI: high mint in transaction ${lowHighMint.hash} was not part of a mintHighSafe execution`
        )

        // The controller's own grant must happen exactly once.
        await asSafe('revokeRole', [minterRole, controller.address])
        await asSafe('grantRole', [minterRole, controller.address])
        await expectRejection(
            check(),
            'wTARI: MINTER_ROLE was granted 6 times; expected exactly once, to the controller'
        )
    })
})

describe('log scan', function () {
    // An RPC that rejects ranges over 1000 blocks and returns one fake log per accepted chunk.
    const rangeLimitedRpc = (latest: number) => {
        const ranges: [number, number][] = []
        return {
            ranges,
            getBlockNumber: async () => latest,
            send: async (_method: string, [filter]: [{ fromBlock: string; toBlock: string }]) => {
                const from = Number(filter.fromBlock)
                const to = Number(filter.toBlock)
                if (to - from + 1 > 1000) throw new Error('query exceeds max block range 1000')
                ranges.push([from, to])
                return [{ blockNumber: to }]
            },
        }
    }

    it('halves the chunk on a range-limit error and covers every block exactly once', async function () {
        const rpc = rangeLimitedRpc(25_000)
        const logs = await fetchLogs(rpc, ['0x01'], 5, [])
        expect(rpc.ranges[0]).to.deep.equal([5, 629])
        expect(rpc.ranges[rpc.ranges.length - 1][1]).to.equal(25_000)
        for (let i = 1; i < rpc.ranges.length; i++) expect(rpc.ranges[i][0]).to.equal(rpc.ranges[i - 1][1] + 1)
        expect(logs).to.have.length(rpc.ranges.length)
    })

    it('rethrows other RPC errors', async function () {
        const rpc = {
            getBlockNumber: async () => 10,
            send: async () => {
                throw new Error('connection refused')
            },
        }
        await expectRejection(fetchLogs(rpc, ['0x01'], 0, []), 'connection refused')
    })
})

describe('verify:wtari-package (offline)', function () {
    const configFile = path.join(ROOT, 'deploy', 'wtari', '84532.json')
    let originalConfig: string
    let expected: { [name: string]: { address: string } }
    before(async function () {
        const config = readWtariConfig(84532)
        expected = await expectedWtariCreations(hre, config, officialLzEndpoint(config.network.eid, 84532))
        // The package entry must match a recorded bridgeStartBlock, so record one for these tests only.
        originalConfig = fs.readFileSync(configFile, 'utf8')
        fs.writeFileSync(configFile, JSON.stringify({ ...JSON.parse(originalConfig), bridgeStartBlock: 1234 }))
    })
    after(function () {
        fs.writeFileSync(configFile, originalConfig)
    })
    const honest = () => {
        const entry: { [key: string]: string | number } = {}
        for (const name of WTARI_RECORD_NAMES) entry[name] = expected[name].address
        entry.wTARIBridgeStartBlock = 1234
        return entry
    }

    it('skips malformed chain entries (packageDeploymentProblems reports them)', async function () {
        const malformed = JSON.parse('{"1": null, "11155111": [], "84532": 5}')
        expect(await wtariPackageProblems(hre, malformed)).to.deep.equal([])
        expect(await wtariPackageProblems(hre, JSON.parse('null'))).to.deep.equal([])
    })

    it('passes an honest entry and leaves chains without wTARI alone', async function () {
        expect(await wtariPackageProblems(hre, { '1': { wXTM: '0x01' }, '84532': honest() })).to.deep.equal([])
    })

    it('fails a wrong address, a missing or extra wTARI key, a bad start block, or an unconfigured chain', async function () {
        const cases: [object, string][] = [
            [
                { ...honest(), wTARIBridge: '0x0000000000000000000000000000000000000001' },
                'wTARIBridge 0x0000000000000000000000000000000000000001 is not the expected CREATE2 address',
            ],
            [{ ...honest(), wTARIBridge_Proxy: undefined }, 'missing wTARIBridge_Proxy'],
            [{ ...honest(), wTARIRogue: '0x01' }, 'unexpected key wTARIRogue'],
            [{ ...honest(), wTARIBridgeStartBlock: 0 }, 'wTARIBridgeStartBlock 0 is not a positive integer'],
            [{ ...honest(), wTARIBridgeStartBlock: 1235 }, "wTARIBridgeStartBlock 1235 is not the config's 1234"],
        ]
        for (const [entry, problem] of cases) {
            const json = JSON.parse(JSON.stringify(entry))
            const problems = await wtariPackageProblems(hre, { '84532': json })
            expect(problems.join('\n')).to.include(problem)
        }
        const noStartBlock = JSON.parse(originalConfig)
        delete noStartBlock.bridgeStartBlock
        fs.writeFileSync(configFile, JSON.stringify(noStartBlock))
        try {
            const problems = await wtariPackageProblems(hre, { '84532': honest() })
            expect(problems).to.deep.equal(['chain 84532: deploy/wtari/84532.json has no bridgeStartBlock'])
        } finally {
            fs.writeFileSync(configFile, JSON.stringify({ ...JSON.parse(originalConfig), bridgeStartBlock: 1234 }))
        }
        expect(await wtariPackageProblems(hre, { '421614': { wTARI: '0x01' } })).to.deep.equal([
            'chain 421614: has wTARI entries but no deploy/wtari/421614.json',
        ])
    })
})

describe('Safe transaction hash', function () {
    it('matches the Safe v1.3+ EIP-712 domain hash, message hash and safeTxHash computed by hand', function () {
        const safe = '0x8aead919E7716a0840cB84495fA1AC76e04f7845'
        const tx = {
            to: '0x0000000000000000000000000000000000000abc',
            value: '0',
            operation: 0,
            data: '0x1234',
            description: '',
        }
        const coder = ethers.utils.defaultAbiCoder
        // DOMAIN_SEPARATOR_TYPEHASH and SAFE_TX_TYPEHASH as hard-coded in Safe.sol (v1.3.0 / v1.4.1).
        const domainSeparator = ethers.utils.keccak256(
            coder.encode(
                ['bytes32', 'uint256', 'address'],
                ['0x47e79534a245952e8b16893a336b85a3d9ea9fa8c573f3d803afb92a79469218', 84532, safe]
            )
        )
        const structHash = ethers.utils.keccak256(
            coder.encode(
                [
                    'bytes32',
                    'address',
                    'uint256',
                    'bytes32',
                    'uint8',
                    'uint256',
                    'uint256',
                    'uint256',
                    'address',
                    'address',
                    'uint256',
                ],
                [
                    '0xbb8310d486368db6bd6f849402fdd73ad53d316b5a4b2644ad6efe0f941286d8',
                    tx.to,
                    0,
                    ethers.utils.keccak256(tx.data),
                    0,
                    0,
                    0,
                    0,
                    ethers.constants.AddressZero,
                    ethers.constants.AddressZero,
                    7,
                ]
            )
        )
        const byHand = ethers.utils.keccak256(ethers.utils.hexConcat(['0x1901', domainSeparator, structHash]))
        const hashes = safeTxHashes(tx, safe, 84532, 7)
        expect(hashes.domainHash).to.equal(domainSeparator)
        expect(hashes.messageHash).to.equal(structHash)
        expect(hashes.safeTxHash).to.equal(byHand)
    })
})

describe('creation proof under reorgs', function () {
    const FACTORY = '0x4e59b44847b379578588920ca78fbf26c0b4956c'
    const expected = {
        address: '0x00000000000000000000000000000000000000aa',
        salt: ethers.utils.id('salt'),
        initCode: '0x6000',
    }
    const hash = ethers.utils.id('creation tx')
    const blockA = ethers.utils.id('block 100 (old fork)')
    const blockB = ethers.utils.id('block 98 (replacement fork)')
    const blockC = ethers.utils.id('block 100 (replacement fork)')
    type Chain = {
        tx: { blockNumber: number; blockHash: string }
        receipt: { blockNumber: number; blockHash: string; status: number }
        canonical: { [n: number]: string }
        finalized?: number // undefined: the RPC rejects the `finalized` tag
        latest: number
    }
    // Each read reflects the chain at the time of that read, like an RPC during a reorg.
    const mockProvider = (chain: Chain) =>
        ({
            getTransaction: async () => ({
                hash,
                from: '0x00000000000000000000000000000000000000d1',
                to: FACTORY,
                data: ethers.utils.hexConcat([expected.salt, expected.initCode]),
                ...chain.tx,
            }),
            getTransactionReceipt: async () => ({ transactionHash: hash, ...chain.receipt }),
            getBlock: async (tag: number | string) => {
                if (tag === 'finalized') {
                    if (chain.finalized === undefined) throw new Error('unknown block tag finalized')
                    return { number: chain.finalized, hash: chain.canonical[chain.finalized] }
                }
                return { number: tag, hash: chain.canonical[tag as number] }
            },
            getBlockNumber: async () => chain.latest,
        }) as unknown as Parameters<typeof creationTransaction>[0]
    const prove = (chain: Chain) => creationTransaction(mockProvider(chain), 'wTARIBridge', hash, expected)

    it('rejects a transaction and receipt from different blocks (the stale start block case)', async function () {
        // The transaction read saw block 100 on the old fork; the receipt read saw the replacement block 98.
        await expectRejection(
            prove({
                tx: { blockNumber: 100, blockHash: blockA },
                receipt: { blockNumber: 98, blockHash: blockB, status: 1 },
                canonical: { 98: blockB, 100: blockC, 200: ethers.utils.id('200') },
                finalized: 200,
                latest: 210,
            }),
            'is in block 100'
        )
        // Same height, different hash.
        await expectRejection(
            prove({
                tx: { blockNumber: 100, blockHash: blockA },
                receipt: { blockNumber: 100, blockHash: blockC, status: 1 },
                canonical: { 100: blockC, 200: ethers.utils.id('200') },
                finalized: 200,
                latest: 210,
            }),
            'the chain reorganized'
        )
    })

    it('rejects a block that is not canonical or not finalized', async function () {
        await expectRejection(
            prove({
                tx: { blockNumber: 100, blockHash: blockA },
                receipt: { blockNumber: 100, blockHash: blockA, status: 1 },
                canonical: { 100: blockC, 200: ethers.utils.id('200') },
                finalized: 200,
                latest: 210,
            }),
            'is not the canonical block'
        )
        await expectRejection(
            prove({
                tx: { blockNumber: 100, blockHash: blockA },
                receipt: { blockNumber: 100, blockHash: blockA, status: 1 },
                canonical: { 99: ethers.utils.id('99'), 100: blockA },
                finalized: 99,
                latest: 210,
            }),
            'is not finalized (finalized block 99)'
        )
        // Without the `finalized` tag, MIN_CREATION_CONFIRMATIONS confirmations are required.
        const noTag = (latest: number) =>
            prove({
                tx: { blockNumber: 100, blockHash: blockA },
                receipt: { blockNumber: 100, blockHash: blockA, status: 1 },
                canonical: { 100: blockA },
                latest,
            })
        await expectRejection(noTag(100 + MIN_CREATION_CONFIRMATIONS - 2), 'is not finalized')
        expect((await noTag(100 + MIN_CREATION_CONFIRMATIONS - 1)).blockNumber).to.equal(100)
    })

    it('accepts a finalized canonical block that matches transaction and receipt', async function () {
        const proven = await prove({
            tx: { blockNumber: 98, blockHash: blockB },
            receipt: { blockNumber: 98, blockHash: blockB, status: 1 },
            canonical: { 98: blockB, 200: ethers.utils.id('200') },
            finalized: 200,
            latest: 210,
        })
        expect(proven.blockNumber).to.equal(98)
        await expectRejection(
            prove({
                tx: { blockNumber: 98, blockHash: blockB },
                receipt: { blockNumber: 98, blockHash: blockB, status: 0 },
                canonical: { 98: blockB, 200: ethers.utils.id('200') },
                finalized: 200,
                latest: 210,
            }),
            'did not succeed'
        )
    })
})

describe('export-deployments wTARI gate', function () {
    const wxtm = { wXTM: '0x01', DefaultProxyAdmin: '0x02' }
    const wtari: { [name: string]: string } = {}
    WTARI_RECORD_NAMES.forEach((name, i) => (wtari[name] = `0x0${i}`))
    const passing = async () => 123
    const failing = async (): Promise<number> => {
        throw new Error('check failed')
    }

    it('exports wXTM-only networks exactly as their records', async function () {
        const { entry, wtariFailed } = await exportedChainEntry({ wXTM: '0x01' }, wxtm, undefined, failing)
        expect(entry).to.deep.equal(wxtm)
        expect(wtariFailed).to.equal(false)
    })

    it('drops non-wTARI keys of the previous entry that are not in the current deployment records', async function () {
        // A retired bridge and an external (LayerZero) record exported earlier, plus a stale DefaultProxyAdmin.
        const previous = { ...wxtm, wXTMBridge: '0x03', EndpointV2: '0x04', DefaultProxyAdmin: '0x05' }
        const { entry, wtariFailed } = await exportedChainEntry(previous, wxtm, undefined, failing)
        expect(entry).to.deep.equal(wxtm)
        expect(wtariFailed).to.equal(false)
    })

    it('drops earlier wTARI keys and the start block when the chain has no wTARI records', async function () {
        const previous = { ...wxtm, ...wtari, wTARIBridgeStartBlock: 7 }
        // With or without a configured start block, and without running the check.
        for (const configured of [undefined, 7]) {
            const { entry, wtariFailed } = await exportedChainEntry(previous, wxtm, configured, failing)
            expect(entry).to.deep.equal(wxtm)
            expect(wtariFailed).to.equal(false)
        }
    })

    it('exports a new wTARI set only after the check passes, with the proven start block', async function () {
        const { entry, wtariFailed } = await exportedChainEntry({}, { ...wxtm, ...wtari }, 123, passing)
        expect(entry).to.deep.equal({ ...wxtm, ...wtari, wTARIBridgeStartBlock: 123 })
        expect(wtariFailed).to.equal(false)
    })

    it('keeps the last good wTARI set when a changed set fails the check, is partial, or has extra records', async function () {
        const previous = { wXTM: '0x01', wTARI: '0x99', wTARIBridgeStartBlock: 7 }
        const partial = { wTARI: '0x0a', wTARIController: '0x0b' }
        for (const records of [wtari, partial, { ...wtari, wTARIExtra: '0x0e' }]) {
            const { entry, wtariFailed } = await exportedChainEntry(previous, { ...wxtm, ...records }, 123, failing)
            expect(entry).to.deep.equal({ ...wxtm, wTARI: '0x99', wTARIBridgeStartBlock: 7 })
            expect(wtariFailed).to.equal(true)
        }
    })

    it('omits every wTARI key when the check fails and nothing was exported before', async function () {
        const { entry, wtariFailed } = await exportedChainEntry({ wXTM: '0x01' }, { ...wxtm, ...wtari }, 123, failing)
        expect(entry).to.deep.equal(wxtm)
        expect(wtariFailed).to.equal(true)
    })

    it('keeps an unchanged, already exported wTARI set without re-running the check', async function () {
        const previous = { ...wxtm, ...wtari, wTARIBridgeStartBlock: 7 }
        const { entry, wtariFailed } = await exportedChainEntry(previous, { ...wxtm, ...wtari }, 7, failing)
        expect(entry).to.deep.equal(previous)
        expect(wtariFailed).to.equal(false)

        // An unchanged partial set is still rejected rather than bypassed as unchanged.
        const partialPrevious = { ...wxtm, wTARI: '0x0a', wTARIBridgeStartBlock: 7 }
        const partialRes = await exportedChainEntry(partialPrevious, { ...wxtm, wTARI: '0x0a' }, 7, passing)
        expect(partialRes.wtariFailed).to.equal(true)
    })

    it('requires the config bridgeStartBlock, equal to the proven block, before exporting wTARI keys', async function () {
        const previous = { wXTM: '0x01', wTARI: '0x99', wTARIBridgeStartBlock: 7 }
        const lastGood = { ...wxtm, wTARI: '0x99', wTARIBridgeStartBlock: 7 }
        // Not recorded in the config yet, or recorded with a different block than the proven one.
        for (const configured of [undefined, 124]) {
            const { entry, wtariFailed } = await exportedChainEntry(
                previous,
                { ...wxtm, ...wtari },
                configured,
                passing
            )
            expect(entry).to.deep.equal(lastGood)
            expect(wtariFailed).to.equal(true)
        }
        // An unchanged set whose exported start block differs from the config.
        const exported = { ...wxtm, ...wtari, wTARIBridgeStartBlock: 7 }
        const unchanged = await exportedChainEntry(exported, { ...wxtm, ...wtari }, 8, passing)
        expect(unchanged.wtariFailed).to.equal(true)
    })
})

describe('typechain package deployments', function () {
    it('getDeployments accepts the chain ids returned by getWtariChains', function () {
        for (const chainId of getWtariChains()) {
            expect(getDeployments(chainId).wTARIBridge).to.match(/^0x/)
        }
        expect(getDeployments(1).wTARI).to.equal(undefined)
        expect(getDeployments(11155111).wTARI).to.equal(undefined)
        expect(getDeployments(1).wXTM).to.equal('0xfD36fA88bb3feA8D1264fc89d70723b6a2B56958')
        // Sepolia: the SEC-65 redeploy, not the retired stack in deployments/sepolia-testnet-legacy.
        const sepolia: WagmiAddress = getDeployments(11155111).wXTMController
        expect(sepolia).to.equal('0x311967e953927A5db78832819Ec8eb8f09999128')
        expect(getDeployments(11155111).wXTM).to.equal('0x680E2DAe47cD59980aEeD18b2e8F4A195A6b3704')
        expect(getDeployments(11155111).wXTMBridge).to.equal('0x54677B9F0EbFFB1531B52D83fE50a1F6Cb50dC83')

        // Type-level: wXTM chains keep wXTM required; other chain ids get optional fields.
        const known: WagmiAddress = getDeployments(1).wXTM
        const anyChain: WagmiAddress | undefined = getDeployments(getWtariChains()[0] ?? 8453).wXTM
        expect(known).to.not.equal(anyChain)
        // @ts-expect-error Base has no wXTM, so getDeployments(8453).wXTM is WagmiAddress | undefined.
        const base: WagmiAddress = getDeployments(8453).wXTM
        expect(base).to.equal(undefined)

        // Base Sepolia has wTARI only: its wXTM stack is not ours and is not exported.
        // @ts-expect-error getDeployments(84532).wXTM is WagmiAddress | undefined.
        const baseSepoliaWxtm: WagmiAddress = getDeployments(84532).wXTM
        expect(baseSepoliaWxtm).to.equal(undefined)
        expect(getDeployments(84532).wXTMController).to.equal(undefined)
    })
})
