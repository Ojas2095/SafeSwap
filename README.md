# SafeSwap
[![repo](https://img.shields.io/badge/repo-SafeSwap-blue)](https://github.com/kcolbchain/SafeSwap)
A safety-first swap app built to swap tokens between any 2 chains. Can be implemented as a swap-app through a package and available in multiple implementations. Semantic Version Control allows augmenting various chains and a system for developing apps that use the hardware to offer hardware as nodes for everybody else's swaps.  

## Install & build

SafeSwap is pure Python stdlib (3.9+) with **zero runtime dependencies**. Build is via [hatchling](https://hatch.pypa.io/).

```bash
# install in editable/dev mode (puts a `safeswap` command on your PATH)
pip install -e .

# run the app locally — serves web/ and the safety orchestrator behind /api
python3 run.py            # opens your browser
python3 run.py --no-open  # headless
# or, after `pip install -e .`:
safeswap

# run the test suite
python3 -m pytest

# build distributables (wheel + sdist) into dist/
pip install build      # one-time
python3 -m build
```

The wheel ships the importable `safeswap` package and the `safeswap` console script; the sdist additionally carries `server.py`, `run.py`, and `web/` so you can run the full app from a source checkout.

### JavaScript / TypeScript SDK

A tiny TS client lives in [`sdk/js`](sdk/js) — `SafeSwapClient(baseUrl)` with `quote(intent)` and `swap(intent)` methods that POST to the local `/api/quote` and `/api/swap` endpoints. It is a typed skeleton (no published build yet):

```ts
import { SafeSwapClient } from "@safeswap/sdk";

const client = new SafeSwapClient("http://127.0.0.1:8787");
const { quote } = await client.quote({
  from_chain: "Ethereum", from_token: "ETH", amount: 2,
  to_chain: "Base", to_token: "USDC",
});
const plan = await client.swap({
  from_chain: "Ethereum", from_token: "ETH", amount: 2,
  to_chain: "Base", to_token: "USDC", max_slippage_bps: 50,
});
if (plan.safe) {
  console.log(plan.settlement.detail);
}
```

```bash
cd sdk/js
npm install   # installs the TypeScript toolchain
npm run build # emits dist/ (run.py must be serving for the SDK to talk to)
```

