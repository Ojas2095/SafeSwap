// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/**
 * @title SafeSwapEscrow
 * @notice One leg of a SafeSwap cross-chain swap. Funds for an order are
 *         locked on each chain independently; the swap is released on both
 *         legs or refunded on both — never half-filled. This contract owns
 *         the on-chain custody for a single chain's leg.
 * @dev See ARCHITECTURE.md: SafeSwap is a safety orchestrator that settles
 *      "both legs or neither". A solver fronts inventory and escrows it here;
 *      an attestor (or the owner) releases the locked funds to the payee once
 *      the orchestrator has verified the matching leg, otherwise the payer
 *      reclaims after a timeout. Two independent chains share no clock, so
 *      atomicity is enforced by escrow + attestation, not same-block execution.
 *
 *      Adapted from switchboard's AgentEscrow. Differences:
 *        - orderId is a bytes32 (cheaper than a string key)
 *        - timeout is an absolute block number (caller passes the deadline)
 *        - release is gated to a single attestor or the owner (attestation bytes
 *          are recorded/emitted; signature verification is delegated off-chain
 *          to the orchestrator in v0 and can be wired to an aggregator in v1)
 *        - three-state lifecycle: Created -> Released | Refunded
 *
 *      Security:
 *        - nonReentrant on every fund-moving entrypoint (release/refund)
 *        - checks-effects-interactions: state is flipped and the balance zeroed
 *          before the external ETH transfer; the guard is defense in depth
 *        - reverts on unknown order, double-release, and refund-before-timeout
 */
contract SafeSwapEscrow {
    // ── Ownable (minimal, OZ-compatible custom errors) ──────────────────────

    address private _owner;

    error OwnableUnauthorizedAccount(address account);
    error OwnableInvalidOwner(address owner);

    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);

    modifier onlyOwner() {
        if (msg.sender != _owner) revert OwnableUnauthorizedAccount(msg.sender);
        _;
    }

    function owner() external view returns (address) {
        return _owner;
    }

    function transferOwnership(address newOwner) external onlyOwner {
        if (newOwner == address(0)) revert OwnableInvalidOwner(address(0));
        address old = _owner;
        _owner = newOwner;
        emit OwnershipTransferred(old, newOwner);
    }

    // ── ReentrancyGuard (minimal) ───────────────────────────────────────────

    uint256 private constant _NOT_ENTERED = 1;
    uint256 private constant _ENTERED = 2;
    uint256 private _status;

    error ReentrancyGuardReentrantCall();

    modifier nonReentrant() {
        if (_status == _ENTERED) revert ReentrancyGuardReentrantCall();
        _status = _ENTERED;
        _;
        _status = _NOT_ENTERED;
    }

    // ── Escrow domain ───────────────────────────────────────────────────────

    enum State {
        None, // 0: order does not exist (default mapping value)
        Created, // 1: funds locked, awaiting release or refund
        Released, // 2: funds sent to payee
        Refunded // 3: funds returned to payer after timeout
    }

    struct Swap {
        address payer; // who locked the funds (refund recipient)
        address payee; // who receives funds on release
        uint256 amount; // wei held in escrow for this order
        uint256 timeout; // absolute block number at/after which refund is allowed
        State state;
    }

    /// @notice The single address (besides the owner) permitted to release by
    ///         attestation. Set at construction; immutable for the contract's life.
    address public immutable attestor;

    /// @notice orderId -> swap record.
    mapping(bytes32 => Swap) private _swaps;

    // ── Events ──────────────────────────────────────────────────────────────

    event SwapLocked(
        bytes32 indexed orderId,
        address indexed payer,
        address indexed payee,
        uint256 amount,
        uint256 timeout
    );
    event SwapReleased(bytes32 indexed orderId, address indexed payee, uint256 amount, bytes32 attestationHash);
    event SwapRefunded(bytes32 indexed orderId, address indexed payer, uint256 amount);

    // ── Errors ──────────────────────────────────────────────────────────────

    error UnknownOrder(bytes32 orderId);
    error OrderAlreadyExists(bytes32 orderId);
    error NotCreated(bytes32 orderId, State state);
    error TimeoutNotReached(bytes32 orderId, uint256 timeout, uint256 currentBlock);
    error NotAttestor(address caller);
    error ZeroAmount();
    error ZeroPayee();
    error InvalidTimeout(uint256 timeout, uint256 currentBlock);
    error TransferFailed(address to, uint256 amount);

    /// @param _attestor Address allowed (alongside the owner) to release by
    ///                  attestation. Pass the owner's own address to make
    ///                  release owner-only.
    constructor(address _attestor) {
        if (_attestor == address(0)) revert ZeroPayee();
        _owner = msg.sender;
        attestor = _attestor;
        _status = _NOT_ENTERED;
        emit OwnershipTransferred(address(0), msg.sender);
    }

    // ── Core API ─────────────────────────────────────────────────────────────

    /**
     * @notice Lock ETH for an order. Creates the escrow record in `Created`.
     * @param orderId Unique identifier for this swap leg.
     * @param payee   Recipient on release.
     * @param timeout Absolute block number; at/after this block the payer may
     *                refund. Must be strictly in the future.
     */
    function lockSwap(bytes32 orderId, address payee, uint256 timeout) external payable {
        if (msg.value == 0) revert ZeroAmount();
        if (payee == address(0)) revert ZeroPayee();
        if (timeout <= block.number) revert InvalidTimeout(timeout, block.number);
        if (_swaps[orderId].state != State.None) revert OrderAlreadyExists(orderId);

        _swaps[orderId] = Swap({
            payer: msg.sender,
            payee: payee,
            amount: msg.value,
            timeout: timeout,
            state: State.Created
        });

        emit SwapLocked(orderId, msg.sender, payee, msg.value, timeout);
    }

    /**
     * @notice Release the locked funds to the payee. Gated to the attestor or
     *         the owner. The `attestation` blob is the orchestrator's proof that
     *         the opposite leg is good; it is hashed into the event for auditing.
     *         (v0 trusts the attestor/owner to gate; v1 can verify a signature
     *         set here without changing the interface.)
     * @param orderId     The order to release.
     * @param attestation Opaque attestation payload from the orchestrator.
     * @dev Reverts on unknown order, on any non-`Created` state (double-release),
     *      and for callers other than attestor/owner.
     */
    function releaseByAttestation(bytes32 orderId, bytes calldata attestation) external nonReentrant {
        if (msg.sender != attestor && msg.sender != _owner) revert NotAttestor(msg.sender);

        Swap storage s = _swaps[orderId];
        if (s.state == State.None) revert UnknownOrder(orderId);
        if (s.state != State.Created) revert NotCreated(orderId, s.state);

        uint256 amount = s.amount;
        address payee = s.payee;

        // effects before interaction
        s.state = State.Released;
        s.amount = 0;

        bytes32 attestationHash = keccak256(attestation);
        emit SwapReleased(orderId, payee, amount, attestationHash);

        (bool ok, ) = payee.call{value: amount}("");
        if (!ok) revert TransferFailed(payee, amount);
    }

    /**
     * @notice Reclaim locked funds to the payer once the timeout block is
     *         reached. Anyone may trigger it, but funds always return to the
     *         original payer.
     * @param orderId The order to refund.
     * @dev Reverts on unknown order, before timeout, and on any non-`Created`
     *      state (e.g. already released or already refunded).
     */
    function refund(bytes32 orderId) external nonReentrant {
        Swap storage s = _swaps[orderId];
        if (s.state == State.None) revert UnknownOrder(orderId);
        if (s.state != State.Created) revert NotCreated(orderId, s.state);
        if (block.number < s.timeout) revert TimeoutNotReached(orderId, s.timeout, block.number);

        uint256 amount = s.amount;
        address payer = s.payer;

        // effects before interaction
        s.state = State.Refunded;
        s.amount = 0;

        emit SwapRefunded(orderId, payer, amount);

        (bool ok, ) = payer.call{value: amount}("");
        if (!ok) revert TransferFailed(payer, amount);
    }

    // ── Views ─────────────────────────────────────────────────────────────────

    /// @notice Full swap record for an order.
    function getSwap(bytes32 orderId) external view returns (Swap memory) {
        return _swaps[orderId];
    }

    /// @notice Lifecycle state for an order (`None` if it never existed).
    function stateOf(bytes32 orderId) external view returns (State) {
        return _swaps[orderId].state;
    }

    /// @notice True once the timeout block is reached and the order is still
    ///         locked (i.e. `refund` would now succeed).
    function isRefundable(bytes32 orderId) external view returns (bool) {
        Swap storage s = _swaps[orderId];
        return s.state == State.Created && block.number >= s.timeout;
    }
}
