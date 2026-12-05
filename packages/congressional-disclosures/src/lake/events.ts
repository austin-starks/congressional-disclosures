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
): number {
  const leftAmendedRow = isAmendedStatus(left);
  const rightAmendedRow = isAmendedStatus(right);
  const leftHasAmendedDate = Boolean(filingByDoc.get(`${left.chamber}:${left.docId}`)?.amendedReportDate);
  const rightHasAmendedDate = Boolean(filingByDoc.get(`${right.chamber}:${right.docId}`)?.amendedReportDate);
  const leftIsAmendment = leftAmendedRow || leftHasAmendedDate;
  const rightIsAmendment = rightAmendedRow || rightHasAmendedDate;
  return left.availableAt.getTime() - right.availableAt.getTime() ||
    left.chamber.localeCompare(right.chamber) ||
    Number(leftIsAmendment) - Number(rightIsAmendment) ||
    Number(leftHasAmendedDate) - Number(rightHasAmendedDate) ||
    Number(leftAmendedRow) - Number(rightAmendedRow) ||
    left.docId.localeCompare(right.docId) ||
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
  for (const filing of filings) {
    for (const date of new Set([filing.filingDate, filing.reportDate])) {
      if (date === null) continue;
      const key = `${filing.filerKey}|${date}`;
      const docs = filingDocsByFilerDate.get(key) ?? new Set<string>();
      docs.add(filing.docId);
      filingDocsByFilerDate.set(key, docs);
    }
  }

  const orderedTrades = [...trades]
    .filter((trade) => MEMBER_IDENTITY_SOURCES.has(trade.identitySource))
    .sort((left, right) => compareObservations(left, right, filingByDoc));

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
      matchesPool: (later: IndexedDocRow) => boolean,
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
        // 1-to-1 in creation order via `currentDocIds`.
        const remainingAmendingRows = remainingDocRows.filter(
          (later) => matchesPool(later) && !narrowed.some((candidate) => isExactRepeatForCandidate(candidate, later))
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
              (later) => later.roles.ticker === roles.ticker && later.roles.transactionDate === roles.transactionDate &&
                conflictingRoles(later.roles, roles).length === 0,
            );
          }
          const oneConflictMatches = excludeSpokenFor(amendedCandidates.filter(
            (event) => isSingleLogicalConflict(conflictingRoles(event.roles, roles))
          ));
          if (oneConflictMatches.length > 0) {
            return pickCandidate(
              oneConflictMatches,
              true,
              (later) => later.roles.ticker === roles.ticker,
            );
          }
        }

        // Formal amendments that fix a ticker (e.g., APPL -> AAPL) have no exact-ticker
        // match; fall back to same-member amended-filing candidates matching date, amount,
        // and action with only ticker differing.
        if (roles.transactionDate !== null && roles.action !== null && roles.amount !== null) {
          const crossTickerRaw = inCreationOrder(
            ...[...amendedDocs].map((docId) => index.byDocId.get(docId))
          ).filter((event) => {
            if (!isCandidate(event) || !amendsEvent(event) || event.roles.ticker === roles.ticker) return false;
            if (event.roles.transactionDate !== roles.transactionDate) return false;
            if (event.roles.action !== roles.action || event.roles.amount !== roles.amount) return false;
            const conflicts = conflictingRoles(event.roles, roles);
            return conflicts.length === 0 || (conflicts.length === 1 && conflicts[0] === "ticker");
          });
          const notRelisted = currentDocTickers
            ? crossTickerRaw.filter((event) => event.roles.ticker === null || !currentDocTickers.has(event.roles.ticker))
            : crossTickerRaw;
          const crossTickerMatches = notRelisted.length > 0 ? notRelisted : crossTickerRaw;
          if (crossTickerMatches.length > 0) {
            return pickCandidate(
              crossTickerMatches,
              true,
              (later) => later.roles.transactionDate === roles.transactionDate &&
                later.roles.action === roles.action &&
                later.roles.amount === roles.amount,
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
            (later) => later.roles.ticker === roles.ticker && later.roles.transactionDate === roles.transactionDate,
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
            const sameReport = reportDateDocs
              ? unnumberedMatches.filter((event) => [...event.allDocIds].some((docId) => reportDateDocs.has(docId)))
              : [];
            const scoped = sameReport.length > 0 ? sameReport : unnumberedMatches;
            return pickCandidate(
              scoped,
              sameReport.length > 0,
              (later) => later.roles.ticker === roles.ticker,
            );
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
