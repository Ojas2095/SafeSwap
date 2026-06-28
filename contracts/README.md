# SafeSwap contracts

`SafeSwapEscrow.sol` is the on-chain custody for **one leg** of a SafeSwap
cross-chain swap. See [`../ARCHITECTURE.md`](../ARCHITECTURE.md): SafeSwap is a
safety orchestrator that guarantees **both legs or neither**. Two independent
chains share no clock, so atomicity is enforced by an escrow + an attestation,
not by same-block execution. A solver fronts inventory and locks it here; the
orchestrator's attestor (or the contract owner) releases it to the payee once
the matching leg is verified — otherwise the payer reclaims after a timeout.

This contract is adapted from switchboard's `AgentEscrow` (the "v1 wires to
`switchboard` escrow" row of the gate model in ARCHITECTURE.md).

## Lifecycle

```
                 lockSwap(orderId, payee, timeout)  [payable]
                                 │
                                 ▼
                            ┌─────────┐
                            │ Created │
                            └────┬────┘
          releaseByAttestation   │   refund (block.number >= timeout)
        (attestor or owner)      │   (returns ETH to payer)
                  ▼              │              ▼
            ┌──────────┐         │        ┌──────────┐
            │ Released │ ◀───────┴──────▶ │ Refunded │
            └──────────┘                  └──────────┘
```

- **`lockSwap(bytes32 orderId, address payee, uint256 timeout)` `payable`** —
  locks `msg.value` for `orderId`, recording the caller as payer. `timeout` is
  an **absolute block number** and must be in the future. Reverts on zero value,
  zero payee, a past timeout, or a duplicate order id.
- **`releaseByAttestation(bytes32 orderId, bytes attestation)`** — gated to the
  `attestor` set at construction **or** the owner. Sends the locked ETH to the
  payee and moves the order to `Released`. The `attestation` blob is hashed into
  the `SwapReleased` event for auditing (v0 trusts the gate; v1 can verify a
  signature set here without changing the signature). Reverts on unknown order,
  non-`Created` state (double-release), or an unauthorized caller.
- **`refund(bytes32 orderId)`** — callable by anyone once `block.number >=
  timeout`; always returns the ETH to the original payer. Reverts on unknown
  order, before the timeout, or non-`Created` state.

Fund-moving entrypoints are `nonReentrant` and follow checks-effects-
interactions (state flipped and balance zeroed before the external transfer).

Views: `getSwap`, `stateOf`, `isRefundable`.

## Run the tests

[Foundry](https://book.getfoundry.sh/) is required.

```bash
# one-time, from the repo root
forge install foundry-rs/forge-std --no-commit

# run only this module's tests
forge test --match-contract SafeSwapEscrowTest -vvv

# or the whole contracts suite
forge test
```

`foundry.toml` pins `solc_version = "0.8.20"`, sources in `contracts/`, and tests
in `contracts/test/`.

> **Status:** `forge` is not installed in the current dev environment, so
> `forge test` is **pending** — the Solidity is written to compile clean under
> solc 0.8.20. Run the commands above in an environment with Foundry to execute
> the suite.

## Tests (`test/SafeSwapEscrow.t.sol`)

Covers: lock (+ zero-value / zero-payee / past-timeout / duplicate reverts),
release by attestor and by owner, stranger-release revert, unknown-order revert,
double-release revert, refund-after-timeout (net-zero to payer), refund-before-
timeout revert, refund-after-release revert, double-refund revert, and a
reentrancy attempt that is blocked by the `nonReentrant` guard.
