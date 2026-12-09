import { expect } from 'chai'

import { EndpointId } from '@layerzerolabs/lz-definitions'
import { ExecutorOptionType } from '@layerzerolabs/lz-v2-utilities'

import layerzeroConfig from '../../layerzero.config'

const MOCK_METADATA = {
    sepolia: {
        deployments: [
            {
                eid: String(EndpointId.SEPOLIA_V2_TESTNET),
                chainKey: 'sepolia',
                executor: { address: '0x' + '1'.repeat(40) },
                sendUln302: { address: '0x' + '2'.repeat(40) },
                receiveUln302: { address: '0x' + '3'.repeat(40) },
            },
        ],
        dvns: {
            ['0x' + 'a'.repeat(40)]: {
                canonicalName: 'LayerZero Labs',
                version: 2,
                deprecated: false,
                lzReadCompatible: false,
            },
            ['0x' + 'b'.repeat(40)]: {
                canonicalName: 'Horizen',
                version: 2,
                deprecated: false,
                lzReadCompatible: false,
            },
        },
    },
    basesep: {
        deployments: [
            {
                eid: String(EndpointId.BASESEP_V2_TESTNET),
                chainKey: 'basesep',
                executor: { address: '0x' + '4'.repeat(40) },
                sendUln302: { address: '0x' + '5'.repeat(40) },
                receiveUln302: { address: '0x' + '6'.repeat(40) },
            },
        ],
        dvns: {
            ['0x' + 'c'.repeat(40)]: {
                canonicalName: 'LayerZero Labs',
                version: 2,
                deprecated: false,
                lzReadCompatible: false,
            },
            ['0x' + 'd'.repeat(40)]: {
                canonicalName: 'Horizen',
                version: 2,
                deprecated: false,
                lzReadCompatible: false,
            },
        },
    },
}

const buildConfig = layerzeroConfig as (options?: {
    lzReceiveGas?: Partial<Record<EndpointId, number>>
    lzReceiveSendAndCallGas?: Partial<Record<EndpointId, number>>
    fetchMetadata?: () => Promise<unknown>
}) => Promise<{
    connections: Array<{
        from: { eid: EndpointId }
        to: { eid: EndpointId }
        config?: {
            enforcedOptions?: Array<{ msgType: number; optionType: ExecutorOptionType; gas: number; value: number }>
            sendConfig?: { ulnConfig?: { requiredDVNs: string[] } }
        }
    }>
}>

describe('layerzero.config.ts', function () {
    it('refuses to build a wiring config without profiled lzReceive gas', async function () {
        let error: Error | undefined
        await layerzeroConfig().catch((e: Error) => (error = e))
        expect(error?.message).to.match(/set the profiled LZ_RECEIVE_GAS for eid \d+ before wiring/)
    })

    it('refuses non-integer, zero, or negative lzReceive gas', async function () {
        for (const badGas of [0, -50_000, 80_000.5, Number.NaN]) {
            let error: Error | undefined
            await buildConfig({
                lzReceiveGas: {
                    [EndpointId.SEPOLIA_V2_TESTNET]: badGas,
                    [EndpointId.BASESEP_V2_TESTNET]: badGas,
                },
                lzReceiveSendAndCallGas: {
                    [EndpointId.SEPOLIA_V2_TESTNET]: 120_000,
                    [EndpointId.BASESEP_V2_TESTNET]: 120_000,
                },
                fetchMetadata: async () => MOCK_METADATA,
            }).catch((e: Error) => (error = e))
            expect(error?.message).to.match(/LZ_RECEIVE_GAS for eid \d+ must be a positive safe integer/)
        }
    })

    it('refuses missing or under-provisioned SEND_AND_CALL (msgType 2) lzReceive gas', async function () {
        let missingError: Error | undefined
        await buildConfig({
            lzReceiveGas: {
                [EndpointId.SEPOLIA_V2_TESTNET]: 80_000,
                [EndpointId.BASESEP_V2_TESTNET]: 85_000,
            },
            fetchMetadata: async () => MOCK_METADATA,
        }).catch((e: Error) => (missingError = e))
        expect(missingError?.message).to.match(/set the profiled LZ_RECEIVE_SEND_AND_CALL_GAS.*for eid \d+/)

        let lowerError: Error | undefined
        await buildConfig({
            lzReceiveGas: {
                [EndpointId.SEPOLIA_V2_TESTNET]: 80_000,
                [EndpointId.BASESEP_V2_TESTNET]: 85_000,
            },
            lzReceiveSendAndCallGas: {
                [EndpointId.SEPOLIA_V2_TESTNET]: 79_999,
                [EndpointId.BASESEP_V2_TESTNET]: 90_000,
            },
            fetchMetadata: async () => MOCK_METADATA,
        }).catch((e: Error) => (lowerError = e))
        expect(lowerError?.message).to.match(/LZ_RECEIVE_SEND_AND_CALL_GAS.*for eid \d+/)
    })

    it('wires enforced LZ_RECEIVE options for both SEND (msgType 1) and SEND_AND_CALL (msgType 2)', async function () {
        const result = await buildConfig({
            lzReceiveGas: {
                [EndpointId.SEPOLIA_V2_TESTNET]: 80_000,
                [EndpointId.BASESEP_V2_TESTNET]: 85_000,
            },
            lzReceiveSendAndCallGas: {
                [EndpointId.SEPOLIA_V2_TESTNET]: 110_000,
                [EndpointId.BASESEP_V2_TESTNET]: 115_000,
            },
            fetchMetadata: async () => MOCK_METADATA,
        })

        expect(result.connections).to.have.lengthOf(2)
        const sepToBase = result.connections.find((c) => c.from.eid === EndpointId.SEPOLIA_V2_TESTNET)
        const baseToSep = result.connections.find((c) => c.from.eid === EndpointId.BASESEP_V2_TESTNET)

        expect(sepToBase?.config?.enforcedOptions).to.deep.equal([
            { msgType: 1, optionType: ExecutorOptionType.LZ_RECEIVE, gas: 85_000, value: 0 },
            { msgType: 2, optionType: ExecutorOptionType.LZ_RECEIVE, gas: 115_000, value: 0 },
        ])
        expect(baseToSep?.config?.enforcedOptions).to.deep.equal([
            { msgType: 1, optionType: ExecutorOptionType.LZ_RECEIVE, gas: 80_000, value: 0 },
            { msgType: 2, optionType: ExecutorOptionType.LZ_RECEIVE, gas: 110_000, value: 0 },
        ])
        expect(sepToBase?.config?.sendConfig?.ulnConfig?.requiredDVNs).to.have.lengthOf(2)
        expect(baseToSep?.config?.sendConfig?.ulnConfig?.requiredDVNs).to.have.lengthOf(2)
    })
})
