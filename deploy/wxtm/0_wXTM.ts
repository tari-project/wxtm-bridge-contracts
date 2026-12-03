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
        if (!(await hasRole(hre, address, ethers.constants.HashZero, initialAdmin))) {
            throw new Error(
                `${contractName} proxy ${address}: admin ${initialAdmin} lacks DEFAULT_ADMIN_ROLE (not initialised to the admin)`
            )
        }
    }

    // wXTM is never upgraded from this repo (contracts/wXTM.sol is the mainnet implementation's source, see README).
    const existing = await deployments.getOrNull(contractName)
    if (existing) {
        // Only this repo's build is checked, against the admin it was initialised with; the testnet records are older
        // test builds (initializeV7) whose admin or implementation has since changed.
        // hardhat-deploy records `execute` but its Deployment type leaves it out.
        const { execute } = existing as { execute?: { methodName: string; args: string[] } }
        if (execute?.methodName === 'initializeV1') {
            await assertInitialised(existing.address, execute.args[3])
        } else {
            console.log(`wXTM ${existing.address} is not this repo's build (${execute?.methodName}); not checked`)
        }
        console.log(`wXTM already deployed at ${existing.address}; not touched`)
        return
    }
    await assertNotListedElsewhere(hre, contractName)

    // This is an external deployment pulled in from @layerzerolabs/lz-evm-sdk-v2
    //
    // @layerzerolabs/toolbox-hardhat takes care of plugging in the external deployments
    // from @layerzerolabs packages based on the configuration in your hardhat config
    //
    // For this to work correctly, your network config must define an eid property
    // set to `EndpointId` as defined in @layerzerolabs/lz-definitions
    //
    // For example:
    //
    // networks: {
    //   fuji: {
    //     ...
    //     eid: EndpointId.AVALANCHE_V2_TESTNET
    //   }
    // }

    const eid = hre.network.config.eid as EndpointId
    const lzNetworkName = endpointIdToNetwork(eid)

    const { address } = getDeploymentAddressAndAbi(lzNetworkName, 'EndpointV2')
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
