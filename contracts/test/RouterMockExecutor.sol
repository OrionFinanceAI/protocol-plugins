// SPDX-License-Identifier: BSD-3-Clause
pragma solidity ^0.8.34;

import { IERC20 } from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import { IOrionVault } from "@orion-finance/protocol/contracts/interfaces/IOrionVault.sol";
import { IOrionDistributionRouter } from "../depositors/interfaces/IOrionDistributionRouter.sol";

/// @dev Test-only stand-in for an aggregator executor, bridge destination-call contract or hook trampoline:
/// it holds the tokens and calls the router on behalf of an end user.
contract RouterMockExecutor {
    function depositFor(
        address router,
        address vault,
        bytes32 distributorId,
        uint256 assets,
        address beneficiary
    ) external {
        IERC20(IOrionVault(vault).asset()).approve(router, assets);
        IOrionDistributionRouter(router).requestDepositWithDistribution(vault, distributorId, assets, beneficiary);
    }
}
