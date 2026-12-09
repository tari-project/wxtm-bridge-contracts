import * as fs from 'fs'
import * as path from 'path'

import hre from 'hardhat'

import verify from '../utils/verify'

import type { HardhatRuntimeEnvironment } from 'hardhat/types'

const IMPLEMENTATION_RECORDS = [
    'wXTM_Implementation',
    'wXTMController_Implementation',
    'wXTMBridge_Implementation',
] as const

const NONZERO_HEX_ADDRESS = /^0x(?!0{40}$)[0-9a-fA-F]{40}$/

export async function verifyDeployments(
    env: Pick<HardhatRuntimeEnvironment, 'network' | 'run' | 'getChainId'>,
    deploymentsDir = 'deployments'
) {
    const chainId = String(await env.getChainId())
    const networkDir = path.join(deploymentsDir, env.network.name)
    const chainIdFile = path.join(networkDir, '.chainId')
    if (!fs.existsSync(chainIdFile) || fs.readFileSync(chainIdFile, 'utf8').trim() !== chainId) {
        throw new Error(`${chainIdFile} is missing or is not chain ${chainId}`)
    }

    const failed: string[] = []
    for (const name of IMPLEMENTATION_RECORDS) {
        const recordFile = path.join(networkDir, `${name}.json`)
        const { address, args } = JSON.parse(fs.readFileSync(recordFile, 'utf8'))
        if (typeof address !== 'string' || !NONZERO_HEX_ADDRESS.test(address)) {
            throw new Error(`${recordFile} has no valid non-zero address`)
        }
        if (!Array.isArray(args)) {
            throw new Error(`${recordFile} has no constructor args array`)
        }
        const ok = await verify(env, address, args)
        if (!ok) {
            failed.push(name)
        }
    }
    if (failed.length > 0) {
        throw new Error(`Failed to verify on "${env.network.name}": ${failed.join(', ')}`)
    }
}

if (require.main === module) {
    verifyDeployments(hre).catch((e) => {
        console.error(e)
        process.exitCode = 1
    })
}
