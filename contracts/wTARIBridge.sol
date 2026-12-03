// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import { ERC1967Utils } from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Utils.sol";
import { SafeERC20 } from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import { AccessControlUpgradeable } from "@openzeppelin/contracts-upgradeable/access/AccessControlUpgradeable.sol";
import { PausableUpgradeable } from "@openzeppelin/contracts-upgradeable/utils/PausableUpgradeable.sol";

import { IERC20 } from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import { IwTARI } from "./interfaces/IwTARI.sol";

contract wTARIBridge is AccessControlUpgradeable, PausableUpgradeable {
    using SafeERC20 for IERC20;

    error InsufficientAmount();
    error InvalidAmountPrecision();
    error InvalidTargetTariAddress();
    error NotProxyAdmin();
    error InvalidGuardian();
    error ZeroAddress();

    bytes32 public constant PAUSER_ROLE = keccak256("PAUSER_ROLE");

    /// @dev Shares the wXTM setup version and is above every deployed wTARI initializer version.
    uint64 private constant ACCESS_VERSION = 102;

    /// @dev Tari has 6 decimals, wTARI 18: anything below 1e12 cannot be paid out and would be burned for nothing.
    uint256 private constant TARI_UNIT = 1e12;

    /// @dev Ootle encodes 64 key bytes and an optional 1..64-byte destination tag into
    /// ceil(8 * bytes / 5) bech32 characters, followed by six checksum characters.
    /// Including HRP and separator gives 114..216 (otl_) or 118..220 (otl_esm_).
    /// Ristretto key validation remains off-chain.
    /// @dev Bit c is set for each ASCII code c in the bech32 alphabet "qpzry9x8gf2tvdw0s3jn54khce6mua7l".
    uint256 private constant BECH32_CHARSET = 0x7ff7dfa0000000003fd000000000000;

    bytes32 private immutable OOTLE_PREFIX;
    uint256 private immutable OOTLE_HRP_LENGTH;

    // Only linear state; AccessControl and Pausable live in ERC-7201 namespaced storage, so these keep their slots.
    uint256 private nonce;
    address private wTARI;

    event TokensUnwrapped(address from, string targetTariAddress, uint256 amount, uint256 nonce);

    constructor(string memory hrp) {
        bytes memory prefix = bytes(hrp);
        if (keccak256(prefix) != keccak256("otl_") && keccak256(prefix) != keccak256("otl_esm_")) {
            revert InvalidTargetTariAddress();
        }
        OOTLE_PREFIX = bytes32(prefix);
        OOTLE_HRP_LENGTH = prefix.length;
        _disableInitializers();
    }

    /// @dev Keeps initialize off live proxies (initialized at version 1 or more) whose upgrade did not set them up.
    modifier onlyNewProxy() {
        if (_getInitializedVersion() != 0) revert InvalidInitialization();
        _;
    }

    /// @dev The upgrade setup can only come from the proxy's ProxyAdmin, i.e. through ProxyAdmin.upgradeAndCall.
    /// After a plain upgrade() nobody else can call it; the admin finishes with upgradeAndCall to the same
    /// implementation.
    modifier onlyProxyAdmin() {
        if (msg.sender != ERC1967Utils.getAdmin()) revert NotProxyAdmin();
        _;
    }

    /// @notice Initializer for a new proxy. Shares ACCESS_VERSION with initializeV2, so only one of them can ever run.
    function initialize(
        address _wTARI,
        address admin,
        address guardian
    ) external onlyNewProxy reinitializer(ACCESS_VERSION) {
        wTARI = _wTARI;
        _initializeAccess(admin, guardian);
    }

    /// @notice Upgrade of an existing proxy, through ProxyAdmin.upgradeAndCall.
    function initializeV2(address admin, address guardian) external onlyProxyAdmin reinitializer(ACCESS_VERSION) {
        _initializeAccess(admin, guardian);
    }

    // A plain upgrade leaves the emergency pause unavailable until the proxy admin finishes setup.
    modifier whenOperational() {
        if (_getInitializedVersion() < ACCESS_VERSION) revert InvalidInitialization();
        _requireNotPaused();
        _;
    }

    function pause() external onlyRole(PAUSER_ROLE) {
        _pause();
    }

    function unpause() external onlyRole(DEFAULT_ADMIN_ROLE) {
        _unpause();
    }

    function bridgeToTari(string memory targetTariAddress, uint256 value) external whenOperational {
        _checkValue(value);
        _checkTargetTariAddress(targetTariAddress);

        IERC20(wTARI).safeTransferFrom(msg.sender, address(this), value);

        IwTARI(wTARI).burn(value);

        emit TokensUnwrapped(msg.sender, targetTariAddress, value, nonce);

        nonce++;
    }

    function bridgeToTariWithAuthorization(
        string memory targetTariAddress,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 authNonce,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external whenOperational {
        _checkValue(value);
        _checkTargetTariAddress(targetTariAddress);

        IwTARI(wTARI).receiveWithAuthorization(
            msg.sender,
            address(this),
            value,
            validAfter,
            validBefore,
            authNonce,
            v,
            r,
            s
        );

        IwTARI(wTARI).burn(value);

        emit TokensUnwrapped(msg.sender, targetTariAddress, value, nonce);

        nonce++;
    }

    function _initializeAccess(address admin, address guardian) private {
        if (admin == address(0)) revert ZeroAddress();
        // The guardian is a Safe and pause-only, so never the admin. A key cannot qualify: an EOA has no code, and an
        // EIP-7702 delegated EOA has the code 0xef0100 || delegate. A ProxyAdmin cannot call through its proxy, so it
        // could never pause; that check only applies in initializeV2, since a new proxy runs initialize before its
        // admin is set, so fresh deploys rely on checkSafes' Safe check (tasks/wtari.ts).
        bytes memory code = guardian.code;
        if (code.length == 0 || bytes3(code) == 0xef0100 || guardian == admin || guardian == ERC1967Utils.getAdmin()) {
            revert InvalidGuardian();
        }
        __AccessControl_init();
        __Pausable_init();

        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        _grantRole(PAUSER_ROLE, guardian);
    }

    function _checkValue(uint256 value) private pure {
        if (value < 1000 ether) revert InsufficientAmount();
        if (value % TARI_UNIT != 0) revert InvalidAmountPrecision();
    }

    function ootleHrp() external view returns (string memory) {
        bytes memory hrp = new bytes(OOTLE_HRP_LENGTH);
        for (uint256 i = 0; i < hrp.length; i++) hrp[i] = OOTLE_PREFIX[i];
        return string(hrp);
    }

    /// @dev Validate the Ootle network HRP, bech32 alphabet and encoder length. Checksum stays off-chain.
    function _checkTargetTariAddress(string memory targetTariAddress) private view {
        bytes memory b = bytes(targetTariAddress);
        uint256 prefixLength = OOTLE_HRP_LENGTH;
        if (b.length < prefixLength + 110 || b.length > prefixLength + 212) revert InvalidTargetTariAddress();
        // Strip the separator and checksum, then confirm the remaining words can encode whole bytes.
        uint256 words = b.length - prefixLength - 7;
        uint256 payloadBytes = (words * 5) / 8;
        if ((payloadBytes * 8 + 4) / 5 != words) revert InvalidTargetTariAddress();
        for (uint256 i = 0; i < prefixLength; i++) {
            if (b[i] != OOTLE_PREFIX[i]) revert InvalidTargetTariAddress();
        }
        if (b[prefixLength] != "1") revert InvalidTargetTariAddress();
        for (uint256 i = prefixLength + 1; i < b.length; i++) {
            uint256 c = uint8(b[i]);
            if (c >= 0x80 || (BECH32_CHARSET >> c) & 1 == 0) revert InvalidTargetTariAddress();
        }
    }
}
