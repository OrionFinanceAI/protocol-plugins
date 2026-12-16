import { expect } from "chai";
import { ethers } from "../helpers/hh";
import type { SignerWithAddress } from "@nomicfoundation/hardhat-ethers/signers";
import type {
  MockUnderlyingAsset,
  OrionConfig,
  OrionTransparentVault,
  TransparentVaultFactory,
} from "@orion-finance/protocol/types/ethers-contracts/index.js";
import type { OrionDistributionRouter } from "../../types/ethers-contracts/index.js";
import { deployUpgradeableProtocol } from "../helpers/deployUpgradeable";
import { resetNetwork } from "../helpers/resetNetwork";
import { createVaultWithGates, parseUnderlying } from "../access_controllers/helpers/vaultAccessControl";

/**
 * Documents (PoC) that `DistributionDeposit` is NOT proof of retained deposits:
 * volume can be wash-inflated atomically and cancellations are not attributed to a distributor.
 * Offchain settlement must reconcile against fulfilled deposits, never against this event alone.
 */
describe("OrionDistributionRouter attribution integrity (PoC)", function () {
  let owner: SignerWithAddress;
  let strategist: SignerWithAddress;
  let user: SignerWithAddress;
  let asset: MockUnderlyingAsset;
  let vault: OrionTransparentVault;
  let router: OrionDistributionRouter;
  let config: OrionConfig;
  let factory: TransparentVaultFactory;
  const A = ethers.id("distributor-a");
  const B = ethers.id("distributor-b");

  before(async () => {
    await resetNetwork();
  });

  beforeEach(async () => {
    [owner, strategist, user] = await ethers.getSigners();
    const d = await deployUpgradeableProtocol(owner);
    asset = d.underlyingAsset;
    config = d.orionConfig;
    factory = d.transparentVaultFactory;
    vault = await createVaultWithGates(factory, owner, strategist.address);
    router = (await (
      await ethers.getContractFactory("OrionDistributionRouter")
    ).deploy(await config.getAddress())) as unknown as OrionDistributionRouter;
  });

  it("atomic deposit+cancel wash emits unlimited DistributionDeposit volume at zero cost", async function () {
    const attacker = await (await ethers.getContractFactory("RouterWashAttacker")).deploy();
    const amt = parseUnderlying("1000");
    await asset.mint(await attacker.getAddress(), amt); // stands in for a flash loan
    const tx = await attacker.wash(await router.getAddress(), await vault.getAddress(), A, amt, 5);
    const logs = (await tx.wait())!.logs
      .map((l) => {
        try {
          return router.interface.parseLog(l);
        } catch {
          return null;
        }
      })
      .filter((l) => l?.name === "DistributionDeposit");
    expect(logs.length).to.equal(5);
    const attributed = logs.reduce((s, l) => s + (l!.args.assets as bigint), 0n);
    expect(attributed).to.equal(amt * 5n);
    // ...yet nothing is left in the vault queue and the attacker holds all its funds.
    expect(await vault.pendingDepositOf(await attacker.getAddress())).to.equal(0n);
    expect(await asset.balanceOf(await attacker.getAddress())).to.equal(amt);
  });

  it("cancellation is not attributed: two distributors, one merged queue entry", async function () {
    const amt = parseUnderlying("100");
    await asset.mint(user.address, amt * 2n);
    await asset.connect(user).approve(await router.getAddress(), amt * 2n);
    await router.connect(user).requestDepositWithDistribution(await vault.getAddress(), A, amt, user.address);
    await router.connect(user).requestDepositWithDistribution(await vault.getAddress(), B, amt, user.address);
    expect(await vault.pendingDepositOf(user.address)).to.equal(amt * 2n);
    await vault.connect(user).cancelDepositRequest(amt); // no event links this to A or B
    expect(await vault.pendingDepositOf(user.address)).to.equal(amt);
  });
});
