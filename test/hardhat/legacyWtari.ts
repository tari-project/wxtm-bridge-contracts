import fs from 'fs'
import path from 'path'

// Pin pre-SEC-18 behavior to recorded bytecode instead of using the evolving wTARI implementations as old clones.
export function legacyWtariArtifact(name: 'wTARIBridge' | 'wTARIController') {
    return JSON.parse(
        fs.readFileSync(
            path.join(__dirname, '../../deployments/base-sepolia-testnet-legacy', `${name}_Implementation.json`),
            'utf8'
        )
    )
}
