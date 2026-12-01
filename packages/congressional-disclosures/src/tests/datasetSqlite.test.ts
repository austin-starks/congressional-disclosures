import { createHash } from "node:crypto";
import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  estimateDatasetSqliteBytes,
  materializeCongressionalDatasetSqlite,
  type CongressionalDatasetSnapshot,
  type DatasetFile,
} from "../dataset";
import { buildPoliticalTradeEvents } from "../lake/events";
import { SQLitePoliticalRepository } from "../storage/sqlite";
import { filingFixture, identifiedLake, tradeFixture } from "./helpers";

const TABLES = ["political_filings", "political_trades", "political_trade_events"] as const;

function fixtureSnapshot(): CongressionalDatasetSnapshot {
  const tables: CongressionalDatasetSnapshot["tables"] = {};
  for (const table of TABLES) {
    const publicPath = `data/${table}/2026.parquet`;
    const file: DatasetFile = {
      publicPath,
      size: 1,
      sha256: "0".repeat(64),
    };
    tables[table] = { rows: 1, years: [2026], manifests: [{ year: 2026, files: [file] }] };
  }
  return {
    schemaVersion: 1,
    dataset: "austin-starks/congressional-stock-trades",
    generatedAt: "2026-09-20T00:00:00.000Z",
    totals: { filings: 1, trades: 1, events: 1, failedFilings: 0 },
    tables,
  };
}

const lake = identifiedLake([filingFixture()], [tradeFixture({ comment: "Filed option terms" })]);
const [filing] = lake.filings;
const [trade] = lake.trades;
if (!filing || !trade) throw new Error("identified fixture was not created");
const [event] = buildPoliticalTradeEvents([trade], [filing]);
if (!event) throw new Error("event fixture was not created");

async function readFixtureParquet(path: string): Promise<readonly unknown[]> {
  if (path.includes("political_trade_events")) return [event];
  if (path.includes("political_trades")) return [trade];
  if (path.includes("political_filings")) return [filing];
  throw new Error(`No fixture for ${path}`);
}

describe("public dataset SQLite materialization", () => {
  test("converts published snapshot rows into a standalone queryable database", async () => {
    const directory = await mkdtemp(join(tmpdir(), "congressional-sqlite-"));
    const database = join(directory, "congressional.sqlite");
    const snapshot = fixtureSnapshot();

    const result = await materializeCongressionalDatasetSqlite({
      datasetDirectory: directory,
      databasePath: database,
      snapshot,
      readParquetFile: readFixtureParquet,
    });

    expect(result).toMatchObject({ database, filings: 1, trades: 1, events: 1 });
    expect(result.databaseBytes).toBe((await stat(database)).size);
    await expect(stat(`${database}-wal`)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(`${database}-shm`)).rejects.toMatchObject({ code: "ENOENT" });
    const repository = new SQLitePoliticalRepository(database);
    try {
      expect(await repository.counts()).toEqual({ filings: 1, trades: 1, events: 1, failedFilings: 0, members: 1, unresolvedFilings: 0 });
      const lake = await repository.snapshot();
      expect(lake.events[0]).toMatchObject({ filerLast: "Pelosi", ticker: "AAPL", action: "purchase" });
      expect(lake.events[0]?.transactionDate).toBe("2024-06-10");
      expect(lake.events[0]?.comment).toBe("Filed option terms");
    } finally {
      await repository.close();
    }
  });

  test("leaves an existing database untouched if source validation fails", async () => {
    const directory = await mkdtemp(join(tmpdir(), "congressional-sqlite-"));
    const database = join(directory, "congressional.sqlite");
    await writeFile(database, "existing database");
    const snapshot = fixtureSnapshot();
    const events = snapshot.tables.political_trade_events;
    if (!events) throw new Error("fixture snapshot is missing political_trade_events");
    events.manifests[0] = {
      year: 2026,
      files: [{ publicPath: "data/political_trade_events/missing.parquet", size: 1, sha256: "0".repeat(64) }],
    };

    await expect(materializeCongressionalDatasetSqlite({
      datasetDirectory: directory,
      databasePath: database,
      snapshot,
      readParquetFile: async (path) => {
        if (path.endsWith("missing.parquet")) throw new Error("missing fixture");
        return readFixtureParquet(path);
      },
    })).rejects.toThrow();
    expect(await readFile(database, "utf8")).toBe("existing database");
  });

  test("rejects a materialization path outside its declared table directory", async () => {
    const directory = await mkdtemp(join(tmpdir(), "congressional-sqlite-"));
    const snapshot = fixtureSnapshot();
    const events = snapshot.tables.political_trade_events;
    if (!events) throw new Error("fixture snapshot is missing political_trade_events");
    events.manifests[0] = {
      year: 2026,
      files: [{ publicPath: "../outside.parquet", size: 1, sha256: "0".repeat(64) }],
    };

    await expect(materializeCongressionalDatasetSqlite({
      datasetDirectory: directory,
      databasePath: join(directory, "congressional.sqlite"),
      snapshot,
      readParquetFile: readFixtureParquet,
    })).rejects.toThrow(/safe political_trade_events dataset path/);
  });

  test("budgets for SQLite expansion instead of reporting only compressed Parquet bytes", async () => {
    expect(estimateDatasetSqliteBytes(fixtureSnapshot())).toBe(256_000_000);
  });

  test("refreshes in place while independent WAL clients keep a consistent snapshot and keep writing", async () => {
    const directory = await mkdtemp(join(tmpdir(), "congressional-sqlite-live-"));
    const database = join(directory, "congressional.sqlite");
    const options = { datasetDirectory: directory, databasePath: database, snapshot: fixtureSnapshot(), readParquetFile: readFixtureParquet };
    await materializeCongressionalDatasetSqlite(options);
    const writer = new DatabaseSync(database);
    const reader = new DatabaseSync(database);
    try {
      writer.exec(`
        PRAGMA journal_mode=WAL;
        PRAGMA wal_autocheckpoint=0;
        CREATE TABLE user_notes(value INTEGER);
        INSERT INTO user_notes VALUES (42);
        UPDATE political_filings SET filer_last='Prior';
        ALTER TABLE political_trade_events DROP COLUMN comment;
        INSERT INTO sync_runs VALUES ('old','then','then','ok','');
      `);
      reader.exec("BEGIN");
      expect(reader.prepare("SELECT filer_last FROM political_filings").get()?.filer_last).toBe("Prior");
      await materializeCongressionalDatasetSqlite(options);
      expect(reader.prepare("SELECT filer_last FROM political_filings").get()?.filer_last).toBe("Prior");
      reader.exec("COMMIT");
      expect(reader.prepare("SELECT filer_last FROM political_filings").get()?.filer_last).toBe("Pelosi");
      expect(writer.prepare("SELECT comment FROM political_trade_events").get()?.comment).toBe("Filed option terms");
      expect(writer.prepare("SELECT * FROM sync_runs").all()).toHaveLength(0);
      writer.exec("INSERT INTO user_notes VALUES (43)");
      const fresh = new DatabaseSync(database, { readOnly: true });
      try {
        expect(fresh.prepare("SELECT value FROM user_notes ORDER BY value").all()).toEqual([{ value: 42 }, { value: 43 }]);
        expect(fresh.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe("ok");
      } finally {
        fresh.close();
      }
    } finally {
      reader.close();
      writer.close();
    }
  });

  test("an uncommitted writer retains its transaction when publication times out on its lock", async () => {
    const directory = await mkdtemp(join(tmpdir(), "congressional-sqlite-busy-"));
    const database = join(directory, "congressional.sqlite");
    const options = { datasetDirectory: directory, databasePath: database, snapshot: fixtureSnapshot(), readParquetFile: readFixtureParquet };
    await materializeCongressionalDatasetSqlite(options);
    const writer = new DatabaseSync(database);
    try {
      writer.exec("PRAGMA journal_mode=WAL; BEGIN IMMEDIATE; UPDATE political_filings SET filer_last='In flight';");
      await expect(materializeCongressionalDatasetSqlite(options)).rejects.toThrow(/locked|busy/i);
      writer.exec("COMMIT");
      const fresh = new DatabaseSync(database, { readOnly: true });
      try {
        expect(fresh.prepare("SELECT filer_last FROM political_filings").get()?.filer_last).toBe("In flight");
      } finally {
        fresh.close();
      }
    } finally {
      writer.close();
    }
  }, 15_000);

  test("rolls back replacement and sync bookkeeping if destination row counts do not match", async () => {
    const directory = await mkdtemp(join(tmpdir(), "congressional-sqlite-rollback-"));
    const database = join(directory, "congressional.sqlite");
    const options = { datasetDirectory: directory, databasePath: database, snapshot: fixtureSnapshot(), readParquetFile: readFixtureParquet };
    await materializeCongressionalDatasetSqlite(options);
    const db = new DatabaseSync(database);
    try {
      db.exec(`
        UPDATE political_filings SET filer_last='Prior';
        INSERT INTO sync_runs VALUES ('keep','then','then','ok','');
        CREATE TRIGGER ignore_event BEFORE INSERT ON political_trade_events BEGIN SELECT RAISE(IGNORE); END;
      `);
      await expect(materializeCongressionalDatasetSqlite(options)).rejects.toThrow(/row count mismatch for political_trade_events/);
      expect(db.prepare("SELECT filer_last FROM political_filings").get()?.filer_last).toBe("Prior");
      expect(db.prepare("SELECT run_id FROM sync_runs").get()?.run_id).toBe("keep");
      expect(db.prepare("SELECT count(*) AS n FROM political_trade_events").get()?.n).toBe(1);
    } finally {
      db.close();
    }
  });

  test("preserves recovery files when the main database is missing or corrupt", async () => {
    const directory = await mkdtemp(join(tmpdir(), "congressional-sqlite-recovery-"));
    const database = join(directory, "congressional.sqlite");
    const options = { datasetDirectory: directory, databasePath: database, snapshot: fixtureSnapshot(), readParquetFile: readFixtureParquet };
    await writeFile(database + "-wal", "journal requiring recovery");
    await expect(materializeCongressionalDatasetSqlite(options)).rejects.toThrow(/recovery files/);
    expect(await readFile(database + "-wal", "utf8")).toBe("journal requiring recovery");
    await writeFile(database, "invalid database");
    await expect(materializeCongressionalDatasetSqlite(options)).rejects.toThrow(/not a database/);
    expect(await readFile(database, "utf8")).toBe("invalid database");
  });

  test("rejects unsupported owner values in trade and event rows", async () => {
    const directory = await mkdtemp(join(tmpdir(), "congressional-sqlite-owner-"));
    await expect(materializeCongressionalDatasetSqlite({
      datasetDirectory: directory,
      databasePath: join(directory, "bad-trade-owner.sqlite"),
      snapshot: fixtureSnapshot(),
      readParquetFile: async (path) => {
        if (path.includes("political_trades")) return [{ ...trade, owner: "invalid_owner" }];
        return readFixtureParquet(path);
      },
    })).rejects.toThrow(/owner has unsupported value invalid_owner/);

    await expect(materializeCongressionalDatasetSqlite({
      datasetDirectory: directory,
      databasePath: join(directory, "bad-event-owner.sqlite"),
      snapshot: fixtureSnapshot(),
      readParquetFile: async (path) => {
        if (path.includes("political_trade_events")) return [{ ...event, owner: "bad_owner" }];
        return readFixtureParquet(path);
      },
    })).rejects.toThrow(/owner has unsupported value bad_owner/);
  });

  test("verifies on-disk Parquet SHA-256 checksums before materializing", async () => {
    const fixtureRoot = join(__dirname, "fixtures", "public-dataset");
    const directory = await mkdtemp(join(tmpdir(), "congressional-sqlite-sha-"));
    const validTables: CongressionalDatasetSnapshot["tables"] = {};
    for (const table of TABLES) {
      const publicPath = `data/${table}/2026.parquet`;
      const fullPath = join(fixtureRoot, publicPath);
      const bytes = await readFile(fullPath);
      validTables[table] = {
        rows: 1,
        years: [2026],
        manifests: [{
          year: 2026,
          files: [{
            publicPath,
            size: bytes.length,
            sha256: createHash("sha256").update(bytes).digest("hex"),
          }],
        }],
      };
    }
    const validSnapshot: CongressionalDatasetSnapshot = {
      ...fixtureSnapshot(),
      tables: validTables,
    };

    const ok = await materializeCongressionalDatasetSqlite({
      datasetDirectory: fixtureRoot,
      databasePath: join(directory, "valid.sqlite"),
      snapshot: validSnapshot,
      readParquetFile: readFixtureParquet,
      verifyChecksums: true,
    });
    expect(ok).toMatchObject({ filings: 1, trades: 1, events: 1 });

    const badSnapshot: CongressionalDatasetSnapshot = {
      ...validSnapshot,
      tables: {
        ...validTables,
        political_trades: {
          ...validTables.political_trades!,
          manifests: [{
            year: 2026,
            files: [{
              ...validTables.political_trades!.manifests[0]!.files[0]!,
              sha256: "f".repeat(64),
            }],
          }],
        },
      },
    };
    const readSpy = jest.fn(readFixtureParquet);
    await expect(materializeCongressionalDatasetSqlite({
      datasetDirectory: fixtureRoot,
      databasePath: join(directory, "bad.sqlite"),
      snapshot: badSnapshot,
      readParquetFile: readSpy,
      verifyChecksums: true,
    })).rejects.toThrow(/checksum mismatch/);
    expect(readSpy).not.toHaveBeenCalledWith(expect.stringContaining("political_trades"));
  });

  test("accumulates >130,000 rows from one shard without overflowing the call stack", async () => {
    const directory = await mkdtemp(join(tmpdir(), "congressional-sqlite-large-"));
    const largeShard = Array.from({ length: 130_000 }, () => filing);
    await expect(materializeCongressionalDatasetSqlite({
      datasetDirectory: directory,
      databasePath: join(directory, "large.sqlite"),
      snapshot: fixtureSnapshot(),
      readParquetFile: async (path) => path.includes("political_filings") ? largeShard : readFixtureParquet(path),
    })).rejects.toThrow(/row count mismatch: snapshot declares 1, Parquet contains 130000/);
  });
});
