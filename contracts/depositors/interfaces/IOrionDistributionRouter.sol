// SPDX-License-Identifier: BSD-3-Clause
pragma solidity ^0.8.34;

/**
 * @title IOrionDistributionRouter
 * @notice Protocol-wide entry for distributor-routed Orion deposits
 * @author Orion Finance
 * @custom:security-contact security@orionfinance.ai
 */
interface IOrionDistributionRouter {
    /// @notice Emitted when a distributor-routed deposit request is submitted.
    /// @dev Indexed: `distributorId` (settlement groups by distributor), `vault` (per-vault reconciliation) and
    /// `beneficiary` (join key against the vault's `DepositRequest` and fulfilment events). `payer` is not indexed:
    /// it is frequently an intermediary contract (aggregator executor, bridge receiver) and is not a settlement key,
    /// but it stays in the log data for audit. The event is not proof of retained deposits, see the README.
    /// @param distributorId Distributor identifier assigned offchain.
    /// @param vault The Orion vault receiving the deposit request.
    /// @param beneficiary The depositor of record: owns the queued deposit, can cancel it and receives the shares.
    /// @param payer The account that funded the deposit (`msg.sender` of the router call).
    /// @param assets Underlying amount to request-deposit.
    event DistributionDeposit(
        bytes32 indexed distributorId,
        address indexed vault,
        address indexed beneficiary,
        address payer,
        uint256 assets
    );

    /// @notice Route a deposit to a registered Orion vault and attribute it to a distributor.
    /// @dev Assets are pulled from `msg.sender` (the payer), who must have approved this router. The vault request
    /// is made for `beneficiary`, so the payer and the depositor of record may differ (intermediary contracts calling
    /// on behalf of a user). The vault evaluates its access control against `beneficiary`, and only `beneficiary`
    /// can cancel the request.
    /// @param vault Target Orion vault.
    /// @param distributorId Distributor identifier assigned offchain.
    /// @param assets Underlying amount to request-deposit.
    /// @param beneficiary Depositor of record. Must not be the zero address.
    function requestDepositWithDistribution(
        address vault,
        bytes32 distributorId,
        uint256 assets,
        address beneficiary
    ) external;
}
