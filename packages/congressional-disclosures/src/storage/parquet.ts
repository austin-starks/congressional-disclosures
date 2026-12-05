import {
  identifyPoliticalRows,
  type IdentifiedFilingRow,
  type IdentifiedFilingRows,
  type IdentifiedTradeRow,
} from "../identity/apply";
import type { MemberResolver } from "../identity/resolve";
import type { FilerIdentity } from "../identity/types";
import { buildPoliticalTradeEvents } from "../lake/events";
import type {
  PoliticalFilingRow,
  PoliticalLakeSnapshot,
  PoliticalTradeEventRow,
} from "../lake/types";
import {
  POLITICAL_FILINGS_PREFIX,
  POLITICAL_TRADE_EVENTS_PREFIX,
  POLITICAL_TRADES_PREFIX,
} from "../lake/types";
import type { PoliticalRepository } from "./repository";

/**
 * Physical Parquet/manifest operations. NexusTrade supplies its proven DuckDB and
 * Tigris implementation; other callers can implement this against any S3-compatible store.
 */
export interface ParquetLakePort {
  publishedYears(prefix: string): Promise<number[]>;
  readFilings(year: number): Promise<IdentifiedFilingRow[]>;
  readTrades(year: number): Promise<IdentifiedTradeRow[]>;
  readEvents(year: number): Promise<PoliticalTradeEventRow[]>;
  publishFilings(year: number, rows: readonly IdentifiedFilingRow[], runId: string): Promise<void>;
  publishTrades(year: number, rows: readonly IdentifiedTradeRow[], runId: string): Promise<void>;
  publishEvents(year: number, rows: readonly PoliticalTradeEventRow[], runId: string): Promise<void>;
  recordRun?(run: { runId: string; startedAt: Date; finishedAt: Date; status: "ok" | "failed"; detail: string }): Promise<void>;
  close?(): Promise<void>;
}

function filingKey(row: Pick<PoliticalFilingRow, "chamber" | "docId">): string {
  return `${row.chamber}:${row.docId}`;
}

function yearOf(row: Pick<PoliticalFilingRow, "availableAt">): number {
  return row.availableAt.getUTCFullYear();
}

function groupByYear<T extends { availableAt: Date }>(rows: readonly T[]): Map<number, T[]> {
  const byYear = new Map<number, T[]>();
  for (const row of rows) {
    const year = yearOf(row);
    const list = byYear.get(year);
    if (list) list.push(row);
    else byYear.set(year, [row]);
  }
  return byYear;
}

function sameIdentity(left: FilerIdentity, right: FilerIdentity | undefined): boolean {
  return right !== undefined && left.filerKey === right.filerKey && left.memberId === right.memberId &&
    left.displayName === right.displayName && left.identitySource === right.identitySource;
}

/** Production repository preserving NexusTrade's yearly manifest-published lake behavior. */
export class ManifestParquetPoliticalRepository implements PoliticalRepository {
  constructor(private readonly port: ParquetLakePort) {}

  private async readFilingsAndTrades(): Promise<{ filings: IdentifiedFilingRow[]; trades: IdentifiedTradeRow[] }> {
    const [filingYears, tradeYears] = await Promise.all([
      this.port.publishedYears(POLITICAL_FILINGS_PREFIX),
      this.port.publishedYears(POLITICAL_TRADES_PREFIX),
    ]);
    const [filings, trades] = await Promise.all([
      Promise.all(filingYears.map((year) => this.port.readFilings(year))),
      Promise.all(tradeYears.map((year) => this.port.readTrades(year))),
    ]);
    return { filings: filings.flat(), trades: trades.flat() };
  }

  async snapshot(): Promise<PoliticalLakeSnapshot> {
    const [filingYears, tradeYears, eventYears] = await Promise.all([
      this.port.publishedYears(POLITICAL_FILINGS_PREFIX),
      this.port.publishedYears(POLITICAL_TRADES_PREFIX),
      this.port.publishedYears(POLITICAL_TRADE_EVENTS_PREFIX),
    ]);
    const [filings, trades, events] = await Promise.all([
      Promise.all(filingYears.map((year) => this.port.readFilings(year))),
      Promise.all(tradeYears.map((year) => this.port.readTrades(year))),
      Promise.all(eventYears.map((year) => this.port.readEvents(year))),
    ]);
    return { filings: filings.flat(), trades: trades.flat(), events: events.flat() };
  }

  async replaceFilings(updates: readonly IdentifiedFilingRows[], runId: string): Promise<void> {
    if (updates.length === 0) return;
    // Deduplicate same-batch updates by (chamber, docId) with last-wins semantics
    // to match SQLitePoliticalRepository and prevent duplicate primary keys.
    const dedupedByKey = new Map<string, IdentifiedFilingRows>();
    for (const update of updates) {
      dedupedByKey.set(filingKey(update.filing), update);
    }
    const dedupedUpdates = [...dedupedByKey.values()];
    const current = await this.readFilingsAndTrades();
    const replaced = new Set(dedupedByKey.keys());
    const affectedYears = new Set<number>();
    const touchedFilers = new Set<string>();
    for (const row of current.filings) {
      if (replaced.has(filingKey(row))) {
        affectedYears.add(yearOf(row));
        touchedFilers.add(row.filerKey);
      }
    }
    for (const row of current.trades) {
      if (replaced.has(filingKey(row))) {
        affectedYears.add(yearOf(row));
        touchedFilers.add(row.filerKey);
      }
    }
    for (const update of dedupedUpdates) {
      affectedYears.add(yearOf(update.filing));
      touchedFilers.add(update.filing.filerKey);
      for (const trade of update.trades) {
        affectedYears.add(yearOf(trade));
        touchedFilers.add(trade.filerKey);
      }
    }
    const priorTouchedTradeYears = new Set<number>();
    for (const row of current.trades) {
      if (touchedFilers.has(row.filerKey)) priorTouchedTradeYears.add(yearOf(row));
    }
    const filings = [...current.filings.filter((row) => !replaced.has(filingKey(row))), ...dedupedUpdates.map((update) => update.filing)];
    const trades = [...current.trades.filter((row) => !replaced.has(filingKey(row))), ...dedupedUpdates.flatMap((update) => update.trades)];
    await this.publishDelta(filings, trades, affectedYears, touchedFilers, priorTouchedTradeYears, runId);
  }

  async reidentify(resolver: MemberResolver): Promise<number> {
    const current = await this.readFilingsAndTrades();
    const identified = identifyPoliticalRows(current.filings, current.trades, resolver);
    const affectedYears = new Set<number>();
    const touchedFilers = new Set<string>();
    let movedFilings = 0;
    let movedTrades = 0;
    for (let index = 0; index < identified.filings.length; index += 1) {
      const next = identified.filings[index]!;
      const prev = current.filings[index];
      if (!sameIdentity(next, prev)) {
        movedFilings += 1;
        affectedYears.add(yearOf(next));
        touchedFilers.add(next.filerKey);
        if (prev) touchedFilers.add(prev.filerKey);
      }
    }
    for (let index = 0; index < identified.trades.length; index += 1) {
      const next = identified.trades[index]!;
      const prev = current.trades[index];
      if (!sameIdentity(next, prev)) {
        movedTrades += 1;
        affectedYears.add(yearOf(next));
        touchedFilers.add(next.filerKey);
        if (prev) touchedFilers.add(prev.filerKey);
      }
    }
    if (movedFilings === 0 && movedTrades === 0) return 0;
    const priorTouchedTradeYears = new Set<number>();
    for (const row of current.trades) {
      if (touchedFilers.has(row.filerKey)) priorTouchedTradeYears.add(yearOf(row));
    }
    await this.publishDelta(
      identified.filings,
      identified.trades,
      affectedYears,
      touchedFilers,
      priorTouchedTradeYears,
      `reidentify-${resolver.legislatorsCommit}`,
    );
    return movedFilings;
  }

  private async publishDelta(
    filings: readonly IdentifiedFilingRow[],
    trades: readonly IdentifiedTradeRow[],
    affectedYears: ReadonlySet<number>,
    touchedFilers: ReadonlySet<string>,
    priorTouchedTradeYears: ReadonlySet<number>,
    runId: string,
  ): Promise<void> {
    const filingsByYear = groupByYear(filings);
    const tradesByYear = groupByYear(trades);
    for (const year of [...affectedYears].sort((a, b) => a - b)) {
      await this.port.publishFilings(year, filingsByYear.get(year) ?? [], runId);
      await this.port.publishTrades(year, tradesByYear.get(year) ?? [], runId);
    }

    // Events never cross filers, so rebuilding only touched filers' events from their
    // full trade history and merging into dirty event years is identical to a full rebuild
    // while avoiding reading or republishing untouched event shards.
    const touchedFilings = filings.filter((row) => touchedFilers.has(row.filerKey));
    const touchedTrades = trades.filter((row) => touchedFilers.has(row.filerKey));
    const rebuiltEvents = buildPoliticalTradeEvents(touchedTrades, touchedFilings);
    const rebuiltEventsByYear = groupByYear(rebuiltEvents);

    const publishedEventYears = new Set(await this.port.publishedYears(POLITICAL_TRADE_EVENTS_PREFIX));
    const dirtyEventYears = new Set<number>(rebuiltEventsByYear.keys());
    for (const year of priorTouchedTradeYears) {
      if (publishedEventYears.has(year)) dirtyEventYears.add(year);
    }
    const sortedDirtyEventYears = [...dirtyEventYears].sort((a, b) => a - b);
    const existingDirtyEvents = await Promise.all(
      sortedDirtyEventYears.map((year) =>
        publishedEventYears.has(year) ? this.port.readEvents(year) : Promise.resolve<PoliticalTradeEventRow[]>([])
      ),
    );
    for (let index = 0; index < sortedDirtyEventYears.length; index += 1) {
      const year = sortedDirtyEventYears[index]!;
      const existing = existingDirtyEvents[index]!;
      const retained = existing.filter((event) => !touchedFilers.has(event.filerKey));
      const added = rebuiltEventsByYear.get(year) ?? [];
      if (retained.length === existing.length && added.length === 0) continue;
      await this.port.publishEvents(year, [...retained, ...added], runId);
    }
  }

  async recordRun(run: { runId: string; startedAt: Date; finishedAt: Date; status: "ok" | "failed"; detail: string }): Promise<void> {
    await this.port.recordRun?.(run);
  }

  async close(): Promise<void> { await this.port.close?.(); }
}
