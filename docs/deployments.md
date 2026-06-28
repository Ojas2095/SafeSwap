# SafeSwap deployments

On-chain custody for SafeSwap is the `SafeSwapEscrow` contract
(`contracts/SafeSwapEscrow.sol`). One instance is deployed per chain leg. This
page tracks the live addresses and the exact steps to deploy and verify.

## Deployed addresses

| Network      | Chain ID  | SafeSwapEscrow address | Explorer                                                              |
| ------------ | --------- | ---------------------- | -------------------------------------------------------------------- |
| Base Sepolia | 84532     | `TBD`                  | https://sepolia.basescan.org/address/TBD                             |
| OP Sepolia   | 11155420  | `TBD`                  | https://sepolia-optimism.etherscan.io/address/TBD                    |

> Replace each `TBD` with the address printed by the deploy script
> (`SafeSwapEscrow deployed at: 0x...`) and update the explorer link to point at
> that address.

## Prerequisites

1. **Foundry installed** (`forge`, `cast`):

   ```sh
   curl -L https://foundry.paradigm.xyz | bash
   foundryup
   ```

2. **forge-std available** at `lib/forge-std` (the remapping in `foundry.toml`
   is `forge-std/=lib/forge-std/src/`). If it is missing:

   ```sh
   forge install foundry-rs/forge-std
   ```

3. **A funded deployer key.** The deployer account must hold testnet ETH on the
   target chain. Faucets:
   - Base Sepolia: https://www.alchemy.com/faucets/base-sepolia
   - OP Sepolia: https://www.alchemy.com/faucets/optimism-sepolia

4. **Environment file.** Copy the template and fill in real values:

   ```sh
   cp .env.example .env
   ```

   Set in `.env`:
   - `BASE_SEPOLIA_RPC` / `OP_SEPOLIA_RPC` — JSON-RPC endpoints.
   - `DEPLOYER_PK` — 0x-prefixed private key of the funded deployer.
   - `ATTESTOR` — address allowed to release escrow by attestation. Use the
     deployer's own address to make release owner-only.

   > **Security:** `.env` contains a real private key. Confirm `.env` is
   > git-ignored before adding a key (see *Manual step* at the bottom of this
   > page). Never commit `.env` or paste a key into `.env.example`.

## Build and test

```sh
make build    # forge build
make test     # forge test -vvv
```

## Deploy

The deploy script (`contracts/script/Deploy.s.sol:Deploy`) reads `DEPLOYER_PK`
and `ATTESTOR` from the environment, deploys `SafeSwapEscrow(attestor)`, and logs
the deployed address.

### Base Sepolia (chainId 84532)

```sh
make deploy-base-sepolia
```

Equivalent raw command:

```sh
forge script contracts/script/Deploy.s.sol:Deploy \
  --rpc-url "$BASE_SEPOLIA_RPC" \
  --private-key "$DEPLOYER_PK" \
  --broadcast \
  --verify
```

### OP Sepolia (chainId 11155420)

```sh
make deploy-op-sepolia
```

Equivalent raw command:

```sh
forge script contracts/script/Deploy.s.sol:Deploy \
  --rpc-url "$OP_SEPOLIA_RPC" \
  --private-key "$DEPLOYER_PK" \
  --broadcast \
  --verify
```

After a successful run, copy the address from the log line:

```
SafeSwapEscrow deployed at: 0x....................................
```

and paste it into the table above (and fix the explorer link).

## Verify

`--broadcast --verify` verifies automatically when an explorer API key is
configured. The block explorers for these chains are Etherscan-family
(Basescan / Optimism Etherscan). Provide an Etherscan v2 API key:

```sh
export ETHERSCAN_API_KEY=<your-key>
```

then re-run the deploy command with `--verify`. To verify an
**already-deployed** contract without redeploying:

```sh
# Base Sepolia
forge verify-contract <DEPLOYED_ADDRESS> \
  contracts/SafeSwapEscrow.sol:SafeSwapEscrow \
  --chain 84532 \
  --constructor-args $(cast abi-encode "constructor(address)" "$ATTESTOR") \
  --etherscan-api-key "$ETHERSCAN_API_KEY"

# OP Sepolia
forge verify-contract <DEPLOYED_ADDRESS> \
  contracts/SafeSwapEscrow.sol:SafeSwapEscrow \
  --chain 11155420 \
  --constructor-args $(cast abi-encode "constructor(address)" "$ATTESTOR") \
  --etherscan-api-key "$ETHERSCAN_API_KEY"
```

The `--constructor-args` must encode the same `attestor` address used at deploy
time, or verification will fail.

## Manual step (owner)

Before placing a real key in `.env`, make sure `.env` is git-ignored — the
current `.gitignore` does not list it. Add the line `.env` (do not commit `.env`
itself):

```sh
echo ".env" >> .gitignore
```
