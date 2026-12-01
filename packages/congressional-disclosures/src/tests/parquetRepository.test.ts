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

  const port: ParquetLakePort = {
    async publishedYears(prefix) {
      if (prefix === POLITICAL_FILINGS_PREFIX) return [...filings.keys()].sort();
      if (prefix === POLITICAL_TRADES_PREFIX) return [...trades.keys()].sort();
      if (prefix === POLITICAL_TRADE_EVENTS_PREFIX) return [...events.keys()].sort();
      return [];
    },
    async readFilings(year) { return [...(filings.get(year) ?? [])]; },
    async readTrades(year) { return [...(trades.get(year) ?? [])]; },
    async readEvents(year) { return [...(events.get(year) ?? [])]; },
    async publishFilings(year, rows) {
      publishedFilingYears.push(year);
      filings.set(year, [...rows]);
    },
    async publishTrades(year, rows) {
      publishedTradeYears.push(year);
      trades.set(year, [...rows]);
    },
    async publishEvents(year, rows) {
      events.set(year, [...rows]);
    },
  };

  return { port, filings, trades, events, publishedFilingYears, publishedTradeYears };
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
});
