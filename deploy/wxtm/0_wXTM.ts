import assert from 'assert'

import { ethers } from 'hardhat'
import { type DeployFunction } from 'hardhat-deploy/types'

import { EndpointId, endpointIdToNetwork } from '@layerzerolabs/lz-definitions'
import { getDeploymentAddressAndAbi } from '@layerzerolabs/lz-evm-sdk-v2'

import { assertNotListedElsewhere, getAdmin, hasRole } from '../../utils/admin'
import verify from '../../utils/verify'

const contractName = 'wXTM'

const deploy: DeployFunction = async (hre) => {
    const { getNamedAccounts, deployments } = hre

    const { deploy } = deployments
    const { deployer } = await getNamedAccounts()

    assert(deployer, 'Missing named deployer account')
    const admin = await getAdmin(hre)

    console.log(`Network: ${hre.network.name}`)
    console.log(`Deployer: ${deployer}`)
    console.log(`Admin: ${admin}`)

    // initializeV1 runs in the proxy constructor; never go on with a proxy that is not initialised to the admin, also
    // on a rerun after a failed deploy (hardhat-deploy has saved the record by then).
    const assertInitialised = async (address: string, initialAdmin: string) => {
        if (!initialAdmin || !ethers.utils.isAddress(initialAdmin) || initialAdmin === ethers.constants.AddressZero) {
            throw new Error(`${contractName} proxy ${address}: invalid initial admin ${String(initialAdmin)}`)
        }
        if (!(await hasRole(hre, address, ethers.constants.HashZero, initialAdmin))) {
            throw new Error(
                `${contractName} proxy ${address}: admin ${initialAdmin} lacks DEFAULT_ADMIN_ROLE (not initialised to the admin)`
            )
        }
    }

    // wXTM is never upgraded from this repo (contracts/wXTM.sol is the mainnet implementation's source, see README).
    const existing = await deployments.getOrNull(contractName)
    if (existing) {
        if ((await hre.ethers.provider.getCode(existing.address)) === '0x') {
            throw new Error(`${contractName} proxy ${existing.address} on "${hre.network.name}" has no contract code`)
        }
        // Only this repo's build is checked, against the admin it was initialised with; the testnet records are older
        // test builds (initializeV7) whose admin or implementation has since changed.
        // hardhat-deploy records `execute` but its Deployment type leaves it out.
        const { execute } = existing as { execute?: { methodName?: string; args?: string[] } }
        if (execute?.methodName === 'initializeV1') {
            await assertInitialised(existing.address, execute.args?.[3] ?? '')
        } else if (typeof execute?.methodName === 'string' && /^initializeV\d+$/.test(execute.methodName)) {
            console.log(`wXTM ${existing.address} is not this repo's build (${execute.methodName}); not checked`)
        } else {
            throw new Error(
                `${contractName} proxy ${existing.address} on "${hre.network.name}" is missing valid initializer metadata (${String(execute?.methodName)})`
            )
        }
        console.log(`wXTM already deployed at ${existing.address}; not touched`)
        return
    }
    await assertNotListedElsewhere(hre, contractName)

    const eid = hre.network.config.eid as EndpointId | undefined
    if (typeof eid !== 'number' || !Number.isInteger(eid) || eid <= 0) {
        throw new Error(`No LayerZero eid configured for network "${hre.network.name}"`)
    }
    const lzNetworkName = endpointIdToNetwork(eid)

    const { address } = getDeploymentAddressAndAbi(lzNetworkName, 'EndpointV2')
    if (!address || !ethers.utils.isAddress(address) || (await hre.ethers.provider.getCode(address)) === '0x') {
        throw new Error(`LayerZero EndpointV2 ${String(address)} on "${hre.network.name}" has no contract code`)
    }
    console.log('Lz Address: ', address)

    const salt = ethers.utils.id('wXTM-v0.0.1')
    const proxy = await deploy(contractName, {
        from: deployer,
        args: [address],
        deterministicDeployment: salt,
        log: true,
        waitConfirmations: 5,
        skipIfAlreadyDeployed: false,
        proxy: {
            proxyContract: 'OpenZeppelinTransparentProxy',
            owner: admin,
            execute: {
                init: {
                    methodName: 'initializeV1',
                    args: ['WrappedXTM', 'wXTM', '1', admin],
                },
            },
        },
    })

    await assertInitialised(proxy.address, admin)

    console.log(
        `wXTM proxy contract deployed to network: ${hre.network.name}, address: ${proxy.address}, implementation: ${proxy.implementation}`
    )

    /** @dev Verify Implementation */
    if (proxy.implementation) {
        await verify(hre, proxy.implementation, [address])
    }
}

deploy.tags = [contractName]

export default deploy
