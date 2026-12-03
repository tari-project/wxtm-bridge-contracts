import { spawnSync } from 'child_process'
import fs from 'fs'
import path from 'path'

import { expect } from 'chai'

const ROOT = path.join(__dirname, '../..')
// Names are mechanical clones. Every other difference is pinned explicitly in the reviewed allowlist,
// including SEC-41 EIP-3009 changes, controller daily budget and bridge Ootle encoder/immutable HRP.
function cloneDiff(name: string, wtariSource?: string) {
    const normalized = (token: string) =>
        (token === 'wTARI' && wtariSource !== undefined
            ? wtariSource
            : fs.readFileSync(path.join(ROOT, `contracts/${token}${name}.sol`), 'utf8')
        )
            .replace(/wXTM|wTARI|wxtm|wtari/g, 'TOKEN')
            .replace(/\/\*[\s\S]*?\*\//g, '')
            .replace(/\/\/[^\n]*/g, '')
            .split('\n')
            .map((line) => line.trim())
            .filter(Boolean)
            .join('\n') + '\n'
    const dir = fs.mkdtempSync(path.join(ROOT, '.clone-parity-'))
    try {
        const a = path.join(dir, 'wXTM')
        fs.writeFileSync(a, normalized('wXTM'))
        const diff = spawnSync('diff', ['-U0', '--label', 'wXTM', '--label', 'wTARI', a, '-'], {
            encoding: 'utf8',
            input: normalized('wTARI'),
        })
        if (diff.error) throw diff.error
        if (diff.status !== 0 && diff.status !== 1) throw new Error(diff.stderr || 'diff did not complete')
        return diff.stdout
    } finally {
        fs.rmSync(dir, { recursive: true, force: true })
    }
}

describe('reviewed clone source parity', function () {
    it('test_unlisted_difference_is_rejected', function () {
        const source = fs.readFileSync(path.join(ROOT, 'contracts/wTARIController.sol'), 'utf8')
        expect(
            cloneDiff('Controller', source.replace('function mintHighAmount', 'function unlistedMint'))
        ).to.not.equal(fs.readFileSync(path.join(__dirname, '../fixtures/wtari-Controller-differences.patch'), 'utf8'))
    })
    for (const suffix of ['', 'Controller', 'Bridge']) {
        it(`test_${suffix || 'token'}_has_only_listed_SEC41_and_SEC53_differences`, function () {
            const allowed = fs.readFileSync(
                path.join(__dirname, '../fixtures', `wtari-${suffix || 'token'}-differences.patch`),
                'utf8'
            )
            expect(cloneDiff(suffix)).to.equal(allowed)
        })
    }
})
