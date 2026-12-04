import { rejects } from 'node:assert/strict'

import { expect } from 'chai'
import hre, { ethers } from 'hardhat'

import { deployWtari, readWtariConfig } from '../../tasks/wtari'

describe('wTARI transaction preconditions', function () {
    it('test_chain_configs_pin_hrp_and_guardian', function () {
        expect(readWtariConfig(84532)).to.include({ guardian: ethers.constants.AddressZero, ootleHrp: 'otl_esm_' })
        expect(readWtariConfig(8453)).to.include({
            guardian: '0xfE32cBd55C9772D01c8Eeabc67b87D354c04bfdD',
            ootleHrp: 'otl_',
        })
    })

    it('test_zero_guardian_rejected_before_provider_access', async function () {
        const config = { ...readWtariConfig(84532), production: false }
        const unavailable = new Proxy(
            {},
            {
                get: () => {
                    throw new Error('provider accessed')
                },
            }
        )
        const local = Object.assign(Object.create(hre), {
            deployments: { all: async () => ({}) },
            ethers: { provider: unavailable },
            getChainId: async () => {
                throw new Error('provider accessed')
            },
        })
        await rejects(deployWtari(local, config, ethers.constants.AddressZero, unavailable as never), /guardian/)
    })

    it('test_recorded_chain_rejected_before_provider_access', async function () {
        const unavailable = new Proxy(
            {},
            {
                get: () => {
                    throw new Error('provider accessed')
                },
            }
        )
        const local = Object.assign(Object.create(hre), {
            deployments: { all: async () => ({ wTARI_Proxy: { address: '0x01' } }) },
            ethers: { provider: unavailable },
        })
        await rejects(
            deployWtari(local, readWtariConfig(84532), ethers.constants.AddressZero, unavailable as never),
            /already recorded/
        )
    })
})
