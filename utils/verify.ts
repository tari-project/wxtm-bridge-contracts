import type { HardhatRuntimeEnvironment } from 'hardhat/types'

const verify = async (
    hre: Pick<HardhatRuntimeEnvironment, 'run'>,
    contractAddress: string,
    args: unknown[],
    options: { strict?: boolean } = {}
): Promise<boolean> => {
    console.log('Verifying contract...')
    try {
        await hre.run('verify:verify', {
            address: contractAddress,
            constructorArguments: args,
        })
        return true
    } catch (e: unknown) {
        const message = typeof (e as { message?: unknown })?.message === 'string' ? (e as Error).message : String(e)
        if (message.toLowerCase().includes('already verified')) {
            console.log('Already verified!')
            return true
        }
        if (options.strict) {
            throw e
        }
        console.error(e)
        return false
    }
}

export default verify
