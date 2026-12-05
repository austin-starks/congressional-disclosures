import type { IdentifiedFilingRow, IdentifiedTradeRow } from "../identity/apply";
import type { PoliticalTradeEventRow } from "../lake/types";
import {
  POLITICAL_FILINGS_PREFIX,
  POLITICAL_TRADE_EVENTS_PREFIX,
  POLITICAL_TRADES_PREFIX,
} from "../lake/types";
import { ManifestParquetPoliticalRepository, type ParquetLakePort } from "../storage/parquet";
import { identifiedRowsFixture } from "./helpers";

function inMemoryParquetPort() {
  const filings = new Map<number, IdentifiedFilingRow[]>();
  const trades = new Map<number, IdentifiedTradeRow[]>();
  const events = new Map<number, PoliticalTradeEventRow[]>();
  const publishedFilingYears: number[] = [];
  const publishedTradeYears: number[] = [];
  const publishedEventYears: number[] = [];
  const readEventYears: number[] = [];

  const port: ParquetLakePort = {
    async publishedYears(prefix) {
      if (prefix === POLITICAL_FILINGS_PREFIX) return [...filings.keys()].sort((a, b) => a - b);
      if (prefix === POLITICAL_TRADES_PREFIX) return [...trades.keys()].sort((a, b) => a - b);
      if (prefix === POLITICAL_TRADE_EVENTS_PREFIX) return [...events.keys()].sort((a, b) => a - b);
      return [];
    },
    async readFilings(year) { return [...(filings.get(year) ?? [])]; },
    async readTrades(year) { return [...(trades.get(year) ?? [])]; },
    async readEvents(year) {
      readEventYears.push(year);
      return [...(events.get(year) ?? [])];
    },
    async publishFilings(year, rows) {
      publishedFilingYears.push(year);
      filings.set(year, [...rows]);
    },
    async publishTrades(year, rows) {
      publishedTradeYears.push(year);
      trades.set(year, [...rows]);
    },
    async publishEvents(year, rows) {
      publishedEventYears.push(year);
      events.set(year, [...rows]);
    },
  };

  return {
    port,
    filings,
    trades,
    events,
    publishedFilingYears,
    publishedTradeYears,
    publishedEventYears,
    readEventYears,
  };
}

describe("ManifestParquetPoliticalRepository", () => {
  test("republishes prior year shards when an updated filing moves across years", async () => {
    const store = inMemoryParquetPort();
    const repo = new ManifestParquetPoliticalRepository(store.port);

    const initial = identifiedRowsFixture({
      filing: {
        docId: "20018253",
        filingDate: "2024-12-30",
        availableAt: new Date("2024-12-31T04:59:59.999Z"),
      },
      trades: [{
        filingDate: "2024-12-30",
        availableAt: new Date("2024-12-31T04:59:59.999Z"),
      }],
    });
    await repo.replaceFilings([initial], "run-1");
    expect(store.filings.get(2024)).toHaveLength(1);
    expect(store.trades.get(2024)).toHaveLength(1);

    store.publishedFilingYears.length = 0;
    store.publishedTradeYears.length = 0;

    const moved = identifiedRowsFixture({
      filing: {
        docId: "20018253",
        filingDate: "2025-01-02",
        availableAt: new Date("2025-01-03T04:59:59.999Z"),
      },
      trades: [{
        filingDate: "2025-01-02",
        availableAt: new Date("2025-01-03T04:59:59.999Z"),
      }],
    });
    await repo.replaceFilings([moved], "run-2");

    expect(store.publishedFilingYears).toEqual([2024, 2025]);
    expect(store.publishedTradeYears).toEqual([2024, 2025]);
    expect(store.filings.get(2024)).toEqual([]);
    expect(store.trades.get(2024)).toEqual([]);
    expect(store.filings.get(2025)).toHaveLength(1);
    expect(store.trades.get(2025)).toHaveLength(1);
    const snapshot = await repo.snapshot();
    expect(snapshot.filings).toHaveLength(1);
    expect(snapshot.filings[0]?.filingDate).toBe("2025-01-02");
  });

  test("only reads and republishes dirty event years instead of every year in the lake", async () => {
    const store = inMemoryParquetPort();
    const repo = new ManifestParquetPoliticalRepository(store.port);

    const lee2022 = identifiedRowsFixture({
      filing: {
        docId: "20010001",
        filerFirst: "Barbara",
        filerLast: "Lee",
        stateDistrict: "CA13",
        filingDate: "2022-05-10",
        availableAt: new Date("2022-05-11T03:59:59.999Z"),
      },
      trades: [{
        transactionDate: "2022-05-01",
        printedTicker: "MSFT",
      }],
    });
    const pelosi2024 = identifiedRowsFixture({
      filing: {
        docId: "20020001",
        filingDate: "2024-06-15",
        availableAt: new Date("2024-06-16T03:59:59.999Z"),
      },
      trades: [{
        sourceTransactionId: "TX-P1",
        transactionDate: "2024-06-10",
        printedTicker: "NVDA",
        amountBracket: "$50,001 - $100,000",
        amountLow: 50_001,
        amountHigh: 100_000,
      }],
    });
    await repo.replaceFilings([lee2022, pelosi2024], "run-seed");
    expect(store.events.get(2022)).toHaveLength(1);
    expect(store.events.get(2024)).toHaveLength(1);

    // Add a 2026 filing for a different member (Jane Doe): must NOT read or republish 2022 or 2024 events.
    store.publishedFilingYears.length = 0;
    store.publishedTradeYears.length = 0;
    store.publishedEventYears.length = 0;
    store.readEventYears.length = 0;

    const doe2026 = identifiedRowsFixture({
      filing: {
        chamber: "senate",
        docId: "doe-2026-1",
        filerFirst: "Jane",
        filerLast: "Doe",
        stateDistrict: null,
        filingDate: "2026-02-10",
        availableAt: new Date("2026-02-11T04:59:59.999Z"),
      },
      trades: [{
        transactionDate: "2026-02-01",
        printedTicker: "AAPL",
      }],
    });
    await repo.replaceFilings([doe2026], "run-doe");
    expect(store.publishedFilingYears).toEqual([2026]);
    expect(store.publishedTradeYears).toEqual([2026]);
    expect(store.readEventYears).toEqual([]);
    expect(store.publishedEventYears).toEqual([2026]);

    // Now Pelosi files a 2026 amendment to her 2024 trade: must update 2024 and 2026 events,
    // while leaving Lee's untouched 2022 event shard unread and unpublished.
    store.publishedFilingYears.length = 0;
    store.publishedTradeYears.length = 0;
    store.publishedEventYears.length = 0;
    store.readEventYears.length = 0;

    const pelosi2026Amendment = identifiedRowsFixture({
      filing: {
        docId: "20030001",
        filingDate: "2026-03-01",
        availableAt: new Date("2026-03-02T04:59:59.999Z"),
        amendedReportDate: "2024-06-15",
      },
      trades: [{
        sourceTransactionId: "TX-P1",
        filingStatus: "Amended",
        transactionDate: "2024-06-10",
        printedTicker: "NVDA",
        amountBracket: "$100,001 - $250,000",
        amountLow: 100_001,
        amountHigh: 250_000,
      }],
    });
    await repo.replaceFilings([pelosi2026Amendment], "run-amend");
    expect(store.publishedFilingYears).toEqual([2026]);
    expect(store.publishedTradeYears).toEqual([2026]);
    expect(store.readEventYears).toEqual([2024, 2026]);
    expect(store.publishedEventYears).toEqual([2024, 2026]);
    expect(store.events.get(2022)).toHaveLength(1);
    expect(store.events.get(2024)?.[0]?.supersededAt).toEqual(pelosi2026Amendment.filing.availableAt);
    expect(store.events.get(2026)).toHaveLength(2);
  });

  test("deduplicates duplicate chamber:docId updates within a single replaceFilings batch (last-wins)", async () => {
    const store = inMemoryParquetPort();
    const repo = new ManifestParquetPoliticalRepository(store.port);

    const firstVersion = identifiedRowsFixture({
      filing: {
        docId: "20099999",
        filingDate: "2024-06-15",
        availableAt: new Date("2024-06-16T03:59:59.999Z"),
        extractionStatus: "failed",
        extractedRows: 0,
      },
      trades: [],
    });
    const secondVersion = identifiedRowsFixture({
      filing: {
        docId: "20099999",
        filingDate: "2024-06-15",
        availableAt: new Date("2024-06-16T03:59:59.999Z"),
        extractionStatus: "ok",
        extractedRows: 1,
      },
      trades: [{
        printedTicker: "AAPL",
        amountBracket: "$50,001 - $100,000",
        amountLow: 50_001,
        amountHigh: 100_000,
      }],
    });

    await repo.replaceFilings([firstVersion, secondVersion], "run-dup");
    const snapshot = await repo.snapshot();
    expect(snapshot.filings).toHaveLength(1);
    expect(snapshot.filings[0]?.extractionStatus).toBe("ok");
    expect(snapshot.trades).toHaveLength(1);
    expect(snapshot.trades[0]?.amountLow).toBe(50_001);
    expect(snapshot.events).toHaveLength(1);
  });
});
