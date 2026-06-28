// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Script} from "forge-std/Script.sol";
import {console2} from "forge-std/console2.sol";
import {SafeSwapEscrow} from "../SafeSwapEscrow.sol";

/**
 * @title Deploy
 * @notice Foundry deployment script for {SafeSwapEscrow}.
 *
 * @dev Reads two values from the environment:
 *        - DEPLOYER_PK : the private key that signs and pays for the deploy.
 *                        Used implicitly by `forge script ... --private-key`
 *                        and read here only to derive/log the deployer address.
 *        - ATTESTOR    : the address allowed (alongside the deployer/owner) to
 *                        release escrowed funds by attestation. Pass the
 *                        deployer's own address to make release owner-only.
 *
 *      Run via the Makefile targets `deploy-base-sepolia` / `deploy-op-sepolia`,
 *      or directly:
 *
 *        forge script contracts/script/Deploy.s.sol:Deploy \
 *          --rpc-url <RPC> --private-key $DEPLOYER_PK --broadcast --verify
 *
 *      The deployed address is printed via console2.log and is also recorded in
 *      Foundry's `broadcast/` run artifacts.
 */
contract Deploy is Script {
    function run() external returns (SafeSwapEscrow escrow) {
        uint256 deployerPk = vm.envUint("DEPLOYER_PK");
        address attestor = vm.envAddress("ATTESTOR");

        address deployer = vm.addr(deployerPk);

        console2.log("Deployer :", deployer);
        console2.log("Attestor :", attestor);
        console2.log("ChainId  :", block.chainid);

        vm.startBroadcast(deployerPk);
        escrow = new SafeSwapEscrow(attestor);
        vm.stopBroadcast();

        console2.log("SafeSwapEscrow deployed at:", address(escrow));
    }
}
