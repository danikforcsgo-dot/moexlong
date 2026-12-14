-- CreateTable
CREATE TABLE "Candle" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "symbolId" TEXT NOT NULL,
    "time" INTEGER NOT NULL,
    "open" REAL NOT NULL,
    "high" REAL NOT NULL,
    "low" REAL NOT NULL,
    "close" REAL NOT NULL,
    "volume" REAL NOT NULL
);

-- CreateTable
CREATE TABLE "SymbolMeta" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "universe" TEXT NOT NULL,
    "ticker" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "currency" TEXT NOT NULL,
    "priceStep" REAL NOT NULL DEFAULT 0.01,
    "source" TEXT NOT NULL DEFAULT 'synthetic',
    "seed" INTEGER NOT NULL DEFAULT 0,
    "lastFetchAt" DATETIME,
    "lastBarTime" INTEGER NOT NULL DEFAULT 0,
    "figi" TEXT NOT NULL DEFAULT '',
    "lot" INTEGER NOT NULL DEFAULT 0
);

-- CreateTable
CREATE TABLE "WatchItem" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "symbolId" TEXT NOT NULL,
    "note" TEXT NOT NULL DEFAULT '',
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateTable
CREATE TABLE "AppSettings" (
    "id" TEXT NOT NULL PRIMARY KEY DEFAULT 'default',
    "engine" TEXT NOT NULL,
    "ui" TEXT NOT NULL,
    "updatedAt" DATETIME NOT NULL
);

-- CreateTable
CREATE TABLE "AnalysisCache" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "symbolId" TEXT NOT NULL,
    "interval" TEXT NOT NULL,
    "paramsHash" TEXT NOT NULL,
    "lastBarTime" INTEGER NOT NULL,
    "result" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateTable
CREATE TABLE "EngineEvent" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "symbolId" TEXT NOT NULL,
    "interval" TEXT NOT NULL,
    "barTime" INTEGER NOT NULL,
    "type" TEXT NOT NULL,
    "side" INTEGER NOT NULL DEFAULT 0,
    "price" REAL NOT NULL DEFAULT 0,
    "levelPrice" REAL NOT NULL DEFAULT 0,
    "score" REAL NOT NULL DEFAULT 0,
    "detail" TEXT NOT NULL DEFAULT '',
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateTable
CREATE TABLE "SignalEvent" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "symbolId" TEXT NOT NULL,
    "ticker" TEXT NOT NULL,
    "interval" TEXT NOT NULL,
    "barTime" INTEGER NOT NULL,
    "type" TEXT NOT NULL,
    "price" REAL NOT NULL,
    "detail" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateTable
CREATE TABLE "QuoteSnapshot" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "quotes" TEXT NOT NULL,
    "updatedAt" DATETIME NOT NULL
);

-- CreateTable
CREATE TABLE "MlState" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "state" TEXT NOT NULL,
    "updatedAt" DATETIME NOT NULL
);

-- CreateIndex
CREATE UNIQUE INDEX "Candle_symbolId_time_key" ON "Candle"("symbolId", "time");

-- CreateIndex
CREATE UNIQUE INDEX "WatchItem_symbolId_key" ON "WatchItem"("symbolId");

-- CreateIndex
CREATE UNIQUE INDEX "AnalysisCache_symbolId_interval_paramsHash_key" ON "AnalysisCache"("symbolId", "interval", "paramsHash");

-- CreateIndex
CREATE INDEX "EngineEvent_symbolId_barTime_idx" ON "EngineEvent"("symbolId", "barTime" DESC);

-- CreateIndex
CREATE INDEX "SignalEvent_barTime_idx" ON "SignalEvent"("barTime" DESC);

-- CreateIndex
CREATE INDEX "SignalEvent_createdAt_idx" ON "SignalEvent"("createdAt" DESC);

