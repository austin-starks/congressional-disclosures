import {
  isIsoCalendarDate,
  isValidPtrRow,
  ptrRowNeedsReview,
  type PtrDocumentResult,
  type PtrRowWindow,
} from "./ptrExtraction";
import { ocrCoverageError } from "./ptrRowCoverage";

/**
 * Consensus over independent extraction reads. Misreads on scanned forms are random, so a
 * second independent read removes them where prompt tuning cannot: two reads that agree
 * on every row-defining field are accepted, further reads run while a document stays
 * undecided, and a document no two reads agree on fails for a later retry.
 *
 * Fields are compared by exact equality on constrained values the model stated; asset
 * names are excluded because OCR spells them differently. A row window may be decided
 * transaction by transaction, but agreement is always whole-row: voting field by field
 * accepted wrong rows (designs/2026-09-14-political-disclosure-lake.md).
 */
export type PtrReadMap = ReadonlyMap<string, PtrDocumentResult>;

export interface PtrConsensusDecision {
  id: string;
  /** "agreed" on the first two reads, "arbitrated" by a third (as a whole read or row by row), or "failed". */
  outcome: "agreed" | "arbitrated" | "failed";
  result: PtrDocumentResult;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function normalizedDescription(value: unknown): string | null {
  const raw = text(value);
  return raw === null ? null : raw.replace(/\s+/g, " ").toLowerCase();
}

/** The row fields two reads must agree on, in the order `ptrRowSignatureFields` returns them. */
export const PTR_ROW_SIGNATURE_FIELDS = [
  "transaction_type_code",
  "transaction_date_iso",
  "notification_date_iso",
  "amount_low",
  "amount_high",
  "ticker",
  "asset_type_code",
  "owner",
  "partial_sale",
  "source_transaction_id",
  "filing_status",
  "transaction_description",
  "ocr_rows",
] as const;

export function ptrRowSignatureFields(row: Record<string, unknown>): unknown[] {
  const cited = Array.isArray(row.ocr_rows)
    ? row.ocr_rows.filter((value): value is number => Number.isInteger(value)).sort((a, b) => a - b)
    : [];
  return [
    text(row.transaction_type_code),
    isIsoCalendarDate(row.transaction_date_iso) ? row.transaction_date_iso : null,
    isIsoCalendarDate(row.notification_date_iso) ? row.notification_date_iso : null,
    typeof row.amount_low === "number" ? row.amount_low : null,
    typeof row.amount_high === "number" ? row.amount_high : null,
    text(row.ticker),
    text(row.asset_type_code),
    typeof row.owner === "string" ? row.owner : null,
    typeof row.partial_sale === "boolean" ? row.partial_sale : null,
    text(row.source_transaction_id),
    text(row.filing_status)?.toLowerCase() ?? null,
    normalizedDescription(row.transaction_description),
    cited,
  ];
}

function rowSignature(row: Record<string, unknown>): string {
  return JSON.stringify(ptrRowSignatureFields(row));
}

function amendedReportDateKey(result: PtrDocumentResult): string | null {
  if (isIsoCalendarDate(result.amendedReportDateIso)) return result.amendedReportDateIso;
  return text(result.amendedReportDate);
}

/** Order-sensitive signature of a read; a failed read has none. */
export function ptrDocumentSignature(result: PtrDocumentResult): string | null {
  if (result.error) return null;
  return JSON.stringify({
    empty: result.rows.length === 0 && Boolean(result.noTransactionsStatement),
    amendedReportDate: amendedReportDateKey(result),
    rows: result.rows.map(rowSignature),
    nonTransactionRows: [...result.nonTransactionRows].sort((a, b) => a - b),
    continuationRows: [...result.continuationRows].sort((a, b) => a - b),
  });
}

export function readsAgree(left: PtrDocumentResult | undefined, right: PtrDocumentResult | undefined): boolean {
  if (!left || !right) return false;
  const signature = ptrDocumentSignature(left);
  return signature !== null && signature === ptrDocumentSignature(right);
}

/** Ids whose first two reads disagree or are missing, and so need a third read. */
export function idsNeedingThirdRead(ids: readonly string[], first: PtrReadMap, second: PtrReadMap): string[] {
  return ids.filter((id) => !readsAgree(first.get(id), second.get(id)));
}

export function failedPtrResult(id: string, reason: string): PtrDocumentResult {
  return {
    sourceId: id,
    rows: [],
    noTransactionsStatement: null,
    amendedReportDate: null,
    amendedReportDateIso: null,
    nonTransactionRows: [],
    continuationRows: [],
    invalidRowIndexes: [],
    reviewRowIndexes: [],
    error: reason,
  };
}

function countValues(values: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return counts;
}

/** The first OCR row label a transaction cites; past every label when it cites none. */
export function firstCitedRow(row: Record<string, unknown>): number {
  const cited = ptrRowSignatureFields(row)[PTR_ROW_SIGNATURE_FIELDS.length - 1];
  return Array.isArray(cited) && cited.length > 0 ? Number(cited[0]) : Number.MAX_SAFE_INTEGER;
}

function citedOcrRows(row: Record<string, unknown>): number[] {
  return Array.isArray(row.ocr_rows)
    ? [...new Set(row.ocr_rows.filter((value): value is number => Number.isInteger(value)))].sort((a, b) => a - b)
    : [];
}

/** Preserve non-empty option/comment descriptions from an agreeing peer read when the primary omitted them. */
function mergeAgreedRow(primary: Record<string, unknown>, peer: Record<string, unknown>): Record<string, unknown> {
  if (text(primary.transaction_description) !== null) return primary;
  if (text(peer.transaction_description) === null) return primary;
  return { ...primary, transaction_description: peer.transaction_description };
}

function mergeAgreedDocument(primary: PtrDocumentResult, peers: readonly PtrDocumentResult[]): PtrDocumentResult {
  let changed = false;
  const rows = primary.rows.map((row, index) => {
    let merged = row;
    for (const peer of peers) {
      const peerRow = peer.rows[index];
      if (!peerRow) continue;
      const next = mergeAgreedRow(merged, peerRow);
      if (next !== merged) {
        merged = next;
        changed = true;
      }
    }
    return merged;
  });
  return changed ? { ...primary, rows } : primary;
}

type RowDisposition =
  | { kind: "rows"; signatures: string[] }
  | { kind: "non_transaction" }
  | { kind: "continuation" };

function uniqueWinningKey(counts: ReadonlyMap<string, number>): { winner: string } | { tie: true } | { none: true } {
  let topCount = 0;
  const winners: string[] = [];
  for (const [key, count] of counts.entries()) {
    if (count > topCount) {
      topCount = count;
      winners.length = 0;
      winners.push(key);
    } else if (count === topCount) {
      winners.push(key);
    }
  }
  if (topCount < 2) return { none: true };
  if (winners.length !== 1) return { tie: true };
  return { winner: winners[0]! };
}

function voteWindow(
  id: string,
  window: PtrRowWindow,
  reads: readonly PtrDocumentResult[]
): { result: PtrDocumentResult } | { error: string } {
  const usable = reads.filter((read) => !read.error);
  if (usable.length < 2) return { error: "fewer than two reads passed their own checks" };

  const rowBySignature = new Map<string, Record<string, unknown>>();
  const citedBySignature = new Map<string, number[]>();
  const readDispositions = usable.map((read) => {
    const byOcrRow = new Map<number, string[]>();
    for (const row of read.rows) {
      const signature = rowSignature(row);
      if (!rowBySignature.has(signature)) {
        rowBySignature.set(signature, row);
        citedBySignature.set(signature, citedOcrRows(row));
      }
      for (const ocrRow of citedOcrRows(row)) {
        const list = byOcrRow.get(ocrRow);
        if (list) list.push(signature);
        else byOcrRow.set(ocrRow, [signature]);
      }
    }
    for (const list of byOcrRow.values()) list.sort();
    return {
      byOcrRow,
      nonTransaction: new Set(read.nonTransactionRows),
      continuation: new Set(read.continuationRows),
    };
  });

  const nonTransactionRows: number[] = [];
  const continuationRows: number[] = [];
  const winningSigsByOcrRow = new Map<number, string[]>();
  const tiedRows: number[] = [];
  const noConsensusRows: number[] = [];

  for (let ocrRow = window.first; ocrRow <= window.last; ocrRow += 1) {
    const voteCounts = new Map<string, number>();
    const dispositionByKey = new Map<string, RowDisposition>();
    for (const readDisp of readDispositions) {
      const sigs = readDisp.byOcrRow.get(ocrRow);
      let disposition: RowDisposition | null = null;
      if (sigs && sigs.length > 0) disposition = { kind: "rows", signatures: sigs };
      else if (readDisp.nonTransaction.has(ocrRow)) disposition = { kind: "non_transaction" };
      else if (readDisp.continuation.has(ocrRow)) disposition = { kind: "continuation" };
      if (!disposition) continue;
      const key = JSON.stringify(disposition);
      dispositionByKey.set(key, disposition);
      voteCounts.set(key, (voteCounts.get(key) ?? 0) + 1);
    }
    const decision = uniqueWinningKey(voteCounts);
    if ("tie" in decision) {
      tiedRows.push(ocrRow);
      continue;
    }
    if ("none" in decision) {
      noConsensusRows.push(ocrRow);
      continue;
    }
    const winning = dispositionByKey.get(decision.winner);
    if (!winning) {
      noConsensusRows.push(ocrRow);
      continue;
    }
    if (winning.kind === "non_transaction") nonTransactionRows.push(ocrRow);
    else if (winning.kind === "continuation") continuationRows.push(ocrRow);
    else winningSigsByOcrRow.set(ocrRow, winning.signatures);
  }

  if (tiedRows.length > 0) {
    return { error: `reads tied on ${tiedRows.map((ocrRow) => `R${ocrRow}`).join(", ")}` };
  }
  if (noConsensusRows.length > 0) {
    return { error: `no consensus on ${noConsensusRows.map((ocrRow) => `R${ocrRow}`).join(", ")}` };
  }

  const selectedMultiplicity = new Map<string, number>();
  for (const [ocrRow, sigs] of winningSigsByOcrRow.entries()) {
    const countsAtRow = countValues(sigs);
    for (const [signature, multiplicity] of countsAtRow.entries()) {
      const cited = citedBySignature.get(signature) ?? [];
      for (const peerRow of cited) {
        if (peerRow < window.first || peerRow > window.last) continue;
        const peerSigs = winningSigsByOcrRow.get(peerRow);
        const peerCount = peerSigs ? peerSigs.filter((candidate) => candidate === signature).length : 0;
        if (peerCount !== multiplicity) {
          return { error: `inconsistent multi-row consensus across R${ocrRow} and R${peerRow}` };
        }
      }
      selectedMultiplicity.set(signature, multiplicity);
    }
  }

  const rows: Array<Record<string, unknown>> = [];
  for (const [signature, multiplicity] of selectedMultiplicity.entries()) {
    const representative = rowBySignature.get(signature);
    if (!representative) continue;
    for (let copy = 0; copy < multiplicity; copy += 1) rows.push(representative);
  }
  rows.sort((left, right) => firstCitedRow(left) - firstCitedRow(right));

  const coverage = ocrCoverageError({ sourceId: id, window, rows, nonTransactionRows, continuationRows });
  if (coverage) return { error: coverage };
  const amendedCounts = countValues(usable.map((read) => JSON.stringify(amendedReportDateKey(read))));
  const amendedDecision = uniqueWinningKey(amendedCounts);
  if (!("winner" in amendedDecision)) return { error: "reads disagreed on amendedReportDate" };
  const agreedAmendedKey = JSON.parse(amendedDecision.winner) as string | null;
  const amendedSource = usable.find((read) => amendedReportDateKey(read) === agreedAmendedKey) ?? usable[0]!;
  return {
    result: {
      sourceId: id,
      rows,
      noTransactionsStatement:
        rows.length === 0 ? usable.find((read) => read.rows.length === 0)?.noTransactionsStatement ?? null : null,
      amendedReportDate: amendedSource.amendedReportDate,
      amendedReportDateIso: amendedSource.amendedReportDateIso,
      nonTransactionRows,
      continuationRows,
      invalidRowIndexes: rows.flatMap((row, index) => (isValidPtrRow(row) ? [] : [index])),
      reviewRowIndexes: rows.flatMap((row, index) => (ptrRowNeedsReview(row) ? [index] : [])),
      error: null,
    },
  };
}

/** Most reads an attachment gets: two, a third when they disagree, more while undecided. */
export const MAX_EXTRACTION_READS = 5;

/**
 * Decide every id from its reads in order (`reads[0]` is the first read). A later read
 * that agrees with any earlier read decides the id. `windows` holds the row window of
 * every id read from numbered OCR text; those ids may also be decided row by row.
 */
export function decidePtrConsensus(
  ids: readonly string[],
  reads: readonly PtrReadMap[],
  windows: ReadonlyMap<string, PtrRowWindow> = new Map()
): PtrConsensusDecision[] {
  const failed = (id: string, reason: string): PtrConsensusDecision => ({
    id,
    outcome: "failed",
    result: failedPtrResult(id, reason),
  });
  return ids.map((id): PtrConsensusDecision => {
    const all = reads.map((read) => read.get(id));
    const [a, b] = all;
    if (a && b && readsAgree(a, b)) return { id, outcome: "agreed", result: mergeAgreedDocument(a, [b]) };
    const later = all.slice(2);
    if (!later.some(Boolean)) return failed(id, "first two extraction reads disagreed and no later read ran");
    for (const [offset, read] of later.entries()) {
      if (!read) continue;
      const agreeingEarlier = all
        .slice(0, offset + 2)
        .filter((earlier): earlier is PtrDocumentResult => Boolean(earlier && readsAgree(read, earlier)));
      if (agreeingEarlier.length > 0) {
        return { id, outcome: "arbitrated", result: mergeAgreedDocument(read, agreeingEarlier) };
      }
    }
    const present = all.filter((read): read is PtrDocumentResult => Boolean(read));
    const window = windows.get(id);
    if (!window) return failed(id, `no two of ${present.length} extraction reads agreed`);
    const vote = voteWindow(id, window, present);
    if ("result" in vote) return { id, outcome: "arbitrated", result: vote.result };
    return failed(id, `no two of ${present.length} extraction reads agreed row by row: ${vote.error}`);
  });
}

/** A transaction's signature without the OCR row labels it cites. */
function pageRowSignature(row: Record<string, unknown>): string {
  return JSON.stringify(ptrRowSignatureFields(row).slice(0, PTR_ROW_SIGNATURE_FIELDS.length - 1));
}

/**
 * True when a read of numbered OCR text and a read of the filed page list the same transactions for one page
 * (`runMapReduceReads` in `ptrReadPasses.ts`): the same signatures on every field but the row labels, which a read of
 * the filed page does not have, each as many times. Order is left out, since one read orders a page's transactions by
 * row label and the other by where they are printed.
 */
export function pageReadsAgree(
  textRows: ReadonlyArray<Record<string, unknown>>,
  sourceRows: ReadonlyArray<Record<string, unknown>>
): boolean {
  const text = textRows.map(pageRowSignature).sort();
  const source = sourceRows.map(pageRowSignature).sort();
  return text.length === source.length && text.every((signature, index) => signature === source[index]);
}
