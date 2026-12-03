// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import { ERC1967Utils } from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Utils.sol";
import { AccessControlUpgradeable } from "@openzeppelin/contracts-upgradeable/access/AccessControlUpgradeable.sol";
import { PausableUpgradeable } from "@openzeppelin/contracts-upgradeable/utils/PausableUpgradeable.sol";

import { IwTARI } from "./interfaces/IwTARI.sol";

contract wTARIController is AccessControlUpgradeable, PausableUpgradeable {
    error UnauthorizedToMintThisAmount();
    error LowMintDailyLimitExceeded();
    error NotProxyAdmin();
    error InvalidGuardian();
    error ZeroAddress();

    event LowMintDailyLimitSet(uint256 limit);

    uint256 private constant HIGH_MINT_THRESHOLD = 100_000 ether;
    bytes32 public constant LOW_MINTER_ROLE = keccak256("LOW_MINTER_ROLE");
    bytes32 public constant HIGH_MINTER_ROLE = keccak256("HIGH_MINTER_ROLE");

    bytes32 public constant PAUSER_ROLE = keccak256("PAUSER_ROLE");
    /// @dev Shares the wXTM setup version and is above every deployed wTARI initializer version.
    uint64 private constant PAUSER_VERSION = 12;

    IwTARI private wtari;

    // Low-tier mints share one budget per fixed 24h window (block.timestamp / 1 days), not a rolling one:
    // up to 2x the limit can be minted across a window boundary.
    uint256 public lowMintDailyLimit;
    uint256 public lowMintWindow;
    uint256 public lowMintedInWindow;

    constructor() {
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

    function initialize(
        address _wtari,
        address lowMinter,
        address highMinter,
        address admin,
        address guardian,
        uint256 _lowMintDailyLimit
    ) external onlyNewProxy reinitializer(PAUSER_VERSION) {
        if (admin == address(0)) revert ZeroAddress();
        __AccessControl_init();

        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        _grantRole(LOW_MINTER_ROLE, lowMinter);
        _grantRole(HIGH_MINTER_ROLE, highMinter);

        wtari = IwTARI(_wtari);

        lowMintDailyLimit = _lowMintDailyLimit;
        emit LowMintDailyLimitSet(_lowMintDailyLimit);
        _initializePauser(guardian);
    }

    /// @notice Upgrade of an existing proxy, through ProxyAdmin.upgradeAndCall.
    function initializeV2(address guardian) external onlyProxyAdmin reinitializer(PAUSER_VERSION) {
        _initializePauser(guardian);
    }

    // A plain upgrade leaves the emergency pause unavailable until the proxy admin finishes setup.
    modifier whenOperational() {
        if (_getInitializedVersion() < PAUSER_VERSION) revert InvalidInitialization();
        _requireNotPaused();
        _;
    }

    function pause() external onlyRole(PAUSER_ROLE) {
        _pause();
    }

    function unpause() external onlyRole(DEFAULT_ADMIN_ROLE) {
        _unpause();
    }

    function setLowMintDailyLimit(uint256 limit) external onlyRole(DEFAULT_ADMIN_ROLE) {
        lowMintDailyLimit = limit;
        emit LowMintDailyLimitSet(limit);
    }

    function mintLowAmount(address to, uint256 amount) external onlyRole(LOW_MINTER_ROLE) whenOperational {
        if (amount > HIGH_MINT_THRESHOLD) revert UnauthorizedToMintThisAmount();

        uint256 window = block.timestamp / 1 days;
        if (window != lowMintWindow) {
            lowMintWindow = window;
            lowMintedInWindow = 0;
        }
        if (lowMintedInWindow + amount > lowMintDailyLimit) revert LowMintDailyLimitExceeded();
        lowMintedInWindow += amount;

        wtari.mint(to, amount);
    }

    function mintHighAmount(address to, uint256 amount) external onlyRole(HIGH_MINTER_ROLE) whenOperational {
        wtari.mint(to, amount);
    }

    function _initializePauser(address guardian) private {
        // The guardian is a Safe and pause-only, so never the admin or a minter. A key cannot qualify: an EOA has no
        // code, and an EIP-7702 delegated EOA has the code 0xef0100 || delegate. A ProxyAdmin cannot call through its
        // proxy, so it could never pause; that check only applies in initializeV2, since a new proxy runs initialize
        // before its admin is set, so fresh deploys rely on checkSafes' Safe check (tasks/wtari.ts).
        bytes memory code = guardian.code;
        if (
            code.length == 0 ||
            bytes3(code) == 0xef0100 ||
            hasRole(DEFAULT_ADMIN_ROLE, guardian) ||
            hasRole(LOW_MINTER_ROLE, guardian) ||
            hasRole(HIGH_MINTER_ROLE, guardian) ||
            guardian == ERC1967Utils.getAdmin()
        ) revert InvalidGuardian();
        __Pausable_init();

        _grantRole(PAUSER_ROLE, guardian);
    }
}
