-- Historie verzí kontextu svazku. Jen přidává tabulku – existující data se nemění.
-- CreateTable
CREATE TABLE "CollectionVersion" (
    "id" TEXT NOT NULL,
    "collectionId" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "content" TEXT NOT NULL,
    "contextLanguage" TEXT,
    "contextUrls" TEXT[],
    "source" TEXT NOT NULL,
    "model" TEXT,

    CONSTRAINT "CollectionVersion_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "CollectionVersion_collectionId_version_key" ON "CollectionVersion"("collectionId", "version");

-- AddForeignKey
ALTER TABLE "CollectionVersion" ADD CONSTRAINT "CollectionVersion_collectionId_fkey" FOREIGN KEY ("collectionId") REFERENCES "Collection"("id") ON DELETE CASCADE ON UPDATE CASCADE;
