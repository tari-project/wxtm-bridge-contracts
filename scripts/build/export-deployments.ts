import * as fs from 'fs'
import * as path from 'path'

import hre from 'hardhat'

import {
    ExportedEntry,
    checkWtariDeployment,
    exportedChainEntry,
    hasWtariConfig,
    readWtariConfig,
    referenceProviderFor,
    withRedactedRpcUrls,
} from '../../tasks/wtari'
import { localDeploymentAddresses, readManifest, updateManifestEntry } from '../../utils/deployments-manifest'

async function exportDeploymentsAddresses(path_directory: string) {
    const chainId = String(await hre.getChainId())

    // Only the committed records in deployments/<network>: hre.deployments.all() also returns LayerZero's
    // external deployments (whose DefaultProxyAdmin overrides ours).
    const networkDir = path.join('deployments', hre.network.name)
    const chainIdFile = path.join(networkDir, '.chainId')
    if (!fs.existsSync(chainIdFile) || fs.readFileSync(chainIdFile, 'utf8').trim() !== chainId) {
        throw new Error(`${chainIdFile} is missing or is not chain ${chainId}`)
    }
    const addresses = localDeploymentAddresses(networkDir)

    fs.mkdirSync(path_directory, { recursive: true })
    const file = path.join(path_directory, 'deployments.json')
    // Snapshot of this chain's entry; the file is re-read under a lock before writing (see below).
    const manifest = readManifest<ExportedEntry>(file)
    const previousEntry = Object.prototype.hasOwnProperty.call(manifest, chainId) ? manifest[chainId] : undefined
    const previous: ExportedEntry = previousEntry ?? {}

    const configuredStartBlock = hasWtariConfig(Number(chainId))
        ? readWtariConfig(Number(chainId)).bridgeStartBlock
        : undefined
    const { entry, wtariFailed } = await exportedChainEntry(previous, addresses, configuredStartBlock, async () => {
        const config = readWtariConfig(Number(chainId))
        let bridgeStartBlock = 0
        await withRedactedRpcUrls(config, async () => {
            bridgeStartBlock = (await checkWtariDeployment(hre, config, referenceProviderFor(config))).bridgeStartBlock
        })
        return bridgeStartBlock
    })
    if (wtariFailed) console.warn(`WARNING: new wTARI entries for chain ${chainId} were not exported.`)

    // Other chains may have been exported concurrently: merge under a lock and replace the file atomically.
    await updateManifestEntry(file, chainId, previousEntry, entry)
    if (wtariFailed) process.exitCode = 1
}

exportDeploymentsAddresses('./wxtm-bridge-contracts-typechain/deployments').catch((e) => {
    console.error(e)
    process.exitCode = 1
})
