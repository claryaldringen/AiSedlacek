-- Platební požadavky v Účtárně (dobíjení převodem / QR a kartou). Jen přidává novou tabulku.
-- CreateTable
CREATE TABLE "PaymentRequest" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "uctarnaId" TEXT NOT NULL,
    "reference" TEXT NOT NULL,
    "amountCzk" INTEGER NOT NULL,
    "variableSymbol" TEXT NOT NULL,
    "account" TEXT NOT NULL,
    "iban" TEXT NOT NULL,
    "spayd" TEXT NOT NULL,
    "cardUrl" TEXT,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "paidAmountCzk" INTEGER,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "paidAt" TIMESTAMP(3),
    "creditedAt" TIMESTAMP(3),
    "lastCheckedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PaymentRequest_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "PaymentRequest_uctarnaId_key" ON "PaymentRequest"("uctarnaId");

-- CreateIndex
CREATE UNIQUE INDEX "PaymentRequest_reference_key" ON "PaymentRequest"("reference");

-- CreateIndex
CREATE INDEX "PaymentRequest_userId_status_idx" ON "PaymentRequest"("userId", "status");

-- CreateIndex
CREATE INDEX "PaymentRequest_userId_createdAt_idx" ON "PaymentRequest"("userId", "createdAt");

-- AddForeignKey
ALTER TABLE "PaymentRequest" ADD CONSTRAINT "PaymentRequest_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

