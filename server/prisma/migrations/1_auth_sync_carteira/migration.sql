-- DropIndex
DROP INDEX "LotteryDrawCache_lottery_concurso_idx";

-- AlterTable
ALTER TABLE "User" ADD COLUMN     "tokenVersion" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "LotteryWalletGame" ADD COLUMN     "clientUpdatedAt" TIMESTAMP(3),
ADD COLUMN     "deletedAt" TIMESTAMP(3);

