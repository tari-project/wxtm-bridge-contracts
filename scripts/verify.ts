import * as fs from 'fs'

import { network, run } from 'hardhat'

import verify from '../utils/verify'

// Verifies the wXTM implementations committed in deployments/<network> (e.g. --network sepolia-testnet).
const main = async () => {
    for (const name of ['wXTM_Implementation', 'wXTMController_Implementation', 'wXTMBridge_Implementation']) {
        const { address, args } = JSON.parse(fs.readFileSync(`deployments/${network.name}/${name}.json`, 'utf8'))
        await verify({ run, network } as any, address, args)
    }
}

main().catch((e) => {
    console.error(e)
    process.exit(1)
})
