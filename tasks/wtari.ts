import fs from 'fs'
import path from 'path'

import { Contract, ethers, providers } from 'ethers'
import { task, types } from 'hardhat/config'
import { HardhatRuntimeEnvironment } from 'hardhat/types'
import ProxyAdmin from 'hardhat-deploy/extendedArtifacts/ProxyAdmin.json'
import TransparentUpgradeableProxy from 'hardhat-deploy/extendedArtifacts/TransparentUpgradeableProxy.json'

import { EndpointId, endpointIdToNetwork } from '@layerzerolabs/lz-definitions'
import { getDeploymentAddressAndAbi } from '@layerzerolabs/lz-evm-sdk-v2'

import { WTARI_PROXY_ADMIN_NAME, WTARI_RECORD_NAMES, packageDeploymentProblems } from '../utils/deployments-manifest'
import { checkHasCode, checkSafe } from '../utils/safe'
import { getDeployments } from '../wxtm-bridge-contracts-typechain/deployments'

export interface WtariChainConfig {
    // Hardhat network for this chain; hardhat.config.ts adds it unless defined there by hand.
    network: { name: string; rpcUrlEnv: string; defaultRpcUrl: string; eid: number }
    // Etherscan V2 explorer used by verify:wtari (apiURL includes ?chainid=<id>); key is ETHERSCAN_API_KEY.
    explorer?: { apiURL: string; browserURL: string }
    // Production chains must deploy with the KMS signer and an explicit RPC env var.
    production: boolean
    // Initial wTARIController low-tier budget per fixed 24h window: whole tokens as a decimal string.
    lowMintDailyLimit: string
    mintLowSafe: string
    mintHighSafe: string
    guardian: string
    ootleHrp: string
    proxyAdminOwner: string
    confirmations: number
    // Ethereum chain whose mint Safes (REFERENCE_SAFES) the mint Safes must match.
    referenceChainId: number
    // Block of the wTARIBridge proxy creation, recorded after the deploy from check:wtari's output.
    bridgeStartBlock?: number
    referenceRpcUrlEnv: string
}

export interface SafeTransaction {
    to: string
    value: string
    // Safe operation: 0 = CALL
    operation: number
    data: string
    description: string
}

// The wXTM mint Safes each chain's mint Safes must mirror (owners and threshold), by reference chain id.
export const REFERENCE_SAFES: { [chainId: number]: { mintLowSafe: string; mintHighSafe: string } } = {
    1: {
        mintLowSafe: '0x7cC835597EADFa3C5A5d9f0B90c0491C289B8Eee',
        mintHighSafe: '0xFa2459708A9549C371963a3fCd239dd614E8D52C',
    },
    11155111: {
        mintLowSafe: '0x6776eBB11d9d698F1B2A1DF8e89Aa4C08EB30c54',
        mintHighSafe: '0x64fa0cE14B9718fAF62648ab574970A3611D609f',
    },
}

// Chains that are always production, whatever the config says.
const MAINNET_CHAIN_IDS = [1, 8453, 10, 42161, 137, 56, 43114]

const PROXY_ADMIN_NAME = WTARI_PROXY_ADMIN_NAME
const DEFAULT_ADMIN_ROLE = ethers.constants.HashZero
const MINTER_ROLE = ethers.utils.id('MINTER_ROLE')
const LOW_MINTER_ROLE = ethers.utils.id('LOW_MINTER_ROLE')
const HIGH_MINTER_ROLE = ethers.utils.id('HIGH_MINTER_ROLE')
const PAUSER_ROLE = ethers.utils.id('PAUSER_ROLE')
const HIGH_MINT_THRESHOLD = ethers.utils.parseEther('100000')
const ROLE_NAMES: { [role: string]: string } = {
    [DEFAULT_ADMIN_ROLE]: 'DEFAULT_ADMIN_ROLE',
    [MINTER_ROLE]: 'MINTER_ROLE',
    [LOW_MINTER_ROLE]: 'LOW_MINTER_ROLE',
    [HIGH_MINTER_ROLE]: 'HIGH_MINTER_ROLE',
    [PAUSER_ROLE]: 'PAUSER_ROLE',
}
// EIP-1967 storage slots
const ADMIN_SLOT = '0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103'
const IMPLEMENTATION_SLOT = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc'

const EVENTS = new ethers.utils.Interface([
    'event RoleGranted(bytes32 indexed role, address indexed account, address indexed sender)',
    'event RoleRevoked(bytes32 indexed role, address indexed account, address indexed sender)',
    'event RoleAdminChanged(bytes32 indexed role, bytes32 indexed previousAdminRole, bytes32 indexed newAdminRole)',
    'event PeerSet(uint32 eid, bytes32 peer)',
    'event EnforcedOptionSet(tuple(uint32 eid, uint16 msgType, bytes options)[] _enforcedOptions)',
    'event Upgraded(address indexed implementation)',
    'event AdminChanged(address previousAdmin, address newAdmin)',
    'event Transfer(address indexed from, address indexed to, uint256 value)',
])
// Many RPCs cap eth_getLogs ranges, so logs are fetched in chunks, halved on a range/size error.
const LOG_BLOCK_RANGE = 10_000
const MIN_LOG_BLOCK_RANGE = 100
// Emitted by a Safe (v1.3+) for every successful Safe transaction.
const SAFE_EXECUTION_SUCCESS = ethers.utils.id('ExecutionSuccess(bytes32,uint256)')

const CONFIG_DIR = path.join(__dirname, '..', 'deploy', 'wtari')

export function hasWtariConfig(chainId: number) {
    return fs.existsSync(path.join(CONFIG_DIR, `${chainId}.json`))
}
const RPC_ENV_PATTERN = /^[A-Z0-9_]+_RPC_URL$/

export function readWtariConfig(chainId: number): WtariChainConfig {
    const config: WtariChainConfig = JSON.parse(fs.readFileSync(path.join(CONFIG_DIR, `${chainId}.json`), 'utf8'))
    const file = `deploy/wtari/${chainId}.json`
    // A JSON number could lose precision before parseEther, so only a whole-token decimal string is accepted.
    if (typeof config.lowMintDailyLimit !== 'string' || !/^[0-9]+$/.test(config.lowMintDailyLimit)) {
        throw new Error(`${file}: "lowMintDailyLimit" must be a string of whole tokens, e.g. "500000"`)
    }
    if (
        config.bridgeStartBlock !== undefined &&
        (!Number.isInteger(config.bridgeStartBlock) || config.bridgeStartBlock <= 0)
    ) {
        throw new Error(`${file}: "bridgeStartBlock" must be a positive integer`)
    }
    // The config picks env var names and URLs, so keep it from routing secrets anywhere else.
    for (const name of [config.network.rpcUrlEnv, config.referenceRpcUrlEnv]) {
        if (!RPC_ENV_PATTERN.test(name)) {
            throw new Error(`${file}: RPC env var ${name} must match ${RPC_ENV_PATTERN}`)
        }
    }
    // Production protections (KMS, explicit RPC) must not be lost to a missing field, and only
    // mainnet chains compare against the Ethereum mainnet Safes.
    if (typeof config.production !== 'boolean') {
        throw new Error(`${file}: "production" must be true or false`)
    }
    if (MAINNET_CHAIN_IDS.includes(chainId) && !config.production) {
        throw new Error(`${file}: chain ${chainId} is a mainnet, so "production" must be true`)
    }
    if (config.production !== (config.referenceChainId === 1)) {
        throw new Error(`${file}: "production" must be true exactly when referenceChainId is 1 (Ethereum mainnet)`)
    }
    const expectedHrp = config.production ? 'otl_' : 'otl_esm_'
    if (config.ootleHrp !== expectedHrp) {
        throw new Error(`${file}: "ootleHrp" must be ${expectedHrp}`)
    }
    if (config.explorer) {
        const url = new URL(config.explorer.apiURL)
        if (url.protocol !== 'https:' || url.host !== 'api.etherscan.io') {
            throw new Error(`${file}: explorer.apiURL must be https://api.etherscan.io/...`)
        }
        if (url.searchParams.get('chainid') !== String(chainId)) {
            throw new Error(`${file}: explorer.apiURL must have chainid=${chainId}`)
        }
    }
    return config
}

/** Every deploy/wtari/<chainId>.json, as [chainId, config] pairs. */
export function listWtariConfigs(): [number, WtariChainConfig][] {
    const configs: [number, WtariChainConfig][] = []
    for (const file of fs.readdirSync(CONFIG_DIR)) {
        if (file.endsWith('.json')) {
            const chainId = Number(path.basename(file, '.json'))
            configs.push([chainId, readWtariConfig(chainId)])
        }
    }
    return configs
}

export async function checkSafes(
    provider: providers.Provider,
    referenceProvider: providers.Provider,
    config: WtariChainConfig,
    ...deployers: (string | undefined)[]
) {
    assertGuardianConfigured(config)
    const reference = REFERENCE_SAFES[config.referenceChainId]
    if (!reference) throw new Error(`No reference Safes for referenceChainId ${config.referenceChainId}`)
    if ((await referenceProvider.getNetwork()).chainId !== config.referenceChainId) {
        throw new Error(`Reference provider is not on chain ${config.referenceChainId}`)
    }
    const lowSafe = await checkSafe(
        provider,
        'mintLowSafe',
        config.mintLowSafe,
        referenceProvider,
        reference.mintLowSafe
    )
    const highSafe = await checkSafe(
        provider,
        'mintHighSafe',
        config.mintHighSafe,
        referenceProvider,
        reference.mintHighSafe
    )
    const { threshold: adminThreshold, owners: adminOwners } = await checkSafe(
        provider,
        'proxyAdminOwner',
        config.proxyAdminOwner
    )

    const low = config.mintLowSafe.toLowerCase()
    const high = config.mintHighSafe.toLowerCase()
    const admin = config.proxyAdminOwner.toLowerCase()
    if (low === high) throw new Error('mintLowSafe and mintHighSafe must be different Safes')
    if (admin === low || admin === high) throw new Error('proxyAdminOwner must differ from both mint Safes')
    if (adminThreshold.lt(2)) throw new Error(`proxyAdminOwner threshold ${adminThreshold} must be at least 2`)
    const guardian = await checkSafe(provider, 'guardian', config.guardian)
    const forbidden = [
        config.proxyAdminOwner,
        config.mintLowSafe,
        config.mintHighSafe,
        ...adminOwners,
        ...lowSafe.owners,
        ...highSafe.owners,
        ...deployers.filter((address): address is string => address !== undefined),
    ].map((a) => a.toLowerCase())
    if (
        [config.guardian, ...guardian.owners].some((a) => forbidden.includes(a.toLowerCase())) ||
        (await Promise.all(guardian.owners.map((a) => provider.getCode(a)))).some((code) => code !== '0x')
    ) {
        throw new Error('guardian must have plain-key owners with no overlap with admin, mint Safes or deployer')
    }
    if (config.production) {
        const mintOwners = [...lowSafe.owners, ...highSafe.owners].map((a) => a.toLowerCase())
        if (
            adminOwners.some((a) => mintOwners.includes(a.toLowerCase())) ||
            (await Promise.all(adminOwners.map((a) => provider.getCode(a)))).some((code) => code !== '0x')
        ) {
            throw new Error('production proxyAdminOwner must have plain-key owners disjoint from mint Safe owners')
        }
    }
    return guardian
}

export function assertGuardianConfigured(config: WtariChainConfig) {
    if (!ethers.utils.isAddress(config.guardian ?? '') || config.guardian === ethers.constants.AddressZero) {
        throw new Error('guardian must be a nonzero official Safe, configure the guardian placeholder first')
    }
    if (!['otl_', 'otl_esm_'].includes(config.ootleHrp)) throw new Error('invalid Ootle HRP')
}

/** Roles and ownership `account` holds on the wTARI deployment. */
async function heldControl(roleContracts: Record<string, Contract>, proxyAdmin: Contract, account: string) {
    const held: string[] = []
    for (const [name, contract] of Object.entries(roleContracts)) {
        for (const role of Object.keys(ROLE_NAMES)) {
            if (await contract.hasRole(role, account)) held.push(`${name} ${ROLE_NAMES[role]}`)
        }
    }
    for (const [name, contract] of [
        ['wTARI', roleContracts.wTARI],
        [PROXY_ADMIN_NAME, proxyAdmin],
    ] as const) {
        if ((await contract.owner()).toLowerCase() === account.toLowerCase()) held.push(`${name} owner`)
    }
    return held
}

// CREATE2 salts; each contract's implementation and proxy use its salt, wTARIProxyAdmin uses wTARI's.
export const SALTS = {
    wTARI: ethers.utils.id('wTARI-v0.0.1'),
    wTARIController: ethers.utils.id('wTARIController-v0.0.1'),
    wTARIBridge: ethers.utils.id('wTARIBridge-v0.0.1'),
}

/** initialize() arguments of the three proxies, shared by deployWtari and check:wtari so they cannot drift. */
export function tokenInitializeArgs(config: WtariChainConfig) {
    return ['WrappedTARI', 'wTARI', '1', config.proxyAdminOwner]
}

/** initialize() arguments of the controller and bridge proxies, which point at the wTARI proxy. */
export function initializeArgs(config: WtariChainConfig, tokenAddress: string) {
    return {
        wTARIController: [
            tokenAddress,
            config.mintLowSafe,
            config.mintHighSafe,
            config.proxyAdminOwner,
            config.guardian,
            ethers.utils.parseEther(config.lowMintDailyLimit),
        ],
        wTARIBridge: [tokenAddress, config.proxyAdminOwner, config.guardian],
    }
}

/** Allowed original TransparentUpgradeableProxy initialize() calldata (pre-SEC-18 or SEC-18) for `name`. */
export function validOriginalProxyInitializers(
    name: 'wTARIController' | 'wTARIBridge',
    config: WtariChainConfig,
    tokenAddress: string
): string[] {
    const hasGuardian =
        ethers.utils.isAddress(config.guardian ?? '') && config.guardian !== ethers.constants.AddressZero
    if (name === 'wTARIBridge') {
        const legacy = new ethers.utils.Interface(['function initialize(address)']).encodeFunctionData('initialize', [
            tokenAddress,
        ])
        const initializers = [legacy]
        if (hasGuardian) {
            initializers.push(
                new ethers.utils.Interface(['function initialize(address,address,address)']).encodeFunctionData(
                    'initialize',
                    initializeArgs(config, tokenAddress).wTARIBridge
                )
            )
        }
        return initializers.map((data) => data.toLowerCase())
    }
    const legacy = new ethers.utils.Interface([
        'function initialize(address,address,address,address,uint256)',
    ]).encodeFunctionData('initialize', [
        tokenAddress,
        config.mintLowSafe,
        config.mintHighSafe,
        config.proxyAdminOwner,
        ethers.utils.parseEther(config.lowMintDailyLimit),
    ])
    const initializers = [legacy]
    if (hasGuardian) {
        initializers.push(
            new ethers.utils.Interface([
                'function initialize(address,address,address,address,address,uint256)',
            ]).encodeFunctionData('initialize', initializeArgs(config, tokenAddress).wTARIController)
        )
    }
    return initializers.map((data) => data.toLowerCase())
}

/** The pending grantRole(MINTER_ROLE, controller) transaction the proxyAdminOwner Safe must execute. */
export function minterGrantTransaction(tokenAddress: string, controllerAddress: string): SafeTransaction {
    return {
        to: tokenAddress,
        value: '0',
        operation: 0,
        data: new ethers.utils.Interface(['function grantRole(bytes32 role, address account)']).encodeFunctionData(
            'grantRole',
            [MINTER_ROLE, controllerAddress]
        ),
        description: `wTARI proxy ${tokenAddress} .grantRole(MINTER_ROLE ${MINTER_ROLE}, wTARIController proxy ${controllerAddress})`,
    }
}

/**
 * EIP-712 hashes (Safe v1.3+) of `tx` with all gas/refund fields zero, for `nonce` on `safe`: the domain hash
 * and message hash (hashStruct) that hardware wallets show, and the final safeTxHash.
 */
export function safeTxHashes(tx: SafeTransaction, safe: string, chainId: number, nonce: number) {
    const domain = { chainId, verifyingContract: safe }
    const types = {
        SafeTx: [
            { name: 'to', type: 'address' },
            { name: 'value', type: 'uint256' },
            { name: 'data', type: 'bytes' },
            { name: 'operation', type: 'uint8' },
            { name: 'safeTxGas', type: 'uint256' },
            { name: 'baseGas', type: 'uint256' },
            { name: 'gasPrice', type: 'uint256' },
            { name: 'gasToken', type: 'address' },
            { name: 'refundReceiver', type: 'address' },
            { name: 'nonce', type: 'uint256' },
        ],
    }
    const message = {
        to: tx.to,
        value: tx.value,
        data: tx.data,
        operation: tx.operation,
        safeTxGas: 0,
        baseGas: 0,
        gasPrice: 0,
        gasToken: ethers.constants.AddressZero,
        refundReceiver: ethers.constants.AddressZero,
        nonce,
    }
    const encoder = ethers.utils._TypedDataEncoder
    return {
        domainHash: encoder.hashDomain(domain),
        messageHash: encoder.from(types).hash(message),
        safeTxHash: encoder.hash(domain, types, message),
    }
}

export function printSafeTransaction(safe: string, tx: SafeTransaction, chainId: number, nonce?: number) {
    console.log(`Pending Safe transaction for proxyAdminOwner ${safe} on chain ${chainId}:`)
    console.log(`  to:             ${tx.to}`)
    console.log(`  value:          ${tx.value}`)
    console.log(`  data:           ${tx.data}`)
    console.log(`  operation:      ${tx.operation} (CALL)`)
    console.log('  safeTxGas:      0')
    console.log('  baseGas:        0')
    console.log('  gasPrice:       0')
    console.log(`  gasToken:       ${ethers.constants.AddressZero}`)
    console.log(`  refundReceiver: ${ethers.constants.AddressZero}`)
    console.log(`  what:           ${tx.description}`)
    if (nonce === undefined) {
        console.log('  (pass --safe-nonce <n> to also print the hashes to compare on the hardware wallet)')
        return
    }
    const hashes = safeTxHashes(tx, safe, chainId, nonce)
    console.log(`  nonce:          ${nonce}`)
    console.log(`  Domain hash:    ${hashes.domainHash}`)
    console.log(`  Message hash:   ${hashes.messageHash}`)
    console.log(`  safeTxHash:     ${hashes.safeTxHash}`)
}

/** Prints the pending Safe transaction, warning if `nonce` is below the Safe's on-chain nonce. */
async function printPendingSafeTransaction(
    provider: providers.Provider,
    config: WtariChainConfig,
    tx: SafeTransaction,
    chainId: number,
    nonce?: number
) {
    if (nonce !== undefined) {
        const safe = new Contract(config.proxyAdminOwner, ['function nonce() view returns (uint256)'], provider)
        const onChain = await safe.nonce()
        if (onChain.gt(nonce)) {
            console.warn(`WARNING: --safe-nonce ${nonce} is below the Safe's current nonce ${onChain}`)
        }
    }
    printSafeTransaction(config.proxyAdminOwner, tx, chainId, nonce)
}

/**
 * Deploys the three proxies with the proxyAdminOwner Safe as owner, LZ delegate and admin from the first
 * block. Returns the Safe transaction still needed to grant the controller MINTER_ROLE, if any.
 */
export async function deployWtari(
    hre: HardhatRuntimeEnvironment,
    config: WtariChainConfig,
    lzEndpoint: string,
    referenceProvider: providers.Provider
): Promise<SafeTransaction | undefined> {
    const recorded = Object.keys(await hre.deployments.all()).filter((name) => name.startsWith('wTARI'))
    // Only the shared ProxyAdmin may already be recorded (assertProxyAdminReusable).
    if (recorded.some((name) => name !== PROXY_ADMIN_NAME))
        throw new Error(`wTARI chain already recorded (${recorded.join(', ')}); use upgrade-calldata:wtari`)
    assertGuardianConfigured(config)
    assertProductionRpc(config)
    const listed = getDeployments(Number(await hre.getChainId()))
    if (Object.entries(listed).some(([name, value]) => name.startsWith('wTARI') && value !== undefined))
        throw new Error(
            'wTARI chain already recorded in the package; import its records and use upgrade-calldata:wtari'
        )
    const { deploy, read } = hre.deployments
    const provider = hre.ethers.provider

    const { deployer } = await hre.getNamedAccounts()
    await checkSafes(provider, referenceProvider, config, deployer)
    await checkHasCode(provider, 'LayerZero endpoint', lzEndpoint)
    await assertProxyAdminReusable(hre, config, lzEndpoint)

    console.log(`Network: ${hre.network.name}`)
    console.log(`Deployer: ${deployer}`)

    // All three proxies share one wTARI-specific admin owned by the proxyAdminOwner Safe.
    // The token deploy creates it; the controller and bridge reuse that deployment.
    const proxy = {
        proxyContract: 'OpenZeppelinTransparentProxy',
        owner: config.proxyAdminOwner,
        viaAdminContract: { name: PROXY_ADMIN_NAME },
    }

    const token = await deploy('wTARI', {
        from: deployer,
        args: [lzEndpoint],
        deterministicDeployment: SALTS.wTARI,
        log: true,
        waitConfirmations: config.confirmations,
        proxy: {
            ...proxy,
            viaAdminContract: { name: PROXY_ADMIN_NAME, artifact: ProxyAdmin },
            execute: { init: { methodName: 'initialize', args: tokenInitializeArgs(config) } },
        },
    })

    const controller = await deploy('wTARIController', {
        from: deployer,
        args: [],
        deterministicDeployment: SALTS.wTARIController,
        log: true,
        waitConfirmations: config.confirmations,
        proxy: {
            ...proxy,
            execute: {
                init: { methodName: 'initialize', args: initializeArgs(config, token.address).wTARIController },
            },
        },
    })

    const bridge = await deploy('wTARIBridge', {
        from: deployer,
        args: [config.ootleHrp],
        deterministicDeployment: SALTS.wTARIBridge,
        log: true,
        waitConfirmations: config.confirmations,
        proxy: {
            ...proxy,
            execute: { init: { methodName: 'initialize', args: initializeArgs(config, token.address).wTARIBridge } },
        },
    })

    console.log(`wTARI: ${token.address} (implementation ${token.implementation})`)
    console.log(`wTARIController: ${controller.address} (implementation ${controller.implementation})`)
    console.log(`wTARIBridge: ${bridge.address} (implementation ${bridge.implementation})`)

    // Only the Safe holds wTARI admin, so only the Safe can let the controller mint.
    if (await read('wTARI', 'hasRole', MINTER_ROLE, controller.address)) return undefined
    return minterGrantTransaction(token.address, controller.address)
}

/**
 * wTARIProxyAdmin's CREATE2 address depends only on the wTARI salt and proxyAdminOwner, so a redeploy with the same
 * owner lands on the existing ProxyAdmin (Base Sepolia, SEC-66). hardhat-deploy would reuse it without a creation
 * transaction, which check:wtari then cannot prove, so before anything is sent its record must be present, at the
 * CREATE2 address, owned by proxyAdminOwner and with a proven creation transaction.
 */
async function assertProxyAdminReusable(hre: HardhatRuntimeEnvironment, config: WtariChainConfig, lzEndpoint: string) {
    const expected = (await expectedWtariCreations(hre, config, lzEndpoint))[PROXY_ADMIN_NAME]
    const provider = hre.ethers.provider
    const record = await hre.deployments.getOrNull(PROXY_ADMIN_NAME)
    const hasCode = (await provider.getCode(expected.address)) !== '0x'
    if (!record) {
        if (hasCode) {
            throw new Error(
                `${PROXY_ADMIN_NAME} ${expected.address} already exists on chain: copy its deployment record (with its ` +
                    `creation transaction) to deployments/${hre.network.name} first`
            )
        }
        return
    }
    if (record.address.toLowerCase() !== expected.address.toLowerCase()) {
        throw new Error(
            `${PROXY_ADMIN_NAME}: record address ${record.address} is not the expected CREATE2 address ${expected.address}`
        )
    }
    if (!hasCode) throw new Error(`${PROXY_ADMIN_NAME} ${expected.address} is recorded but has no code`)
    const owner: string = await new Contract(expected.address, ProxyAdmin.abi, provider).owner()
    if (owner.toLowerCase() !== config.proxyAdminOwner.toLowerCase()) {
        throw new Error(
            `${PROXY_ADMIN_NAME} ${expected.address}: owner ${owner} is not proxyAdminOwner ${config.proxyAdminOwner}`
        )
    }
    await creationTransaction(provider, PROXY_ADMIN_NAME, record.transactionHash, expected)
}

/**
 * Raw logs of `addresses` matching `topics` from `fromBlock` to the latest block, oldest first. Uses
 * eth_getLogs directly so one query can cover several addresses.
 */
export async function fetchLogs(
    provider: Pick<providers.JsonRpcProvider, 'getBlockNumber' | 'send'>,
    addresses: string[],
    fromBlock: number,
    topics: (string | string[])[],
    toBlockNumber?: number
) {
    const latest = toBlockNumber ?? (await provider.getBlockNumber())
    const logs: providers.Log[] = []
    let range = LOG_BLOCK_RANGE
    let start = fromBlock
    while (start <= latest) {
        const toBlock = Math.min(start + range - 1, latest)
        try {
            const chunk: providers.Log[] = await provider.send('eth_getLogs', [
                {
                    address: addresses,
                    topics,
                    fromBlock: ethers.utils.hexValue(start),
                    toBlock: ethers.utils.hexValue(toBlock),
                },
            ])
            logs.push(...chunk)
            start = toBlock + 1
        } catch (e) {
            const tooLarge = /range|limit|too many|exceed|size/i.test((e as Error).message)
            if (!tooLarge || range <= MIN_LOG_BLOCK_RANGE) throw e
            range = Math.max(MIN_LOG_BLOCK_RANGE, Math.floor(range / 2))
        }
    }
    return logs
}

/** Fetches transaction receipts, at most 8 at a time. */
async function fetchReceipts(provider: providers.Provider, hashes: string[]) {
    const receipts: providers.TransactionReceipt[] = []
    for (let i = 0; i < hashes.length; i += 8) {
        receipts.push(
            ...(await Promise.all(hashes.slice(i, i + 8).map((hash) => provider.getTransactionReceipt(hash))))
        )
    }
    return receipts
}

/**
 * Every RoleGranted ever emitted must be for an expected [role, account] pair (a grant later revoked still
 * counts), and every expected pair must be held according to the replayed events.
 */
export function compareRoleHolders(name: string, events: ethers.utils.LogDescription[], expected: [string, string][]) {
    const wanted = new Set(expected.map(([role, account]) => `${role}:${account.toLowerCase()}`))
    const holders = new Set<string>()
    const failures: string[] = []
    for (const event of events) {
        const key = `${event.args.role}:${event.args.account?.toLowerCase()}`
        if (event.name === 'RoleGranted') {
            holders.add(key)
            if (!wanted.has(key)) {
                const role = ROLE_NAMES[event.args.role] ?? event.args.role
                failures.push(`${name}: ${role} was granted to ${event.args.account}, which is not an expected holder`)
            }
        }
        if (event.name === 'RoleRevoked') holders.delete(key)
    }
    for (const key of wanted) {
        const [role, account] = key.split(':')
        if (!holders.has(key)) failures.push(`${name}: no RoleGranted event for ${ROLE_NAMES[role]} to ${account}`)
    }
    return failures
}

/** Confirmations required for a creation transaction when the RPC does not support the `finalized` tag. */
export const MIN_CREATION_CONFIRMATIONS = 64

/**
 * Highest finalized block number, from the `finalized` tag; if the RPC does not support it, the latest block
 * minus MIN_CREATION_CONFIRMATIONS - 1 (so a block at or below it has at least that many confirmations).
 */
export async function finalizedBlockNumber(provider: providers.Provider): Promise<number> {
    let finalized: providers.Block | null = null
    try {
        finalized = await provider.getBlock('finalized')
    } catch {
        finalized = null
    }
    if (finalized && finalized.number != null) return finalized.number
    const latest = await provider.getBlockNumber()
    return latest - (MIN_CREATION_CONFIRMATIONS - 1)
}

/** Waits (polling) until `blockNumber` is finalized, e.g. after deploy:wtari, before check:wtari runs. */
export async function waitForFinalized(
    provider: providers.Provider,
    blockNumber: number,
    { pollMs = 15_000, timeoutMs = 60 * 60_000 } = {}
) {
    const deadline = Date.now() + timeoutMs
    for (;;) {
        const finalized = await finalizedBlockNumber(provider)
        if (finalized >= blockNumber) return
        if (Date.now() >= deadline) {
            throw new Error(
                `block ${blockNumber} not finalized after ${timeoutMs / 60_000} min (finalized ${finalized})`
            )
        }
        console.log(`Waiting for block ${blockNumber} to be finalized (finalized: ${finalized})...`)
        await new Promise((resolve) => setTimeout(resolve, pollMs))
    }
}

/**
 * The creation transaction of a deployment record, read from the chain (not from the record). The
 * transaction and receipt must name the same block (number and hash), that block must be the canonical block
 * at that height, and it must be finalized; otherwise a reorg between the reads could move the returned
 * start block.
 */
export async function creationTransaction(
    provider: providers.Provider,
    name: string,
    transactionHash: string | undefined,
    expected: ExpectedCreation
) {
    const tx = transactionHash ? await provider.getTransaction(transactionHash) : null
    if (!tx || tx.blockNumber == null || tx.blockHash == null) {
        throw new Error(`${name}: creation transaction ${transactionHash} not found on chain`)
    }
    // A forged record hash must not move the deployer or the replay start block.
    const expectedData = ethers.utils.hexConcat([expected.salt, expected.initCode]).toLowerCase()
    if (tx.to?.toLowerCase() !== CREATE2_FACTORY || tx.data.toLowerCase() !== expectedData) {
        throw new Error(
            `${name}: transaction ${transactionHash} did not create ${expected.address} through the CREATE2 factory`
        )
    }
    const receipt = await provider.getTransactionReceipt(tx.hash)
    // A reverted duplicate call with the same data would otherwise match.
    if (receipt?.status !== 1) {
        throw new Error(`${name}: creation transaction ${transactionHash} did not succeed`)
    }
    if (
        receipt.transactionHash?.toLowerCase() !== tx.hash.toLowerCase() ||
        receipt.blockNumber !== tx.blockNumber ||
        receipt.blockHash?.toLowerCase() !== tx.blockHash.toLowerCase()
    ) {
        throw new Error(
            `${name}: creation transaction ${transactionHash} is in block ${tx.blockNumber} (${tx.blockHash}) but its ` +
                `receipt is in block ${receipt.blockNumber} (${receipt.blockHash}); the chain reorganized, re-run later`
        )
    }
    // Finality first: once the height is finalized, the canonical block there can no longer change.
    const finalized = await finalizedBlockNumber(provider)
    if (receipt.blockNumber > finalized) {
        throw new Error(
            `${name}: creation transaction ${transactionHash} in block ${receipt.blockNumber} is not finalized ` +
                `(finalized block ${finalized}); re-run once it is`
        )
    }
    const block = await provider.getBlock(receipt.blockNumber)
    if (!block || block.hash?.toLowerCase() !== receipt.blockHash.toLowerCase()) {
        throw new Error(
            `${name}: creation transaction ${transactionHash} block ${receipt.blockNumber} (${receipt.blockHash}) is ` +
                `not the canonical block ${block?.hash} at that height`
        )
    }
    return { from: tx.from, blockNumber: receipt.blockNumber }
}

/** Zeroes the immutable ranges of a runtime bytecode so it can be compared with the compiled one. */
function maskImmutables(code: string, immutableReferences: { [id: string]: { start: number; length: number }[] }) {
    const bytes = ethers.utils.arrayify(code)
    for (const ranges of Object.values(immutableReferences)) {
        for (const { start, length } of ranges) bytes.fill(0, start, start + length)
    }
    return ethers.utils.hexlify(bytes)
}

type ImmutableReferences = { [id: string]: { start: number; length: number }[] }

/** Compiled runtime bytecode, immutable references and storage slots of one of our contracts. */
export async function compiledContract(hre: HardhatRuntimeEnvironment, contractName: string) {
    const sourceName = `contracts/${contractName}.sol`
    const buildInfo = await hre.artifacts.getBuildInfo(`${sourceName}:${contractName}`)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const output = buildInfo?.output.contracts[sourceName][contractName] as any
    if (!output) throw new Error(`No build info for ${sourceName}:${contractName}; run hardhat compile`)
    const slots: { [label: string]: string } = {}
    // storageLayout gives decimal slot strings; getStorageAt needs a number or hex.
    for (const entry of output.storageLayout.storage)
        slots[entry.label] = ethers.BigNumber.from(entry.slot).toHexString()
    const immutableReferences = (output.evm.deployedBytecode.immutableReferences ?? {}) as ImmutableReferences
    const asts = Object.values(buildInfo?.output.sources ?? {}).map((source) => source.ast)
    const immutableNames = Object.keys(immutableReferences).map((id) => declarationName(asts, Number(id)) ?? `#${id}`)
    return { code: `0x${output.evm.deployedBytecode.object}`, immutableReferences, immutableNames, slots }
}

export async function sameRuntimeCode(
    provider: providers.Provider,
    address: string,
    compiledCode: string,
    immutableReferences: ImmutableReferences
) {
    const onChain = await provider.getCode(address)
    return maskImmutables(onChain, immutableReferences) === maskImmutables(compiledCode, immutableReferences)
}

// Pinned EndpointV2 per LayerZero eid, with the chain id that eid belongs to. A new chain needs a pin here.
const LZ_ENDPOINTS: { [eid: number]: { chainId: number; endpoint: string } } = {
    30101: { chainId: 1, endpoint: '0x1a44076050125825900e736c501f859c50fE728c' },
    40161: { chainId: 11155111, endpoint: '0x6EDCE65403992e310A62460808c4b910D972f10f' },
    30184: { chainId: 8453, endpoint: '0x1a44076050125825900e736c501f859c50fE728c' },
    40245: { chainId: 84532, endpoint: '0x6EDCE65403992e310A62460808c4b910D972f10f' },
}

/** The official EndpointV2 for `eid` on `chainId`: the pin, which the LayerZero package must agree with. */
export function officialLzEndpoint(eid: number, chainId: number) {
    const pin = LZ_ENDPOINTS[eid]
    if (!pin)
        throw new Error(
            `No pinned LayerZero endpoint for eid ${eid}: pin the endpoint for eid ${eid} in tasks/wtari.ts`
        )
    if (pin.chainId !== chainId)
        throw new Error(`LayerZero eid ${eid} belongs to chain ${pin.chainId}, not chain ${chainId}`)
    const packaged = getDeploymentAddressAndAbi(endpointIdToNetwork(eid as EndpointId), 'EndpointV2').address
    if (packaged.toLowerCase() !== pin.endpoint.toLowerCase()) {
        throw new Error(
            `@layerzerolabs/lz-evm-sdk-v2 endpoint ${packaged} for eid ${eid} differs from the pin ${pin.endpoint}`
        )
    }
    return pin.endpoint
}

// Arachnid's deterministic-deployment-proxy, hardhat-deploy's default CREATE2 factory (calldata = salt ‖ initcode).
export const CREATE2_FACTORY = '0x4e59b44847b379578588920ca78fbf26c0b4956c'
// Immutables per implementation; each is masked in the bytecode comparison and checked via its getter.
const CHECKED_IMMUTABLES: { [contractName: string]: string[] } = {
    wTARI: ['endpoint', 'decimalConversionRate'],
    wTARIBridge: ['OOTLE_PREFIX', 'OOTLE_HRP_LENGTH'],
}
const CREATE2_FACTORY_RUNTIME =
    '0x7fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffe03601600081602082378035828234f58015156039578182fd5b8082525050506014600cf3'

export interface ExpectedCreation {
    address: string
    salt: string
    initCode: string
}

export function create2(salt: string, initCode: string): ExpectedCreation {
    const address = ethers.utils.getCreate2Address(CREATE2_FACTORY, salt, ethers.utils.keccak256(initCode))
    return { address, salt, initCode }
}

export function proxyCreationCode(args: unknown[]) {
    return ethers.utils.hexConcat([
        TransparentUpgradeableProxy.bytecode,
        ethers.utils.defaultAbiCoder.encode(['address', 'address', 'bytes'], args),
    ])
}

// Defined in utils/deployments-manifest.ts (Node builtins only) so the publish workflow's check job can use it.
export { WTARI_RECORD_NAMES }

async function readWtariRecord(hre: HardhatRuntimeEnvironment, config: WtariChainConfig, record: string) {
    if (hre.network.name === config.network.name) return hre.deployments.getOrNull(record)
    const file = path.join(hre.config.paths.deployments, config.network.name, `${record}.json`)
    return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null
}

function isValidProxyTuple(args: unknown): args is [string, string, string] {
    return (
        Array.isArray(args) &&
        args.length === 3 &&
        typeof args[0] === 'string' &&
        ethers.utils.isAddress(args[0]) &&
        args[0] !== ethers.constants.AddressZero &&
        typeof args[1] === 'string' &&
        ethers.utils.isAddress(args[1]) &&
        typeof args[2] === 'string' &&
        ethers.utils.isHexString(args[2])
    )
}

/** Every wTARI deployment record's CREATE2 address, recomputed from compiled code, salts and config. */
export async function expectedWtariCreations(
    hre: HardhatRuntimeEnvironment,
    config: WtariChainConfig,
    lzEndpoint: string
) {
    const coder = ethers.utils.defaultAbiCoder
    const proxyInitCode = (implementation: string, admin: string, abi: unknown[], args: unknown[]) =>
        proxyCreationCode([
            implementation,
            admin,
            new ethers.utils.Interface(abi as string[]).encodeFunctionData('initialize', args),
        ])
    const tokenArtifact = await hre.artifacts.readArtifact('wTARI')
    const controllerArtifact = await hre.artifacts.readArtifact('wTARIController')
    const bridgeArtifact = await hre.artifacts.readArtifact('wTARIBridge')

    const admin = create2(
        SALTS.wTARI,
        ethers.utils.hexConcat([ProxyAdmin.bytecode, coder.encode(['address'], [config.proxyAdminOwner])])
    )
    const tokenImplementation = create2(
        SALTS.wTARI,
        ethers.utils.hexConcat([tokenArtifact.bytecode, coder.encode(['address'], [lzEndpoint])])
    )
    const token = create2(
        SALTS.wTARI,
        proxyInitCode(tokenImplementation.address, admin.address, tokenArtifact.abi, tokenInitializeArgs(config))
    )
    const args = initializeArgs(config, token.address)
    const controllerImplementation = create2(SALTS.wTARIController, controllerArtifact.bytecode)
    const controller = create2(
        SALTS.wTARIController,
        proxyInitCode(controllerImplementation.address, admin.address, controllerArtifact.abi, args.wTARIController)
    )
    const bridgeImplementation = create2(
        SALTS.wTARIBridge,
        ethers.utils.hexConcat([bridgeArtifact.bytecode, coder.encode(['string'], [config.ootleHrp])])
    )
    const bridge = create2(
        SALTS.wTARIBridge,
        proxyInitCode(bridgeImplementation.address, admin.address, bridgeArtifact.abi, args.wTARIBridge)
    )
    // An upgrade changes implementation creation code, never the original proxy creation calldata.
    const preservedProxy = async (name: 'wTARIController' | 'wTARIBridge', fresh: ExpectedCreation) => {
        const deployed = await readWtariRecord(hre, config, name)
        if (!deployed?.linkedData?.wtari?.upgraded) return fresh
        const original = await readWtariRecord(hre, config, `${name}_Proxy`)
        if (!original?.args) throw new Error(`${name}: original proxy creation args missing`)
        if (!isValidProxyTuple(original.args)) throw new Error(`${name}: invalid original proxy creation args`)
        return create2(SALTS[name], proxyCreationCode(original.args))
    }
    const controllerProxy = await preservedProxy('wTARIController', controller)
    const bridgeProxy = await preservedProxy('wTARIBridge', bridge)
    return {
        [PROXY_ADMIN_NAME]: admin,
        wTARI: token,
        wTARI_Proxy: token,
        wTARI_Implementation: tokenImplementation,
        wTARIController: controllerProxy,
        wTARIController_Proxy: controllerProxy,
        wTARIController_Implementation: controllerImplementation,
        wTARIBridge: bridgeProxy,
        wTARIBridge_Proxy: bridgeProxy,
        wTARIBridge_Implementation: bridgeImplementation,
    }
}

async function upgradedWtariProxyProblems(
    hre: HardhatRuntimeEnvironment,
    config: WtariChainConfig,
    expected: Awaited<ReturnType<typeof expectedWtariCreations>>
) {
    const problems: string[] = []
    const validAdmin = expected[PROXY_ADMIN_NAME].address.toLowerCase()
    for (const name of ['wTARIController', 'wTARIBridge'] as const) {
        const deployed = await readWtariRecord(hre, config, name)
        if (!deployed?.linkedData?.wtari?.upgraded) continue
        const original = await readWtariRecord(hre, config, `${name}_Proxy`)
        if (!isValidProxyTuple(original?.args)) {
            problems.push(`${name}: invalid original proxy creation args`)
            continue
        }
        const [, proxyAdmin, initData] = original.args
        if (proxyAdmin.toLowerCase() !== validAdmin) {
            problems.push(`${name}: original ProxyAdmin ${proxyAdmin} is not ${expected[PROXY_ADMIN_NAME].address}`)
        }
        const allowedInits = validOriginalProxyInitializers(name, config, expected.wTARI.address)
        if (!allowedInits.includes(initData.toLowerCase())) {
            problems.push(`${name}: original proxy initializer does not match config and wTARI proxy`)
        }
    }
    return problems
}

/** Name of the state variable with AST id `id`, searched through the build's source ASTs. */
function declarationName(node: unknown, id: number): string | undefined {
    if (Array.isArray(node)) {
        for (const child of node) {
            const found = declarationName(child, id)
            if (found) return found
        }
    } else if (node && typeof node === 'object') {
        const declaration = node as { id?: number; nodeType?: string; name?: string }
        if (declaration.id === id && declaration.nodeType === 'VariableDeclaration') return declaration.name
        for (const value of Object.values(node)) {
            const found = declarationName(value, id)
            if (found) return found
        }
    }
    return undefined
}

function missingGrantMessage(tokenAddress: string, controllerAddress: string) {
    const tx = minterGrantTransaction(tokenAddress, controllerAddress)
    return (
        `wTARI: the controller does not have MINTER_ROLE yet; execute this Safe transaction from proxyAdminOwner: ` +
        `to ${tx.to}, value ${tx.value}, data ${tx.data} (${tx.description})`
    )
}

/** Immutables of `contractName` that check:wtari does not check through a getter. */
export function uncheckedImmutables(contractName: string, immutableNames: string[]) {
    return immutableNames.filter((name) => !(CHECKED_IMMUTABLES[contractName] ?? []).includes(name))
}

/** Post-deploy review of Safes, roles, ownership, LZ config, bytecode and proxy slots. */
export async function checkWtariDeployment(
    hre: HardhatRuntimeEnvironment,
    config: WtariChainConfig,
    referenceProvider: providers.Provider,
    options: {
        // Only for the local hardhat network, where the endpoint is a mock.
        expectedLzEndpoint?: string
        // deploy:wtari before the Safe grants the controller MINTER_ROLE: that grant may be missing.
        preGrant?: boolean
    } = {}
) {
    assertGuardianConfigured(config)
    const { get } = hre.deployments
    const provider = hre.ethers.provider
    const failures: string[] = []
    const { chainId } = await provider.getNetwork()
    assertProductionRpc(config)
    const expectedLzEndpoint = options.expectedLzEndpoint ?? officialLzEndpoint(config.network.eid, chainId)

    const checkedGuardian = await checkSafes(provider, referenceProvider, config)

    // Every record must be at the CREATE2 address implied by our compiled code, salts and config. CREATE2 ties
    // the address to the exact creation code, so nothing else can have run at construction.
    if ((await provider.getCode(CREATE2_FACTORY)).toLowerCase() !== CREATE2_FACTORY_RUNTIME) {
        throw new Error(`CREATE2 factory ${CREATE2_FACTORY} does not have the deterministic-deployment-proxy code`)
    }
    const expected = await expectedWtariCreations(hre, config, expectedLzEndpoint)
    failures.push(...(await upgradedWtariProxyProblems(hre, config, expected)))
    for (const [name, creation] of Object.entries(expected)) {
        const record = await get(name)
        if (record.address.toLowerCase() !== creation.address.toLowerCase()) {
            throw new Error(
                `${name}: record address ${record.address} is not the expected CREATE2 address ${creation.address}`
            )
        }
    }

    // From here on, every read goes through compiled ABIs at the CREATE2-proven addresses.
    const token = new Contract(expected.wTARI.address, (await hre.artifacts.readArtifact('wTARI')).abi, provider)
    const controller = new Contract(
        expected.wTARIController.address,
        (await hre.artifacts.readArtifact('wTARIController')).abi,
        provider
    )
    const bridge = new Contract(
        expected.wTARIBridge.address,
        (await hre.artifacts.readArtifact('wTARIBridge')).abi,
        provider
    )
    const proxyAdmin = new Contract(expected[PROXY_ADMIN_NAME].address, ProxyAdmin.abi, provider)
    const roleContracts: { [name: string]: Contract } = {
        wTARI: token,
        wTARIController: controller,
        wTARIBridge: bridge,
    }
    const minterGranted: boolean = await token.hasRole(MINTER_ROLE, controller.address)
    // Computed from the proven addresses, so signers can compare the queued Safe tx byte for byte. It is only
    // returned (for the caller to print) once the whole check has passed.
    const pendingSafeTransaction =
        !minterGranted && options.preGrant ? minterGrantTransaction(token.address, controller.address) : undefined

    const expectedRoles: [string, string, string][] = [
        ...(minterGranted || !options.preGrant
            ? [['wTARI', MINTER_ROLE, controller.address] as [string, string, string]]
            : []),
        ['wTARI', DEFAULT_ADMIN_ROLE, config.proxyAdminOwner],
        ['wTARIController', LOW_MINTER_ROLE, config.mintLowSafe],
        ['wTARIController', HIGH_MINTER_ROLE, config.mintHighSafe],
        ['wTARIController', DEFAULT_ADMIN_ROLE, config.proxyAdminOwner],
        ['wTARIController', PAUSER_ROLE, config.guardian],
        ['wTARIBridge', DEFAULT_ADMIN_ROLE, config.proxyAdminOwner],
        ['wTARIBridge', PAUSER_ROLE, config.guardian],
    ]
    for (const [name, role, account] of expectedRoles) {
        if (!(await roleContracts[name].hasRole(role, account))) {
            failures.push(
                role === MINTER_ROLE
                    ? missingGrantMessage(token.address, controller.address)
                    : `${name}: ${account} is missing ${ROLE_NAMES[role]}`
            )
        }
        if ((await provider.getCode(account)) === '0x') {
            failures.push(`${name}: ${ROLE_NAMES[role]} holder ${account} has no code`)
        }
    }
    for (const [name, contract] of Object.entries(roleContracts)) {
        for (const role of Object.keys(ROLE_NAMES)) {
            const roleAdmin: string = await contract.getRoleAdmin(role)
            if (roleAdmin !== DEFAULT_ADMIN_ROLE) {
                failures.push(`${name}: ${ROLE_NAMES[role]} role admin ${roleAdmin} is not DEFAULT_ADMIN_ROLE`)
            }
        }
    }

    // The deployer and start blocks come from the proven, successful creation transactions of all 7 records.
    const proxyCreation = async (name: 'wTARI' | 'wTARIController' | 'wTARIBridge') =>
        creationTransaction(provider, name, (await get(`${name}_Proxy`)).transactionHash, expected[name])
    const recordCreation = async (
        name:
            | typeof PROXY_ADMIN_NAME
            | 'wTARI_Implementation'
            | 'wTARIController_Implementation'
            | 'wTARIBridge_Implementation'
    ) => creationTransaction(provider, name, (await get(name)).transactionHash, expected[name])
    const tokenCreation = await proxyCreation('wTARI')
    const controllerCreation = await proxyCreation('wTARIController')
    const bridgeCreation = await proxyCreation('wTARIBridge')
    const otherCreations = await Promise.all([
        recordCreation(PROXY_ADMIN_NAME),
        recordCreation('wTARI_Implementation'),
        recordCreation('wTARIController_Implementation'),
        recordCreation('wTARIBridge_Implementation'),
    ])
    console.log(`wTARIBridge proxy creation block (bridgeStartBlock): ${bridgeCreation.blockNumber}`)
    if (config.bridgeStartBlock !== undefined && config.bridgeStartBlock !== bridgeCreation.blockNumber) {
        failures.push(
            `config bridgeStartBlock ${config.bridgeStartBlock} is not the bridge proxy creation block ${bridgeCreation.blockNumber}`
        )
    }
    const accounts = [
        ...new Set([
            tokenCreation.from,
            controllerCreation.from,
            bridgeCreation.from,
            ...otherCreations.map((creation) => creation.from),
        ]),
    ]
    try {
        const { deployer } = await hre.getNamedAccounts()
        if (deployer && !accounts.some((account) => account.toLowerCase() === deployer.toLowerCase())) {
            accounts.push(deployer)
        }
    } catch {
        console.log('No signer available; checking only the deployers from the creation transactions')
    }
    for (const account of accounts) {
        if (!account) continue
        if ([config.guardian, ...checkedGuardian.owners].some((a) => a.toLowerCase() === account.toLowerCase())) {
            failures.push(`guardian or guardian owner overlaps deployer ${account}`)
        }
        for (const held of await heldControl(roleContracts, proxyAdmin, account)) {
            failures.push(`deployer ${account} holds ${held}`)
        }
    }

    const owner = await token.owner()
    if (owner.toLowerCase() !== config.proxyAdminOwner.toLowerCase()) {
        failures.push(`wTARI: owner ${owner} is not proxyAdminOwner ${config.proxyAdminOwner}`)
    }
    if ((await proxyAdmin.owner()).toLowerCase() !== config.proxyAdminOwner.toLowerCase()) {
        failures.push(`${PROXY_ADMIN_NAME}: owner is not proxyAdminOwner ${config.proxyAdminOwner}`)
    }
    // The endpoint is an immutable masked in the bytecode comparison, so check it via the getter.
    const lzEndpoint = await token.endpoint()
    if (lzEndpoint.toLowerCase() !== expectedLzEndpoint.toLowerCase()) {
        failures.push(`wTARI: endpoint() ${lzEndpoint} is not the official LayerZero endpoint ${expectedLzEndpoint}`)
    } else {
        const endpoint = new Contract(lzEndpoint, ['function delegates(address) view returns (address)'], provider)
        const delegate = await endpoint.delegates(token.address)
        if (delegate.toLowerCase() !== config.proxyAdminOwner.toLowerCase()) {
            failures.push(`wTARI: LayerZero delegate ${delegate} is not proxyAdminOwner ${config.proxyAdminOwner}`)
        }
    }
    for (const getter of ['msgInspector', 'preCrime']) {
        const value = await token[getter]()
        if (value !== ethers.constants.AddressZero) failures.push(`wTARI: ${getter} is set to ${value}`)
    }

    // Two scans in total: role / peer / enforced-option / proxy-upgrade events of all three contracts, and wTARI mints.
    const fromBlock = Math.min(tokenCreation.blockNumber, controllerCreation.blockNumber, bridgeCreation.blockNumber)
    const eventTopics = [
        [
            'RoleGranted',
            'RoleRevoked',
            'RoleAdminChanged',
            'PeerSet',
            'EnforcedOptionSet',
            'Upgraded',
            'AdminChanged',
        ].map((n) => EVENTS.getEventTopic(n)),
    ]
    const eventLogs = await fetchLogs(
        provider,
        [token.address, controller.address, bridge.address],
        fromBlock,
        eventTopics
    )
    eventLogs.sort(
        (a, b) => a.blockNumber - b.blockNumber || a.transactionIndex - b.transactionIndex || a.logIndex - b.logIndex
    )
    const logsOf = (address: string) => eventLogs.filter((log) => log.address.toLowerCase() === address.toLowerCase())
    const eventsOf = (address: string) => logsOf(address).map((log) => EVENTS.parseLog(log))
    const tokenEvents = eventsOf(token.address)
    const controllerEvents = eventsOf(controller.address)
    const bridgeEvents = eventsOf(bridge.address)
    for (const [name, events] of [
        ['wTARIBridge', bridgeEvents],
        ['wTARI', tokenEvents],
        ['wTARIController', controllerEvents],
    ] as const) {
        const roles = expectedRoles
            .filter(([contract]) => contract === name)
            .map(([, role, account]): [string, string] => [role, account])
        failures.push(...compareRoleHolders(name, events, roles))
        for (const event of events) {
            if (event.name === 'RoleAdminChanged') {
                failures.push(`${name}: RoleAdminChanged emitted for ${ROLE_NAMES[event.args.role] ?? event.args.role}`)
            }
        }
    }
    const adminSafeAddress = config.proxyAdminOwner.toLowerCase()
    const postCreationUpgradeLogs: { name: string; log: providers.Log }[] = []
    for (const [name, address] of [
        ['wTARI', token.address],
        ['wTARIController', controller.address],
        ['wTARIBridge', bridge.address],
    ] as const) {
        const proxyRecord = await get(`${name}_Proxy`)
        const creationHash = proxyRecord.transactionHash?.toLowerCase()
        const postCreation = logsOf(address).filter((log) => log.transactionHash.toLowerCase() !== creationHash)
        const upgrades: ethers.utils.LogDescription[] = []
        for (const log of postCreation) {
            const parsed = EVENTS.parseLog(log)
            if (parsed.name === 'AdminChanged') {
                failures.push(
                    `${name}: AdminChanged emitted after proxy creation in transaction ${log.transactionHash}`
                )
            }
            if (parsed.name === 'Upgraded') {
                postCreationUpgradeLogs.push({ name, log })
                upgrades.push(parsed)
            }
        }
        if ((name === 'wTARIController' || name === 'wTARIBridge') && (await get(name)).linkedData?.wtari?.upgraded) {
            const initialLogic = Array.isArray(proxyRecord.args) ? String(proxyRecord.args[0]).toLowerCase() : ''
            const expectedImpl = expected[`${name}_Implementation`].address.toLowerCase()
            const lastUpgrade = upgrades[upgrades.length - 1]
            if (initialLogic !== expectedImpl && lastUpgrade?.args.implementation.toLowerCase() !== expectedImpl) {
                failures.push(
                    `${name}: upgraded proxy was not upgraded to ${expected[`${name}_Implementation`].address} by proxyAdminOwner`
                )
            }
        }
    }
    if (postCreationUpgradeLogs.length > 0) {
        const upgradeHashes = [...new Set(postCreationUpgradeLogs.map(({ log }) => log.transactionHash))]
        const upgradeReceipts = new Map(
            (await fetchReceipts(provider, upgradeHashes)).map((receipt) => [receipt.transactionHash, receipt])
        )
        for (const { name, log } of postCreationUpgradeLogs) {
            const receipt = upgradeReceipts.get(log.transactionHash)
            const safeExecuted = receipt?.logs.some(
                (entry) =>
                    entry.address.toLowerCase() === adminSafeAddress && entry.topics[0] === SAFE_EXECUTION_SUCCESS
            )
            if (!safeExecuted) {
                failures.push(
                    `${name}: upgrade in transaction ${log.transactionHash} was not part of a proxyAdminOwner Safe execution`
                )
            }
        }
    }
    const minterGrants = tokenEvents.filter((e) => e.name === 'RoleGranted' && e.args.role === MINTER_ROLE)
    if (minterGrants.length !== (minterGranted ? 1 : 0)) {
        failures.push(
            `wTARI: MINTER_ROLE was granted ${minterGrants.length} times; expected exactly once, to the controller`
        )
    }
    // Every mint must be in a transaction where a mint Safe executed (ExecutionSuccess), also when relayed;
    // a single mint above HIGH_MINT_THRESHOLD (100,000 wTARI) requires the high-mint Safe.
    const mintTopics = [EVENTS.getEventTopic('Transfer'), ethers.utils.hexZeroPad('0x', 32)]
    const mintSafes = [config.mintLowSafe.toLowerCase(), config.mintHighSafe.toLowerCase()]
    const highSafe = config.mintHighSafe.toLowerCase()
    const mintLogs = await fetchLogs(provider, [token.address], tokenCreation.blockNumber, mintTopics)
    const mintHashes = [...new Set(mintLogs.map((log) => log.transactionHash))]
    const receiptsByHash = new Map(
        (await fetchReceipts(provider, mintHashes)).map((receipt) => [receipt.transactionHash, receipt])
    )
    for (const hash of mintHashes) {
        const receipt = receiptsByHash.get(hash)
        const txMints = mintLogs.filter((log) => log.transactionHash === hash).map((log) => EVENTS.parseLog(log))
        const needsHighSafe = txMints.some((event) => event.args.value.gt(HIGH_MINT_THRESHOLD))
        const allowedSafes = needsHighSafe ? [highSafe] : mintSafes
        const safeExecuted = receipt?.logs.some(
            (log) => allowedSafes.includes(log.address.toLowerCase()) && log.topics[0] === SAFE_EXECUTION_SUCCESS
        )
        if (!safeExecuted) {
            failures.push(
                needsHighSafe
                    ? `wTARI: high mint in transaction ${hash} was not part of a mintHighSafe execution`
                    : `wTARI: mint in transaction ${hash} was not part of a mint Safe execution`
            )
        }
    }
    for (const event of tokenEvents) {
        if (event.name === 'PeerSet') failures.push(`wTARI: PeerSet emitted for eid ${event.args.eid}`)
        if (event.name === 'EnforcedOptionSet') failures.push('wTARI: EnforcedOptionSet emitted')
    }

    // Bytecode is compared at the addresses the proxies actually use, read from their EIP-1967 slots.
    const proxyRefs = TransparentUpgradeableProxy.evm.deployedBytecode.immutableReferences
    const admins = new Set<string>()
    for (const [deployment, contractName] of [
        [token, 'wTARI'],
        [controller, 'wTARIController'],
        [bridge, 'wTARIBridge'],
    ] as const) {
        const admin = ethers.utils.hexDataSlice(await provider.getStorageAt(deployment.address, ADMIN_SLOT), 12)
        const implementation = ethers.utils.hexDataSlice(
            await provider.getStorageAt(deployment.address, IMPLEMENTATION_SLOT),
            12
        )
        console.log(`proxy ${deployment.address}: admin ${admin}, implementation ${implementation}`)
        admins.add(admin)
        if (admin.toLowerCase() !== proxyAdmin.address.toLowerCase()) {
            failures.push(
                `proxy ${deployment.address}: admin ${admin} is not ${PROXY_ADMIN_NAME} ${proxyAdmin.address}`
            )
        }
        const expectedImplementation = expected[`${contractName}_Implementation`].address
        if (implementation.toLowerCase() !== expectedImplementation.toLowerCase()) {
            failures.push(
                `proxy ${deployment.address}: implementation ${implementation} is not ${expectedImplementation}`
            )
        }
        if (
            !(await sameRuntimeCode(
                provider,
                deployment.address,
                TransparentUpgradeableProxy.deployedBytecode,
                proxyRefs
            ))
        ) {
            failures.push(
                `${contractName} proxy ${deployment.address}: runtime bytecode differs from the compiled artifact`
            )
        }
        const compiled = await compiledContract(hre, contractName)
        // Immutables are masked in the comparison, so each one must be checked through its getter below.
        for (const name of uncheckedImmutables(contractName, compiled.immutableNames)) {
            failures.push(`${contractName}: immutable ${name} is not checked by check:wtari`)
        }
        if (await sameRuntimeCode(provider, implementation, compiled.code, compiled.immutableReferences)) {
            if (contractName === 'wTARIBridge' && (await bridge.ootleHrp()) !== config.ootleHrp)
                failures.push('wTARIBridge: Ootle HRP differs from config')
        } else {
            failures.push(
                `${contractName} implementation ${implementation}: runtime bytecode differs from the compiled artifact`
            )
        }
    }
    for (const admin of admins) {
        const adminRefs = ProxyAdmin.evm.deployedBytecode.immutableReferences
        if (!(await sameRuntimeCode(provider, admin, ProxyAdmin.deployedBytecode, adminRefs))) {
            failures.push(`${PROXY_ADMIN_NAME} ${admin}: runtime bytecode differs from the compiled artifact`)
        }
    }

    // Initializer state the bytecode cannot show: both contracts must point at this wTARI proxy.
    for (const [deployment, contractName, label] of [
        [controller, 'wTARIController', 'wtari'],
        [bridge, 'wTARIBridge', 'wTARI'],
    ] as const) {
        const slot = (await compiledContract(hre, contractName)).slots[label]
        const pointer = ethers.utils.hexDataSlice(await provider.getStorageAt(deployment.address, slot), 12)
        if (pointer.toLowerCase() !== token.address.toLowerCase()) {
            failures.push(`${contractName}: token pointer ${pointer} is not the wTARI proxy ${token.address}`)
        }
    }

    for (const [name, refs] of [
        ['TransparentUpgradeableProxy', TransparentUpgradeableProxy.evm.deployedBytecode.immutableReferences],
        [PROXY_ADMIN_NAME, ProxyAdmin.evm.deployedBytecode.immutableReferences],
    ] as const) {
        if (Object.keys(refs).length > 0) failures.push(`${name}: has immutables that check:wtari does not check`)
    }

    // Token metadata and the EIP-712 domain used by receiveWithAuthorization.
    const decimals: number = await token.decimals()
    for (const [getter, value, wanted] of [
        ['name', await token.name(), 'WrappedTARI'],
        ['symbol', await token.symbol(), 'wTARI'],
        ['decimals', decimals, 18],
    ]) {
        if (value !== wanted) failures.push(`wTARI: ${getter}() is ${value}, not ${wanted}`)
    }
    const domain = await token.eip712Domain()
    if (
        domain.name !== 'WrappedTARI' ||
        domain.version !== '1' ||
        !domain.chainId.eq(chainId) ||
        domain.verifyingContract.toLowerCase() !== token.address.toLowerCase()
    ) {
        failures.push(
            `wTARI: EIP-712 domain ${domain.name} ${domain.version} ${domain.chainId} ${domain.verifyingContract} is not WrappedTARI 1 ${chainId} ${token.address}`
        )
    }
    const sharedDecimals: number = await token.sharedDecimals()
    const conversionRate = await token.decimalConversionRate()
    if (!conversionRate.eq(ethers.BigNumber.from(10).pow(decimals - sharedDecimals))) {
        failures.push(`wTARI: decimalConversionRate ${conversionRate} is not 10^(decimals - sharedDecimals)`)
    }

    // Before the controller can mint, nothing can have been minted.
    const totalSupply = await token.totalSupply()
    if (!minterGranted && !totalSupply.isZero()) {
        failures.push(`wTARI: totalSupply ${totalSupply} is not 0 before the controller holds MINTER_ROLE`)
    }
    console.log(`wTARI totalSupply: ${ethers.utils.formatEther(totalSupply)}`)

    const limit = await controller.lowMintDailyLimit()
    if (!limit.eq(ethers.utils.parseEther(config.lowMintDailyLimit))) {
        failures.push(
            `wTARIController: lowMintDailyLimit ${ethers.utils.formatEther(limit)} is not ${config.lowMintDailyLimit}`
        )
    }

    if (failures.length > 0) {
        throw new Error(`wTARI deployment check failed:\n${failures.join('\n')}`)
    }
    console.log('wTARI deployment check passed')
    return { bridgeStartBlock: bridgeCreation.blockNumber, pendingSafeTransaction }
}

// Every contract deploy:wtari creates, by hardhat-deploy record name.
const VERIFY_NAMES = [
    'wTARI_Implementation',
    'wTARIController_Implementation',
    'wTARIBridge_Implementation',
    'wTARI_Proxy',
    'wTARIController_Proxy',
    'wTARIBridge_Proxy',
    PROXY_ADMIN_NAME,
]

/** An "already verified" contract counts only if its published compiler and contract name match ours. */
async function checkPublishedSource(apiURL: string, apiKey: string, form: { [key: string]: string }) {
    const url = new URL(apiURL)
    url.searchParams.set('apikey', apiKey)
    url.searchParams.set('module', 'contract')
    url.searchParams.set('action', 'getsourcecode')
    url.searchParams.set('address', form.contractaddress)
    const published = (await (await fetch(url)).json()).result?.[0]
    const contractName = form.contractname.split(':')[1]
    if (published?.CompilerVersion !== form.compilerversion || published?.ContractName !== contractName) {
        throw new Error(
            `already verified with different source: ${published?.ContractName} ${published?.CompilerVersion}`
        )
    }
}

/** Submit one standard-JSON verification to an Etherscan V2 endpoint and wait for the result. */
export async function etherscanVerify(apiURL: string, apiKey: string, form: { [key: string]: string }) {
    const body = new URLSearchParams({ apikey: apiKey, module: 'contract', action: 'verifysourcecode', ...form })
    const submitted = await (await fetch(apiURL, { method: 'POST', body })).json()
    if (String(submitted.result).toLowerCase().includes('already verified')) {
        return checkPublishedSource(apiURL, apiKey, form)
    }
    if (submitted.status !== '1') {
        throw new Error(`submit failed: ${submitted.message} ${submitted.result}`)
    }

    const statusUrl = new URL(apiURL)
    statusUrl.searchParams.set('apikey', apiKey)
    statusUrl.searchParams.set('module', 'contract')
    statusUrl.searchParams.set('action', 'checkverifystatus')
    statusUrl.searchParams.set('guid', submitted.result)
    const deadline = Date.now() + 10 * 60 * 1000
    for (;;) {
        if (Date.now() > deadline) throw new Error('verification still pending after 10 minutes')
        const status = await (await fetch(statusUrl)).json()
        if (String(status.result).toLowerCase().includes('already verified')) {
            return checkPublishedSource(apiURL, apiKey, form)
        }
        if (status.result !== 'Pending in queue') {
            if (status.status === '1') return
            throw new Error(`verification failed: ${status.result}`)
        }
        await new Promise((resolve) => setTimeout(resolve, 5000))
    }
}

/** Verify all wTARI contracts; throws listing every contract that is not verified. */
export async function verifyWtariContracts(hre: HardhatRuntimeEnvironment, config: WtariChainConfig) {
    if (!config.explorer) throw new Error('No explorer configured for this chain')
    const apiKey = process.env.ETHERSCAN_API_KEY
    if (!apiKey) throw new Error('ETHERSCAN_API_KEY is not set')

    const unverified: string[] = []
    for (const name of VERIFY_NAMES) {
        const deployment = await hre.deployments.get(name)
        try {
            const metadata = JSON.parse(deployment.metadata as string)
            const [sourceName, contractName] = Object.entries(metadata.settings.compilationTarget)[0] as [
                string,
                string,
            ]
            const solcInputFile = path.join(
                hre.config.paths.deployments,
                hre.network.name,
                'solcInputs',
                `${deployment.solcInputHash}.json`
            )
            const constructor = deployment.abi.find((item) => item.type === 'constructor')
            const constructorArgs = constructor
                ? ethers.utils.defaultAbiCoder.encode(constructor.inputs, deployment.args ?? []).slice(2)
                : ''

            await etherscanVerify(config.explorer.apiURL, apiKey, {
                contractaddress: deployment.address,
                sourceCode: fs.readFileSync(solcInputFile, 'utf8'),
                codeformat: 'solidity-standard-json-input',
                contractname: `${sourceName}:${contractName}`,
                compilerversion: `v${metadata.compiler.version}`,
                constructorArguements: constructorArgs,
            })
            console.log(`verified ${name} ${config.explorer.browserURL}/address/${deployment.address}`)
        } catch (e) {
            unverified.push(`${name} ${deployment.address}: ${(e as Error).message}`)
        }
    }

    if (unverified.length > 0) {
        throw new Error(
            `Deployment is complete but these contracts are not verified (re-run verify:wtari):\n${unverified.join('\n')}`
        )
    }
}

export type ExportedEntry = { [key: string]: string | number }

/**
 * One chain's entry for the package's deployments.json. The wTARI* records are exported only as the exact
 * WTARI_RECORD_NAMES set: unchanged addresses keep what was exported (and checked) before; new or changed
 * addresses are exported only if `check` (check:wtari, returning the bridge start block) passes. When the set
 * is incomplete, has unexpected wTARI* records, or fails the check, the last good (previously exported) set
 * is kept. A chain without wTARI* records gets no wTARI keys, even if earlier exports had some. Other records
 * are exported exactly as in `addresses`; earlier non-wTARI keys are not kept.
 */
export async function exportedChainEntry(
    previous: ExportedEntry,
    addresses: { [name: string]: string },
    // bridgeStartBlock from deploy/wtari/<chainId>.json, if any
    configuredStartBlock: number | undefined,
    check: () => Promise<number>
) {
    // Non-wTARI records come only from `addresses`: nothing else is carried over from the previous file, so a
    // record whose deployment file was removed (or an external one exported earlier) drops out.
    const entry: ExportedEntry = {}
    const wtariAddresses: ExportedEntry = {}
    for (const [name, address] of Object.entries(addresses)) {
        if (name.startsWith('wTARI')) wtariAddresses[name] = address
        else entry[name] = address
    }

    const previousWtari = Object.entries(previous).filter(([key]) => key.startsWith('wTARI'))
    const previousAddresses = previousWtari.filter(([key]) => key !== 'wTARIBridgeStartBlock')
    const keepLastGood = (message: string) => {
        console.warn(`WARNING: ${message}; the new wTARI entries are not exported.`)
        for (const [key, value] of previousWtari) entry[key] = value
        return { entry, wtariFailed: true }
    }

    const names = Object.keys(wtariAddresses)
    const unchanged =
        previous.wTARIBridgeStartBlock !== undefined &&
        previousAddresses.length === names.length &&
        previousAddresses.every(([key, value]) => wtariAddresses[key] === value)

    // No wTARI records on this chain: export none, dropping any wTARI keys (and start block) exported earlier.
    if (names.length === 0) return { entry, wtariFailed: false }
    if (configuredStartBlock === undefined) {
        return keepLastGood('the chain config has no bridgeStartBlock; record it from check:wtari first')
    }
    if (names.length !== WTARI_RECORD_NAMES.length || !WTARI_RECORD_NAMES.every((name) => name in wtariAddresses)) {
        return keepLastGood(`wTARI records ${names.join(', ')} are not exactly ${WTARI_RECORD_NAMES.join(', ')}`)
    }
    // check:wtari is a deploy-time review, so later Safe operations (role rotation, peers, retirement) must
    // not block exports of an unchanged set.
    if (unchanged) {
        if (previous.wTARIBridgeStartBlock !== configuredStartBlock) {
            return keepLastGood(
                `exported wTARIBridgeStartBlock ${previous.wTARIBridgeStartBlock} is not the config's ${configuredStartBlock}`
            )
        }
        for (const [key, value] of previousWtari) entry[key] = value
        return { entry, wtariFailed: false }
    }
    try {
        // check:wtari also fails if the config's bridgeStartBlock differs from the proven creation block.
        const bridgeStartBlock = await check()
        if (bridgeStartBlock !== configuredStartBlock) {
            return keepLastGood(
                `proven bridge start block ${bridgeStartBlock} is not the config's ${configuredStartBlock}`
            )
        }
        Object.assign(entry, wtariAddresses, { wTARIBridgeStartBlock: bridgeStartBlock })
        return { entry, wtariFailed: false }
    } catch (e) {
        return keepLastGood(`check:wtari failed\n${(e as Error).message}`)
    }
}

/**
 * Offline check of the package's deployments.json (no RPC): every chain with a wTARI* key must have a
 * deploy/wtari/<chainId>.json, exactly the WTARI_RECORD_NAMES keys at their recomputed CREATE2 addresses, and
 * a positive integer wTARIBridgeStartBlock. Returns the problems found.
 */
export async function wtariPackageProblems(
    hre: HardhatRuntimeEnvironment,
    exported: { [chainId: string]: ExportedEntry }
) {
    const problems: string[] = []
    // A malformed top-level value is reported by packageDeploymentProblems.
    if (typeof exported !== 'object' || exported === null) return problems
    for (const [chainId, entry] of Object.entries(exported)) {
        // Malformed entries (null, arrays, scalars) are reported by packageDeploymentProblems.
        if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue
        const keys = Object.keys(entry).filter((key) => key.startsWith('wTARI'))
        if (keys.length === 0) continue
        if (!hasWtariConfig(Number(chainId))) {
            problems.push(`chain ${chainId}: has wTARI entries but no deploy/wtari/${chainId}.json`)
            continue
        }
        const config = readWtariConfig(Number(chainId))
        let expected: Awaited<ReturnType<typeof expectedWtariCreations>>
        try {
            expected = await expectedWtariCreations(
                hre,
                config,
                officialLzEndpoint(config.network.eid, Number(chainId))
            )
        } catch (e) {
            problems.push(`chain ${chainId}: ${(e as Error).message}`)
            continue
        }
        for (const problem of await upgradedWtariProxyProblems(hre, config, expected)) {
            problems.push(`chain ${chainId}: ${problem}`)
        }
        const wanted = [...WTARI_RECORD_NAMES, 'wTARIBridgeStartBlock']
        for (const key of keys) {
            if (!wanted.includes(key)) problems.push(`chain ${chainId}: unexpected key ${key}`)
        }
        for (const name of WTARI_RECORD_NAMES) {
            const value = entry[name]
            if (value === undefined) problems.push(`chain ${chainId}: missing ${name}`)
            else if (String(value).toLowerCase() !== expected[name].address.toLowerCase()) {
                problems.push(
                    `chain ${chainId}: ${name} ${value} is not the expected CREATE2 address ${expected[name].address}`
                )
            }
        }
        const startBlock = entry.wTARIBridgeStartBlock
        if (!Number.isInteger(startBlock) || (startBlock as number) <= 0) {
            problems.push(`chain ${chainId}: wTARIBridgeStartBlock ${startBlock} is not a positive integer`)
        }
        if (config.bridgeStartBlock === undefined) {
            problems.push(`chain ${chainId}: deploy/wtari/${chainId}.json has no bridgeStartBlock`)
        } else if (startBlock !== config.bridgeStartBlock) {
            problems.push(
                `chain ${chainId}: wTARIBridgeStartBlock ${startBlock} is not the config's ${config.bridgeStartBlock}`
            )
        }
    }
    return problems
}

async function assertChain(hre: HardhatRuntimeEnvironment, chain: number) {
    const chainId = Number(await hre.getChainId())
    if (chainId !== chain) {
        throw new Error(`--chain ${chain} does not match network ${hre.network.name} (chain ${chainId})`)
    }
}

/** Production chains must not fall back to a public default RPC. */
export function assertProductionRpc(config: WtariChainConfig) {
    if (config.production && !process.env[config.network.rpcUrlEnv]) {
        throw new Error(`${config.network.rpcUrlEnv} must be set for a production chain`)
    }
}

export function referenceProviderFor(config: WtariChainConfig) {
    const rpcUrl = process.env[config.referenceRpcUrlEnv]
    if (!rpcUrl) throw new Error(`${config.referenceRpcUrlEnv} is not set`)
    return new providers.JsonRpcProvider(rpcUrl)
}

/** Runs `action`, replacing any RPC URL (which may embed an API key) in its error with the env var name. */
export async function withRedactedRpcUrls(config: WtariChainConfig, action: () => Promise<void>) {
    try {
        await action()
    } catch (e) {
        let message = e instanceof Error ? e.message : String(e)
        for (const name of [config.network.rpcUrlEnv, config.referenceRpcUrlEnv]) {
            const url = process.env[name]
            if (url) message = message.split(url).join(`<${name}>`)
        }
        throw new Error(message)
    }
}

task('deploy:wtari', 'Deploy wTARI, wTARIController and wTARIBridge using deploy/wtari/<chain>.json')
    .addParam('chain', 'Target chain id (must match --network)', undefined, types.int)
    .addOptionalParam('safeNonce', 'proxyAdminOwner Safe nonce, to print the pending safeTxHash', undefined, types.int)
    .setAction(async ({ chain, safeNonce }: { chain: number; safeNonce?: number }, hre) => {
        const config = readWtariConfig(chain)
        await withRedactedRpcUrls(config, async () => {
            await assertChain(hre, chain)
            if (config.production && !(hre.network.config as { kmsKeyId?: string }).kmsKeyId) {
                throw new Error('A production chain must be deployed with the KMS signer: set KMS_KEY_ID')
            }
            const referenceProvider = referenceProviderFor(config)

            const lzEndpoint = officialLzEndpoint(config.network.eid, chain)
            const pending = await deployWtari(hre, config, lzEndpoint, referenceProvider)
            // check:wtari only accepts finalized creation transactions.
            await waitForFinalized(hre.ethers.provider, await hre.ethers.provider.getBlockNumber())
            // The full check runs before the Safe is asked to sign anything; only the grant may be missing.
            const { pendingSafeTransaction } = await checkWtariDeployment(hre, config, referenceProvider, {
                preGrant: pending !== undefined,
            })
            // Printed only after the check passed, and before verification (which can fail on its own).
            if (pendingSafeTransaction) {
                await printPendingSafeTransaction(hre.ethers.provider, config, pendingSafeTransaction, chain, safeNonce)
                console.log(
                    'Before signing, a Safe signer runs check:wtari --pre-grant on a second machine (with its own RPC)' +
                        ' and compares the queued Safe transaction byte for byte with the one it prints.'
                )
            }
            if (hre.network.name !== 'hardhat') await verifyWtariContracts(hre, config)
        })
    })

task('verify:wtari', 'Verify all wTARI contracts on the chain explorer (Etherscan V2)')
    .addParam('chain', 'Target chain id (must match --network)', undefined, types.int)
    .setAction(async ({ chain }: { chain: number }, hre) => {
        const config = readWtariConfig(chain)
        await withRedactedRpcUrls(config, async () => {
            await assertChain(hre, chain)
            await verifyWtariContracts(hre, config)
        })
    })

task('check:wtari', 'Check wTARI Safes, roles, ownership, LZ config, bytecode and proxies on the --network chain')
    .addParam('chain', 'Target chain id (must match --network)', undefined, types.int)
    .addFlag(
        'preGrant',
        'Allow the pending grantRole(MINTER_ROLE, controller) to be missing (review before signing it)'
    )
    .addOptionalParam('safeNonce', 'proxyAdminOwner Safe nonce, to print the pending safeTxHash', undefined, types.int)
    .setAction(
        async ({ chain, preGrant, safeNonce }: { chain: number; preGrant: boolean; safeNonce?: number }, hre) => {
            const config = readWtariConfig(chain)
            await withRedactedRpcUrls(config, async () => {
                await assertChain(hre, chain)
                const { pendingSafeTransaction } = await checkWtariDeployment(
                    hre,
                    config,
                    referenceProviderFor(config),
                    {
                        preGrant,
                    }
                )
                if (pendingSafeTransaction) {
                    await printPendingSafeTransaction(
                        hre.ethers.provider,
                        config,
                        pendingSafeTransaction,
                        chain,
                        safeNonce
                    )
                }
            })
        }
    )

task(
    'verify:wtari-package',
    'Offline check of the package deployments.json against deployments/<network> and the wTARI CREATE2 addresses (no RPC)'
).setAction(async (_args, hre) => {
    const file = path.join(__dirname, '..', 'wxtm-bridge-contracts-typechain', 'deployments', 'deployments.json')
    const manifest = JSON.parse(fs.readFileSync(file, 'utf8'))
    const problems = [
        ...packageDeploymentProblems(manifest, path.join(__dirname, '..', 'deployments')),
        ...(await wtariPackageProblems(hre, manifest)),
    ]
    if (problems.length > 0) throw new Error(`package deployments.json is invalid:\n${problems.join('\n')}`)
    console.log('package deployments.json matches deployments/<network> and the recomputed wTARI CREATE2 addresses')
})
