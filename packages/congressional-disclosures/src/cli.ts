#!/usr/bin/env node

import { stat } from "node:fs/promises";
import { resolve } from "node:path";

import { LocalCache } from "./runtime/cache";
import {
  downloadCongressionalDataset,
  datasetSqlitePlan,
  materializeCongressionalDatasetSqlite,
  type DatasetDownloadPlan,
  type DatasetSqlitePlan,
} from "./dataset";
import { isHelpRequest, numberFlag, parseCliArgs, textFlag } from "./cliArgs";
import { collectDoctorChecks } from "./doctor";
import { MistralOcrClient } from "./providers/mistralOcr";
import { OpenAiCompatibleCompletionClient } from "./providers/openaiCompatible";
import { loadLegislators } from "./identity/legislators";
import { MemberResolver } from "./identity/resolve";
import { SQLitePoliticalRepository } from "./storage/sqlite";
import { auditPoliticalRepository, syncPoliticalDisclosures } from "./sync";

export interface CliIo {
  stdout: (chunk: string) => void;
  stderr: (chunk: string) => void;
}

const DEFAULT_IO: CliIo = {
  stdout: (chunk) => { process.stdout.write(chunk); },
  stderr: (chunk) => { process.stderr.write(chunk); },
};

function help(io: CliIo): void {
  io.stdout(`congressional-disclosures

Commands:
  doctor                         Check local runtime and provider configuration
  download                       Download the audited public Parquet dataset
  sync --db FILE --since YEAR    Discover, extract, and persist official filings
  status --db FILE               Show local lake counts
  audit --db FILE                Run integrity checks (non-zero exit on failure)

Download options:
  --out DIR                      Default: ./congressional-stock-trades
  --table NAME                   Download one table only
  --year YEAR                    Download one published year only
  --sqlite [FILE]                Also create queryable SQLite (default: OUT/congressional-disclosures.sqlite)

Sync options:
  --cache-dir DIR                Raw documents and paid response cache
  --legislators-commit SHA       Pin congress-legislators (gh-pages, full SHA); default is the newest
  --year YEAR                    Sync one year instead of --since through current year
  --chamber house|senate|both    Default: both
  --max-filings N                Bound one run
  --model MODEL                  OpenAI-compatible model slug
  --ocr-model MODEL              Mistral OCR model slug
  --accept-senate-terms          Accept the eFD prohibition agreement
  --firefox-path FILE            Firefox executable for Senate sync
  --dry-run                      Discover and plan without provider calls or writes

Environment:
  OPENROUTER_API_KEY             Required for House and Senate paper extraction
  MISTRAL_API_KEY                Required for scanned House and Senate paper OCR
  OPENAI_COMPATIBLE_BASE_URL     Optional; defaults to OpenRouter
  CONGRESSIONAL_DISCLOSURES_MODEL Optional tested model override
`);
}

async function doctor(io: CliIo): Promise<number> {
  const checks = await collectDoctorChecks();
  io.stdout(`${JSON.stringify(checks, null, 2)}\n`);
  return checks.pdftotext && checks.pdftocairo && checks.pdftoppm && checks.tesseract ? 0 : 1;
}

function gigabytes(bytes: number): string {
  return (bytes / 1_000_000_000).toFixed(4);
}

function megabytes(bytes: number): string {
  return (bytes / 1_000_000).toFixed(2);
}

function printDownloadPlan(plan: DatasetDownloadPlan, io: CliIo): void {
  io.stderr(
    `Disk check: ${gigabytes(plan.requiredBytes)} GB (${megabytes(plan.requiredBytes)} MB) required ` +
    `for ${plan.files} files; ${gigabytes(plan.availableBytes)} GB free at ${plan.destination}.\n`,
  );
}

function printSqlitePlan(plan: DatasetSqlitePlan, io: CliIo): void {
  io.stderr(
    `SQLite disk check: up to ${gigabytes(plan.estimatedBytes)} GB (${megabytes(plan.estimatedBytes)} MB) ` +
    `estimated; ${gigabytes(plan.availableBytes)} GB free at ${plan.database}.\n`,
  );
}

function errorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

async function assertExistingDatabaseFile(dbPath: string): Promise<void> {
  let info;
  try {
    info = await stat(dbPath);
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      throw new Error(`Database file not found: ${dbPath}`);
    }
    throw error;
  }
  if (!info.isFile()) {
    throw new Error(`Database path is not a file: ${dbPath}`);
  }
}

async function dispatchCli(args: readonly string[], io: CliIo): Promise<number> {
  if (isHelpRequest(args)) {
    help(io);
    return 0;
  }
  const { command, flags } = parseCliArgs(args);
  if (flags.has("help")) { help(io); return 0; }
  if (command === "doctor") return doctor(io);
  if (command === "download") {
    const year = numberFlag(flags, "year");
    const table = textFlag(flags, "table");
    const sqliteFlag = flags.get("sqlite");
    if (sqliteFlag !== undefined && (table !== undefined || year !== undefined)) {
      throw new Error("--sqlite requires the complete dataset; remove --table and --year");
    }
    const destination = resolve(textFlag(flags, "out", "./congressional-stock-trades") ?? "./congressional-stock-trades");
    const sqlitePath = sqliteFlag === undefined
      ? undefined
      : sqliteFlag === true
        ? resolve(destination, "congressional-disclosures.sqlite")
        : resolve(sqliteFlag);
    const result = await downloadCongressionalDataset({
      destination,
      ...(table ? { table } : {}),
      ...(year !== undefined ? { year } : {}),
      ...(sqlitePath ? {
        onSnapshot: async (snapshot) => {
          const plan = await datasetSqlitePlan(sqlitePath, snapshot);
          printSqlitePlan(plan, io);
          if (!plan.enoughSpace) {
            throw new Error(
              `Insufficient disk space for SQLite: ${gigabytes(plan.estimatedBytes)} GB estimated, ` +
              `${gigabytes(plan.availableBytes)} GB available`,
            );
          }
        },
      } : {}),
      onPlan: (plan) => printDownloadPlan(plan, io),
      onProgress: (message) => io.stderr(`${message}\n`),
    });
    const sqlite = sqliteFlag === undefined ? undefined : await materializeCongressionalDatasetSqlite({
      datasetDirectory: destination,
      databasePath: sqlitePath ?? resolve(destination, "congressional-disclosures.sqlite"),
      snapshot: result.snapshot,
      onProgress: (message) => io.stderr(`${message}\n`),
    });
    io.stdout(`${JSON.stringify({
      dataset: result.dataset,
      destination: result.destination,
      generatedAt: result.generatedAt,
      downloadedFiles: result.downloadedFiles,
      reusedFiles: result.reusedFiles,
      downloadedBytes: result.bytes,
      ...(sqlite ? { sqlite } : {}),
    }, null, 2)}\n`);
    return 0;
  }

  const dbPath = resolve(textFlag(flags, "db", "./congressional-disclosures.sqlite") ?? "./congressional-disclosures.sqlite");
  if (command === "status" || command === "audit") {
    await assertExistingDatabaseFile(dbPath);
    const repository = new SQLitePoliticalRepository(dbPath);
    try {
      if (command === "status") {
        const counts = await repository.counts();
        io.stdout(`${JSON.stringify({
          database: dbPath,
          ...counts,
        }, null, 2)}\n`);
        return 0;
      }
      const report = await auditPoliticalRepository(repository);
      io.stdout(`${JSON.stringify(report, null, 2)}\n`);
      return report.passed ? 0 : 1;
    } finally {
      await repository.close();
    }
  }

  const currentYear = new Date().getUTCFullYear();
  const sinceYear = numberFlag(flags, "since", currentYear);
  const year = numberFlag(flags, "year");
  if (sinceYear === undefined) throw new Error("--since is required");
  const chamber = textFlag(flags, "chamber", "both");
  const senateFirefoxPath = textFlag(flags, "firefox-path");
  if (chamber !== "house" && chamber !== "senate" && chamber !== "both") throw new Error("--chamber must be house, senate, or both");
  const cacheRoot = resolve(textFlag(flags, "cache-dir", "./.congressional-disclosures") ?? "./.congressional-disclosures");
  const legislatorsCommit = textFlag(flags, "legislators-commit");
  const ocrModel = textFlag(flags, "ocr-model");
  const maxFilings = numberFlag(flags, "max-filings");
  const model = textFlag(flags, "model", process.env.CONGRESSIONAL_DISCLOSURES_MODEL ?? "google/gemini-3.1-flash-lite")
    ?? "google/gemini-3.1-flash-lite";
  const acceptSenateTerms = flags.has("accept-senate-terms");
  const dryRun = flags.has("dry-run");

  const repository = new SQLitePoliticalRepository(dbPath);
  try {
    const cache = new LocalCache(cacheRoot);
    const legislators = await loadLegislators({
      cacheDir: resolve(cacheRoot, "legislators"),
      ...(legislatorsCommit ? { commit: legislatorsCommit } : {}),
    });
    io.stderr(`[identity] congress-legislators ${legislators.commit} (${legislators.legislators.length} people)\n`);
    const resolver = new MemberResolver(legislators);
    const openRouterKey = process.env.OPENROUTER_API_KEY;
    const mistralKey = process.env.MISTRAL_API_KEY;
    const completion = openRouterKey ? new OpenAiCompatibleCompletionClient({
      apiKey: openRouterKey, cache,
      ...(process.env.OPENAI_COMPATIBLE_BASE_URL ? { baseUrl: process.env.OPENAI_COMPATIBLE_BASE_URL } : {}),
    }) : undefined;
    const ocr = mistralKey ? new MistralOcrClient({
      apiKey: mistralKey, cache,
      ...(ocrModel ? { model: ocrModel } : {}),
    }) : undefined;
    const summary = await syncPoliticalDisclosures({
      repository, resolver, cache, sinceYear, chamber, model,
      ...(year !== undefined ? { year } : {}),
      ...(completion ? { completion } : {}),
      ...(ocr ? { ocr } : {}),
      ...(maxFilings !== undefined ? { maxFilings } : {}),
      acceptSenateTerms,
      ...(senateFirefoxPath ? { senateFirefoxPath } : {}),
      dryRun,
      onProgress: (progress) => io.stderr(`[${progress.chamber}] ${progress.docId ? `${progress.docId} ` : ""}${progress.message}\n`),
    });
    io.stdout(`${JSON.stringify(summary, null, 2)}\n`);
    return summary.audit?.passed === false ? 1 : 0;
  } finally {
    await repository.close();
  }
}

export async function runCli(args: readonly string[], io: CliIo = DEFAULT_IO): Promise<number> {
  try {
    return await dispatchCli(args, io);
  } catch (error: unknown) {
    io.stderr(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

if (require.main === module) {
  void runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
