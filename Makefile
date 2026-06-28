# SafeSwap — build, test, and deploy the SafeSwapEscrow contract.
#
# Deployment targets read DEPLOYER_PK, ATTESTOR, and the RPC URLs from a local
# `.env` file (copy `.env.example` -> `.env`). The `-include` below loads `.env`
# if present and never errors when it is missing (so `build`/`test` work without
# any secrets). `export` makes the loaded vars visible to `forge script`'s
# vm.envUint / vm.envAddress lookups.

-include .env
export

# Chain IDs (informational; forge derives the chain from --rpc-url).
BASE_SEPOLIA_CHAIN_ID := 84532
OP_SEPOLIA_CHAIN_ID    := 11155420

.PHONY: build test deploy-base-sepolia deploy-op-sepolia

## build: compile all contracts.
build:
	forge build

## test: run the Foundry test suite.
test:
	forge test -vvv

## deploy-base-sepolia: deploy SafeSwapEscrow to Base Sepolia (chainId 84532).
deploy-base-sepolia:
	forge script contracts/script/Deploy.s.sol:Deploy \
		--rpc-url $(BASE_SEPOLIA_RPC) \
		--private-key $(DEPLOYER_PK) \
		--broadcast \
		--verify

## deploy-op-sepolia: deploy SafeSwapEscrow to OP Sepolia (chainId 11155420).
deploy-op-sepolia:
	forge script contracts/script/Deploy.s.sol:Deploy \
		--rpc-url $(OP_SEPOLIA_RPC) \
		--private-key $(DEPLOYER_PK) \
		--broadcast \
		--verify
