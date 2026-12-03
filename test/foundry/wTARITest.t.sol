// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import { wTARI } from "../../contracts/wTARI.sol";
import { wTARIBridge } from "../../contracts/wTARIBridge.sol";
import { wTARIController } from "../../contracts/wTARIController.sol";
import { SafeMock } from "../mocks/SafeMock.sol";
import { ERC1271WalletMock } from "../mocks/ERC1271WalletMock.sol";

import { EIP3009V2 } from "../../contracts/extensions/EIP3009V2.sol";
import { TestHelperOz5 } from "@layerzerolabs/test-devtools-evm-foundry/contracts/TestHelperOz5.sol";
import { IAccessControl } from "@openzeppelin/contracts/access/IAccessControl.sol";
import { IERC1271 } from "@openzeppelin/contracts/interfaces/IERC1271.sol";
import { Initializable } from "@openzeppelin/contracts-upgradeable/proxy/utils/Initializable.sol";
import { TransparentUpgradeableProxy } from "@openzeppelin/contracts/proxy/transparent/TransparentUpgradeableProxy.sol";
import { ProxyAdmin } from "@openzeppelin/contracts/proxy/transparent/ProxyAdmin.sol";
import { ITransparentUpgradeableProxy } from "@openzeppelin/contracts/proxy/transparent/TransparentUpgradeableProxy.sol";

contract ReenteringERC1271Wallet {
    wTARIBridge private immutable bridge;
    string private destination;

    constructor(wTARI token, wTARIBridge target, string memory tariAddress) {
        bridge = target;
        destination = tariAddress;
        token.approve(address(target), 1000 ether);
    }

    // The verifier invokes this selector with STATICCALL even though the wallet attempts a state change.
    function isValidSignature(bytes32, bytes calldata) external returns (bytes4) {
        (bool success, ) = address(bridge).call{ gas: 500_000 }(
            abi.encodeCall(wTARIBridge.bridgeToTari, (destination, 1000 ether))
        );
        require(!success, "signature callback burned tokens");
        return IERC1271.isValidSignature.selector;
    }
}

contract wTARITest is TestHelperOz5 {
    event TokensUnwrapped(address from, string targetTariAddress, uint256 amount, uint256 nonce);

    bytes32 private constant MINTER_ROLE = keccak256("MINTER_ROLE");
    bytes32 private constant LOW_MINTER_ROLE = keccak256("LOW_MINTER_ROLE");
    bytes32 private constant HIGH_MINTER_ROLE = keccak256("HIGH_MINTER_ROLE");
    bytes32 private constant ERC1967_ADMIN_SLOT = 0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103;
    bytes32 private constant INITIALIZABLE_SLOT = 0xf0c57e16840df040f15088dc2f81fe391c3923bec73e23a9662efc9c229c6a00;
    string private constant OOTLE_ADDRESS =
        "otl_esm_1ute2uzn2h388r2yy49su2qz3tavwxzm25kpdmrdk5ev5tcyd94mw9u4wpf4tcnn34zz2jcw9qpg47k8rpd42tqka3km2vk29uzxj6as8vmecs";

    uint32 private aEid = 1;
    uint256 private constant LOW_MINT_DAILY_LIMIT = 250_000 ether;
    address private constant SAFE_SINGLETON = 0x29fcB43b46531BcA003ddC8FCB67FFE91900C762;

    wTARI private token;
    wTARIBridge private bridge;
    wTARIController private controller;
    SafeMock private lowSafe;
    SafeMock private highSafe;
    SafeMock private guardian;

    address private admin;
    address private safeOwner;
    address private user;
    uint256 private userKey;

    function setUp() public virtual override {
        admin = makeAddr("admin");
        safeOwner = makeAddr("safeOwner");
        (user, userKey) = makeAddrAndKey("user");

        address[] memory owners = new address[](1);
        owners[0] = safeOwner;
        lowSafe = new SafeMock(SAFE_SINGLETON, owners, 1);
        highSafe = new SafeMock(SAFE_SINGLETON, owners, 1);
        guardian = new SafeMock(SAFE_SINGLETON, owners, 1);

        super.setUp();
        setUpEndpoints(1, LibraryType.UltraLightNode);

        token = wTARI(
            _deployContractAndProxy(
                type(wTARI).creationCode,
                abi.encode(address(endpoints[aEid])),
                abi.encodeWithSelector(wTARI.initialize.selector, "WrappedTARI", "wTARI", "1", admin)
            )
        );
        controller = wTARIController(
            _deployContractAndProxy(
                type(wTARIController).creationCode,
                abi.encode(),
                abi.encodeWithSelector(
                    wTARIController.initialize.selector,
                    address(token),
                    address(lowSafe),
                    address(highSafe),
                    admin,
                    address(guardian),
                    LOW_MINT_DAILY_LIMIT
                )
            )
        );
        bridge = wTARIBridge(
            _deployContractAndProxy(
                type(wTARIBridge).creationCode,
                abi.encode("otl_esm_"),
                abi.encodeWithSelector(wTARIBridge.initialize.selector, address(token), admin, address(guardian))
            )
        );

        vm.prank(admin);
        token.grantRole(MINTER_ROLE, address(controller));
    }

    function test_metadata() public view {
        assertEq(token.symbol(), "wTARI");
        assertEq(token.decimals(), 18);
        // The EIP-712 domain name is the token name, as EIP-3009 expects.
        (, string memory name, string memory version, , , , ) = token.eip712Domain();
        assertEq(name, "WrappedTARI");
        assertEq(version, "1");
    }

    function test_initializers_cannot_be_rerun() public {
        vm.expectRevert(Initializable.InvalidInitialization.selector);
        token.initialize("WrappedTARI", "wTARI", "1", user);

        vm.expectRevert(Initializable.InvalidInitialization.selector);
        controller.initialize(address(token), user, user, user, address(guardian), 1);

        vm.expectRevert(Initializable.InvalidInitialization.selector);
        bridge.initialize(user, admin, address(guardian));
    }

    function test_mint_low_only_by_low_safe() public {
        vm.prank(safeOwner);
        lowSafe.exec(address(controller), abi.encodeCall(wTARIController.mintLowAmount, (user, 1000 ether)));
        assertEq(token.balanceOf(user), 1000 ether);

        vm.prank(safeOwner);
        vm.expectRevert(
            abi.encodeWithSelector(
                IAccessControl.AccessControlUnauthorizedAccount.selector,
                address(highSafe),
                LOW_MINTER_ROLE
            )
        );
        highSafe.exec(address(controller), abi.encodeCall(wTARIController.mintLowAmount, (user, 1000 ether)));

        vm.prank(user);
        vm.expectRevert(
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, user, LOW_MINTER_ROLE)
        );
        controller.mintLowAmount(user, 1000 ether);
    }

    function test_mint_high_only_by_high_safe() public {
        vm.prank(safeOwner);
        highSafe.exec(address(controller), abi.encodeCall(wTARIController.mintHighAmount, (user, 200_000 ether)));
        assertEq(token.balanceOf(user), 200_000 ether);

        vm.prank(safeOwner);
        vm.expectRevert(
            abi.encodeWithSelector(
                IAccessControl.AccessControlUnauthorizedAccount.selector,
                address(lowSafe),
                HIGH_MINTER_ROLE
            )
        );
        lowSafe.exec(address(controller), abi.encodeCall(wTARIController.mintHighAmount, (user, 200_000 ether)));

        vm.prank(user);
        vm.expectRevert(
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, user, HIGH_MINTER_ROLE)
        );
        controller.mintHighAmount(user, 200_000 ether);
    }

    function test_low_mint_daily_limit() public {
        vm.warp(10 days + 1 hours);
        bytes memory mint100k = abi.encodeCall(wTARIController.mintLowAmount, (user, 100_000 ether));
        bytes memory mint50k = abi.encodeCall(wTARIController.mintLowAmount, (user, 50_000 ether));

        vm.startPrank(safeOwner);
        lowSafe.exec(address(controller), mint100k);
        lowSafe.exec(address(controller), mint100k);
        lowSafe.exec(address(controller), mint50k);
        assertEq(controller.lowMintedInWindow(), LOW_MINT_DAILY_LIMIT);

        vm.expectRevert(wTARIController.LowMintDailyLimitExceeded.selector);
        lowSafe.exec(address(controller), abi.encodeCall(wTARIController.mintLowAmount, (user, 1)));

        // The budget resets when the next 24h window starts.
        vm.warp(11 days);
        lowSafe.exec(address(controller), mint100k);
        assertEq(controller.lowMintedInWindow(), 100_000 ether);

        // High-tier mints do not use the low-tier budget.
        highSafe.exec(address(controller), abi.encodeCall(wTARIController.mintHighAmount, (user, 1_000_000 ether)));
        vm.stopPrank();
        assertEq(token.balanceOf(user), 1_350_000 ether);
    }

    function test_low_mint_daily_limit_only_set_by_admin() public {
        vm.prank(user);
        vm.expectRevert(
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, user, bytes32(0))
        );
        controller.setLowMintDailyLimit(1);

        vm.prank(admin);
        vm.expectEmit(true, true, true, true, address(controller));
        emit wTARIController.LowMintDailyLimitSet(0);
        controller.setLowMintDailyLimit(0);

        vm.prank(safeOwner);
        vm.expectRevert(wTARIController.LowMintDailyLimitExceeded.selector);
        lowSafe.exec(address(controller), abi.encodeCall(wTARIController.mintLowAmount, (user, 1)));
    }

    function test_bridge_rejects_empty_or_oversized_target() public {
        vm.prank(safeOwner);
        lowSafe.exec(address(controller), abi.encodeCall(wTARIController.mintLowAmount, (user, 3000 ether)));

        bytes memory tooLong = new bytes(129);
        for (uint256 i = 0; i < tooLong.length; i++) tooLong[i] = "a";

        vm.startPrank(user);
        token.approve(address(bridge), 3000 ether);
        vm.expectRevert(wTARIBridge.InvalidTargetTariAddress.selector);
        bridge.bridgeToTari("", 1000 ether);
        vm.expectRevert(wTARIBridge.InvalidTargetTariAddress.selector);
        bridge.bridgeToTari(string(tooLong), 1000 ether);
        vm.expectRevert(wTARIBridge.InvalidTargetTariAddress.selector);
        bridge.bridgeToTariWithAuthorization("", 1000 ether, 0, block.timestamp + 1, bytes32(0), 0, 0, 0);

        // NUL bytes cannot be an Ootle address.
        vm.expectRevert(wTARIBridge.InvalidTargetTariAddress.selector);
        bridge.bridgeToTari(string(new bytes(128)), 1000 ether);
        vm.stopPrank();
    }

    function test_authorization_expires_at_valid_before() public {
        vm.prank(safeOwner);
        lowSafe.exec(address(controller), abi.encodeCall(wTARIController.mintLowAmount, (user, 3000 ether)));
        uint256 validBefore = block.timestamp + 1 hours;

        (uint8 v, bytes32 r, bytes32 s) = _signReceive(1000 ether, 0, validBefore, keccak256("a"));
        vm.warp(validBefore);
        vm.prank(user);
        vm.expectRevert(EIP3009V2.EIP3009_AuthorizationExpired.selector);
        bridge.bridgeToTariWithAuthorization(OOTLE_ADDRESS, 1000 ether, 0, validBefore, keccak256("a"), v, r, s);

        // One second earlier the same kind of authorization is still valid.
        vm.warp(validBefore - 1);
        (v, r, s) = _signReceive(1000 ether, 0, validBefore, keccak256("b"));
        vm.prank(user);
        bridge.bridgeToTariWithAuthorization(OOTLE_ADDRESS, 1000 ether, 0, validBefore, keccak256("b"), v, r, s);
        assertEq(token.balanceOf(user), 2000 ether);
    }

    function test_authorization_not_yet_valid_at_valid_after() public {
        vm.prank(safeOwner);
        lowSafe.exec(address(controller), abi.encodeCall(wTARIController.mintLowAmount, (user, 3000 ether)));
        uint256 validAfter = block.timestamp + 1 hours;
        uint256 validBefore = validAfter + 1 hours;
        bytes32 authNonce = keccak256("a");

        (uint8 v, bytes32 r, bytes32 s) = _signReceive(1000 ether, validAfter, validBefore, authNonce);
        vm.warp(validAfter);
        vm.prank(user);
        vm.expectRevert(EIP3009V2.EIP3009_AuthorizationNotYetValid.selector);
        bridge.bridgeToTariWithAuthorization(OOTLE_ADDRESS, 1000 ether, validAfter, validBefore, authNonce, v, r, s);

        vm.warp(validAfter + 1);
        vm.prank(user);
        bridge.bridgeToTariWithAuthorization(OOTLE_ADDRESS, 1000 ether, validAfter, validBefore, authNonce, v, r, s);
        assertEq(token.balanceOf(user), 2000 ether);
    }

    function test_erc1271_wallet_authorizes_with_a_65_byte_signature() public {
        ERC1271WalletMock wallet = new ERC1271WalletMock(user);
        vm.prank(safeOwner);
        lowSafe.exec(address(controller), abi.encodeCall(wTARIController.mintLowAmount, (address(wallet), 1000 ether)));
        uint256 validBefore = block.timestamp + 1 hours;
        bytes32 authNonce = keccak256("wallet");
        bytes32 digest = keccak256(
            abi.encodePacked(
                "\x19\x01",
                _domainSeparator(),
                keccak256(
                    abi.encode(
                        token.TRANSFER_WITH_AUTHORIZATION_TYPEHASH(),
                        address(wallet),
                        admin,
                        1000 ether,
                        0,
                        validBefore,
                        authNonce
                    )
                )
            )
        );

        // A key the wallet does not accept is refused.
        (, uint256 otherKey) = makeAddrAndKey("other");
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(otherKey, digest);
        vm.expectRevert(EIP3009V2.EIP3009_InvalidSignature.selector);
        token.transferWithAuthorization(address(wallet), admin, 1000 ether, 0, validBefore, authNonce, v, r, s);

        (v, r, s) = vm.sign(userKey, digest);
        token.transferWithAuthorization(address(wallet), admin, 1000 ether, 0, validBefore, authNonce, v, r, s);
        assertEq(token.balanceOf(admin), 1000 ether);
        assertTrue(token.authorizationState(address(wallet), authNonce));
    }

    function test_erc1271_signature_callback_cannot_burn_again() public {
        ReenteringERC1271Wallet wallet = new ReenteringERC1271Wallet(token, bridge, OOTLE_ADDRESS);
        vm.prank(safeOwner);
        lowSafe.exec(address(controller), abi.encodeCall(wTARIController.mintLowAmount, (address(wallet), 2000 ether)));

        bytes32 authNonce = keccak256("reenter");
        vm.expectEmit(true, true, true, true, address(bridge));
        emit TokensUnwrapped(address(wallet), OOTLE_ADDRESS, 1000 ether, 0);
        vm.prank(address(wallet));
        bridge.bridgeToTariWithAuthorization(
            OOTLE_ADDRESS,
            1000 ether,
            0,
            block.timestamp + 1 hours,
            authNonce,
            27,
            bytes32(0),
            bytes32(0)
        );

        assertEq(token.balanceOf(address(wallet)), 1000 ether);
        assertEq(token.allowance(address(wallet), address(bridge)), 1000 ether);
        assertEq(token.totalSupply(), 1000 ether);
        assertTrue(token.authorizationState(address(wallet), authNonce));
    }

    function test_authorization_cannot_be_replayed() public {
        vm.prank(safeOwner);
        lowSafe.exec(address(controller), abi.encodeCall(wTARIController.mintLowAmount, (user, 2000 ether)));
        uint256 validBefore = block.timestamp + 1 hours;
        bytes32 authNonce = keccak256("once");
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(
            userKey,
            _digest(_transferHash(user, 1000 ether, validBefore, authNonce))
        );

        token.transferWithAuthorization(user, admin, 1000 ether, 0, validBefore, authNonce, v, r, s);
        vm.expectRevert(EIP3009V2.EIP3009_AuthorizationUsed.selector);
        token.transferWithAuthorization(user, admin, 1000 ether, 0, validBefore, authNonce, v, r, s);
        assertEq(token.balanceOf(admin), 1000 ether);
    }

    function test_cancelled_authorization_cannot_be_used() public {
        address[2] memory authorizers = [user, address(new ERC1271WalletMock(user))];
        uint256 validBefore = block.timestamp + 1 hours;
        bytes32 authNonce = keccak256("cancelled");
        for (uint256 i = 0; i < authorizers.length; i++) {
            address authorizer = authorizers[i];
            (uint8 v, bytes32 r, bytes32 s) = vm.sign(userKey, _digest(_cancelHash(authorizer, authNonce)));
            token.cancelAuthorization(authorizer, authNonce, v, r, s);
            assertTrue(token.authorizationState(authorizer, authNonce));

            (v, r, s) = vm.sign(userKey, _digest(_transferHash(authorizer, 0, validBefore, authNonce)));
            vm.expectRevert(EIP3009V2.EIP3009_AuthorizationUsed.selector);
            token.transferWithAuthorization(authorizer, admin, 0, 0, validBefore, authNonce, v, r, s);
        }
    }

    function test_cancel_signed_by_another_key_reverts() public {
        (, uint256 otherKey) = makeAddrAndKey("other");
        bytes32 authNonce = keccak256("cancel");
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(otherKey, _digest(_cancelHash(user, authNonce)));
        vm.expectRevert(EIP3009V2.EIP3009_InvalidSignature.selector);
        token.cancelAuthorization(user, authNonce, v, r, s);
        assertFalse(token.authorizationState(user, authNonce));
    }

    function test_mint_then_bridge_to_tari_emits_nonce_zero() public {
        vm.prank(safeOwner);
        lowSafe.exec(address(controller), abi.encodeCall(wTARIController.mintLowAmount, (user, 3000 ether)));

        vm.startPrank(user);
        token.approve(address(bridge), 3000 ether);
        vm.expectEmit(true, true, true, true, address(bridge));
        emit TokensUnwrapped(user, OOTLE_ADDRESS, 3000 ether, 0);
        bridge.bridgeToTari(OOTLE_ADDRESS, 3000 ether);
        vm.stopPrank();

        assertEq(token.balanceOf(user), 0);
        assertEq(token.totalSupply(), 0);
    }

    function test_mint_then_bridge_with_authorization_emits_nonce_zero() public {
        vm.prank(safeOwner);
        lowSafe.exec(address(controller), abi.encodeCall(wTARIController.mintLowAmount, (user, 3000 ether)));

        uint256 validBefore = block.timestamp + 1 hours;
        bytes32 authNonce = keccak256("auth-nonce");
        (uint8 v, bytes32 r, bytes32 s) = _signReceive(3000 ether, 0, validBefore, authNonce);

        vm.prank(user);
        vm.expectEmit(true, true, true, true, address(bridge));
        emit TokensUnwrapped(user, OOTLE_ADDRESS, 3000 ether, 0);
        bridge.bridgeToTariWithAuthorization(OOTLE_ADDRESS, 3000 ether, 0, validBefore, authNonce, v, r, s);

        assertEq(token.balanceOf(user), 0);
    }

    function test_rejects_zero_admin_or_invalid_guardian() public {
        address eoa = makeAddr("eoa");
        address delegated = makeAddr("delegated");
        vm.etch(delegated, abi.encodePacked(hex"ef0100", address(token))); // EIP-7702 delegated EOA
        // [admin, guardian]: zero admin; zero, EOA, delegated EOA, or admin-as-guardian.
        address[2][5] memory cases = [
            [address(0), address(guardian)],
            [admin, address(0)],
            [admin, eoa],
            [admin, delegated],
            [address(guardian), address(guardian)]
        ];
        address bridgeImplementation = address(new wTARIBridge("otl_esm_"));
        address controllerImplementation = address(new wTARIController());
        for (uint256 i = 0; i < cases.length; i++) {
            // As in a real deploy, initialize runs in the proxy's constructor.
            bytes memory init = abi.encodeCall(wTARIBridge.initialize, (address(token), cases[i][0], cases[i][1]));
            vm.expectRevert(i == 0 ? wTARIBridge.ZeroAddress.selector : wTARIBridge.InvalidGuardian.selector);
            new TransparentUpgradeableProxy(bridgeImplementation, admin, init);

            init = abi.encodeCall(
                wTARIController.initialize,
                (address(token), address(lowSafe), address(highSafe), cases[i][0], cases[i][1], LOW_MINT_DAILY_LIMIT)
            );
            vm.expectRevert(i == 0 ? wTARIController.ZeroAddress.selector : wTARIController.InvalidGuardian.selector);
            new TransparentUpgradeableProxy(controllerImplementation, admin, init);
        }
    }

    function test_rejects_minter_as_guardian() public {
        address implementation = address(new wTARIController());
        // [low minter, high minter]: the guardian as either minter.
        address[2][2] memory cases = [[address(guardian), address(highSafe)], [address(lowSafe), address(guardian)]];
        for (uint256 i = 0; i < cases.length; i++) {
            bytes memory init = abi.encodeCall(
                wTARIController.initialize,
                (address(token), cases[i][0], cases[i][1], admin, address(guardian), LOW_MINT_DAILY_LIMIT)
            );
            vm.expectRevert(wTARIController.InvalidGuardian.selector);
            new TransparentUpgradeableProxy(implementation, admin, init);
        }
    }

    function test_rejects_proxy_admin_as_guardian_on_upgrade() public {
        // Live proxies at version 1, upgraded with initializeV2 naming their own ProxyAdmin as the guardian.
        address[2] memory implementations = [address(new wTARIBridge("otl_esm_")), address(new wTARIController())];
        bytes4[2] memory errors = [wTARIBridge.InvalidGuardian.selector, wTARIController.InvalidGuardian.selector];
        for (uint256 i = 0; i < implementations.length; i++) {
            address live = address(new TransparentUpgradeableProxy(implementations[i], admin, ""));
            vm.store(live, INITIALIZABLE_SLOT, bytes32(uint256(1)));
            ProxyAdmin proxyAdmin = ProxyAdmin(address(uint160(uint256(vm.load(live, ERC1967_ADMIN_SLOT)))));
            bytes memory setup = i == 0
                ? abi.encodeCall(wTARIBridge.initializeV2, (admin, address(proxyAdmin)))
                : abi.encodeCall(wTARIController.initializeV2, (address(proxyAdmin)));

            vm.prank(admin);
            vm.expectRevert(errors[i]);
            proxyAdmin.upgradeAndCall(ITransparentUpgradeableProxy(live), implementations[i], setup);
        }
    }

    function test_bech32_mask_matches_the_alphabet() public {
        bytes memory alphabet = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
        uint256 mask;
        for (uint256 i = 0; i < alphabet.length; i++) mask |= 1 << uint8(alphabet[i]);

        vm.prank(safeOwner);
        highSafe.exec(address(controller), abi.encodeCall(wTARIController.mintHighAmount, (user, 32_000 ether)));

        // Every byte value in a data position: the bridge accepts exactly the 32 the alphabet sets in the mask.
        bytes memory target = bytes(OOTLE_ADDRESS);
        vm.startPrank(user);
        token.approve(address(bridge), 32_000 ether);
        for (uint256 c = 0; c < 256; c++) {
            target[20] = bytes1(uint8(c));
            if ((mask >> c) & 1 == 0) vm.expectRevert(wTARIBridge.InvalidTargetTariAddress.selector);
            bridge.bridgeToTari(string(target), 1000 ether);
        }
        vm.stopPrank();
        assertEq(token.balanceOf(user), 0);
    }

    function test_bridge_gas_does_not_depend_on_address_characters() public {
        vm.prank(safeOwner);
        lowSafe.exec(address(controller), abi.encodeCall(wTARIController.mintLowAmount, (user, 5000 ether)));

        vm.startPrank(user);
        token.approve(address(bridge), 5000 ether);
        bridge.bridgeToTari(OOTLE_ADDRESS, 1000 ether); // warm the slots so the calls below compare like for like
        uint256 best = _unwrapGas(_filled("q", 118));
        uint256 worst = _unwrapGas(_filled("l", 118));
        uint256 real = _unwrapGas(OOTLE_ADDRESS);
        uint256 longest = _unwrapGas(_filled("l", 220));
        vm.stopPrank();

        // Measured 119k for each 118-character address and 140k at 220; a per-character alphabet search cost
        // 497k for the real address, 919k for all "l" and 1.69M at 220.
        assertApproxEqAbs(worst, best, 1000);
        assertApproxEqAbs(real, best, 1000);
        assertLt(worst, 135_000);
        assertLt(longest, 160_000);
    }

    function _filled(bytes1 char, uint256 length) internal pure returns (string memory) {
        bytes memory target = new bytes(length);
        for (uint256 i = 0; i < length; i++) target[i] = i < 9 ? bytes(OOTLE_ADDRESS)[i] : char;
        return string(target);
    }

    function _unwrapGas(string memory target) internal returns (uint256 used) {
        used = gasleft();
        bridge.bridgeToTari(target, 1000 ether);
        used -= gasleft();
    }

    function _signReceive(
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 authNonce
    ) internal view returns (uint8, bytes32, bytes32) {
        bytes32 structHash = keccak256(
            abi.encode(
                token.RECEIVE_WITH_AUTHORIZATION_TYPEHASH(),
                user,
                address(bridge),
                value,
                validAfter,
                validBefore,
                authNonce
            )
        );
        return vm.sign(userKey, keccak256(abi.encodePacked("\x19\x01", _domainSeparator(), structHash)));
    }

    function _transferHash(
        address from,
        uint256 value,
        uint256 validBefore,
        bytes32 authNonce
    ) internal view returns (bytes32) {
        return
            keccak256(
                abi.encode(token.TRANSFER_WITH_AUTHORIZATION_TYPEHASH(), from, admin, value, 0, validBefore, authNonce)
            );
    }

    function _cancelHash(address authorizer, bytes32 authNonce) internal view returns (bytes32) {
        return keccak256(abi.encode(token.CANCEL_AUTHORIZATION_TYPEHASH(), authorizer, authNonce));
    }

    function _digest(bytes32 structHash) internal view returns (bytes32) {
        return keccak256(abi.encodePacked("\x19\x01", _domainSeparator(), structHash));
    }

    function _domainSeparator() internal view returns (bytes32) {
        return
            keccak256(
                abi.encode(
                    keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                    keccak256("WrappedTARI"),
                    keccak256("1"),
                    block.chainid,
                    address(token)
                )
            );
    }

    function _deployContractAndProxy(
        bytes memory _bytecode,
        bytes memory _constructorArgs,
        bytes memory _initializeArgs
    ) internal returns (address addr) {
        bytes memory bytecode = bytes.concat(_bytecode, _constructorArgs);
        assembly {
            addr := create(0, add(bytecode, 0x20), mload(bytecode))
            if iszero(extcodesize(addr)) {
                revert(0, 0)
            }
        }
        return address(new TransparentUpgradeableProxy(addr, admin, _initializeArgs));
    }
}
