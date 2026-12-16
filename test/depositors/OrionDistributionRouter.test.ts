import { expect } from "chai";
import { ethers } from "../helpers/hh";
import type { SignerWithAddress } from "@nomicfoundation/hardhat-ethers/signers";
import type {
  LiquidityOrchestrator,
  MockUnderlyingAsset,
  OrionConfig,
  OrionTransparentVault,
  TransparentVaultFactory,
} from "@orion-finance/protocol/types/ethers-contracts/index.js";
import type { OrionDistributionRouter, WhitelistAccessControl } from "../../types/ethers-contracts/index.js";
import { deployUpgradeableProtocol } from "../helpers/deployUpgradeable";
import { resetNetwork } from "../helpers/resetNetwork";
import { createVaultWithGates, impersonateLo, parseUnderlying } from "../access_controllers/helpers/vaultAccessControl";

describe("OrionDistributionRouter", function () {
  let owner: SignerWithAddress;
  let strategist: SignerWithAddress;
  let user: SignerWithAddress;
  let outsider: SignerWithAddress;
  let beneficiary: SignerWithAddress;

  let mockAsset: MockUnderlyingAsset;
  let orionConfig: OrionConfig;
  let factory: TransparentVaultFactory;
  let liquidityOrchestrator: LiquidityOrchestrator;
  let vault: OrionTransparentVault;
  let router: OrionDistributionRouter;

  const DEPOSIT_AMOUNT = parseUnderlying("100");
  const DISTRIBUTOR_ID = ethers.id("partner-a");

  before(async function () {
    await resetNetwork();
  });

  beforeEach(async function () {
    [owner, strategist, user, beneficiary, outsider] = await ethers.getSigners();
    const deployed = await deployUpgradeableProtocol(owner);
    mockAsset = deployed.underlyingAsset;
    orionConfig = deployed.orionConfig;
    factory = deployed.transparentVaultFactory;
    liquidityOrchestrator = deployed.liquidityOrchestrator;

    vault = await createVaultWithGates(factory, owner, strategist.address);

    const Router = await ethers.getContractFactory("OrionDistributionRouter");
    router = (await Router.deploy(await orionConfig.getAddress())) as unknown as OrionDistributionRouter;
  });

  async function fundUserForRouter(account: SignerWithAddress, amount: bigint) {
    await mockAsset.mint(account.address, amount);
    await mockAsset.connect(account).approve(await router.getAddress(), amount);
  }

  async function routerAddress() {
    return router.getAddress();
  }

  function deposit(payer: SignerWithAddress, to: string, assets = DEPOSIT_AMOUNT, id = DISTRIBUTOR_ID) {
    return vault.getAddress().then((v) => router.connect(payer).requestDepositWithDistribution(v, id, assets, to));
  }

  it("reverts on a zero config address in the constructor", async function () {
    const Router = await ethers.getContractFactory("OrionDistributionRouter");
    await expect(Router.deploy(ethers.ZeroAddress)).to.be.revertedWithCustomError(Router, "ZeroAddress");
  });

  describe("beneficiary differs from payer", function () {
    it("pulls from the payer and credits the queue and shares to the beneficiary", async function () {
      await fundUserForRouter(user, DEPOSIT_AMOUNT);
      const vaultAddress = await vault.getAddress();

      await expect(deposit(user, beneficiary.address))
        .to.emit(router, "DistributionDeposit")
        .withArgs(DISTRIBUTOR_ID, vaultAddress, beneficiary.address, user.address, DEPOSIT_AMOUNT)
        .to.emit(vault, "DepositRequest")
        .withArgs(beneficiary.address, DEPOSIT_AMOUNT);

      expect(await mockAsset.balanceOf(user.address)).to.equal(0n);
      expect(await vault.pendingDepositOf(beneficiary.address)).to.equal(DEPOSIT_AMOUNT);
      expect(await vault.pendingDepositOf(user.address)).to.equal(0n);

      const loSigner = await impersonateLo(liquidityOrchestrator);
      await vault.connect(loSigner).fulfillDeposit(DEPOSIT_AMOUNT);

      expect(await vault.balanceOf(beneficiary.address)).to.be.gt(0n);
      expect(await vault.balanceOf(user.address)).to.equal(0n);
      expect(await vault.balanceOf(await routerAddress())).to.equal(0n);
      expect(await mockAsset.balanceOf(await routerAddress())).to.equal(0n);
    });

    it("only the beneficiary can cancel, and the refund goes to the beneficiary", async function () {
      await fundUserForRouter(user, DEPOSIT_AMOUNT);
      await deposit(user, beneficiary.address);

      await expect(vault.connect(user).cancelDepositRequest(DEPOSIT_AMOUNT)).to.be.revertedWithCustomError(
        vault,
        "InsufficientAmount",
      );

      await expect(vault.connect(beneficiary).cancelDepositRequest(DEPOSIT_AMOUNT))
        .to.emit(vault, "DepositRequestCancelled")
        .withArgs(beneficiary.address, DEPOSIT_AMOUNT);

      expect(await mockAsset.balanceOf(beneficiary.address)).to.equal(DEPOSIT_AMOUNT);
      expect(await mockAsset.balanceOf(user.address)).to.equal(0n);
      expect(await mockAsset.balanceOf(await routerAddress())).to.equal(0n);
    });

    it("does not spend the allowance of anyone but msg.sender", async function () {
      await fundUserForRouter(user, DEPOSIT_AMOUNT);
      // outsider tries to name `user` as beneficiary: outsider is still the payer and has no funds or allowance.
      await expect(deposit(outsider, user.address)).to.be.revertedWithCustomError(
        mockAsset,
        "ERC20InsufficientAllowance",
      );
      expect(await mockAsset.balanceOf(user.address)).to.equal(DEPOSIT_AMOUNT);
    });

    it("evaluates vault access control against the beneficiary, not the payer", async function () {
      const Whitelist = await ethers.getContractFactory("WhitelistAccessControl");
      const whitelist = (await Whitelist.deploy(owner.address)) as unknown as WhitelistAccessControl;
      await whitelist.addToWhitelist([beneficiary.address]);
      await vault.connect(owner).setDepositAccessControl(await whitelist.getAddress());
      await vault.connect(owner).setHolderAccessControl(await whitelist.getAddress());

      // Payer is NOT whitelisted, beneficiary is: allowed.
      await fundUserForRouter(outsider, DEPOSIT_AMOUNT * 2n);
      await expect(deposit(outsider, beneficiary.address)).to.emit(vault, "DepositRequest");

      // Payer would be irrelevant if the beneficiary is not whitelisted: rejected.
      await expect(deposit(outsider, user.address)).to.be.revertedWithCustomError(vault, "DepositNotAllowed");
    });

    it("a third party deposit is refundable to the beneficiary and cannot be clawed back by the payer", async function () {
      await fundUserForRouter(outsider, DEPOSIT_AMOUNT);
      await deposit(outsider, beneficiary.address);
      await expect(vault.connect(outsider).cancelDepositRequest(DEPOSIT_AMOUNT)).to.be.revertedWithCustomError(
        vault,
        "InsufficientAmount",
      );
    });
  });

  describe("beneficiary equals payer", function () {
    it("behaves as a self deposit", async function () {
      await fundUserForRouter(user, DEPOSIT_AMOUNT);
      const vaultAddress = await vault.getAddress();

      await expect(deposit(user, user.address))
        .to.emit(router, "DistributionDeposit")
        .withArgs(DISTRIBUTOR_ID, vaultAddress, user.address, user.address, DEPOSIT_AMOUNT)
        .to.emit(vault, "DepositRequest")
        .withArgs(user.address, DEPOSIT_AMOUNT);

      const loSigner = await impersonateLo(liquidityOrchestrator);
      await vault.connect(loSigner).fulfillDeposit(DEPOSIT_AMOUNT);
      expect(await vault.balanceOf(user.address)).to.be.gt(0n);
      expect(await vault.balanceOf(await routerAddress())).to.equal(0n);
    });

    it("returns cancelled underlying to the user, not the router", async function () {
      await fundUserForRouter(user, DEPOSIT_AMOUNT);
      await deposit(user, user.address);

      await expect(vault.connect(user).cancelDepositRequest(DEPOSIT_AMOUNT))
        .to.emit(vault, "DepositRequestCancelled")
        .withArgs(user.address, DEPOSIT_AMOUNT);

      expect(await mockAsset.balanceOf(user.address)).to.equal(DEPOSIT_AMOUNT);
      expect(await mockAsset.balanceOf(await routerAddress())).to.equal(0n);
    });
  });

  describe("reverts", function () {
    it("on zero beneficiary", async function () {
      await fundUserForRouter(user, DEPOSIT_AMOUNT);
      await expect(deposit(user, ethers.ZeroAddress)).to.be.revertedWithCustomError(router, "ZeroAddress");
    });

    it("on zero vault address", async function () {
      await fundUserForRouter(user, DEPOSIT_AMOUNT);
      await expect(
        router
          .connect(user)
          .requestDepositWithDistribution(ethers.ZeroAddress, DISTRIBUTOR_ID, DEPOSIT_AMOUNT, beneficiary.address),
      ).to.be.revertedWithCustomError(router, "ZeroAddress");
    });

    it("for unregistered vault addresses", async function () {
      await fundUserForRouter(user, DEPOSIT_AMOUNT);
      await expect(
        router
          .connect(user)
          .requestDepositWithDistribution(outsider.address, DISTRIBUTOR_ID, DEPOSIT_AMOUNT, beneficiary.address),
      )
        .to.be.revertedWithCustomError(router, "VaultNotAllowed")
        .withArgs(outsider.address);
    });

    it("on zero assets", async function () {
      await expect(deposit(user, beneficiary.address, 0n)).to.be.revertedWithCustomError(router, "ZeroAmount");
    });

    it("when the payer has not approved the router", async function () {
      await mockAsset.mint(user.address, DEPOSIT_AMOUNT);
      await expect(deposit(user, beneficiary.address)).to.be.revertedWithCustomError(
        mockAsset,
        "ERC20InsufficientAllowance",
      );
    });

    it("when the payer approved the router but the beneficiary approved nothing (beneficiary approval is irrelevant)", async function () {
      await mockAsset.mint(user.address, DEPOSIT_AMOUNT);
      await mockAsset.connect(beneficiary).approve(await routerAddress(), DEPOSIT_AMOUNT);
      await expect(deposit(user, beneficiary.address)).to.be.revertedWithCustomError(
        mockAsset,
        "ERC20InsufficientAllowance",
      );
    });

    it("below the vault minimum deposit amount", async function () {
      await orionConfig.connect(owner).setMinDepositAmount(DEPOSIT_AMOUNT);
      await fundUserForRouter(user, DEPOSIT_AMOUNT);
      await expect(deposit(user, beneficiary.address, DEPOSIT_AMOUNT - 1n)).to.be.revertedWithCustomError(
        vault,
        "BelowMinimumDeposit",
      );
    });
  });

  describe("events", function () {
    it("emits all fields with distributor, vault and beneficiary indexed", async function () {
      await fundUserForRouter(user, DEPOSIT_AMOUNT);
      const vaultAddress = await vault.getAddress();
      const routerAddr = await routerAddress();
      const tx = await deposit(user, beneficiary.address);
      const receipt = (await tx.wait())!;
      const fragment = router.interface.getEvent("DistributionDeposit")!;
      const log = receipt.logs.find((l) => l.address === routerAddr && l.topics[0] === fragment.topicHash)!;
      expect(log.topics[0]).to.equal(fragment.topicHash);
      expect(log.topics[1]).to.equal(DISTRIBUTOR_ID);
      expect(log.topics[2]).to.equal(ethers.zeroPadValue(vaultAddress, 32).toLowerCase());
      expect(log.topics[3]).to.equal(ethers.zeroPadValue(beneficiary.address, 32).toLowerCase());
      const [payer, assets] = ethers.AbiCoder.defaultAbiCoder().decode(["address", "uint256"], log.data);
      expect(payer).to.equal(user.address);
      expect(assets).to.equal(DEPOSIT_AMOUNT);
      expect(fragment.inputs.map((i) => `${i.name}:${i.indexed}`)).to.deep.equal([
        "distributorId:true",
        "vault:true",
        "beneficiary:true",
        "payer:false",
        "assets:false",
      ]);
    });

    it("emits one event per call", async function () {
      await fundUserForRouter(user, DEPOSIT_AMOUNT * 2n);
      const tx = await deposit(user, beneficiary.address, DEPOSIT_AMOUNT);
      const logs = (await tx.wait())!.logs.filter(
        (l) => l.topics[0] === router.interface.getEvent("DistributionDeposit")!.topicHash,
      );
      expect(logs.length).to.equal(1);
    });
  });

  describe("intermediary executor", function () {
    it("credits the end user, not the executor, and the user can cancel", async function () {
      const executor = await (await ethers.getContractFactory("RouterMockExecutor")).deploy();
      const executorAddress = await executor.getAddress();
      await mockAsset.mint(executorAddress, DEPOSIT_AMOUNT);
      const vaultAddress = await vault.getAddress();

      await expect(
        executor.depositFor(await routerAddress(), vaultAddress, DISTRIBUTOR_ID, DEPOSIT_AMOUNT, user.address),
      )
        .to.emit(router, "DistributionDeposit")
        .withArgs(DISTRIBUTOR_ID, vaultAddress, user.address, executorAddress, DEPOSIT_AMOUNT);

      expect(await vault.pendingDepositOf(user.address)).to.equal(DEPOSIT_AMOUNT);
      expect(await vault.pendingDepositOf(executorAddress)).to.equal(0n);
      expect(await mockAsset.balanceOf(executorAddress)).to.equal(0n);

      await vault.connect(user).cancelDepositRequest(DEPOSIT_AMOUNT);
      expect(await mockAsset.balanceOf(user.address)).to.equal(DEPOSIT_AMOUNT);
      expect(await mockAsset.balanceOf(executorAddress)).to.equal(0n);
      expect(await vault.pendingDepositOf(user.address)).to.equal(0n);
    });

    it("credits the end user shares after fulfilment", async function () {
      const executor = await (await ethers.getContractFactory("RouterMockExecutor")).deploy();
      const executorAddress = await executor.getAddress();
      await mockAsset.mint(executorAddress, DEPOSIT_AMOUNT);
      await executor.depositFor(
        await routerAddress(),
        await vault.getAddress(),
        DISTRIBUTOR_ID,
        DEPOSIT_AMOUNT,
        user.address,
      );
      const loSigner = await impersonateLo(liquidityOrchestrator);
      await vault.connect(loSigner).fulfillDeposit(DEPOSIT_AMOUNT);
      expect(await vault.balanceOf(user.address)).to.be.gt(0n);
      expect(await vault.balanceOf(executorAddress)).to.equal(0n);
    });
  });

  it("routes deposits to multiple registered vaults from one router", async function () {
    const vault2 = await createVaultWithGates(
      factory,
      owner,
      strategist.address,
      undefined,
      undefined,
      undefined,
      "Vault 2",
      "VLT2",
    );

    await fundUserForRouter(user, DEPOSIT_AMOUNT * 2n);

    await expect(deposit(user, beneficiary.address)).to.emit(vault, "DepositRequest");
    await expect(
      router
        .connect(user)
        .requestDepositWithDistribution(await vault2.getAddress(), DISTRIBUTOR_ID, DEPOSIT_AMOUNT, beneficiary.address),
    ).to.emit(vault2, "DepositRequest");
  });

  describe("fuzz", function () {
    const SEEDS = [1n, 7n, 1_000n, 123_456_789n, 10n ** 12n, 2n ** 64n, 2n ** 128n, 2n ** 200n];

    for (const seed of SEEDS) {
      it(`conserves funds for amount ${seed} with a distinct beneficiary`, async function () {
        await mockAsset.mint(user.address, seed);
        await mockAsset.connect(user).approve(await routerAddress(), seed);

        await deposit(user, beneficiary.address, seed);

        expect(await mockAsset.balanceOf(user.address)).to.equal(0n);
        expect(await mockAsset.balanceOf(await routerAddress())).to.equal(0n);
        expect(await mockAsset.allowance(await routerAddress(), await vault.getAddress())).to.equal(0n);
        expect(await vault.pendingDepositOf(beneficiary.address)).to.equal(seed);

        await vault.connect(beneficiary).cancelDepositRequest(seed);
        expect(await mockAsset.balanceOf(beneficiary.address)).to.equal(seed);
      });
    }

    it("conserves funds over randomised amounts, payers and beneficiaries", async function () {
      const signers = [user, beneficiary, outsider];
      let seedState = 0xc0ffeen;
      const next = () => (seedState = (seedState * 6364136223846793005n + 1442695040888963407n) % 2n ** 64n);
      for (let i = 0; i < 25; i++) {
        const amount = (next() % 10n ** 15n) + 1n;
        const payer = signers[Number(next() % 3n)];
        const to = signers[Number(next() % 3n)];
        const pendingBefore = await vault.pendingDepositOf(to.address);
        const payerBefore = await mockAsset.balanceOf(payer.address);
        await fundUserForRouter(payer, amount);
        await deposit(payer, to.address, amount);
        expect(await mockAsset.balanceOf(payer.address)).to.equal(payerBefore);
        expect(await vault.pendingDepositOf(to.address)).to.equal(pendingBefore + amount);
        expect(await mockAsset.balanceOf(await routerAddress())).to.equal(0n);
      }
    });
  });
});
