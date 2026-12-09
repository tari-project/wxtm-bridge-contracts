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

// Gas for OFT._lzReceive on each destination chain for plain transfers (SEND, msgType 1) and composed transfers
// (SEND_AND_CALL, msgType 2, which also executes endpoint.sendCompose inside _lzReceive). No default: profile both on
// that chain (`npm run gas:lzReceive`, README "Estimating lzReceive and lzCompose Gas Usage"), add a margin and commit
// the values for review.
const LZ_RECEIVE_GAS: Partial<Record<EndpointId, number>> = {}
const LZ_RECEIVE_SEND_AND_CALL_GAS: Partial<Record<EndpointId, number>> = {}

export interface LayerZeroWiringOptions {
    lzReceiveGas?: Partial<Record<EndpointId, number>>
    lzReceiveSendAndCallGas?: Partial<Record<EndpointId, number>>
    fetchMetadata?: () => Promise<unknown>
}

function enforcedOptions(
    destination: OmniPointHardhat,
    lzReceiveGas: Partial<Record<EndpointId, number>>,
    lzReceiveSendAndCallGas: Partial<Record<EndpointId, number>>
): OAppEnforcedOption[] {
    const gas = lzReceiveGas[destination.eid]
    if (gas === undefined) {
        throw new Error(`layerzero.config.ts: set the profiled LZ_RECEIVE_GAS for eid ${destination.eid} before wiring`)
    }
    if (!Number.isSafeInteger(gas) || gas <= 0) {
        throw new Error(
            `layerzero.config.ts: LZ_RECEIVE_GAS for eid ${destination.eid} must be a positive safe integer, got ${gas}`
        )
    }
    const sendAndCallGas = lzReceiveSendAndCallGas[destination.eid]
    if (sendAndCallGas === undefined || !Number.isSafeInteger(sendAndCallGas) || sendAndCallGas < gas) {
        throw new Error(
            `layerzero.config.ts: set the profiled LZ_RECEIVE_SEND_AND_CALL_GAS (>= LZ_RECEIVE_GAS) for eid ${destination.eid} before wiring`
        )
    }
    return [
        { msgType: 1, optionType: ExecutorOptionType.LZ_RECEIVE, gas, value: 0 },
        { msgType: 2, optionType: ExecutorOptionType.LZ_RECEIVE, gas: sendAndCallGas, value: 0 },
    ]
}

// Two required DVNs from different operators, so one compromised verifier cannot forge a mint. Both are available on
// Ethereum, Base, Sepolia and Base Sepolia (LayerZero metadata).
const REQUIRED_DVNS = ['LayerZero Labs', 'Horizen']

export default async function (options: LayerZeroWiringOptions = {}) {
    const lzReceiveGas = options.lzReceiveGas ?? LZ_RECEIVE_GAS
    const lzReceiveSendAndCallGas = options.lzReceiveSendAndCallGas ?? LZ_RECEIVE_SEND_AND_CALL_GAS
    // Declared pathways are bidirectional: [A, B] also wires B to A.
    const pathways: TwoWayConfig[] = [
        [
            sepoliaContract, // Chain A contract
            baseSepoliaContract, // Chain B contract
            [REQUIRED_DVNS, []], // [ requiredDVN[], [ optionalDVN[], threshold ] ]
            [15, 10], // [A to B confirmations, B to A confirmations]
            [
                enforcedOptions(baseSepoliaContract, lzReceiveGas, lzReceiveSendAndCallGas),
                enforcedOptions(sepoliaContract, lzReceiveGas, lzReceiveSendAndCallGas),
            ], // gas on B, gas on A
        ],
    ]
    const connections = await generateConnectionsConfig(
        pathways,
        options.fetchMetadata ? { fetchMetadata: options.fetchMetadata as never } : undefined
    )
    return {
        contracts: [{ contract: sepoliaContract }, { contract: baseSepoliaContract }],
        connections,
    }
}
