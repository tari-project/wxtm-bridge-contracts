// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import { Test } from "forge-std/Test.sol";
import { Origin } from "@layerzerolabs/lz-evm-protocol-v2/contracts/interfaces/ILayerZeroReceiver.sol";
import { GUID } from "@layerzerolabs/lz-evm-protocol-v2/contracts/libs/GUID.sol";

import { GasMetrics, GasProfilerScript, TestParams } from "../../scripts/solidity/GasProfiler.s.sol";

contract OrderedLzReceiverMock {
    error UnauthorizedEndpoint(address caller);
    error UnexpectedNonce(uint64 expected, uint64 actual);

    address public immutable ENDPOINT;
    uint64 public inboundNonce;
    uint256 public totalReceivedValue;
    mapping(bytes32 => bytes32) public receivedPayloads;

    constructor(address _endpoint) {
        ENDPOINT = _endpoint;
    }

    function nextNonce(uint32, bytes32) external view returns (uint64) {
        return inboundNonce + 1;
    }

    function lzReceive(
        Origin calldata _origin,
        bytes32 _guid,
        bytes calldata _message,
        address,
        bytes calldata
    ) external payable {
        if (msg.sender != ENDPOINT) revert UnauthorizedEndpoint(msg.sender);
        uint64 expected = inboundNonce + 1;
        if (_origin.nonce != expected) revert UnexpectedNonce(expected, _origin.nonce);
        inboundNonce = expected;
        totalReceivedValue += msg.value;
        receivedPayloads[_guid] = keccak256(_message);
    }
}

contract ComposerMock {
    error UnauthorizedEndpoint(address caller);

    address public immutable ENDPOINT;
    uint256 public composeCount;

    constructor(address _endpoint) {
        ENDPOINT = _endpoint;
    }

    function lzCompose(address, bytes32, bytes calldata, address, bytes calldata) external payable {
        if (msg.sender != ENDPOINT) revert UnauthorizedEndpoint(msg.sender);
        composeCount++;
    }
}

contract GasProfilerHarness is GasProfilerScript {
    function initEndpoint(address endpointAddress) external {
        _initializeEndpoint(endpointAddress);
    }

    function profileSinglePayload(
        TestParams memory params,
        address caller,
        bytes memory callParams
    ) external returns (GasMetrics memory) {
        return _profileSinglePayload(params, caller, callParams);
    }
}

contract GasProfilerTest is Test {
    uint32 private constant SRC_EID = 40161;
    uint32 private constant DST_EID = 40245;

    address private endpointAddr;
    address private senderAddr;
    bytes32 private senderBytes32;
    OrderedLzReceiverMock private receiver;
    ComposerMock private composer;
    GasProfilerHarness private profiler;

    function setUp() public {
        endpointAddr = makeAddr("lzEndpoint");
        senderAddr = makeAddr("senderOApp");
        senderBytes32 = bytes32(uint256(uint160(senderAddr)));
        receiver = new OrderedLzReceiverMock(endpointAddr);
        composer = new ComposerMock(endpointAddr);
        profiler = new GasProfilerHarness();
        profiler.initEndpoint(endpointAddr);
    }

    function test_cli_run_lzReceive_and_run_lzCompose_signatures_exist_and_profile_cleanly() public {
        bytes[] memory payloads = new bytes[](2);
        payloads[0] = hex"010203";
        payloads[1] = hex"04050607";

        (bool okReceive, ) = address(profiler).call(
            abi.encodeWithSignature(
                "run_lzReceive(string,address,uint32,address,uint32,address,bytes[],uint256,uint256)",
                "",
                endpointAddr,
                SRC_EID,
                senderAddr,
                DST_EID,
                address(receiver),
                payloads,
                uint256(0),
                uint256(2)
            )
        );
        assertTrue(okReceive, "package.json gas:lzReceive signature must succeed");
        assertEq(receiver.inboundNonce(), 0, "receiver state must remain clean after run_lzReceive");

        (bool okCompose, ) = address(profiler).call(
            abi.encodeWithSignature(
                "run_lzCompose(string,address,uint32,address,uint32,address,address,bytes[],uint256,uint256)",
                "",
                endpointAddr,
                SRC_EID,
                senderAddr,
                DST_EID,
                address(receiver),
                address(composer),
                payloads,
                uint256(0),
                uint256(2)
            )
        );
        assertTrue(okCompose, "package.json gas:lzCompose signature must succeed");
        assertEq(composer.composeCount(), 0, "composer state must remain clean after run_lzCompose");
    }

    function test_multi_payload_profiling_reverts_state_between_payloads() public {
        bytes[] memory payloads = new bytes[](2);
        payloads[0] = hex"aaaa";
        payloads[1] = hex"bbbbcc";

        TestParams memory params = TestParams({
            srcEid: SRC_EID,
            sender: senderBytes32,
            dstEid: DST_EID,
            receiver: address(receiver),
            payloads: payloads,
            msgValue: 0,
            numOfRuns: 3
        });

        uint64 nextNonce = receiver.nextNonce(SRC_EID, senderBytes32);
        for (uint256 i = 0; i < payloads.length; i++) {
            bytes memory callData = abi.encodeWithSelector(
                OrderedLzReceiverMock.lzReceive.selector,
                Origin(SRC_EID, senderBytes32, nextNonce),
                GUID.generate(nextNonce, SRC_EID, senderAddr, DST_EID, bytes32(uint256(uint160(address(receiver))))),
                payloads[i],
                address(profiler),
                ""
            );
            GasMetrics memory metric = profiler.profileSinglePayload(params, address(receiver), callData);
            assertEq(metric.successfulRuns, 3, "every run of every payload must succeed");
            assertEq(receiver.inboundNonce(), 0, "state must revert after profiling each payload");
        }
    }

    function test_profile_single_payload_supports_msg_value_above_100_ether() public {
        bytes[] memory payloads = new bytes[](1);
        payloads[0] = hex"1234";

        TestParams memory params = TestParams({
            srcEid: SRC_EID,
            sender: senderBytes32,
            dstEid: DST_EID,
            receiver: address(receiver),
            payloads: payloads,
            msgValue: 150 ether,
            numOfRuns: 2
        });

        bytes memory callData = abi.encodeWithSelector(
            OrderedLzReceiverMock.lzReceive.selector,
            Origin(SRC_EID, senderBytes32, 1),
            GUID.generate(1, SRC_EID, senderAddr, DST_EID, bytes32(uint256(uint160(address(receiver))))),
            payloads[0],
            address(profiler),
            ""
        );

        GasMetrics memory metric = profiler.profileSinglePayload(params, address(receiver), callData);
        assertEq(metric.successfulRuns, 2, "profiling with msgValue > 100 ether must succeed");
        assertEq(receiver.totalReceivedValue(), 0, "msgValue transfer must revert after profiling");
    }

    function test_reverts_when_msg_value_overflows_uint128() public {
        bytes[] memory payloads = new bytes[](1);
        payloads[0] = hex"01";

        (bool ok, bytes memory err) = address(profiler).call(
            abi.encodeWithSignature(
                "run_lzReceive(string,address,uint32,address,uint32,address,bytes[],uint256,uint256)",
                "",
                endpointAddr,
                SRC_EID,
                senderAddr,
                DST_EID,
                address(receiver),
                payloads,
                uint256(type(uint128).max) + 1,
                uint256(1)
            )
        );
        assertFalse(ok, "msgValue > uint128.max must revert instead of truncating");
        assertEq(
            bytes4(err),
            bytes4(keccak256("MsgValueOverflow(uint256)")),
            "must revert with MsgValueOverflow(uint256)"
        );
    }
}
