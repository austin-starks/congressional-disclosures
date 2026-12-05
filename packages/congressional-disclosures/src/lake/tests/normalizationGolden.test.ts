import { filingRowsFixture, identifiedLake } from "../../tests/helpers";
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

  test("same-day House original and amendment with shared sourceTransactionId orders original before amendment even when amendment docId sorts earlier", () => {
    const sameDay = new Date("2024-06-16T03:59:59.999Z");
    const original = filingRowsFixture({
      filing: {
        docId: "20019999",
        filingDate: "2024-06-15",
        availableAt: sameDay,
        amendedReportDate: null,
      },
      trades: [{
        sourceTransactionId: "TX-42",
        filingStatus: "New",
        printedTicker: "NVDA",
        amountBracket: "$50,001 - $100,000",
        amountLow: 50_001,
        amountHigh: 100_000,
        comment: "original terms",
      }],
    });
    const amendment = filingRowsFixture({
      filing: {
        docId: "20010001",
        filingDate: "2024-06-15",
        availableAt: sameDay,
        amendedReportDate: "2024-06-15",
      },
      trades: [{
        sourceTransactionId: "TX-42",
        filingStatus: "Amended",
        printedTicker: "NVDA",
        amountBracket: "$100,001 - $250,000",
        amountLow: 100_001,
        amountHigh: 250_000,
        comment: "amended terms",
      }],
    });

    const lake = identifiedLake(
      [amendment.filing, original.filing],
      [...amendment.trades, ...original.trades],
    );
    const events = buildPoliticalTradeEvents(lake.trades, lake.filings);

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      version: 1,
      sourceDocId: "20010001",
      sourceTransactionId: "TX-42",
      amountLow: 100_001,
      amountHigh: 250_000,
      comment: "amended terms",
      availableAt: sameDay,
      supersededAt: null,
    });
  });

  test("same-day Senate original and amendment orders original before amendment even when amendment UUID sorts earlier", () => {
    const sameDayOriginal = {
      ...initialReport,
      reportId: "ffffffff-ffff-4fff-8fff-ffffffffffff",
      submittedDate: "06/10/2024",
    };
    const sameDayAmendment = {
      ...amendedReport,
      reportId: "00000000-0000-4000-8000-000000000000",
      submittedDate: "06/10/2024",
    };
    const original = senateElectronicFilingRows(sameDayOriginal, initialTransactions);
    const amendment = senateElectronicFilingRows(sameDayAmendment, amendedTransactions);
    expect(original.filing.availableAt.getTime()).toBe(amendment.filing.availableAt.getTime());

    const lake = identifiedLake(
      [amendment.filing, original.filing],
      [...amendment.trades, ...original.trades],
    );
    const events = buildPoliticalTradeEvents(lake.trades, lake.filings);

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      version: 1,
      sourceDocId: sameDayAmendment.reportId,
      amountLow: 100_001,
      amountHigh: 250_000,
      comment: "50 NVDA Dec 2024 $120 calls; corrected amount range",
      supersededAt: null,
    });
  });

  test("guards the byId path so a stale original arriving after an amendment never overwrites or duplicates it", () => {
    const earlierAmendment = filingRowsFixture({
      filing: {
        docId: "20010001",
        filingDate: "2024-06-15",
        availableAt: new Date("2024-06-16T03:59:59.999Z"),
        amendedReportDate: "2024-06-14",
      },
      trades: [{
        sourceTransactionId: "TX-99",
        filingStatus: "Amended",
        printedTicker: "AAPL",
        amountBracket: "$100,001 - $250,000",
        amountLow: 100_001,
        amountHigh: 250_000,
        comment: "authoritative amended value",
      }],
    });
    const staleOriginal = filingRowsFixture({
      filing: {
        docId: "20019999",
        filingDate: "2024-06-16",
        availableAt: new Date("2024-06-17T03:59:59.999Z"),
        amendedReportDate: null,
      },
      trades: [{
        sourceTransactionId: "TX-99",
        filingStatus: "New",
        printedTicker: "AAPL",
        amountBracket: "$50,001 - $100,000",
        amountLow: 50_001,
        amountHigh: 100_000,
        comment: "stale original value",
      }],
    });

    const lake = identifiedLake(
      [earlierAmendment.filing, staleOriginal.filing],
      [...earlierAmendment.trades, ...staleOriginal.trades],
    );
    const events = buildPoliticalTradeEvents(lake.trades, lake.filings);

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      version: 1,
      sourceDocId: "20010001",
      amountLow: 100_001,
      amountHigh: 250_000,
      comment: "authoritative amended value",
      supersededAt: null,
    });
  });

  test("formal amendment fixing a ticker typo (APPL -> AAPL) supersedes the prior event without double-counting", () => {
    const original = filingRowsFixture({
      filing: {
        docId: "20020001",
        filingDate: "2024-06-10",
        availableAt: new Date("2024-06-11T03:59:59.999Z"),
        amendedReportDate: null,
      },
      trades: [
        {
          printedTicker: "APPL",
          assetDescription: "Apple Inc. Common Stock",
          transactionDate: "2024-06-05",
          action: "purchase",
          owner: "spouse",
          amountBracket: "$50,001 - $100,000",
          amountLow: 50_001,
          amountHigh: 100_000,
        },
        {
          printedTicker: "MSFT",
          assetDescription: "Microsoft Corp.",
          transactionDate: "2024-06-05",
          action: "purchase",
          owner: "spouse",
          amountBracket: "$50,001 - $100,000",
          amountLow: 50_001,
          amountHigh: 100_000,
        },
      ],
    });
    const amendment = filingRowsFixture({
      filing: {
        docId: "20020002",
        filingDate: "2024-06-15",
        availableAt: new Date("2024-06-16T03:59:59.999Z"),
        amendedReportDate: "2024-06-10",
      },
      trades: [
        {
          printedTicker: "AAPL",
          assetDescription: "Apple Inc. Common Stock",
          transactionDate: "2024-06-05",
          action: "purchase",
          owner: "spouse",
          amountBracket: "$50,001 - $100,000",
          amountLow: 50_001,
          amountHigh: 100_000,
          filingStatus: "Amended",
        },
        {
          printedTicker: "MSFT",
          assetDescription: "Microsoft Corp.",
          transactionDate: "2024-06-05",
          action: "purchase",
          owner: "spouse",
          amountBracket: "$50,001 - $100,000",
          amountLow: 50_001,
          amountHigh: 100_000,
          filingStatus: "New",
        },
      ],
    });

    const lake = identifiedLake(
      [original.filing, amendment.filing],
      [...original.trades, ...amendment.trades],
    );
    const events = buildPoliticalTradeEvents(lake.trades, lake.filings);
    const active = events.filter((event) => event.supersededAt === null);

    expect(active).toHaveLength(2);
    expect(active.map((event) => event.ticker).sort()).toEqual(["AAPL", "MSFT"]);
    const applVersions = events.filter((event) => event.eventId === "house:20020001:0");
    expect(applVersions).toHaveLength(2);
    expect(applVersions[0]).toMatchObject({ version: 1, ticker: "APPL", supersededAt: amendment.filing.availableAt });
    expect(applVersions[1]).toMatchObject({ version: 2, ticker: "AAPL", supersededAt: null });
  });

  test("unnumbered Senate amendments supersede prior events when changing amount, date, action, owner, or partialSale", () => {
    const cases: Array<{
      name: string;
      change: Partial<typeof initialTransaction>;
      expected: Partial<PoliticalTradeEventRow>;
    }> = [
      {
        name: "amount",
        change: { amount: "$100,001 - $250,000" },
        expected: { amountLow: 100_001, amountHigh: 250_000 },
      },
      {
        name: "transactionDate",
        change: { transactionDate: "06/04/2024" },
        expected: { transactionDate: "2024-06-04" },
      },
      {
        name: "action",
        change: { transactionType: "Purchase" },
        expected: { action: "purchase", partialSale: false },
      },
      {
        name: "owner",
        change: { owner: "Self" },
        expected: { owner: "self" },
      },
      {
        name: "partialSale",
        change: { transactionType: "Sale (Full)" },
        expected: { action: "sale", partialSale: false },
      },
    ];

    for (const testCase of cases) {
      const unnumberedAmendment = {
        ...amendedReport,
        reportId: `44444444-4444-4444-8444-44444444444${cases.indexOf(testCase)}`,
        reportTitle: "Periodic Transaction Report for 06/10/2024 (Amendment)",
      };
      const initial = senateElectronicFilingRows(initialReport, [initialTransaction]);
      const amended = senateElectronicFilingRows(unnumberedAmendment, [{
        ...initialTransaction,
        ...testCase.change,
      }]);
      expect(amended.filing.amendedReportDate).toBeNull();
      expect(amended.trades[0]?.filingStatus).toBe("Amended");

      const lake = identifiedLake([initial.filing, amended.filing], [...initial.trades, ...amended.trades]);
      const events = buildPoliticalTradeEvents(lake.trades, lake.filings);
      const active = events.filter((event) => event.supersededAt === null);

      expect(active).toHaveLength(1);
      expect(events).toHaveLength(2);
      expect(events[0]).toMatchObject({ version: 1, supersededAt: amended.filing.availableAt });
      expect(events[1]).toMatchObject({
        eventId: events[0]?.eventId,
        version: 2,
        supersededAt: null,
        ...testCase.expected,
      });
    }
  });

  test("Pelosi AMZN (20015042 -> 20016961) deterministically supersedes two identical prior trades 1-to-1 without double-counting", () => {
    const amznBase = {
      printedTicker: "AMZN",
      assetDescription: "Amazon.com, Inc. - Call Option",
      transactionDate: "2020-01-16",
      action: "purchase" as const,
      owner: "spouse" as const,
      amountBracket: "$500,001 - $1,000,000",
      amountLow: 500_001,
      amountHigh: 1_000_000,
      comment: "20 call options with a strike price of $1,600 and an expiration date of 1/15/21",
    };
    const original = filingRowsFixture({
      filing: {
        docId: "20015042",
        filingDate: "2020-02-21",
        availableAt: new Date("2020-02-22T04:59:59.999Z"),
        amendedReportDate: null,
      },
      trades: [amznBase, amznBase],
    });
    const amendment = filingRowsFixture({
      filing: {
        docId: "20016961",
        filingDate: "2020-08-21",
        availableAt: new Date("2020-08-22T03:59:59.999Z"),
        amendedReportDate: "2020-02-21",
      },
      trades: [
        {
          ...amznBase,
          amountBracket: "$1,000,001 - $5,000,000",
          amountLow: 1_000_001,
          amountHigh: 5_000_000,
          filingStatus: "Amended",
        },
        {
          ...amznBase,
          amountBracket: "$1,000,001 - $5,000,000",
          amountLow: 1_000_001,
          amountHigh: 5_000_000,
          filingStatus: "Amended",
        },
      ],
    });

    const lake = identifiedLake(
      [original.filing, amendment.filing],
      [...original.trades, ...amendment.trades],
    );
    const events = buildPoliticalTradeEvents(lake.trades, lake.filings);
    const active = events.filter((event) => event.supersededAt === null);

    expect(active).toHaveLength(2);
    expect(events).toHaveLength(4);
    expect(events.filter((event) => event.eventId === "house:20015042:0")).toMatchObject([
      { version: 1, amountLow: 500_001, supersededAt: amendment.filing.availableAt },
      { version: 2, amountLow: 1_000_001, sourceDocId: "20016961", sourceRowIndex: 0, supersededAt: null },
    ]);
    expect(events.filter((event) => event.eventId === "house:20015042:1")).toMatchObject([
      { version: 1, amountLow: 500_001, supersededAt: amendment.filing.availableAt },
      { version: 2, amountLow: 1_000_001, sourceDocId: "20016961", sourceRowIndex: 1, supersededAt: null },
    ]);
  });

  test("AB (20018011/20018355 -> 20018539) deterministically supersedes two prior trades across chained amendments without double-counting", () => {
    const abBase = {
      printedTicker: "AB",
      assetDescription: "AllianceBernstein Holding L.P.",
      transactionDate: "2021-01-21",
      action: "purchase" as const,
      owner: "spouse" as const,
      amountBracket: "$250,001 - $500,000",
      amountLow: 250_001,
      amountHigh: 500_000,
      comment: "Purchased 10,000 units",
    };
    const first = filingRowsFixture({
      filing: {
        docId: "20018011",
        filingDate: "2021-01-25",
        availableAt: new Date("2021-01-26T04:59:59.999Z"),
        amendedReportDate: null,
      },
      trades: [abBase, abBase],
    });
    const second = filingRowsFixture({
      filing: {
        docId: "20018355",
        filingDate: "2021-03-19",
        availableAt: new Date("2021-03-20T03:59:59.999Z"),
        amendedReportDate: "2021-01-25",
      },
      trades: [
        { ...abBase, comment: "Purchased 10,000 units (revised)", filingStatus: "Amended" },
        { ...abBase, comment: "Purchased 10,000 units (revised)", filingStatus: "Amended" },
      ],
    });
    const third = filingRowsFixture({
      filing: {
        docId: "20018539",
        filingDate: "2021-04-12",
        availableAt: new Date("2021-04-13T03:59:59.999Z"),
        amendedReportDate: "2021-03-19",
      },
      trades: [
        {
          ...abBase,
          amountBracket: "$500,001 - $1,000,000",
          amountLow: 500_001,
          amountHigh: 1_000_000,
          comment: "Purchased 10,000 units (revised)",
          filingStatus: "Amended",
        },
        {
          ...abBase,
          amountBracket: "$500,001 - $1,000,000",
          amountLow: 500_001,
          amountHigh: 1_000_000,
          comment: "Purchased 10,000 units (revised)",
          filingStatus: "Amended",
        },
      ],
    });

    const lake = identifiedLake(
      [first.filing, second.filing, third.filing],
      [...first.trades, ...second.trades, ...third.trades],
    );
    const events = buildPoliticalTradeEvents(lake.trades, lake.filings);
    const active = events.filter((event) => event.supersededAt === null);

    expect(active).toHaveLength(2);
    expect(events).toHaveLength(6);
    expect(events.filter((event) => event.eventId === "house:20018011:0")).toMatchObject([
      { version: 1, amountLow: 250_001, supersededAt: second.filing.availableAt },
      { version: 2, amountLow: 250_001, sourceDocId: "20018355", supersededAt: third.filing.availableAt },
      { version: 3, amountLow: 500_001, sourceDocId: "20018539", sourceRowIndex: 0, supersededAt: null },
    ]);
    expect(events.filter((event) => event.eventId === "house:20018011:1")).toMatchObject([
      { version: 1, amountLow: 250_001, supersededAt: second.filing.availableAt },
      { version: 2, amountLow: 250_001, sourceDocId: "20018355", supersededAt: third.filing.availableAt },
      { version: 3, amountLow: 500_001, sourceDocId: "20018539", sourceRowIndex: 1, supersededAt: null },
    ]);
  });
});
