import 'dotenv/config'

import 'hardhat-deploy'
import 'hardhat-contract-sizer'
import '@nomiclabs/hardhat-ethers'
import '@layerzerolabs/toolbox-hardhat'
import '@typechain/hardhat'

import '@openzeppelin/hardhat-upgrades'
import '@rumblefishdev/hardhat-kms-signer'
import { HardhatUserConfig, HttpNetworkAccountsUserConfig, NetworksUserConfig } from 'hardhat/types'

import { EndpointId } from '@layerzerolabs/lz-definitions'

import { listWtariConfigs } from './tasks/wtari'
import './tasks/wxtm'
import './tasks/wtari-upgrade'

/** @dev Uncomment below to use standard authentication method */
// // Set your preferred authentication method
// //
// // If you prefer using a mnemonic, set a MNEMONIC environment variable
// // to a valid mnemonic
const MNEMONIC = process.env.MNEMONIC

// If you prefer to be authenticated using a private key, set a PRIVATE_KEY environment variable
const PRIVATE_KEY = process.env.PRIVATE_KEY

const accounts: HttpNetworkAccountsUserConfig | undefined = MNEMONIC
    ? { mnemonic: MNEMONIC }
    : PRIVATE_KEY
      ? [PRIVATE_KEY]
      : undefined

if (accounts == null) {
    console.warn(
        'Could not find MNEMONIC or PRIVATE_KEY environment variables. It will not be possible to execute transactions in your example.'
    )
}

const networks: NetworksUserConfig = {
    /** @dev If using 'KMS_KEY_ID' for safety remove/comment 'PRIVATE_KEY' variable from .env file */
    mainnet: {
        eid: EndpointId.ETHEREUM_MAINNET,
        url: process.env.MAINNET_RPC_URL || '',
        kmsKeyId: process.env.KMS_KEY_ID,
    },
    'sepolia-testnet': {
        eid: EndpointId.SEPOLIA_V2_TESTNET,
        url: process.env.SEPOLIA_RPC_URL || 'https://1rpc.io/sepolia',
        // The SEC-65 redeploy uses a throwaway MNEMONIC deployer (GUIDE.md).
        accounts,
        kmsKeyId: process.env.KMS_KEY_ID,
    },
    'base-sepolia-testnet': {
        eid: EndpointId.BASESEP_V2_TESTNET,
        url: process.env.BASE_SEPOLIA_RPC_URL || 'https://sepolia.base.org',
        accounts,
    },
    // 'optimism-testnet': {
    //     eid: EndpointId.OPTSEP_V2_TESTNET,
    //     url: process.env.RPC_URL_OP_SEPOLIA || 'https://optimism-sepolia.gateway.tenderly.co',
    //     accounts,
    // },
    // 'avalanche-testnet': {
    //     eid: EndpointId.AVALANCHE_V2_TESTNET,
    //     url: process.env.RPC_URL_FUJI || 'https://avalanche-fuji.drpc.org',
    //     accounts,
    // },
    // 'arbitrum-testnet': {
    //     eid: EndpointId.ARBSEP_V2_TESTNET,
    //     url: process.env.RPC_URL_ARB_SEPOLIA || 'https://arbitrum-sepolia.gateway.tenderly.co',
    //     accounts,
    // },
    hardhat: {
        // Need this for testing because TestHelperOz5.sol is exceeding the compiled contract size limit
        allowUnlimitedContractSize: true,
        // Keep local dry-run deployments out of deployments/
        saveDeployments: false,
    },
}

// Each deploy/wtari/<chainId>.json brings its own network unless it is defined above.
for (const [, wtari] of listWtariConfigs()) {
    if (!networks[wtari.network.name]) {
        networks[wtari.network.name] = {
            eid: wtari.network.eid as EndpointId,
            url: process.env[wtari.network.rpcUrlEnv] || wtari.network.defaultRpcUrl,
            accounts,
            kmsKeyId: process.env.KMS_KEY_ID,
        }
    }
}

// `etherscan` is read by the hardhat-etherscan plugin that @openzeppelin/hardhat-upgrades loads (wXTM verify).
const config: HardhatUserConfig & { etherscan: { apiKey?: string } } = {
    paths: {
        cache: 'cache/hardhat',
        // hardhat-deploy loads every file under this folder; deploy/wtari holds JSON configs only.
        deploy: 'deploy/wxtm',
    },
    solidity: {
        compilers: [
            {
                version: '0.8.22',
                settings: {
                    optimizer: {
                        enabled: true,
                        runs: 200,
                    },
                },
            },
        ],
    },
    networks,
    typechain: {
        outDir: 'typechain',
        target: 'ethers-v5',
    },
    etherscan: {
        apiKey: process.env.ETHERSCAN_API_KEY,
    },
    namedAccounts: {
        deployer: {
            default: 0, // wallet address of index[0], of the mnemonic in .env
        },
        // Holds every admin power over the wXTM contracts (see utils/admin.ts). No default: a network that is
        // not listed here cannot be deployed to.
        admin: {
            mainnet: '0xe178b64Acf345A48a5a9FD34CA4F8d9cbA864fCB', // alias/admin-key, prod backend account
            // Testnets: the DefaultProxyAdmin owner the deploy scripts set (deployments/<network>/DefaultProxyAdmin.json).
            // Dev admin Safe, 2 of 3 wxtm-dev-safe-signer KMS keys (infra scripts/dev-safe/safes.json "admin").
            'sepolia-testnet': '0x7dC62F92f5D722BE995309Eb34A9BFF2eC25eE47',
        },
        // Guardian Safe holding PAUSER_ROLE on wXTMBridge and wXTMController (see utils/admin.ts). No default and
        // no entry until the owner creates the Safe on that chain: wXTMBridge/wXTMController deploys refuse to run.
        guardian: {
            mainnet: '0xE438EEbD352B2a21aA4FD2b3284e1963A457DC71', // guardian Safe, 1 of 1
            // Dev guardian Safe, 1 of 3 wxtm-dev-safe-signer KMS keys (infra scripts/dev-safe/safes.json "guardian").
            'sepolia-testnet': '0xA37f087C223b4c00ef5b752C6BDBEb7E927BfB8B',
        },
        // wXTMController low and high minters (see utils/admin.ts getMinters). No default.
        lowMinter: {
            mainnet: '0x7cC835597EADFa3C5A5d9f0B90c0491C289B8Eee',
            'sepolia-testnet': '0x6776eBB11d9d698F1B2A1DF8e89Aa4C08EB30c54', // dev small-mint Safe
        },
        highMinter: {
            mainnet: '0xFa2459708A9549C371963a3fCd239dd614E8D52C',
            'sepolia-testnet': '0x64fa0cE14B9718fAF62648ab574970A3611D609f', // dev large-mint Safe
        },
    },
}

export default config
