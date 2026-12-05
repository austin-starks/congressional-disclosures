import type { IdentifiedFilingRow, IdentifiedTradeRow } from "../identity/apply";
import { MEMBER_IDENTITY_SOURCES } from "../identity/types";
import type { PoliticalTradeEventRow, PoliticalTradeRow } from "./types";

interface EventRoles {
  owner: string | null;
  action: string | null;
  partialSale: boolean | null;
  transactionDate: string | null;
  ticker: string | null;
  assetTypeCode: string | null;
  assetTypeLabel: string | null;
  amount: string | null;
}

const ROLE_KEYS: ReadonlyArray<keyof EventRoles> = [
  "owner", "action", "partialSale", "transactionDate", "ticker", "assetTypeCode", "assetTypeLabel", "amount",
];

const UNNUMBERED_AMENDABLE_ROLES: ReadonlySet<keyof EventRoles> = new Set([
  "amount", "transactionDate", "action", "owner", "partialSale",
]);

interface OpenEvent {
  /** Creation order: every lookup returns the earliest qualifying event, as a full scan would. */
  seq: number;
  eventId: string;
  sourceTransactionId: string | null;
  firstAvailableAt: Date;
  versions: PoliticalTradeEventRow[];
  currentDocIds: Set<string>;
  allDocIds: Set<string>;
  currentIsAmendment: boolean;
  roles: EventRoles;
  contributors: string[];
}

function eventTicker(row: PoliticalTradeRow): string | null {
  return (row.printedTicker ?? row.resolvedTicker)?.toUpperCase() ?? null;
}

function rolesOf(row: PoliticalTradeRow): EventRoles {
  return {
    owner: row.owner === "not_indicated" ? null : row.owner,
    action: row.action === "unmarked" ? null : row.action,
    partialSale: row.chamber === "senate" ? row.partialSale : row.partialSale ? true : null,
    transactionDate: row.transactionDate,
    ticker: eventTicker(row),
    assetTypeCode: row.assetTypeCode,
    assetTypeLabel: row.assetTypeLabel,
    amount: row.amountLow === null && row.amountHigh === null ? null : `${row.amountLow}-${row.amountHigh}`,
  };
}

function conflictingRoles(left: EventRoles, right: EventRoles): Array<keyof EventRoles> {
  return ROLE_KEYS.filter((key) => left[key] !== null && right[key] !== null && left[key] !== right[key]);
}

function isSingleLogicalConflict(conflicts: ReadonlyArray<keyof EventRoles>): boolean {
  return conflicts.length === 1 ||
    (conflicts.length === 2 && conflicts.includes("action") && conflicts.includes("partialSale"));
}

function isUnnumberedAmendableConflict(conflicts: ReadonlyArray<keyof EventRoles>): boolean {
  return isSingleLogicalConflict(conflicts) && conflicts.every((key) => UNNUMBERED_AMENDABLE_ROLES.has(key));
}

function normalizedText(value: string | null | undefined): string | null {
  const normalized = value?.trim().replace(/\s+/g, " ");
  return normalized ? normalized : null;
}

function isAmendedStatus(row: Pick<PoliticalTradeRow, "filingStatus">): boolean {
  return Boolean(row.filingStatus && /^amend/i.test(row.filingStatus));
}

function isNewStatus(row: Pick<PoliticalTradeRow, "filingStatus">): boolean {
  return Boolean(row.filingStatus && /^new$/i.test(row.filingStatus));
}

function normalizedAssetBase(description: string | null | undefined): string | null {
  const clean = normalizedText(description)?.toLowerCase();
  if (!clean) return null;
  const stripped = clean.replace(/\s*\([a-z0-9.-]{1,6}\)$/, "").trim();
  return stripped || clean;
}

function tickerEditDistanceLeq1(left: string, right: string): boolean {
  if (left === right) return true;
  if (Math.max(left.length, right.length) < 3) return false;
  if (Math.abs(left.length - right.length) > 1) return false;
  let i = 0;
  let j = 0;
  let edits = 0;
  while (i < left.length && j < right.length) {
    if (left[i] === right[j]) {
      i += 1;
      j += 1;
      continue;
    }
    edits += 1;
    if (edits > 1) return false;
    if (left.length === right.length) {
      if (i + 1 < left.length && left[i] === right[j + 1] && left[i + 1] === right[j]) {
        i += 2;
        j += 2;
      } else {
        i += 1;
        j += 1;
      }
    } else if (left.length > right.length) {
      i += 1;
    } else {
      j += 1;
    }
  }
  if (i < left.length || j < right.length) edits += 1;
  return edits <= 1;
}

function isTickerCorrectionEvidence(
  event: OpenEvent,
  row: Pick<PoliticalTradeRow, "assetDescription">,
  roles: EventRoles,
): boolean {
  if (event.roles.ticker === null && roles.ticker !== null) return true;
  const current = event.versions[event.versions.length - 1];
  const prevAsset = normalizedAssetBase(current?.assetDescription);
  const nextAsset = normalizedAssetBase(row.assetDescription);
  if (prevAsset !== null && nextAsset !== null && prevAsset === nextAsset) return true;
  if (event.roles.ticker !== null && roles.ticker !== null && tickerEditDistanceLeq1(event.roles.ticker, roles.ticker)) {
    return true;
  }
  return false;
}

/**
 * One filer's open events, indexed by the only fields a match can use. A repeat must
 * share a transaction ID or a ticker and date; a correction must share a transaction ID,
 * a ticker, or an amended filing docId. Looking up those buckets finds exactly the events
 * a scan of every open event would, without the scan: a member with 40,000 trades made
 * the scan quadratic.
 */
interface FilerIndex {
  bySourceId: Map<string, OpenEvent[]>;
  byTickerDate: Map<string, OpenEvent[]>;
  byTicker: Map<string, OpenEvent[]>;
  byDocId: Map<string, OpenEvent[]>;
}

function tickerDateKey(roles: EventRoles): string | null {
  return roles.ticker !== null && roles.transactionDate !== null ? `${roles.ticker}|${roles.transactionDate}` : null;
}

function addTo(map: Map<string, OpenEvent[]>, key: string | null, event: OpenEvent): void {
  if (key === null) return;
  const list = map.get(key);
  if (list) list.push(event);
  else map.set(key, [event]);
}

function removeFrom(map: Map<string, OpenEvent[]>, key: string | null, event: OpenEvent): void {
  if (key === null) return;
  const list = map.get(key);
  const at = list?.indexOf(event) ?? -1;
  if (list && at >= 0) list.splice(at, 1);
}

function indexRoles(index: FilerIndex, event: OpenEvent): void {
  addTo(index.byTickerDate, tickerDateKey(event.roles), event);
  addTo(index.byTicker, event.roles.ticker, event);
}

function unindexRoles(index: FilerIndex, event: OpenEvent): void {
  removeFrom(index.byTickerDate, tickerDateKey(event.roles), event);
  removeFrom(index.byTicker, event.roles.ticker, event);
}

function recordDocId(index: FilerIndex, event: OpenEvent, docId: string): void {
  if (!event.allDocIds.has(docId)) {
    event.allDocIds.add(docId);
    addTo(index.byDocId, docId, event);
  }
}

function inCreationOrder(...lists: Array<readonly OpenEvent[] | undefined>): OpenEvent[] {
  return [...new Set(lists.flatMap((list) => list ?? []))].sort((left, right) => left.seq - right.seq);
}

function sameEventSignature(left: OpenEvent, right: OpenEvent): boolean {
  if (!ROLE_KEYS.every((roleKey) => left.roles[roleKey] === right.roles[roleKey])) return false;
  const leftCurrent = left.versions[left.versions.length - 1];
  const rightCurrent = right.versions[right.versions.length - 1];
  return normalizedText(leftCurrent?.comment) === normalizedText(rightCurrent?.comment) &&
    normalizedText(leftCurrent?.assetDescription) === normalizedText(rightCurrent?.assetDescription);
}

function areIndistinguishable(candidates: readonly OpenEvent[]): boolean {
  const first = candidates[0];
  if (!first) return false;
  return candidates.every((candidate) => sameEventSignature(first, candidate));
}

function observationId(row: PoliticalTradeRow): string {
  return `${row.docId}:${row.rowIndex}`;
}

function versionRow(event: Pick<OpenEvent, "eventId" | "firstAvailableAt">, version: number, row: IdentifiedTradeRow): PoliticalTradeEventRow {
  return {
    eventId: event.eventId, version, chamber: row.chamber, filerFirst: row.filerFirst, filerLast: row.filerLast,
    owner: row.owner, action: row.action, partialSale: row.partialSale, transactionDate: row.transactionDate,
    ticker: eventTicker(row), sourceTransactionId: row.sourceTransactionId, assetDescription: row.assetDescription,
    comment: row.comment,
    assetTypeCode: row.assetTypeCode, assetTypeLabel: row.assetTypeLabel, amountLow: row.amountLow,
    amountHigh: row.amountHigh, firstAvailableAt: event.firstAvailableAt, availableAt: row.availableAt,
    supersededAt: null, sourceDocId: row.docId, sourceRowIndex: row.rowIndex, sourceUrl: row.sourceUrl,
    contributorRowIds: JSON.stringify([observationId(row)]),
    filerKey: row.filerKey, memberId: row.memberId, displayName: row.displayName, identitySource: row.identitySource,
  };
}

function compareObservations(
  left: PoliticalTradeRow,
  right: PoliticalTradeRow,
  filingByDoc: ReadonlyMap<string, IdentifiedFilingRow>,
  amendmentDocs: ReadonlySet<string>,
): number {
  const leftDocKey = `${left.chamber}:${left.docId}`;
  const rightDocKey = `${right.chamber}:${right.docId}`;
  const leftDocIsAmendment = amendmentDocs.has(leftDocKey);
  const rightDocIsAmendment = amendmentDocs.has(rightDocKey);
  const leftHasAmendedDate = Boolean(filingByDoc.get(leftDocKey)?.amendedReportDate);
  const rightHasAmendedDate = Boolean(filingByDoc.get(rightDocKey)?.amendedReportDate);
  return left.availableAt.getTime() - right.availableAt.getTime() ||
    left.chamber.localeCompare(right.chamber) ||
    Number(leftDocIsAmendment) - Number(rightDocIsAmendment) ||
    Number(leftHasAmendedDate) - Number(rightHasAmendedDate) ||
    left.docId.localeCompare(right.docId) ||
    // Within the same document, process Amended rows before New rows so a New row
    // cannot steal an original event from an Amended row in the same amendment filing.
    Number(isAmendedStatus(right)) - Number(isAmendedStatus(left)) ||
    left.rowIndex - right.rowIndex;
}

interface IndexedDocRow {
  row: IdentifiedTradeRow;
  roles: EventRoles;
  comment: string | null;
}

/**
 * Deterministically consolidate repeated and amended observations into economic event
 * versions, per member. A member's filings are grouped by `filerKey`, so a repeat filed
 * under another spelling of the name still consolidates. Only members of Congress get
 * events: non-member and unresolved filers stay in the filing and trade tables.
 */
export function buildPoliticalTradeEvents(trades: readonly IdentifiedTradeRow[], filings: readonly IdentifiedFilingRow[]): PoliticalTradeEventRow[] {
  const filingByDoc = new Map(filings.map((filing) => [`${filing.chamber}:${filing.docId}`, filing]));
  const filingDocsByFilerDate = new Map<string, Set<string>>();
  const amendmentDocs = new Set<string>();
  for (const filing of filings) {
    if (filing.amendedReportDate !== null) amendmentDocs.add(`${filing.chamber}:${filing.docId}`);
    for (const date of new Set([filing.filingDate, filing.reportDate])) {
      if (date === null) continue;
      const key = `${filing.filerKey}|${date}`;
      const docs = filingDocsByFilerDate.get(key) ?? new Set<string>();
      docs.add(filing.docId);
      filingDocsByFilerDate.set(key, docs);
    }
  }
  for (const trade of trades) {
    if (isAmendedStatus(trade)) amendmentDocs.add(`${trade.chamber}:${trade.docId}`);
  }

  const orderedTrades = [...trades]
    .filter((trade) => MEMBER_IDENTITY_SOURCES.has(trade.identitySource))
    .sort((left, right) => compareObservations(left, right, filingByDoc, amendmentDocs));

  const docRowsByFilerDoc = new Map<string, IndexedDocRow[]>();
  const docTickersByFilerDoc = new Map<string, Set<string>>();
  for (const row of orderedTrades) {
    const filerDocKey = `${row.filerKey}|${row.chamber}:${row.docId}`;
    const roles = rolesOf(row);
    const entry: IndexedDocRow = { row, roles, comment: normalizedText(row.comment) };
    const list = docRowsByFilerDoc.get(filerDocKey);
    if (list) list.push(entry);
    else docRowsByFilerDoc.set(filerDocKey, [entry]);
    if (roles.ticker !== null) {
      const tickers = docTickersByFilerDoc.get(filerDocKey) ?? new Set<string>();
      tickers.add(roles.ticker);
      docTickersByFilerDoc.set(filerDocKey, tickers);
    }
  }
  const docCursor = new Map<string, number>();

  const events: OpenEvent[] = [];
  const indexes = new Map<string, FilerIndex>();
  let seq = 0;
  for (const row of orderedTrades) {
    const key = row.filerKey;
    const filerDocKey = `${key}|${row.chamber}:${row.docId}`;
    const cursor = docCursor.get(filerDocKey) ?? 0;
    docCursor.set(filerDocKey, cursor + 1);
    const docRows = docRowsByFilerDoc.get(filerDocKey) ?? [];
    const remainingDocRows = docRows.slice(cursor + 1);
    const currentDocTickers = docTickersByFilerDoc.get(filerDocKey);

    const index = indexes.get(key) ?? { bySourceId: new Map(), byTickerDate: new Map(), byTicker: new Map(), byDocId: new Map() };
    indexes.set(key, index);
    const roles = rolesOf(row);
    const isCandidate = (event: OpenEvent): boolean =>
      !event.currentDocIds.has(row.docId) && !(event.sourceTransactionId && row.sourceTransactionId && event.sourceTransactionId !== row.sourceTransactionId);
    const sharesId = (event: OpenEvent): boolean => event.sourceTransactionId !== null && event.sourceTransactionId === row.sourceTransactionId;
    const sameId = row.sourceTransactionId === null ? undefined : index.bySourceId.get(row.sourceTransactionId);
    const rowTickerDate = tickerDateKey(roles);
    const sameTickerDate = rowTickerDate === null ? undefined : index.byTickerDate.get(rowTickerDate);
    const filing = filingByDoc.get(`${row.chamber}:${row.docId}`);
    const amendedDate = filing?.amendedReportDate ?? null;
    const amendedDocs = amendedDate ? filingDocsByFilerDate.get(`${key}|${amendedDate}`) : undefined;
    const amendsEvent = (event: OpenEvent): boolean =>
      Boolean(amendedDocs && [...event.allDocIds].some((docId) => amendedDocs.has(docId)));
    const isAmendedRow = isAmendedStatus(row);
    const rowIsAmendment = isAmendedRow || amendedDate !== null;
    const isAmendmentOf = (event: OpenEvent): boolean => amendsEvent(event) || isAmendedRow;
    const rowComment = normalizedText(row.comment);
    const rowAssetDescription = normalizedText(row.assetDescription);
    const hasCommentChange = (event: OpenEvent): boolean => {
      const current = event.versions[event.versions.length - 1];
      return normalizedText(current?.comment) !== rowComment;
    };
    const matchesSameTrade = (event: OpenEvent): boolean =>
      sharesId(event) || roles.ticker !== null && event.roles.ticker === roles.ticker && roles.transactionDate !== null && event.roles.transactionDate === roles.transactionDate;
    const repeatedCandidates = inCreationOrder(sameId, sameTickerDate).filter(
      (event) => isCandidate(event) && conflictingRoles(event.roles, roles).length === 0 && matchesSameTrade(event)
    );
    // Identical repeats (including unchanged rows re-listed on an amendment) deduplicate.
    // A material comment change on an amendment must instead fall through to cut a new
    // point-in-time version so option-term corrections remain visible after the amendment.
    const repeated = repeatedCandidates.find((event) => !hasCommentChange(event)) ??
      repeatedCandidates.find((event) => !isAmendmentOf(event));
    if (repeated) {
      repeated.currentDocIds.add(row.docId);
      recordDocId(index, repeated, row.docId);
      if (rowIsAmendment) repeated.currentIsAmendment = true;
      repeated.contributors.push(observationId(row));
      if (repeated.sourceTransactionId === null && row.sourceTransactionId !== null) {
        repeated.sourceTransactionId = row.sourceTransactionId;
        addTo(index.bySourceId, row.sourceTransactionId, repeated);
      }
      const current = repeated.versions[repeated.versions.length - 1];
      if (current) current.contributorRowIds = JSON.stringify(repeated.contributors);
      continue;
    }

    const byId = inCreationOrder(sameId).find((event) => isCandidate(event) && sharesId(event));
    if (byId && byId.currentIsAmendment && !rowIsAmendment) {
      // A stale original arriving after an amendment with the same sourceTransactionId
      // must never overwrite the amendment in place, supersede it, or spawn a duplicate.
      byId.currentDocIds.add(row.docId);
      recordDocId(index, byId, row.docId);
      byId.contributors.push(observationId(row));
      const current = byId.versions[byId.versions.length - 1];
      if (current) current.contributorRowIds = JSON.stringify(byId.contributors);
      continue;
    }

    const isExactRepeatForCandidate = (candidate: OpenEvent, later: IndexedDocRow): boolean => {
      if (candidate.sourceTransactionId && later.row.sourceTransactionId && candidate.sourceTransactionId !== later.row.sourceTransactionId) {
        return false;
      }
      const sameTrade = (candidate.sourceTransactionId !== null && candidate.sourceTransactionId === later.row.sourceTransactionId) ||
        (later.roles.ticker !== null && candidate.roles.ticker === later.roles.ticker &&
          later.roles.transactionDate !== null && candidate.roles.transactionDate === later.roles.transactionDate);
      if (!sameTrade || conflictingRoles(candidate.roles, later.roles).length !== 0) return false;
      const current = candidate.versions[candidate.versions.length - 1];
      return normalizedText(current?.comment) === later.comment;
    };

    const isExactRepeatOfAnyOpenEvent = (later: IndexedDocRow): boolean => {
      const laterSameId = later.row.sourceTransactionId === null ? undefined : index.bySourceId.get(later.row.sourceTransactionId);
      const laterTickerDate = tickerDateKey(later.roles);
      const laterSameTickerDate = laterTickerDate === null ? undefined : index.byTickerDate.get(laterTickerDate);
      return inCreationOrder(laterSameId, laterSameTickerDate).some(
        (event) => !event.currentDocIds.has(row.docId) && isExactRepeatForCandidate(event, later)
      );
    };

    const excludeSpokenFor = (candidates: readonly OpenEvent[]): OpenEvent[] => {
      if (remainingDocRows.length === 0 || candidates.length === 0) return [...candidates];
      return candidates.filter((candidate) => {
        const laterRepeats = remainingDocRows.filter((later) => isExactRepeatForCandidate(candidate, later)).length;
        if (laterRepeats === 0) return true;
        const sameCopies = candidates.filter((other) => sameEventSignature(candidate, other)).length;
        return sameCopies > laterRepeats;
      });
    };

    const pickCandidate = (
      candidates: readonly OpenEvent[],
      allowMultiConsume: boolean,
      matchesCandidate: (candidate: OpenEvent, later: IndexedDocRow) => boolean,
    ): OpenEvent | undefined => {
      let narrowed: readonly OpenEvent[] = excludeSpokenFor(candidates);
      if (narrowed.length === 0) return undefined;
      if (narrowed.length === 1) return narrowed[0];

      if (rowComment !== null) {
        const sameComment = narrowed.filter((candidate) => !hasCommentChange(candidate));
        if (sameComment.length > 0 && sameComment.length < narrowed.length) narrowed = sameComment;
        if (narrowed.length === 1) return narrowed[0];
      }
      if (rowAssetDescription !== null) {
        const sameAsset = narrowed.filter((candidate) => {
          const current = candidate.versions[candidate.versions.length - 1];
          return normalizedText(current?.assetDescription) === rowAssetDescription;
        });
        if (sameAsset.length > 0 && sameAsset.length < narrowed.length) narrowed = sameAsset;
        if (narrowed.length === 1) return narrowed[0];
      }

      if (areIndistinguishable(narrowed)) return narrowed[0];

      if (allowMultiConsume) {
        // When a formal amendment filing contains at least as many matching amending rows
        // as remaining prior events from the amended filing, consume them deterministically
        // 1-to-1 in creation order via `currentDocIds`. Exclude any later row that is an
        // exact repeat of an open event of this filer or does not match the same conflict
        // predicate against at least one narrowed candidate.
        const remainingAmendingRows = remainingDocRows.filter(
          (later) => !isExactRepeatOfAnyOpenEvent(later) &&
            narrowed.some((candidate) => matchesCandidate(candidate, later))
        );
        if (1 + remainingAmendingRows.length >= narrowed.length) return narrowed[0];
      }
      return undefined;
    };

    const findCorrected = (): OpenEvent | undefined => {
      if (byId) return byId;

      if (amendedDocs) {
        if (roles.ticker !== null) {
          const amendedCandidates = inCreationOrder(index.byTicker.get(roles.ticker)).filter(
            (event) => isCandidate(event) && amendsEvent(event) && event.roles.ticker === roles.ticker
          );
          // Resolve exact transaction-field matches before falling back to one-field
          // corrections so a comment-only amendment cannot attach to a sibling trade
          // in another amount bracket or date.
          const exactCommentMatches = excludeSpokenFor(amendedCandidates.filter(
            (event) =>
              conflictingRoles(event.roles, roles).length === 0 &&
              roles.transactionDate !== null &&
              event.roles.transactionDate === roles.transactionDate &&
              hasCommentChange(event)
          ));
          if (exactCommentMatches.length > 0) {
            return pickCandidate(
              exactCommentMatches,
              true,
              (candidate, later) => {
                if (later.roles.ticker !== candidate.roles.ticker || later.roles.transactionDate === null ||
                  candidate.roles.transactionDate !== later.roles.transactionDate) return false;
                if (conflictingRoles(candidate.roles, later.roles).length !== 0) return false;
                const current = candidate.versions[candidate.versions.length - 1];
                return normalizedText(current?.comment) !== later.comment;
              },
            );
          }
          const oneConflictMatches = excludeSpokenFor(amendedCandidates.filter(
            (event) => isSingleLogicalConflict(conflictingRoles(event.roles, roles))
          ));
          if (oneConflictMatches.length > 0) {
            return pickCandidate(
              oneConflictMatches,
              true,
              (candidate, later) => candidate.roles.ticker === later.roles.ticker &&
                isSingleLogicalConflict(conflictingRoles(candidate.roles, later.roles)),
            );
          }
        }

        // Formal amendments that fix a ticker (e.g., APPL -> AAPL) have no exact-ticker
        // match; fall back to same-member amended-filing candidates matching date, amount,
        // and action with only ticker differing, never stealing a relisted ticker or
        // firing on rows explicitly marked New, and requiring positive correction evidence.
        if (!isNewStatus(row) && roles.transactionDate !== null && roles.action !== null && roles.amount !== null) {
          const crossTickerMatches = inCreationOrder(
            ...[...amendedDocs].map((docId) => index.byDocId.get(docId))
          ).filter((event) => {
            if (!isCandidate(event) || !amendsEvent(event) || event.roles.ticker === roles.ticker) return false;
            if (event.roles.ticker !== null && currentDocTickers?.has(event.roles.ticker)) return false;
            if (event.roles.transactionDate !== roles.transactionDate) return false;
            if (event.roles.action !== roles.action || event.roles.amount !== roles.amount) return false;
            const conflicts = conflictingRoles(event.roles, roles);
            if (!(conflicts.length === 0 || (conflicts.length === 1 && conflicts[0] === "ticker"))) return false;
            return isTickerCorrectionEvidence(event, row, roles);
          });
          if (crossTickerMatches.length > 0) {
            return pickCandidate(
              crossTickerMatches,
              true,
              (candidate, later) => {
                if (isNewStatus(later.row) || candidate.roles.ticker === later.roles.ticker) return false;
                if (later.roles.transactionDate !== candidate.roles.transactionDate ||
                  later.roles.action !== candidate.roles.action ||
                  later.roles.amount !== candidate.roles.amount) return false;
                const conflicts = conflictingRoles(candidate.roles, later.roles);
                return (conflicts.length === 0 || (conflicts.length === 1 && conflicts[0] === "ticker")) &&
                  isTickerCorrectionEvidence(candidate, later.row, later.roles);
              },
            );
          }
        }
        return undefined;
      }

      // Unnumbered amendments (such as Senate "(Amendment)" reports without an
      // amendedReportDate) still mark rows as Amended. Version exact comment changes
      // and single-role corrections (amount, date, action, owner, partialSale); leave
      // genuinely ambiguous multi-candidate matches undefined so distinct observations
      // are preserved separately instead of being swallowed.
      if (isAmendedRow) {
        const exactCommentMatches = repeatedCandidates.filter((event) => hasCommentChange(event));
        if (exactCommentMatches.length > 0) {
          return pickCandidate(
            exactCommentMatches,
            false,
            (candidate, later) => {
              if (later.roles.ticker !== candidate.roles.ticker || later.roles.transactionDate === null ||
                candidate.roles.transactionDate !== later.roles.transactionDate) return false;
              if (conflictingRoles(candidate.roles, later.roles).length !== 0) return false;
              const current = candidate.versions[candidate.versions.length - 1];
              return normalizedText(current?.comment) !== later.comment;
            },
          );
        }
        if (roles.ticker !== null) {
          const unnumberedMatches = inCreationOrder(index.byTicker.get(roles.ticker)).filter(
            (event) => isCandidate(event) && event.roles.ticker === roles.ticker &&
              isUnnumberedAmendableConflict(conflictingRoles(event.roles, roles))
          );
          if (unnumberedMatches.length > 0) {
            const reportDateDocs = filing?.reportDate
              ? filingDocsByFilerDate.get(`${key}|${filing.reportDate}`)
              : undefined;
            const priorReportDateDocs = reportDateDocs
              ? new Set([...reportDateDocs].filter((docId) => docId !== row.docId))
              : undefined;
            const hasPriorReportForDate = Boolean(priorReportDateDocs && priorReportDateDocs.size > 0);
            const sameReport = hasPriorReportForDate
              ? unnumberedMatches.filter((event) => [...event.allDocIds].some((docId) => priorReportDateDocs!.has(docId)))
              : [];
            // When the original report for this reportDate is in the lake, never fall
            // back across unrelated historical reports. Outside sameReport, never allow
            // transactionDate to be the sole differing role (prevents cross-year matches).
            const scoped = hasPriorReportForDate
              ? sameReport
              : unnumberedMatches.filter((event) => {
                const conflicts = conflictingRoles(event.roles, roles);
                return !conflicts.includes("transactionDate") &&
                  roles.transactionDate !== null &&
                  event.roles.transactionDate === roles.transactionDate;
              });
            if (scoped.length > 0) {
              return pickCandidate(
                scoped,
                sameReport.length > 0,
                (candidate, later) => candidate.roles.ticker === later.roles.ticker &&
                  isUnnumberedAmendableConflict(conflictingRoles(candidate.roles, later.roles)),
              );
            }
          }
        }
      }
      return undefined;
    };
    const corrected = findCorrected();
    if (corrected) {
      const previous = corrected.versions[corrected.versions.length - 1];
      if (!previous) throw new Error(`Event ${corrected.eventId} has no current version`);
      if (row.availableAt <= previous.availableAt) {
        // A correction public no later than the version it corrects means that
        // version never had a window: a point-in-time read wants
        // `availableAt <= as_of AND supersededAt > as_of`, which no date
        // satisfies when the two are equal. Replace it in place, keeping its
        // version number, because no reader could have seen the old values.
        corrected.versions[corrected.versions.length - 1] = versionRow(corrected, previous.version, row);
      } else {
        previous.supersededAt = row.availableAt;
        corrected.versions.push(versionRow(corrected, previous.version + 1, row));
      }
      corrected.currentDocIds = new Set([row.docId]);
      recordDocId(index, corrected, row.docId);
      corrected.currentIsAmendment = rowIsAmendment;
      unindexRoles(index, corrected);
      corrected.roles = roles;
      indexRoles(index, corrected);
      corrected.contributors = [observationId(row)];
      if (corrected.sourceTransactionId === null && row.sourceTransactionId !== null) {
        corrected.sourceTransactionId = row.sourceTransactionId;
        addTo(index.bySourceId, row.sourceTransactionId, corrected);
      }
      continue;
    }

    const event: OpenEvent = {
      seq: seq++, eventId: `${row.chamber}:${observationId(row)}`, sourceTransactionId: row.sourceTransactionId,
      firstAvailableAt: row.availableAt, versions: [], currentDocIds: new Set([row.docId]),
      allDocIds: new Set([row.docId]), currentIsAmendment: rowIsAmendment, roles, contributors: [observationId(row)],
    };
    event.versions.push(versionRow(event, 1, row));
    events.push(event);
    addTo(index.bySourceId, event.sourceTransactionId, event);
    addTo(index.byDocId, row.docId, event);
    indexRoles(index, event);
  }
  return events.flatMap((event) => event.versions);
}
