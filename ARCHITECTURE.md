# SafeSwap — architecture

**Status:** v0 (safety orchestrator + mock feeds + local app)
**Principle:** every swap is *both legs or neither*. A swap that can't pass its safety gates does not execute.

---

## The one idea

Most swap apps optimize for price. SafeSwap optimizes for **not losing money**. It is a thin **safety orchestrator** that sits in front of existing liquidity and refuses a trade when the route, the peg, or the price looks wrong — then settles the two legs atomically.

"Swap on two chains simultaneously" is a promise of **atomicity, not a shared clock**: two independent chains have no common heartbeat, so we guarantee *both-or-neither*, not same-block execution.

## The pipeline

```
   SwapIntent                Safety gates (run in order; first failure aborts)
  ┌──────────┐   quote   ┌───────────────────────────────────────────────┐
  │ have: X  │ ────────▶ │ 1 simulate → 2 depeg → 3 slippage →            │
  │ want: Y  │           │ 4 private-route → 5 atomic-settle               │
  │ limits   │           └───────────────┬───────────────────────────────┘
  └──────────┘                           │ all pass?
                                   ┌──────┴───────┐
                              no → │   BLOCKED    │  nothing moves, funds untouched
                                   └──────┬───────┘
                                   yes →  ▼
                          ┌─────────────────────────────┐
                          │ solver escrows BOTH chains   │  (intent + escrow, not a bridge)
                          │ → atomic release OR refund   │
                          └─────────────────────────────┘
```

The gates run **sequentially and short-circuit**: the first gate that fails aborts the swap before any funds move. That is the literal meaning of "fail safe" — a blocked swap leaves your wallet untouched.

## Modules

```
safeswap/
  intent.py        SwapIntent — what you have, what you want, your limits
  quote.py         Quote — expected out, rate, fee (pluggable price feed)
  gates.py         Gate protocol + the five gates + GateResult
  orchestrator.py  SafeSwap.plan(intent) -> SwapPlan   ← the heart
  solver.py        Solver protocol + a local escrow-stub solver (v0)
server.py          stdlib HTTP: serves web/ + /api/quote + /api/swap
run.py             one command to launch the app locally
web/index.html     the branded UI, driven by the orchestrator
tests/             TDD suite — safety logic is tested first, always
```

## Gate model

A gate is anything with `check(intent, ctx) -> GateResult(name, passed, detail)`. The five v0 gates:

| # | gate | passes when | v0 backing | v1 wires to |
|---|------|-------------|-----------|-------------|
| 1 | simulate | the fill can be modeled end-to-end | mock price feed | `quoter` |
| 2 | depeg | every stablecoin leg is within peg tolerance | mock feed | `depeg-monitor` |
| 3 | slippage | realizable price is within `max_slippage_bps` | mock exec feed | `quoter` / venue books |
| 4 | private-route | a private/MEV-resistant route exists | always (flagged) | `resolver` (ERC-7683) |
| 5 | atomic-settle | both chains are escrow-capable | supported-chain set | `switchboard` escrow |

New gates are added by implementing the protocol and registering them — the pipeline is a list, not a hardcode.

## Extension points (semantic-versioned)

- **Chain adapters** — one module per chain; adding a chain never edits another's routes.
- **Gates** — drop in a sharper depeg oracle or a tighter MEV route without touching the orchestrator.
- **Solvers** — the solver is just software implementing `Solver.settle(plan)`. Anyone runs one on their hardware, fills others' swaps, earns the fee. The network is everyone's machines.

## Trust model & honest limits (v0)

- v0 ships **mock feeds and an escrow-stub solver** — the *control flow* (gates, short-circuit, atomic verdict) is real and tested; the data sources are not yet live.
- Cross-chain movement still rests on a solver fronting funds + an escrow that refunds on failure. We're honest that the residual trust is in the escrow contract and the solver's inventory, not a magic bridge.
- "Safe" is a promise: a swap SafeSwap greenlights must not lose the user money. Gates stay conservative and are the most-tested code in the repo.

## Composition with kcolbchain

SafeSwap is the **app layer**; the primitives already exist in the org: `quoter` (pricing), `depeg-monitor` (peg safety), `resolver` (intent routing), `switchboard` (escrow + settlement). v0 mocks them behind clean interfaces; v1 swaps the mocks for the real clients with no change to the orchestrator.

## Run it locally

```bash
python3 run.py          # starts the app, opens the browser
python3 -m pytest -q    # the safety suite
```
