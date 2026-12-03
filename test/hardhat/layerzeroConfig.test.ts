import { expect } from 'chai'

import layerzeroConfig from '../../layerzero.config'

describe('layerzero.config.ts', function () {
    it('refuses to build a wiring config without profiled lzReceive gas', async function () {
        let error: Error | undefined
        await layerzeroConfig().catch((e: Error) => (error = e))
        expect(error?.message).to.match(/set the profiled LZ_RECEIVE_GAS for eid \d+ before wiring/)
    })
})
