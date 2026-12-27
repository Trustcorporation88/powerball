-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateTable
CREATE TABLE "User" (
    "id" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "passwordHash" TEXT NOT NULL,
    "role" TEXT NOT NULL DEFAULT 'user',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "User_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PasswordResetToken" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "usedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PasswordResetToken_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Project" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "segment" TEXT NOT NULL DEFAULT '',
    "status" TEXT NOT NULL DEFAULT 'active',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastProcessed" TIMESTAMP(3),

    CONSTRAINT "Project_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "FileData" (
    "id" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "sheets" JSONB NOT NULL,
    "selectedSheet" TEXT NOT NULL,
    "selectedSheets" JSONB,
    "importMode" TEXT,
    "headers" JSONB NOT NULL,
    "preview" JSONB NOT NULL,
    "allData" JSONB NOT NULL,

    CONSTRAINT "FileData_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ColumnMapping" (
    "id" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "originalName" TEXT NOT NULL,
    "detectedType" TEXT NOT NULL,
    "confirmedType" TEXT NOT NULL,
    "financialRole" TEXT NOT NULL,

    CONSTRAINT "ColumnMapping_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Transaction" (
    "id" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "date" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "dreGroup" TEXT,
    "dreOriginalGroup" TEXT,
    "subcategory" TEXT NOT NULL,
    "account" TEXT NOT NULL,
    "costCenter" TEXT NOT NULL,
    "unit" TEXT NOT NULL,
    "value" DOUBLE PRECISION NOT NULL,
    "currency" TEXT NOT NULL,
    "flowType" TEXT NOT NULL,

    CONSTRAINT "Transaction_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DashboardLayout" (
    "id" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "layout" JSONB NOT NULL,

    CONSTRAINT "DashboardLayout_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DRERule" (
    "id" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "field" TEXT NOT NULL,
    "operator" TEXT NOT NULL,
    "value" TEXT NOT NULL,
    "dreGroup" TEXT NOT NULL,
    "priority" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DRERule_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ShareSnapshot" (
    "token" TEXT NOT NULL,
    "createdAt" TEXT NOT NULL,
    "projectName" TEXT NOT NULL,
    "snapshotJson" TEXT NOT NULL,

    CONSTRAINT "ShareSnapshot_pkey" PRIMARY KEY ("token")
);

-- CreateTable
CREATE TABLE "LotteryDrawCache" (
    "id" TEXT NOT NULL,
    "lottery" TEXT NOT NULL,
    "concurso" INTEGER NOT NULL,
    "data" TEXT NOT NULL,
    "dezenas" JSONB NOT NULL,
    "dezenas2" JSONB,
    "mesSorte" TEXT,
    "trevos" JSONB,
    "acumulou" BOOLEAN NOT NULL DEFAULT false,
    "premiacoes" JSONB,
    "payload" JSONB,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "LotteryDrawCache_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LotterySyncLog" (
    "id" TEXT NOT NULL,
    "lottery" TEXT NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3) NOT NULL,
    "ok" BOOLEAN NOT NULL,
    "source" TEXT,
    "latestConcurso" INTEGER,
    "newDraws" INTEGER NOT NULL DEFAULT 0,
    "error" TEXT,

    CONSTRAINT "LotterySyncLog_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LotteryTermAcceptance" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "version" TEXT NOT NULL,
    "acceptedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "ip" TEXT,
    "userAgent" TEXT,

    CONSTRAINT "LotteryTermAcceptance_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LotteryWalletGame" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "lottery" TEXT NOT NULL,
    "numbers" JSONB NOT NULL,
    "extra" JSONB,
    "strategy" TEXT NOT NULL,
    "strategyLabel" TEXT NOT NULL,
    "cost" DOUBLE PRECISION NOT NULL,
    "score" INTEGER NOT NULL,
    "scoreLabel" TEXT NOT NULL,
    "analysis" JSONB,
    "isBet" BOOLEAN NOT NULL DEFAULT false,
    "notes" TEXT,
    "folder" TEXT,
    "bolaoId" TEXT,
    "concursoAlvo" INTEGER,
    "checkResult" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "registradoEm" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "LotteryWalletGame_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "User_email_key" ON "User"("email");

-- CreateIndex
CREATE UNIQUE INDEX "PasswordResetToken_tokenHash_key" ON "PasswordResetToken"("tokenHash");

-- CreateIndex
CREATE INDEX "PasswordResetToken_userId_createdAt_idx" ON "PasswordResetToken"("userId", "createdAt");

-- CreateIndex
CREATE INDEX "Project_userId_idx" ON "Project"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "FileData_projectId_key" ON "FileData"("projectId");

-- CreateIndex
CREATE INDEX "ColumnMapping_projectId_idx" ON "ColumnMapping"("projectId");

-- CreateIndex
CREATE INDEX "Transaction_projectId_idx" ON "Transaction"("projectId");

-- CreateIndex
CREATE UNIQUE INDEX "DashboardLayout_projectId_key" ON "DashboardLayout"("projectId");

-- CreateIndex
CREATE INDEX "DRERule_projectId_idx" ON "DRERule"("projectId");

-- CreateIndex
CREATE INDEX "LotteryDrawCache_lottery_concurso_idx" ON "LotteryDrawCache"("lottery", "concurso");

-- CreateIndex
CREATE UNIQUE INDEX "LotteryDrawCache_lottery_concurso_key" ON "LotteryDrawCache"("lottery", "concurso");

-- CreateIndex
CREATE INDEX "LotterySyncLog_lottery_startedAt_idx" ON "LotterySyncLog"("lottery", "startedAt");

-- CreateIndex
CREATE INDEX "LotterySyncLog_lottery_ok_startedAt_idx" ON "LotterySyncLog"("lottery", "ok", "startedAt");

-- CreateIndex
CREATE INDEX "LotteryTermAcceptance_userId_idx" ON "LotteryTermAcceptance"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "LotteryTermAcceptance_userId_version_key" ON "LotteryTermAcceptance"("userId", "version");

-- CreateIndex
CREATE INDEX "LotteryWalletGame_userId_idx" ON "LotteryWalletGame"("userId");

-- CreateIndex
CREATE INDEX "LotteryWalletGame_userId_lottery_idx" ON "LotteryWalletGame"("userId", "lottery");

-- CreateIndex
CREATE INDEX "LotteryWalletGame_lottery_concursoAlvo_idx" ON "LotteryWalletGame"("lottery", "concursoAlvo");

-- AddForeignKey
ALTER TABLE "PasswordResetToken" ADD CONSTRAINT "PasswordResetToken_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Project" ADD CONSTRAINT "Project_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FileData" ADD CONSTRAINT "FileData_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ColumnMapping" ADD CONSTRAINT "ColumnMapping_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Transaction" ADD CONSTRAINT "Transaction_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DashboardLayout" ADD CONSTRAINT "DashboardLayout_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DRERule" ADD CONSTRAINT "DRERule_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LotteryTermAcceptance" ADD CONSTRAINT "LotteryTermAcceptance_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LotteryWalletGame" ADD CONSTRAINT "LotteryWalletGame_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

