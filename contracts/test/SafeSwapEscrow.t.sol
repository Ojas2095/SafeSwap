// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Test} from "forge-std/Test.sol";
import {SafeSwapEscrow} from "../SafeSwapEscrow.sol";

/// @notice Reentrancy attacker — re-enters releaseByAttestation from receive().
/// @dev It is set as the payee, so the escrow's ETH transfer triggers receive().
///      The nonReentrant guard must make the inner call revert; the attacker
///      rethrows, which bubbles up and makes the whole tx revert.
contract Reenterer {
    SafeSwapEscrow public escrow;
    bytes32 public targetOrder;
    bool public didReenter;

    constructor(SafeSwapEscrow _escrow) {
        escrow = _escrow;
    }

    function setTarget(bytes32 orderId) external {
        targetOrder = orderId;
    }

    receive() external payable {
        if (!didReenter) {
            didReenter = true;
            // Attempt re-entry; expected to revert under nonReentrant.
            try escrow.releaseByAttestation(targetOrder, hex"00") {
                // unreachable if the guard works
            } catch {
                revert("reentrancy blocked");
            }
        }
    }
}

contract SafeSwapEscrowTest is Test {
    SafeSwapEscrow internal escrow;

    address internal ownerAddr = address(0xA11CE);
    address internal attestor = address(0xA77E5);
    address internal payer = address(0xB0B);
    address internal payee = address(0xC0DE);
    address internal stranger = address(0xDEAD);

    uint256 internal constant AMOUNT = 1 ether;
    uint256 internal constant TIMEOUT_BLOCKS = 100;

    bytes internal constant ATTESTATION = hex"deadbeef";

    function setUp() public {
        vm.prank(ownerAddr);
        escrow = new SafeSwapEscrow(attestor);

        vm.deal(payer, 10 ether);
        vm.deal(stranger, 1 ether);
    }

    function _timeout() internal view returns (uint256) {
        return block.number + TIMEOUT_BLOCKS;
    }

    function _lock(bytes32 orderId) internal {
        vm.prank(payer);
        escrow.lockSwap{value: AMOUNT}(orderId, payee, _timeout());
    }

    // ── lock ─────────────────────────────────────────────────────────────────

    function test_lockSwap_createsCreatedState() public {
        uint256 t = _timeout();
        vm.prank(payer);
        escrow.lockSwap{value: AMOUNT}(bytes32("o-1"), payee, t);

        assertEq(uint256(escrow.stateOf(bytes32("o-1"))), uint256(SafeSwapEscrow.State.Created));
        assertEq(address(escrow).balance, AMOUNT);

        SafeSwapEscrow.Swap memory s = escrow.getSwap(bytes32("o-1"));
        assertEq(s.payer, payer);
        assertEq(s.payee, payee);
        assertEq(s.amount, AMOUNT);
        assertEq(s.timeout, t);
    }

    function test_lockSwap_zeroValueReverts() public {
        vm.prank(payer);
        vm.expectRevert(SafeSwapEscrow.ZeroAmount.selector);
        escrow.lockSwap{value: 0}(bytes32("o-z"), payee, _timeout());
    }

    function test_lockSwap_zeroPayeeReverts() public {
        vm.prank(payer);
        vm.expectRevert(SafeSwapEscrow.ZeroPayee.selector);
        escrow.lockSwap{value: AMOUNT}(bytes32("o-zp"), address(0), _timeout());
    }

    function test_lockSwap_pastTimeoutReverts() public {
        vm.roll(1000);
        vm.prank(payer);
        vm.expectRevert(
            abi.encodeWithSelector(SafeSwapEscrow.InvalidTimeout.selector, uint256(999), uint256(1000))
        );
        escrow.lockSwap{value: AMOUNT}(bytes32("o-late"), payee, 999);
    }

    function test_lockSwap_duplicateOrderReverts() public {
        _lock(bytes32("o-dup"));
        vm.prank(payer);
        vm.expectRevert(abi.encodeWithSelector(SafeSwapEscrow.OrderAlreadyExists.selector, bytes32("o-dup")));
        escrow.lockSwap{value: AMOUNT}(bytes32("o-dup"), payee, _timeout());
    }

    // ── release ────────────────────────────────────────────────────────────────

    function test_releaseByAttestation_attestorPaysPayee() public {
        _lock(bytes32("o-rel"));
        uint256 payeeBefore = payee.balance;

        vm.prank(attestor);
        escrow.releaseByAttestation(bytes32("o-rel"), ATTESTATION);

        assertEq(uint256(escrow.stateOf(bytes32("o-rel"))), uint256(SafeSwapEscrow.State.Released));
        assertEq(payee.balance, payeeBefore + AMOUNT);
        assertEq(address(escrow).balance, 0);
    }

    function test_releaseByAttestation_ownerCanRelease() public {
        _lock(bytes32("o-own"));
        uint256 payeeBefore = payee.balance;

        vm.prank(ownerAddr);
        escrow.releaseByAttestation(bytes32("o-own"), ATTESTATION);

        assertEq(uint256(escrow.stateOf(bytes32("o-own"))), uint256(SafeSwapEscrow.State.Released));
        assertEq(payee.balance, payeeBefore + AMOUNT);
    }

    function test_releaseByAttestation_strangerReverts() public {
        _lock(bytes32("o-str"));
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(SafeSwapEscrow.NotAttestor.selector, stranger));
        escrow.releaseByAttestation(bytes32("o-str"), ATTESTATION);
    }

    function test_releaseByAttestation_unknownOrderReverts() public {
        vm.prank(attestor);
        vm.expectRevert(abi.encodeWithSelector(SafeSwapEscrow.UnknownOrder.selector, bytes32("nope")));
        escrow.releaseByAttestation(bytes32("nope"), ATTESTATION);
    }

    function test_releaseByAttestation_doubleReleaseReverts() public {
        _lock(bytes32("o-dr"));

        vm.prank(attestor);
        escrow.releaseByAttestation(bytes32("o-dr"), ATTESTATION);

        vm.prank(attestor);
        vm.expectRevert(
            abi.encodeWithSelector(
                SafeSwapEscrow.NotCreated.selector, bytes32("o-dr"), SafeSwapEscrow.State.Released
            )
        );
        escrow.releaseByAttestation(bytes32("o-dr"), ATTESTATION);
    }

    // ── refund ───────────────────────────────────────────────────────────────

    function test_refund_afterTimeoutReturnsToPayer() public {
        uint256 payerBefore = payer.balance; // already debited AMOUNT in helper? no — helper locks here
        _lock(bytes32("o-ref"));
        // payer spent AMOUNT on the lock
        assertEq(payer.balance, payerBefore - AMOUNT);

        vm.roll(block.number + TIMEOUT_BLOCKS);
        assertTrue(escrow.isRefundable(bytes32("o-ref")));

        // anyone can trigger; funds go to payer
        vm.prank(stranger);
        escrow.refund(bytes32("o-ref"));

        assertEq(uint256(escrow.stateOf(bytes32("o-ref"))), uint256(SafeSwapEscrow.State.Refunded));
        assertEq(payer.balance, payerBefore); // net zero — fully refunded
        assertEq(address(escrow).balance, 0);
    }

    function test_refund_beforeTimeoutReverts() public {
        uint256 t = _timeout();
        vm.prank(payer);
        escrow.lockSwap{value: AMOUNT}(bytes32("o-early"), payee, t);

        assertFalse(escrow.isRefundable(bytes32("o-early")));

        vm.prank(payer);
        vm.expectRevert(
            abi.encodeWithSelector(SafeSwapEscrow.TimeoutNotReached.selector, bytes32("o-early"), t, block.number)
        );
        escrow.refund(bytes32("o-early"));
    }

    function test_refund_unknownOrderReverts() public {
        vm.expectRevert(abi.encodeWithSelector(SafeSwapEscrow.UnknownOrder.selector, bytes32("ghost")));
        escrow.refund(bytes32("ghost"));
    }

    function test_refund_afterReleaseReverts() public {
        _lock(bytes32("o-rr"));

        vm.prank(attestor);
        escrow.releaseByAttestation(bytes32("o-rr"), ATTESTATION);

        vm.roll(block.number + TIMEOUT_BLOCKS);
        vm.expectRevert(
            abi.encodeWithSelector(
                SafeSwapEscrow.NotCreated.selector, bytes32("o-rr"), SafeSwapEscrow.State.Released
            )
        );
        escrow.refund(bytes32("o-rr"));
    }

    function test_refund_doubleRefundReverts() public {
        _lock(bytes32("o-d2"));
        vm.roll(block.number + TIMEOUT_BLOCKS);

        escrow.refund(bytes32("o-d2"));

        vm.expectRevert(
            abi.encodeWithSelector(
                SafeSwapEscrow.NotCreated.selector, bytes32("o-d2"), SafeSwapEscrow.State.Refunded
            )
        );
        escrow.refund(bytes32("o-d2"));
    }

    // ── reentrancy ─────────────────────────────────────────────────────────────

    function test_reentrancy_releaseReverts() public {
        Reenterer attacker = new Reenterer(escrow);
        bytes32 orderId = bytes32("o-reenter");
        attacker.setTarget(orderId);

        // payee is the attacker contract
        vm.prank(payer);
        escrow.lockSwap{value: AMOUNT}(orderId, address(attacker), _timeout());

        // Release triggers attacker.receive() -> re-enters -> guard reverts ->
        // attacker rethrows -> payee.call returns false -> TransferFailed.
        vm.prank(attestor);
        vm.expectRevert(
            abi.encodeWithSelector(SafeSwapEscrow.TransferFailed.selector, address(attacker), AMOUNT)
        );
        escrow.releaseByAttestation(orderId, ATTESTATION);

        // State must NOT be Released — refund still possible after timeout.
        assertEq(uint256(escrow.stateOf(orderId)), uint256(SafeSwapEscrow.State.Created));
    }

    // ── view sanity ────────────────────────────────────────────────────────────

    function test_stateOf_unknownIsNone() public view {
        assertEq(uint256(escrow.stateOf(bytes32("never"))), uint256(SafeSwapEscrow.State.None));
    }

    function test_constructor_setsOwnerAndAttestor() public view {
        assertEq(escrow.owner(), ownerAddr);
        assertEq(escrow.attestor(), attestor);
    }
}
