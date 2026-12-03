// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

/**
 * @notice wXTM's EIP-3009 functions deviate from the standard; fixing them needs a wXTM upgrade:
 * - an authorization is accepted while validAfter <= block.timestamp <= validBefore (both bounds inclusive);
 * - only EOA (ECDSA) signatures are accepted: ERC-1271 contract wallets cannot authorize;
 * - the EIP-712 domain name is the symbol "wXTM", not name(): read eip712Domain() instead of assuming it.
 */
interface IwXTM {
    function mint(address _to, uint256 _amount) external;

    function burn(uint256 _amount) external;

    function receiveWithAuthorization(
        address from,
        address to,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external;
}
