import { identifiedLake } from "../../tests/helpers";
import { buildPoliticalTradeEvents } from "../events";
import { houseFilingRows, senateElectronicFilingRows, senatePaperFilingRows } from "../normalize";
import type { PoliticalTradeEventRow } from "../types";
import {
  amendedReport,
  amendedTransactions,
  initialReport,
  initialTransactions,
  initialTransaction,
} from "./fixtures/senateOptionAmendment";

function asOf(events: readonly PoliticalTradeEventRow[], timestamp: Date): PoliticalTradeEventRow[] {
  return events.filter(
    (event) => event.availableAt <= timestamp && (event.supersededAt === null || event.supersededAt > timestamp),
  );
}

describe("lake normalization golden cases", () => {
  test("preserves a spouse-owned option partial sale and versions its amendment", () => {
    const initial = senateElectronicFilingRows(initialReport, initialTransactions);
    const amended = senateElectronicFilingRows(amendedReport, amendedTransactions);

    expect(initial.trades).toEqual([
      expect.objectContaining({
        owner: "spouse",
        action: "sale",
        partialSale: true,
        assetTypeLabel: "Stock Option",
        printedTicker: "NVDA",
        resolvedTicker: null,
        resolutionStatus: "printed",
        amountLow: 50_001,
        amountHigh: 100_000,
      }),
    ]);
    expect(amended.filing).toMatchObject({
      amendedReportDate: "2024-06-10",
      reportDate: "2024-06-10",
    });
    expect(amended.trades[0]).toMatchObject({
      filingStatus: "Amended",
      amountLow: 100_001,
      amountHigh: 250_000,
    });

    const lake = identifiedLake([initial.filing, amended.filing], [...initial.trades, ...amended.trades]);
    const events = buildPoliticalTradeEvents(lake.trades, lake.filings);
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({
      version: 1,
      owner: "spouse",
      partialSale: true,
      ticker: "NVDA",
      comment: "50 NVDA Dec 2024 $120 calls; partial sale",
      amountLow: 50_001,
      amountHigh: 100_000,
      supersededAt: amended.filing.availableAt,
    });
    expect(events[1]).toMatchObject({
      eventId: events[0]?.eventId,
      version: 2,
      comment: "50 NVDA Dec 2024 $120 calls; corrected amount range",
      amountLow: 100_001,
      amountHigh: 250_000,
      firstAvailableAt: initial.filing.availableAt,
      availableAt: amended.filing.availableAt,
      supersededAt: null,
    });
  });

  test("an amendment public the same instant replaces the version instead of hiding it", () => {
    // A version with supersededAt == availableAt can never be read: a
    // point-in-time query wants `availableAt <= as_of AND supersededAt > as_of`
    // and no date satisfies both. Two such rows shipped to the published lake,
    // one of them a Tuberville trade, and the trade became invisible entirely
    // because it had no other version.
    const initial = senateElectronicFilingRows(initialReport, initialTransactions);
    const amended = senateElectronicFilingRows(amendedReport, amendedTransactions);
    const when = initial.filing.availableAt;
    const sameInstant = { ...amended.filing, availableAt: when };
    const sameInstantTrades = amended.trades.map((trade) => ({ ...trade, availableAt: when }));

    const lake = identifiedLake(
      [initial.filing, sameInstant],
      [...initial.trades, ...sameInstantTrades],
    );
    const events = buildPoliticalTradeEvents(lake.trades, lake.filings);

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      version: 1,
      availableAt: when,
      supersededAt: null,
      amountLow: 100_001,
      amountHigh: 250_000,
    });
    for (const event of events) {
      expect(event.supersededAt === null || event.supersededAt > event.availableAt).toBe(true);
    }
  });

  test("versions a comment-only amendment so option strike corrections are point-in-time visible", () => {
    const initial = senateElectronicFilingRows(initialReport, initialTransactions);
    const commentAmended = senateElectronicFilingRows(amendedReport, [{
      ...initialTransaction,
      comment: "50 NVDA Dec 2024 $125 calls; partial sale",
    }]);

    const lake = identifiedLake(
      [initial.filing, commentAmended.filing],
      [...initial.trades, ...commentAmended.trades],
    );
    const events = buildPoliticalTradeEvents(lake.trades, lake.filings);

    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({
      version: 1,
      comment: "50 NVDA Dec 2024 $120 calls; partial sale",
      availableAt: initial.filing.availableAt,
      supersededAt: commentAmended.filing.availableAt,
    });
    expect(events[1]).toMatchObject({
      eventId: events[0]?.eventId,
      version: 2,
      comment: "50 NVDA Dec 2024 $125 calls; partial sale",
      firstAvailableAt: initial.filing.availableAt,
      availableAt: commentAmended.filing.availableAt,
      supersededAt: null,
    });

    const beforeAmendment = new Date(commentAmended.filing.availableAt.getTime() - 1_000);
    const afterAmendment = new Date(commentAmended.filing.availableAt.getTime() + 1_000);
    expect(asOf(events, beforeAmendment).map((event) => event.comment)).toEqual([
      "50 NVDA Dec 2024 $120 calls; partial sale",
    ]);
    expect(asOf(events, afterAmendment).map((event) => event.comment)).toEqual([
      "50 NVDA Dec 2024 $125 calls; partial sale",
    ]);
  });

  test("still deduplicates an unchanged repeat (or whitespace-only comment change) on an amendment", () => {
    const initial = senateElectronicFilingRows(initialReport, initialTransactions);
    const repeated = senateElectronicFilingRows(amendedReport, [{
      ...initialTransaction,
      comment: "  50 NVDA  Dec 2024 $120 calls; partial sale  ",
    }]);

    const lake = identifiedLake([initial.filing, repeated.filing], [...initial.trades, ...repeated.trades]);
    const events = buildPoliticalTradeEvents(lake.trades, lake.filings);

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      version: 1,
      comment: "50 NVDA Dec 2024 $120 calls; partial sale",
      supersededAt: null,
    });
    expect(JSON.parse(events[0]!.contributorRowIds)).toEqual([
      `${initial.filing.docId}:0`,
      `${repeated.filing.docId}:0`,
    ]);
  });

  test("matches an exact transaction before a one-field correction when two same-ticker options differ by amount", () => {
    const firstTrade = {
      ...initialTransaction,
      rowNumber: 1,
      amount: "$15,001 - $50,000",
      comment: "25 NVDA Dec 2024 $90 calls; partial sale",
    };
    const secondTrade = {
      ...initialTransaction,
      rowNumber: 2,
      amount: "$50,001 - $100,000",
      comment: "50 NVDA Dec 2024 $120 calls; partial sale",
    };
    const initial = senateElectronicFilingRows(initialReport, [firstTrade, secondTrade]);
    const commentAmended = senateElectronicFilingRows(amendedReport, [{
      ...secondTrade,
      rowNumber: 1,
      comment: "50 NVDA Dec 2024 $125 calls; partial sale",
    }]);

    const lake = identifiedLake(
      [initial.filing, commentAmended.filing],
      [...initial.trades, ...commentAmended.trades],
    );
    const events = buildPoliticalTradeEvents(lake.trades, lake.filings);

    expect(events).toHaveLength(3);
    const firstEventVersions = events.filter((event) => event.eventId === `senate:${initialReport.reportId}:0`);
    const secondEventVersions = events.filter((event) => event.eventId === `senate:${initialReport.reportId}:1`);

    expect(firstEventVersions).toHaveLength(1);
    expect(firstEventVersions[0]).toMatchObject({
      version: 1,
      amountLow: 15_001,
      amountHigh: 50_000,
      comment: "25 NVDA Dec 2024 $90 calls; partial sale",
      supersededAt: null,
    });

    expect(secondEventVersions).toHaveLength(2);
    expect(secondEventVersions[0]).toMatchObject({
      version: 1,
      amountLow: 50_001,
      amountHigh: 100_000,
      comment: "50 NVDA Dec 2024 $120 calls; partial sale",
      supersededAt: commentAmended.filing.availableAt,
    });
    expect(secondEventVersions[1]).toMatchObject({
      version: 2,
      amountLow: 50_001,
      amountHigh: 100_000,
      comment: "50 NVDA Dec 2024 $125 calls; partial sale",
      supersededAt: null,
    });
  });

  test("preserves changed terms on an unnumbered Senate (Amendment) and avoids swallowing ambiguous matches", () => {
    const unnumberedAmendment = {
      ...amendedReport,
      reportId: "33333333-3333-4333-8333-333333333333",
      reportTitle: "Periodic Transaction Report for 06/10/2024 (Amendment)",
    };

    // Unambiguous single prior match: should version $120 -> $125.
    const initial = senateElectronicFilingRows(initialReport, initialTransactions);
    const amended = senateElectronicFilingRows(unnumberedAmendment, [{
      ...initialTransaction,
      comment: "50 NVDA Dec 2024 $125 calls; partial sale",
    }]);
    expect(amended.filing.amendedReportDate).toBeNull();
    expect(amended.trades[0]?.filingStatus).toBe("Amended");

    const singleLake = identifiedLake([initial.filing, amended.filing], [...initial.trades, ...amended.trades]);
    const singleEvents = buildPoliticalTradeEvents(singleLake.trades, singleLake.filings);
    expect(singleEvents).toHaveLength(2);
    expect(singleEvents[0]).toMatchObject({
      version: 1,
      comment: "50 NVDA Dec 2024 $120 calls; partial sale",
      supersededAt: amended.filing.availableAt,
    });
    expect(singleEvents[1]).toMatchObject({
      eventId: singleEvents[0]?.eventId,
      version: 2,
      comment: "50 NVDA Dec 2024 $125 calls; partial sale",
      supersededAt: null,
    });

    // Ambiguous multi-candidate match: two identical-role prior trades ($120 and $140).
    // Preserve the $125 observation separately instead of swallowing it as a repeat.
    const multiInitial = senateElectronicFilingRows(initialReport, [
      initialTransaction,
      {
        ...initialTransaction,
        rowNumber: 2,
        comment: "50 NVDA Dec 2024 $140 calls; partial sale",
      },
    ]);
    const multiLake = identifiedLake(
      [multiInitial.filing, amended.filing],
      [...multiInitial.trades, ...amended.trades],
    );
    const multiEvents = buildPoliticalTradeEvents(multiLake.trades, multiLake.filings);
    expect(multiEvents).toHaveLength(3);
    expect(multiEvents.map((event) => event.comment)).toEqual([
      "50 NVDA Dec 2024 $120 calls; partial sale",
      "50 NVDA Dec 2024 $140 calls; partial sale",
      "50 NVDA Dec 2024 $125 calls; partial sale",
    ]);
  });

  test("surfaces dropped misdated rows instead of silently returning clean ok", () => {
    const misdatedSenate = senateElectronicFilingRows(initialReport, [
      initialTransaction,
      { ...initialTransaction, rowNumber: 2, transactionDate: "06/25/2024" },
    ]);
    expect(misdatedSenate.trades).toHaveLength(1);
    expect(misdatedSenate.dropped).toEqual([
      `${initialReport.reportId}#1 transactionDate 2024-06-25 rejected`,
    ]);
    expect(misdatedSenate.filing.extractionStatus).toBe("ok");
    expect(misdatedSenate.filing.failureReason).toContain("transactionDate 2024-06-25 rejected");

    const source = {
      sourceUrl: "https://disclosures-clerk.house.gov/public_disc/ptr-pdfs/2024/20018253.pdf",
      rawArchiveKey: "raw/house/20018253.pdf",
      rawSha256: "3".repeat(64),
    };
    const extractionResult = {
      sourceId: "20018253",
      rows: [
        {
          transaction_type_code: "P",
          owner: "self",
          partial_sale: false,
          asset_description: "Apple Inc.",
          amount_bracket: "$1,001 - $15,000",
          amount_category: "$1,001 - $15,000",
          ticker: "AAPL",
          transaction_date_iso: "2024-06-10",
          notification_date_iso: "2099-01-01",
        },
        {
          transaction_type_code: "S",
          owner: "self",
          partial_sale: false,
          asset_description: "NVIDIA Corp.",
          amount_bracket: "$15,001 - $50,000",
          amount_category: "$15,001 - $50,000",
          ticker: "NVDA",
          transaction_date_iso: "2024-07-01",
          notification_date_iso: null,
        },
      ],
      noTransactionsStatement: null,
      amendedReportDate: null,
      amendedReportDateIso: null,
      nonTransactionRows: [],
      continuationRows: [],
      invalidRowIndexes: [],
      reviewRowIndexes: [],
      error: null,
    };

    const house = houseFilingRows(
      {
        indexYear: 2024, prefix: "Hon.", last: "Example", first: "Jamie", suffix: "",
        filingType: "P", stateDistrict: "CA12", filingDate: "06/15/2024", docId: "20018253",
      },
      source,
      {
        result: extractionResult,
        parseMethod: "text",
        model: "test-model",
        contractVersion: "v1",
        ocrArchiveKey: null,
        processedAt: new Date("2024-06-16T12:00:00.000Z"),
      },
    );
    expect(house.trades).toHaveLength(1);
    expect(house.trades[0]?.notificationDate).toBeNull();
    expect(house.dropped).toEqual([
      "20018253#0 notificationDate 2099-01-01 nulled",
      "20018253#1 transactionDate 2024-07-01 rejected",
    ]);
    expect(house.filing.failureReason).toContain("20018253#1 transactionDate 2024-07-01 rejected");

    const senatePaper = senatePaperFilingRows(initialReport, {
      result: extractionResult,
      model: "test-model",
      contractVersion: "v1",
      ocrArchiveKey: null,
    });
    expect(senatePaper.trades).toHaveLength(1);
    expect(senatePaper.dropped).toEqual([
      `${initialReport.reportId}#0 notificationDate 2099-01-01 nulled`,
      `${initialReport.reportId}#1 transactionDate 2024-07-01 rejected`,
    ]);
    expect(senatePaper.filing.failureReason).toContain("transactionDate 2024-07-01 rejected");

    const clean = senateElectronicFilingRows(initialReport, initialTransactions);
    expect(clean.dropped).toEqual([]);
    expect(clean.filing.failureReason).toBeNull();
  });
});
