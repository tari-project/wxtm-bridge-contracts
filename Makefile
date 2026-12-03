-include .env

.PHONY: all test clean deploy fund help install snapshot format anvil 

help:
	@echo "Usage:"
	@echo "  make deploy [ARGS=...]\n    example: make deploy ARGS=\"--network sepolia\""
	@echo ""
	@echo "  make fund [ARGS=...]\n    example: make deploy ARGS=\"--network sepolia\""

clean:; forge clean

update:; forge update

build:; forge build

test:; forge test

format:; forge fmt

anvil:; anvil -m 'test test test test test test test test test test test junk' --steps-tracing --block-time 1

# The scripts sign with PRIVATE_KEY, which forge reads from .env: never pass a key on the command line, where the
# process list and shell history expose it.
NETWORK_ARGS:= --rpc-url http://localhost:8545 --broadcast

ifeq ($(findstring --network sepolia,$(ARGS)),--network sepolia)
	NETWORK_ARGS:= --rpc-url $(SEPOLIA_RPC_URL) --broadcast --verify --etherscan-api-key $(ETHERSCAN_API_KEY) -vvvv
endif

ifeq ($(findstring --network base_sepolia,$(ARGS)),--network base_sepolia)
	NETWORK_ARGS:= --rpc-url $(BASE_SEPOLIA_RPC_URL) --broadcast --verify --etherscan-api-key $(ETHERSCAN_API_KEY) -vvvv
endif

call:
	@forge script scripts/solidity/Interactions.s.sol:CallProxy $(NETWORK_ARGS)

setPeer:
	@forge script scripts/solidity/Interactions.s.sol:SetPeer $(NETWORK_ARGS)

setMinter:
	@forge script scripts/solidity/Interactions.s.sol:SetMinter $(NETWORK_ARGS)

bridge:
	@forge script scripts/solidity/Interactions.s.sol:SendTokens $(NETWORK_ARGS)

bridgeWithAuth:
	@forge script scripts/solidity/Interactions.s.sol:ExecWithAuth $(NETWORK_ARGS)

# Simulation-only targets (no broadcast, no verify)
simulateBridgeWithAuth:
	@forge script scripts/solidity/Interactions.s.sol:ExecWithAuth --rpc-url $(MAINNET_RPC_URL) -vvvv
