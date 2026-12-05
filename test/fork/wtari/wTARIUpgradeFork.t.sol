// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import { SafeMock } from "../../mocks/SafeMock.sol";
import { Test } from "forge-std/Test.sol";
import { IAccessControl } from "@openzeppelin/contracts/access/IAccessControl.sol";
import { IERC20 } from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import { Initializable } from "@openzeppelin/contracts-upgradeable/proxy/utils/Initializable.sol";
import { PausableUpgradeable } from "@openzeppelin/contracts-upgradeable/utils/PausableUpgradeable.sol";

import { wTARIBridge } from "../../../contracts/wTARIBridge.sol";
import { wTARIController } from "../../../contracts/wTARIController.sol";

interface ITariProxyAdmin {
    function upgradeAndCall(address proxy, address implementation, bytes calldata data) external payable;

    function upgrade(address proxy, address implementation) external;
}

/// @dev Upgrades the Base Sepolia proxies on a fork supplied by the test runner with --fork-url.
/// Without that explicit opt-in, this suite skips and makes no RPC request.
/// The addresses are the pre-SEC-18 stack that SEC-66 replaces (deployments/base-sepolia-testnet-legacy), kept on
/// chain unchanged, so this still exercises an in-place upgrade of a deployed pre-SEC-18 proxy.
contract wTARIUpgradeForkTest is Test {
    address private constant WTARI = 0x6602DF44Fbe038E0aaB2Ad7994Fc4e3e160E544E;
    address private constant BRIDGE = 0x8b21F505d9c0CeAb12A3a72Df4f808BaE9ef4F1a;
    address private constant CONTROLLER = 0xDc9A42Fb12Ff0De7ac26E688AB47011Fea8cD452;
    address private constant ADMIN = 0x7dC62F92f5D722BE995309Eb34A9BFF2eC25eE47;
    address private constant LOW_MINTER = 0x6776eBB11d9d698F1B2A1DF8e89Aa4C08EB30c54;
    address private constant HIGH_MINTER = 0x64fa0cE14B9718fAF62648ab574970A3611D609f;

    bytes32 private constant MINTER_ROLE = keccak256("MINTER_ROLE");
    bytes32 private constant LOW_MINTER_ROLE = keccak256("LOW_MINTER_ROLE");
    bytes32 private constant HIGH_MINTER_ROLE = keccak256("HIGH_MINTER_ROLE");
    bytes32 private constant PAUSER_ROLE = keccak256("PAUSER_ROLE");
    bytes32 private constant EIP1967_ADMIN_SLOT = 0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103;

    string private constant TARI_ADDRESS =
        "otl_esm_1ute2uzn2h388r2yy49su2qz3tavwxzm25kpdmrdk5ev5tcyd94mw9u4wpf4tcnn34zz2jcw9qpg47k8rpd42tqka3km2vk29uzxj6as8vmecs";

    wTARIBridge private bridge = wTARIBridge(BRIDGE);
    wTARIController private controller = wTARIController(CONTROLLER);
    address private guardian;
    address private user = makeAddr("user");

    uint256 private nonceBefore;
    uint256 private beforeUpgrade;
    uint256 private dailyLimit;
    uint256 private mintWindow;
    uint256 private minted;

    function setUp() public {
        if (block.chainid != 84532) {
            vm.skip(true, "Base Sepolia fork not selected");
            return;
        }
        address[] memory owners = new address[](1);
        owners[0] = makeAddr("guardianOwner");
        guardian = address(new SafeMock(address(0), owners, 1));

        // Bridge storage: slot 0 nonce, slot 1 wTARI.
        nonceBefore = uint256(vm.load(BRIDGE, bytes32(uint256(0))));
        assertEq(_wtariOf(BRIDGE), WTARI);
        _assertControllerRolesUnchanged();

        dailyLimit = controller.lowMintDailyLimit();
        mintWindow = controller.lowMintWindow();
        minted = controller.lowMintedInWindow();
        beforeUpgrade = vm.snapshotState();
        _upgrade(
            BRIDGE,
            address(new wTARIBridge("otl_esm_")),
            abi.encodeCall(wTARIBridge.initializeV2, (ADMIN, guardian))
        );
        _upgrade(CONTROLLER, address(new wTARIController()), abi.encodeCall(wTARIController.initializeV2, (guardian)));
    }

    function test_upgrade_preserves_state_and_roles() public view {
        assertEq(uint256(vm.load(BRIDGE, bytes32(uint256(0)))), nonceBefore);
        assertEq(_wtariOf(BRIDGE), WTARI);
        _assertControllerRolesUnchanged();

        assertTrue(bridge.hasRole(bridge.DEFAULT_ADMIN_ROLE(), ADMIN));
        assertTrue(bridge.hasRole(PAUSER_ROLE, guardian));
        assertTrue(controller.hasRole(PAUSER_ROLE, guardian));
        assertEq(controller.lowMintDailyLimit(), dailyLimit);
        assertEq(controller.lowMintWindow(), mintWindow);
        assertEq(controller.lowMintedInWindow(), minted);
        assertFalse(bridge.paused());
        assertFalse(controller.paused());
    }

    function test_initializers_closed_after_upgrade() public {
        vm.startPrank(user);
        vm.expectRevert(Initializable.InvalidInitialization.selector);
        bridge.initialize(user, user, user);
        vm.expectRevert(wTARIBridge.NotProxyAdmin.selector);
        bridge.initializeV2(user, user);
        vm.expectRevert(Initializable.InvalidInitialization.selector);
        controller.initialize(WTARI, user, user, user, user, 1);
        vm.expectRevert(wTARIController.NotProxyAdmin.selector);
        controller.initializeV2(user);
        vm.stopPrank();
    }

    function test_mint_and_unwrap_still_work() public {
        vm.warp((block.timestamp / 1 days + 1) * 1 days);
        vm.prank(LOW_MINTER);
        controller.mintLowAmount(user, 1000 ether);
        vm.prank(HIGH_MINTER);
        controller.mintHighAmount(user, 1000 ether);

        uint256 supplyBefore = IERC20(WTARI).totalSupply();
        vm.startPrank(user);
        IERC20(WTARI).approve(BRIDGE, 2000 ether);
        vm.expectEmit(BRIDGE);
        emit wTARIBridge.TokensUnwrapped(user, TARI_ADDRESS, 2000 ether, nonceBefore);
        bridge.bridgeToTari(TARI_ADDRESS, 2000 ether);
        vm.stopPrank();

        assertEq(IERC20(WTARI).totalSupply(), supplyBefore - 2000 ether);
        assertEq(uint256(vm.load(BRIDGE, bytes32(uint256(0)))), nonceBefore + 1);
    }

    function test_pause_blocks_unwrap_and_mint() public {
        vm.warp((block.timestamp / 1 days + 1) * 1 days);
        vm.prank(LOW_MINTER);
        controller.mintLowAmount(user, 1000 ether);

        vm.startPrank(guardian);
        bridge.pause();
        controller.pause();
        vm.stopPrank();

        vm.startPrank(user);
        IERC20(WTARI).approve(BRIDGE, 1000 ether);
        vm.expectRevert(PausableUpgradeable.EnforcedPause.selector);
        bridge.bridgeToTari(TARI_ADDRESS, 1000 ether);
        vm.expectRevert(PausableUpgradeable.EnforcedPause.selector);
        bridge.bridgeToTariWithAuthorization(TARI_ADDRESS, 1000 ether, 0, type(uint256).max, 0, 0, 0, 0);
        vm.stopPrank();

        vm.prank(LOW_MINTER);
        vm.expectRevert(PausableUpgradeable.EnforcedPause.selector);
        controller.mintLowAmount(user, 1000 ether);
        vm.prank(HIGH_MINTER);
        vm.expectRevert(PausableUpgradeable.EnforcedPause.selector);
        controller.mintHighAmount(user, 1000 ether);

        // Unpausing restores both paths.
        vm.startPrank(ADMIN);
        bridge.unpause();
        controller.unpause();
        vm.stopPrank();
        vm.prank(HIGH_MINTER);
        controller.mintHighAmount(user, 1000 ether);
        vm.prank(user);
        bridge.bridgeToTari(TARI_ADDRESS, 1000 ether);
        assertEq(IERC20(WTARI).balanceOf(user), 1000 ether);
    }

    function test_non_guardian_cannot_pause_and_guardian_cannot_unpause() public {
        for (uint256 i = 0; i < 2; i++) {
            TariPausableTarget target = i == 0 ? TariPausableTarget(BRIDGE) : TariPausableTarget(CONTROLLER);

            vm.prank(user);
            vm.expectRevert(
                abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, user, PAUSER_ROLE)
            );
            target.pause();

            vm.prank(guardian);
            target.pause();

            vm.prank(guardian);
            vm.expectRevert(
                abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, guardian, bytes32(0))
            );
            target.unpause();

            vm.prank(ADMIN);
            target.unpause();
        }
    }

    function test_plain_upgrade_leaves_setup_to_the_proxy_admin() public {
        vm.revertToState(beforeUpgrade);
        address bridgeImplementation = address(new wTARIBridge("otl_esm_"));
        address controllerImplementation = address(new wTARIController());

        vm.startPrank(ADMIN);
        ITariProxyAdmin(_proxyAdminOf(BRIDGE)).upgrade(BRIDGE, bridgeImplementation);
        ITariProxyAdmin(_proxyAdminOf(CONTROLLER)).upgrade(CONTROLLER, controllerImplementation);
        vm.stopPrank();

        vm.startPrank(user);
        vm.expectRevert(Initializable.InvalidInitialization.selector);
        bridge.initialize(user, user, user);
        vm.expectRevert(wTARIBridge.NotProxyAdmin.selector);
        bridge.initializeV2(user, user);
        vm.expectRevert(Initializable.InvalidInitialization.selector);
        controller.initialize(WTARI, user, user, user, user, 1);
        vm.expectRevert(wTARIController.NotProxyAdmin.selector);
        controller.initializeV2(user);
        vm.stopPrank();

        // The setup refuses an EOA guardian.
        address eoa = makeAddr("sec18-eoa-guardian");
        assertEq(eoa.code.length, 0);
        vm.expectRevert(wTARIBridge.InvalidGuardian.selector);
        _upgrade(BRIDGE, bridgeImplementation, abi.encodeCall(wTARIBridge.initializeV2, (ADMIN, eoa)));
        vm.expectRevert(wTARIController.InvalidGuardian.selector);
        _upgrade(CONTROLLER, controllerImplementation, abi.encodeCall(wTARIController.initializeV2, (eoa)));

        // Recovery: upgradeAndCall to the same implementation runs the setup.
        _upgrade(BRIDGE, bridgeImplementation, abi.encodeCall(wTARIBridge.initializeV2, (ADMIN, guardian)));
        _upgrade(CONTROLLER, controllerImplementation, abi.encodeCall(wTARIController.initializeV2, (guardian)));
        assertTrue(bridge.hasRole(bytes32(0), ADMIN));
        assertTrue(bridge.hasRole(PAUSER_ROLE, guardian));
        assertTrue(controller.hasRole(PAUSER_ROLE, guardian));
        assertEq(uint256(vm.load(BRIDGE, bytes32(uint256(0)))), nonceBefore);
    }

    function _proxyAdminOf(address proxy) private view returns (address) {
        return address(uint160(uint256(vm.load(proxy, EIP1967_ADMIN_SLOT))));
    }

    function _upgrade(address proxy, address implementation, bytes memory data) private {
        vm.prank(ADMIN);
        ITariProxyAdmin(_proxyAdminOf(proxy)).upgradeAndCall(proxy, implementation, data);
    }

    function _wtariOf(address proxy) private view returns (address) {
        return address(uint160(uint256(vm.load(proxy, bytes32(uint256(1))))));
    }

    function _assertControllerRolesUnchanged() private view {
        assertTrue(controller.hasRole(bytes32(0), ADMIN));
        assertTrue(controller.hasRole(LOW_MINTER_ROLE, LOW_MINTER));
        assertTrue(controller.hasRole(HIGH_MINTER_ROLE, HIGH_MINTER));
        assertTrue(IAccessControl(WTARI).hasRole(MINTER_ROLE, CONTROLLER));
        // wtari is slot 0 of the controller.
        assertEq(address(uint160(uint256(vm.load(CONTROLLER, bytes32(0))))), WTARI);
    }
}

interface TariPausableTarget {
    function pause() external;

    function unpause() external;
}
