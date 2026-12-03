import { EndpointId } from '@layerzerolabs/lz-definitions'
import { ExecutorOptionType } from '@layerzerolabs/lz-v2-utilities'
import { TwoWayConfig, generateConnectionsConfig } from '@layerzerolabs/metadata-tools'
import { OAppEnforcedOption } from '@layerzerolabs/toolbox-hardhat'

import type { OmniPointHardhat } from '@layerzerolabs/toolbox-hardhat'

// Cross-chain is disabled: no token has a peer on mainnet, and a peer is a second mint authority outside the
// controller (README, "Cross-chain (LayerZero) is disabled"). Only the testnet wXTM pathway is listed; wiring it, or
// adding any pathway, needs a reviewed change to this file.
const sepoliaContract: OmniPointHardhat = {
    eid: EndpointId.SEPOLIA_V2_TESTNET,
    contractName: 'wXTM',
}

const baseSepoliaContract: OmniPointHardhat = {
    eid: EndpointId.BASESEP_V2_TESTNET,
    contractName: 'wXTM',
}

// Gas for OFT._lzReceive on each destination chain. No default: profile it on that chain (`npm run gas:lzReceive`,
// README "Estimating lzReceive and lzCompose Gas Usage"), add a margin and commit the value for review.
const LZ_RECEIVE_GAS: Partial<Record<EndpointId, number>> = {}

function enforcedOptions(destination: OmniPointHardhat): OAppEnforcedOption[] {
    const gas = LZ_RECEIVE_GAS[destination.eid]
    if (!gas) {
        throw new Error(`layerzero.config.ts: set the profiled LZ_RECEIVE_GAS for eid ${destination.eid} before wiring`)
    }
    return [{ msgType: 1, optionType: ExecutorOptionType.LZ_RECEIVE, gas, value: 0 }]
}

// Two required DVNs from different operators, so one compromised verifier cannot forge a mint. Both are available on
// Ethereum, Base, Sepolia and Base Sepolia (LayerZero metadata).
const REQUIRED_DVNS = ['LayerZero Labs', 'Horizen']

export default async function () {
    // Declared pathways are bidirectional: [A, B] also wires B to A.
    const pathways: TwoWayConfig[] = [
        [
            sepoliaContract, // Chain A contract
            baseSepoliaContract, // Chain B contract
            [REQUIRED_DVNS, []], // [ requiredDVN[], [ optionalDVN[], threshold ] ]
            [15, 10], // [A to B confirmations, B to A confirmations]
            [enforcedOptions(baseSepoliaContract), enforcedOptions(sepoliaContract)], // gas on B, gas on A
        ],
    ]
    const connections = await generateConnectionsConfig(pathways)
    return {
        contracts: [{ contract: sepoliaContract }, { contract: baseSepoliaContract }],
        connections,
    }
}
