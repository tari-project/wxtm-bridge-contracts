import fs from 'fs'
import os from 'os'
import path from 'path'

import { expect } from 'chai'
import { ethers } from 'ethers'

import {
    WTARI_RECORD_NAMES,
    localDeploymentAddresses,
    localDeploymentChains,
    packageDeploymentProblems,
    readManifest,
    updateManifestEntry,
    wtariStartBlockProblems,
} from '../../utils/deployments-manifest'
import verify from '../../utils/verify'

describe('verification and manifest hardening', function () {
    const ADDR_A = '0x' + '1'.repeat(40)
    const ADDR_B = '0x' + '2'.repeat(40)
    const ADDR_C = '0x' + '3'.repeat(40)

    let tmpDir: string

    beforeEach(function () {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wxtm-verify-manifest-'))
    })

    afterEach(function () {
        fs.rmSync(tmpDir, { recursive: true, force: true })
    })

    it('utils/verify handles non-Error rejections and returns boolean status, and scripts/verify fails on unverified contracts or chain mismatch', async function () {
        const alreadyVerifiedHre = {
            run: async () => {
                throw 'Contract source code Already Verified'
            },
        }
        const okAlready = (await verify(alreadyVerifiedHre as never, ADDR_A, [])) as unknown
        expect(okAlready).to.equal(true)

        const failingNonErrorHre = {
            run: async () => {
                throw { status: 500 }
            },
        }
        const okFailed = (await verify(failingNonErrorHre as never, ADDR_A, [])) as unknown
        expect(okFailed).to.equal(false)

        const networkDir = path.join(tmpDir, 'sepolia-testnet')
        fs.mkdirSync(networkDir, { recursive: true })
        fs.writeFileSync(path.join(networkDir, '.chainId'), '11155111')
        for (const [name, args] of [
            ['wXTM_Implementation', [ADDR_B]],
            ['wXTMController_Implementation', []],
            ['wXTMBridge_Implementation', []],
        ] as const) {
            fs.writeFileSync(path.join(networkDir, `${name}.json`), JSON.stringify({ address: ADDR_A, args }))
        }

        let verifyScript: Record<string, unknown> = {}
        const origExit = process.exit
        process.exit = ((code?: number) => {
            throw new Error(`process.exit(${code}) called on import`)
        }) as never
        try {
            // eslint-disable-next-line @typescript-eslint/no-var-requires
            verifyScript = require('../../scripts/verify')
        } finally {
            process.exit = origExit
        }
        const runVerifyDeployments = (
            verifyScript as {
                verifyDeployments?: (
                    hreLike: {
                        network: { name: string }
                        getChainId: () => Promise<string>
                        run: (task: string, params: unknown) => Promise<void>
                    },
                    deploymentsRoot?: string
                ) => Promise<void>
            }
        ).verifyDeployments
        expect(runVerifyDeployments, 'scripts/verify.ts must export verifyDeployments').to.be.a('function')
        if (!runVerifyDeployments) throw new Error('missing verifyDeployments')

        let chainMismatchError: Error | undefined
        await runVerifyDeployments(
            {
                network: { name: 'sepolia-testnet' },
                getChainId: async () => '1',
                run: async () => undefined,
            },
            tmpDir
        ).catch((e: Error) => (chainMismatchError = e))
        expect(chainMismatchError?.message).to.match(/\.chainId.*not chain 1/)

        let calls = 0
        let verifyFailure: Error | undefined
        await runVerifyDeployments(
            {
                network: { name: 'sepolia-testnet' },
                getChainId: async () => '11155111',
                run: async () => {
                    calls++
                    if (calls === 2) throw new Error('Explorer rejected controller bytecode')
                },
            },
            tmpDir
        ).catch((e: Error) => (verifyFailure = e))
        expect(calls).to.equal(3, 'all three implementations should be attempted before reporting failure')
        expect(verifyFailure?.message).to.include('wXTMController_Implementation')
    })

    it('readManifest and updateManifestEntry reject non-object JSON and non-decimal chainIds', async function () {
        const file = path.join(tmpDir, 'nested', 'deployments.json')
        fs.mkdirSync(path.dirname(file), { recursive: true })
        fs.writeFileSync(file, '[]')

        expect(() => readManifest(file)).to.throw(/not an object/)

        fs.writeFileSync(file, '{}')
        let badChainError: Error | undefined
        await updateManifestEntry(file, '01', undefined, { wXTM: ADDR_A }).catch((e: Error) => (badChainError = e))
        expect(badChainError?.message).to.match(/not a positive decimal chain id/)

        // Creates missing parent directories cleanly on atomic write.
        const freshNested = path.join(tmpDir, 'deep', 'dir', 'deployments.json')
        await updateManifestEntry(freshNested, '8453', undefined, { wTARI: ADDR_A })
        expect(readManifest(freshNested)).to.deep.equal({ 8453: { wTARI: ADDR_A } })
    })

    it('localDeploymentAddresses rejects symlinks, zero addresses, and Object.prototype names; localDeploymentChains rejects 0 or leading-zero chainIds', function () {
        const netDir = path.join(tmpDir, 'mainnet')
        fs.mkdirSync(netDir, { recursive: true })
        const outside = path.join(tmpDir, 'outside.json')
        fs.writeFileSync(outside, JSON.stringify({ address: ADDR_A }))
        fs.symlinkSync(outside, path.join(netDir, 'Symlinked.json'))
        expect(() => localDeploymentAddresses(netDir)).to.throw(/symlink/)
        fs.unlinkSync(path.join(netDir, 'Symlinked.json'))

        fs.writeFileSync(path.join(netDir, 'Zero.json'), JSON.stringify({ address: ethers.constants.AddressZero }))
        expect(() => localDeploymentAddresses(netDir)).to.throw(/no valid address/)
        fs.unlinkSync(path.join(netDir, 'Zero.json'))

        fs.writeFileSync(path.join(netDir, 'constructor.json'), JSON.stringify({ address: ADDR_A }))
        expect(() => localDeploymentAddresses(netDir)).to.throw(/invalid record name/)
        fs.unlinkSync(path.join(netDir, 'constructor.json'))

        fs.writeFileSync(path.join(netDir, '.chainId'), '01')
        expect(() => localDeploymentChains(tmpDir)).to.throw(/not a decimal chain id/)
    })

    it('packageDeploymentProblems rejects non-positive or fractional wTARIBridgeStartBlock and leading-zero chain keys', function () {
        const netDir = path.join(tmpDir, 'base-sepolia-testnet')
        fs.mkdirSync(netDir, { recursive: true })
        fs.writeFileSync(path.join(netDir, '.chainId'), '84532')
        fs.writeFileSync(path.join(netDir, 'wTARI.json'), JSON.stringify({ address: ADDR_A }))

        for (const badBlock of [0, -10, 12.5]) {
            const problems = packageDeploymentProblems(
                { 84532: { wTARI: ADDR_A, wTARIBridgeStartBlock: badBlock } },
                tmpDir
            )
            expect(problems).to.include('chain 84532: wTARIBridgeStartBlock is not a positive safe integer')
        }

        const leadingZeroProblems = packageDeploymentProblems(
            { 84532: { wTARI: ADDR_A }, '084532': { wTARI: ADDR_A } },
            tmpDir
        )
        expect(leadingZeroProblems).to.include('chain 084532: not a decimal chain id')
    })

    it('wtariStartBlockProblems catches non-object entries, stripped deployed chains, and Proxy address mismatches', function () {
        const cfgDir = path.join(tmpDir, 'wtari-cfg')
        fs.mkdirSync(cfgDir, { recursive: true })
        fs.writeFileSync(path.join(cfgDir, '84532.json'), JSON.stringify({ bridgeStartBlock: 100 }))
        // Undeployed config without bridgeStartBlock (like Base mainnet before deploy) is allowed to be absent.
        fs.writeFileSync(path.join(cfgDir, '8453.json'), JSON.stringify({ production: true }))

        // Chain 84532 has bridgeStartBlock in deploy/wtari/84532.json, so stripping it from deployments.json must fail.
        expect(wtariStartBlockProblems({}, cfgDir)).to.include(
            'chain 84532: deploy/wtari/84532.json sets bridgeStartBlock 100, but deployments.json has no wTARI keys'
        )

        // Non-object entry must be reported instead of silently skipped.
        expect(wtariStartBlockProblems({ 84532: null }, cfgDir)).to.include('chain 84532: entry is not an object')

        // Proxy address mismatch or zero address in exported wTARI entry must be reported.
        const fullEntry: { [key: string]: string | number } = { wTARIBridgeStartBlock: 100 }
        for (const key of WTARI_RECORD_NAMES) fullEntry[key] = ADDR_B
        fullEntry.wTARI_Proxy = ADDR_C
        expect(wtariStartBlockProblems({ 84532: fullEntry }, cfgDir)).to.include(
            `chain 84532: wTARI (${ADDR_B}) does not match wTARI_Proxy (${ADDR_C})`
        )
    })
})
