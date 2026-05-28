import Papa from 'papaparse';
import ACOUSTIC_TEMPLATE_CSV from './acousticTemplate.js';
import ITERABLE_TEMPLATE_CSV from './iterableTemplate.js';
import { ITERABLE_SEGMENT_TYPE_MAP } from './iterableSegmentMap.js';
import VERVE_TEMPLATE_CSV from './verveTemplate.js';

/**
 * Find the best workorder to place in a given segment slot.
 *
 * Strategy — rank-first, capped at 2 placements per workorder per list:
 *
 *   Phase 1: scan workorders in score order; pick the FIRST one that
 *            (a) hasn't been placed in this segment on this list, AND
 *            (b) has fewer than 2 placements on this list so far.
 *
 *   Phase 2: if every workorder is already at 2 placements (sheet has more
 *            slots than 2× the workorder pool), allow a third/fourth placement
 *            — still skipping any (workorder, segment) pair already used.
 *
 * This ensures the top-ranked workorders each get 2 sends per list before
 * the algorithm moves on to lower-ranked ones, so the same small set of
 * winners appears on every list rather than consuming one new workorder
 * per slot.
 *
 * @param {string[]} workorders   Ranked workorder codes (highest score first)
 * @param {string}   segmentName  The segment name of the target slot (e.g. "SEND 1")
 * @param {Map}      usedSegPerWO Map of workorder → Set of segment names already used on this list
 */
// maxUses: how many times a workorder may already have been placed on this list
// before it becomes eligible again (1 = first-placements only, 2 = allows second).
function findBestWO(workorders, segmentName, usedSegPerWO, maxUses = 2) {
  // Phase 1: highest-ranked workorder still under maxUses cap
  for (const wo of workorders) {
    const segsUsed = usedSegPerWO.get(wo) || new Set();
    if (!segsUsed.has(segmentName) && segsUsed.size < maxUses) return wo;
  }
  // Phase 2: all workorders at maxUses+ placements — pick highest-ranked avoiding segment repeat
  for (const wo of workorders) {
    const segsUsed = usedSegPerWO.get(wo) || new Set();
    if (!segsUsed.has(segmentName)) return wo;
  }
  return null;
}

function markUsed(usedSegPerWO, wo, segmentName) {
  if (!usedSegPerWO.has(wo)) usedSegPerWO.set(wo, new Set());
  usedSegPerWO.get(wo).add(segmentName);
}

/**
 * Fills the hardcoded Acoustic deployment template with today's top workorders.
 *
 * Structure per list block:
 *   headerIdx + 0  → list name row, col[8] === "Time (PST)"  (list header)
 *   headerIdx + 1  → TODAY Creative row  ← fill workorders HERE
 *   headerIdx + 2  → Query row           ← read segment column positions from here
 *   headerIdx + 3+ → metadata / tomorrow rows — preserve untouched
 *
 * Filling rules:
 *   - FPDS_SEND columns     → priority slots, get top of the ranked pool first
 *   - Recent_Active columns → waterfall, filled only after FPDS is satisfied
 *   - Any other label       → treated as priority (defensive default)
 *   - Same workorder CAN appear multiple times per list, but ONLY in different segments
 *   - The algorithm tries to give each top workorder 2 placements per list before moving on
 *   - Continues down the score ranking (TOP_TIER → SECOND_TIER) until all slots are filled
 *
 * @param {string[]} regularWorkorders  Deployable workorder codes, all tiers, ranked by score
 * @returns {{ csvString: string, rows: string[][], headerIndices: number[] }}
 */
// dayMode: 0 = today only, 1 = tomorrow mode (fills headerIdx+7/+8), 2 = 2-day mode (same rows, double rotation)
// tomorrowPool: if provided, use this ordered workorder list for tomorrow rows instead of regularWorkorders
//
// The legacy `slfWorkorders` parameter has been removed: the 5-28 Acoustic
// template no longer has any "SEND ALL" columns, so SLF workorders have no
// dedicated home and are no longer placed by this filler.
export function fillAcousticTemplate(regularWorkorders, { dayMode = 0, tomorrowPool = null } = {}) {
  const tmrWOs = tomorrowPool || regularWorkorders;
  const tomorrowMode = dayMode >= 1;
  const parsed = Papa.parse(ACOUSTIC_TEMPLATE_CSV, {
    header: false,
    skipEmptyLines: false,
  });

  // Deep-copy to avoid mutating the parsed arrays
  const rows = parsed.data.map(row => [...row]);

  // ── Global 1-hour gap enforcement ────────────────────────────────────────────
  // Tracks every (workorder → Set<col>) placement across ALL lists.
  // Any workorder already placed within ±2 columns (±40 min) of target col is
  // skipped; the slot is left empty rather than violating the ≥60-min rule.
  const MIN_COL_GAP = 3; // 3 × 20-min intervals = 60 minutes
  const todayTracker = new Map(); // Map<wo, Set<col>>
  const tmrTracker   = new Map(); // separate tracker for tomorrow rows

  function acNoConflict(wo, col, tracker) {
    const placed = tracker.get(wo);
    if (!placed) return true;
    for (const c of placed) {
      if (Math.abs(c - col) < MIN_COL_GAP) return false;
    }
    return true;
  }

  function acTrack(wo, col, tracker) {
    if (!tracker.has(wo)) tracker.set(wo, new Set());
    tracker.get(wo).add(col);
  }

  // Gap-aware replacement for findBestWO.
  // Pass 1: highest-ranked WO satisfying segment, maxUses, AND the 1-hour gap — ideal case.
  // Pass 2: if every eligible WO has a time conflict, pick the one whose nearest existing
  //         placement is FURTHEST from this column (minimum violation).  An unplaced WO is
  //         returned immediately since it has no conflict at all.  Slot is never left empty.
  function pickWO(workorders, segName, usedSegPerWO, col, tracker, maxUses = 2) {
    // Pass 1 — gap-respecting
    for (const wo of workorders) {
      const segsUsed = usedSegPerWO.get(wo) || new Set();
      if (!segsUsed.has(segName) && segsUsed.size < maxUses && acNoConflict(wo, col, tracker)) return wo;
    }
    // Pass 2 — all WOs conflict; pick the one placed furthest from this column
    let bestWO = null;
    let bestDist = -1;
    for (const wo of workorders) {
      const segsUsed = usedSegPerWO.get(wo) || new Set();
      if (segsUsed.has(segName) || segsUsed.size >= maxUses) continue;
      const placed = tracker.get(wo);
      if (!placed) return wo; // never placed anywhere → use immediately
      let minDist = Infinity;
      for (const c of placed) minDist = Math.min(minDist, Math.abs(c - col));
      if (minDist > bestDist) { bestDist = minDist; bestWO = wo; }
    }
    return bestWO;
  }

  // Locate all list-header rows (col[8] === "Time (PST)")
  const headerIndices = [];
  rows.forEach((row, idx) => {
    if ((row[8] || '').trim() === 'Time (PST)') headerIndices.push(idx);
  });

  for (let listIdx = 0; listIdx < headerIndices.length; listIdx++) {
    const headerIdx = headerIndices[listIdx];
    const creativeRowIdx = headerIdx + 1;
    const queryRowIdx = headerIdx + 2;
    if (queryRowIdx >= rows.length) continue;

    const queryRow = rows[queryRowIdx] || [];
    const creativeRow = [...(rows[creativeRowIdx] || [])];

    // Pad creative row so every query column index is addressable
    while (creativeRow.length < queryRow.length) creativeRow.push('');

    // Identify segment column positions from the Query row (col > 8, non-empty).
    //
    // Priority tiers (filled in this order so top workorders land in FPDS first):
    //   1. FPDS_SEND      → primary slots, get the ranked regular pool
    //   2. Recent_Active  → waterfall slots, filled after FPDS is satisfied
    //   3. anything else  → treated as priority (defensive default)
    const fpdsCols = [];
    const recentActiveCols = [];
    const otherCols = [];

    for (let col = 9; col < queryRow.length; col++) {
      const seg = (queryRow[col] || '').trim();
      if (!seg) continue;
      if (/fpds[_ ]?send/i.test(seg)) fpdsCols.push(col);
      else if (/recent[_ ]?active/i.test(seg)) recentActiveCols.push(col);
      else otherCols.push(col);
    }

    // Priority pool: FPDS_SEND + any unclassified segment. Stagger fill runs
    // on this pool first so top workorders saturate it before waterfall.
    const priorityCols = [...fpdsCols, ...otherCols];
    // Waterfall pool: Recent_Active is filled only AFTER priority is done.
    const waterfallCols = recentActiveCols;
    const regularCols = [...priorityCols, ...waterfallCols];

    // Clear existing workorder values at all segment positions
    regularCols.forEach(col => { creativeRow[col] = ''; });

    // Per-workorder segment tracking for this list (reset each list)
    const usedSegPerWO = new Map();

    // ── Regular slots → staggered two-pass fill ──
    //
    // Goal: WO1's two sends per list should be in the EARLY half of the day on
    // some lists and the LATE half on others, so the same workorder doesn't
    // cluster at one time across all lists.
    //
    // How it works:
    //   - Split regularCols into earlyHalf and lateHalf by absolute column order.
    //   - Rotate the START of each half by listIdx * step (step = half-length)
    //     so alternate lists begin in a different part of the day.
    //   - Pass 1 (maxUses=1): fill earlyHalf slots → each WO gets its FIRST send
    //     in the early half.
    //   - Pass 2 (maxUses=2): fill lateHalf slots → each WO gets its SECOND send
    //     in the late half, far from the first.
    //   - Any slots the other pass left empty are filled last.
    //
    // Stagger operates on priorityCols only — Recent_Active waterfall is a
    // separate sweep at the end. This guarantees no Recent_Active slot fills
    // while a priority slot is still empty.
    const half = Math.ceil(priorityCols.length / 2);
    const earlyHalf = priorityCols.slice(0, half);
    const lateHalf  = priorityCols.slice(half);

    const step = Math.max(1, Math.floor(half / 2));
    const rotE = earlyHalf.length > 0 ? (listIdx * step) % earlyHalf.length : 0;
    const rotL = lateHalf.length  > 0 ? (listIdx * step) % lateHalf.length  : 0;

    const staggeredEarly = [...earlyHalf.slice(rotE), ...earlyHalf.slice(0, rotE)];
    const staggeredLate  = [...lateHalf.slice(rotL),  ...lateHalf.slice(0, rotL)];

    // Pass 1 — first sends only (maxUses=1 keeps each WO to one placement here)
    for (const col of staggeredEarly) {
      const seg = (queryRow[col] || '').trim();
      const wo = pickWO(regularWorkorders, seg, usedSegPerWO, col, todayTracker, 1);
      if (wo) { creativeRow[col] = wo; markUsed(usedSegPerWO, wo, seg); acTrack(wo, col, todayTracker); }
    }

    // Pass 2 — second sends in the late half (maxUses=2 allows second placement)
    for (const col of staggeredLate) {
      if (creativeRow[col]) continue;
      const seg = (queryRow[col] || '').trim();
      const wo = pickWO(regularWorkorders, seg, usedSegPerWO, col, todayTracker, 2);
      if (wo) { creativeRow[col] = wo; markUsed(usedSegPerWO, wo, seg); acTrack(wo, col, todayTracker); }
    }

    // Pass 3 — fill any remaining empty slots (overflow or odd-length lists)
    for (const col of regularCols) {
      if (creativeRow[col]) continue;
      const seg = (queryRow[col] || '').trim();
      const wo = pickWO(regularWorkorders, seg, usedSegPerWO, col, todayTracker, 2);
      if (wo) { creativeRow[col] = wo; markUsed(usedSegPerWO, wo, seg); acTrack(wo, col, todayTracker); }
    }

    rows[creativeRowIdx] = creativeRow;

    // ── Tomorrow Mode: fill the tomorrow row (headerIdx+7 Creative, headerIdx+8 Query) ──
    // Rule: same top workorders, but shifted so no workorder hits the same list+segment
    // combination it already occupies in TODAY's row.
    if (tomorrowMode) {
      const tmrCreativeRowIdx = headerIdx + 7;
      const tmrQueryRowIdx    = headerIdx + 8;
      if (tmrQueryRowIdx < rows.length) {
        const tmrQueryRow = rows[tmrQueryRowIdx] || [];
        const tmrCreativeRow = [...(rows[tmrCreativeRowIdx] || [])];
        while (tmrCreativeRow.length < tmrQueryRow.length) tmrCreativeRow.push('');

        const tmrFpdsCols = [];
        const tmrRecentActiveCols = [];
        const tmrOtherCols = [];
        for (let col = 9; col < tmrQueryRow.length; col++) {
          const seg = (tmrQueryRow[col] || '').trim();
          if (!seg) continue;
          if (/fpds[_ ]?send/i.test(seg)) tmrFpdsCols.push(col);
          else if (/recent[_ ]?active/i.test(seg)) tmrRecentActiveCols.push(col);
          else tmrOtherCols.push(col);
        }
        // Same priority order as today: FPDS → other → Recent_Active waterfall
        const tmrRegularCols = [...tmrFpdsCols, ...tmrOtherCols, ...tmrRecentActiveCols];

        tmrRegularCols.forEach(col => { tmrCreativeRow[col] = ''; });

        // Regular slots: use the same stagger but offset by an additional half-step
        // so tomorrow's start point is in the opposite half of today's.
        const tmrUsedSegPerWO = new Map();

        // Build a set of (col, workorder) pairs used in TODAY's row so we can avoid repeats
        const todaySlots = new Set(); // "col:wo"
        for (const col of regularCols) {
          const wo = (creativeRow[col] || '').trim();
          if (wo) todaySlots.add(col + ':' + wo);
        }

        const tmrHalf = Math.ceil(tmrRegularCols.length / 2);
        const tmrEarlyHalf = tmrRegularCols.slice(0, tmrHalf);
        const tmrLateHalf  = tmrRegularCols.slice(tmrHalf);

        // Stagger rotation across lists: each list steps by tmrStep columns.
        // Tomorrow mode (dayMode=1): no extra base shift (starts at col 0 for list 0).
        // 2-Day mode (dayMode=2): shift the base by one extra tmrStep so list 0
        //   starts where list 1 would on Tomorrow mode — genuinely different ordering.
        //   Since dayMode*tmrHalf % tmrHalf === 0 (multiple of cycle), we instead use
        //   tmrStep as the 2-Day extra offset, which is NOT a multiple of halfLength.
        const tmrStep = Math.max(1, Math.floor(tmrHalf / 2));
        const tmrBaseShift = dayMode === 2 ? tmrStep : 0;
        const tmrRotE = tmrEarlyHalf.length > 0 ? ((listIdx * tmrStep) + tmrBaseShift) % tmrEarlyHalf.length : 0;
        const tmrRotL = tmrLateHalf.length  > 0 ? ((listIdx * tmrStep) + tmrBaseShift) % tmrLateHalf.length  : 0;

        const tmrStaggeredEarly = [...tmrEarlyHalf.slice(tmrRotE), ...tmrEarlyHalf.slice(0, tmrRotE)];
        const tmrStaggeredLate  = [...tmrLateHalf.slice(tmrRotL),  ...tmrLateHalf.slice(0, tmrRotL)];

        // Helper: find best WO for tomorrow.
        // Pass 1: gap-respecting, avoids segment/maxUses/today-slot constraints.
        // Pass 2: all WOs conflict — pick the one placed furthest from this column
        //         to minimise the violation.  Slot is never left empty.
        function findBestWOTmr(wos, seg, col, maxUses) {
          // Pass 1 — gap-respecting
          for (const wo of wos) {
            const segsUsed = tmrUsedSegPerWO.get(wo) || new Set();
            if (segsUsed.has(seg)) continue;
            if (segsUsed.size >= maxUses) continue;
            if (todaySlots.has(col + ':' + wo)) continue;
            if (!acNoConflict(wo, col, tmrTracker)) continue;
            return wo;
          }
          // Pass 2 — all conflict; pick the WO placed furthest from this column
          let bestWO = null;
          let bestDist = -1;
          for (const wo of wos) {
            const segsUsed = tmrUsedSegPerWO.get(wo) || new Set();
            if (segsUsed.has(seg) || segsUsed.size >= maxUses) continue;
            const placed = tmrTracker.get(wo);
            if (!placed) return wo; // never placed anywhere → use immediately
            let minDist = Infinity;
            for (const c of placed) minDist = Math.min(minDist, Math.abs(c - col));
            if (minDist > bestDist) { bestDist = minDist; bestWO = wo; }
          }
          return bestWO;
        }

        for (const col of tmrStaggeredEarly) {
          const seg = (tmrQueryRow[col] || '').trim();
          const wo = findBestWOTmr(tmrWOs, seg, col, 1);
          if (wo) { tmrCreativeRow[col] = wo; markUsed(tmrUsedSegPerWO, wo, seg); acTrack(wo, col, tmrTracker); }
        }
        for (const col of tmrStaggeredLate) {
          if (tmrCreativeRow[col]) continue;
          const seg = (tmrQueryRow[col] || '').trim();
          const wo = findBestWOTmr(tmrWOs, seg, col, 2);
          if (wo) { tmrCreativeRow[col] = wo; markUsed(tmrUsedSegPerWO, wo, seg); acTrack(wo, col, tmrTracker); }
        }
        for (const col of tmrRegularCols) {
          if (tmrCreativeRow[col]) continue;
          const seg = (tmrQueryRow[col] || '').trim();
          const wo = pickWO(tmrWOs, seg, tmrUsedSegPerWO, col, tmrTracker, 2);
          if (wo) { tmrCreativeRow[col] = wo; markUsed(tmrUsedSegPerWO, wo, seg); acTrack(wo, col, tmrTracker); }
        }

        rows[tmrCreativeRowIdx] = tmrCreativeRow;
      }
    }
  }

  // ── Wipe all initials / signature cells across the entire sheet ──
  // The template marks initials rows with "Initals" (misspelled) at col[8].
  // Clear everything in those rows from col 9 onward.
  rows.forEach(row => {
    const marker = (row[8] || '').trim().toLowerCase();
    if (marker === 'initals' || marker === 'initials') {
      for (let col = 9; col < row.length; col++) {
        row[col] = '';
      }
    }
  });

  return {
    csvString: Papa.unparse(rows),
    rows,
    headerIndices,
  };
}

/**
 * Fills the hardcoded Iterable deployment template with today's top workorders.
 *
 * Structure per list block (16 rows):
 *   headerIdx + 0  → list name row, col[8] === "Time (PST)"  (list header)
 *   headerIdx + 1  → main Creative row, col[8] === "Creative", col[0] empty
 *                    ← fill GANGBUSTERS + RISING slots here (skip NL-prefixed values)
 *   headerIdx + 2  → Temp Segment row
 *   headerIdx + 3  → Segment row, col[8] === "Segment"
 *                    ← read which cols have active segment definitions
 *   headerIdx + 4  → Suppression / Completed row
 *   headerIdx + 5  → Domain / Remaining row
 *   headerIdx + 6  → Initials row ← cleared (signatures removed)
 *   headerIdx + 7  → blank
 *   headerIdx + 8  → SOFT ASK Creative row, col[0] === "SOFT ASK" ← LEAVE UNTOUCHED
 *   headerIdx + 9–12 → RISING / GANGBUSTERS / NEW / NEWSLETTER metadata rows
 *   headerIdx + 13–15 → blank / day-header rows
 *
 * Filling rules:
 *   - Identify active columns from the Segment row (col > 8, non-empty segment text)
 *   - NL-prefixed values in the Creative row are newsletter slots → preserve them
 *   - All other active columns → fill with top-ranked non-SLF workorders
 *   - No duplicate workorder within the same Creative row (same list)
 *   - SOFT ASK Creative row is never touched
 *
 * Strength ordering (GANGBUSTERS → RISING) is approximated by assigning the
 * highest-ranked workorders first as columns are encountered left to right.
 *
 * @param {string[]} regularWorkorders  Non-NL, non-SLF TOP+SECOND tier codes, ranked by score
 * @returns {{ csvString: string, rows: string[][], headerIndices: number[] }}
 */
// ─── Module-level segment classifier (used by fillIterableTemplate + fillNewWOsIntoIterableRows) ──
// Keyword-based fallback for segment values not found in ITERABLE_SEGMENT_TYPE_MAP.
function inferIterableSegmentType(segVal) {
  const v = segVal.toLowerCase();
  // ── GANGBUSTERS ─────────────────────────────────────────────────────────
  if (v.includes('a_listers'))                       return 'GANGBUSTERS';
  if (v.includes('donor_category_all'))              return 'GANGBUSTERS';
  if (/^monetary_\d/.test(v))                        return 'GANGBUSTERS';
  if (v.startsWith('demail_openers') ||
      v.includes('email_openers_120'))               return 'GANGBUSTERS';
  if (v.includes('email_clickers_120'))              return 'GANGBUSTERS';
  if (v.includes('warmup_active'))                   return 'GANGBUSTERS';
  if (v.startsWith('affinity_'))                     return 'GANGBUSTERS';
  if (v.includes('donors_alltime') ||
      v.includes('donors_p2p_alltime'))              return 'GANGBUSTERS';
  if (/\b(lead|iron|lazarus)\b/.test(v))             return 'GANGBUSTERS';
  if (v.includes('recent_active 15'))                return 'GANGBUSTERS';
  if (v.includes('email_nonengager_sample'))         return 'GANGBUSTERS';
  // ── RISING ──────────────────────────────────────────────────────────────
  if (v.startsWith('nondonor_'))                     return 'RISING';
  if (/^recency_\d/i.test(v))                        return 'RISING';
  if (/^frequency_\d/.test(v))                       return 'RISING';
  // Plain recent_active segments (no donor/engagement signals above) are
  // treated as "new creative" slots — filled by user-supplied new workorders
  // first, then SECOND_TIER fallback. They must NOT receive top-tier picks.
  if (v.includes('recent_active'))                   return 'NEW';
  return null; // unrecognised → clearOut
}

/**
 * Parse a previously-generated filled Iterable CSV to extract which workorder
 * occupied each column in each creative row. Used to avoid repeating the same
 * workorder in the same time-slot column on consecutive deployment days.
 *
 * @param {string} csvString  Raw CSV text of yesterday's Iterable sheet
 * @returns {Map<string, Set<number>>}  workorder → set of column indices it occupied
 */
export function parsePriorIterableSheet(csvString) {
  if (!csvString) return new Map();
  const parsed = Papa.parse(csvString, { header: false, skipEmptyLines: false });
  const rows = parsed.data;
  const priorCols = new Map(); // wo → Set<col>

  rows.forEach((row, idx) => {
    if ((row[8] || '').trim() !== 'Time (PST)') return;
    // hi+1 = today creative row, hi+8 = tomorrow creative row
    for (const crOff of [1, 8]) {
      const cr = rows[idx + crOff] || [];
      for (let col = 9; col < cr.length; col++) {
        const wo = (cr[col] || '').trim().toUpperCase();
        if (!wo || /^NL/i.test(wo) || wo === 'CREATIVE') continue;
        if (!priorCols.has(wo)) priorCols.set(wo, new Set());
        priorCols.get(wo).add(col);
      }
    }
  });

  return priorCols;
}

// tomorrowPool: if provided, use this ordered workorder list for tomorrow rows instead of regularWorkorders
export function fillIterableTemplate(regularWorkorders, { dayMode = 0, tomorrowPool = null, priorSheet = null } = {}) {
  const tmrWOs = tomorrowPool || regularWorkorders;
  const parsed = Papa.parse(ITERABLE_TEMPLATE_CSV, {
    header: false,
    skipEmptyLines: false,
  });

  const rows = parsed.data.map(row => [...row]);

  // Locate all list-header rows (col[8] === "Time (PST)")
  const headerIndices = [];
  rows.forEach((row, idx) => {
    if ((row[8] || '').trim() === 'Time (PST)') headerIndices.push(idx);
  });

  // ---------------------------------------------------------------------------
  // Each list block is 16 rows:
  //   headerIdx + 0  → Time (PST) header
  //   headerIdx + 1  → TODAY Creative   ← fill workorders here
  //   headerIdx + 2  → Today Temp Segment
  //   headerIdx + 3  → Today Segment    ← read column types from here
  //   headerIdx + 4  → Today Suppression
  //   headerIdx + 5  → Today Domain/Remaining
  //   headerIdx + 6  → Today Initials
  //   headerIdx + 7  → blank
  //   headerIdx + 8  → TOMORROW Creative ← fill when dayMode >= 1
  //   headerIdx + 9  → Tomorrow Temp Segment
  //   headerIdx + 10 → Tomorrow Segment  ← read column types for tomorrow
  //   headerIdx + 11 → Tomorrow Suppression
  //   headerIdx + 12 → Tomorrow Domain/Remaining
  //   headerIdx + 13 → Tomorrow Initials
  //   headerIdx + 14 → blank
  //   headerIdx + 15 → day-of-week labels row
  //
  // TODAY Creative = headerIdx+1, TODAY Segment = headerIdx+3
  // TOMORROW Creative = headerIdx+8, TOMORROW Segment = headerIdx+10
  // ---------------------------------------------------------------------------

  // Rows (1-indexed) that must never be touched — LISTWISE blocks with
  // hardcoded workorders.  Stored as the 0-indexed headerIdx of each block.
  // rows 446-451 → hi=444 (Johnson – ListWise, has hardcoded NRSC4742)
  // All other formerly-listed blocks (Coolidge 364, Harding 412, Roosevelt 476,
  // Taft 492, Wilson 508) are FRONTLINE lists with placeholder text only — they
  // receive dynamically assigned workorders like any other list.
  const LISTWISE_HEADER_INDICES = new Set([444]);

  // Classify columns for a given section (today or tomorrow).
  // segRowOff = offset from headerIdx to segment row (3 for today, 10 for tomorrow)
  // crOff     = offset from headerIdx to creative row (1 for today, 8 for tomorrow)
  function classifyCols(headerIdx, segRowOff, crOff, gangOut, riseOut, clearOut) {
    // Skip protected LISTWISE blocks entirely — never clear or overwrite them
    if (LISTWISE_HEADER_INDICES.has(headerIdx)) return;

    const segRowIdx = headerIdx + segRowOff;
    if (segRowIdx >= rows.length) return;
    const segmentRow = rows[segRowIdx] || [];
    const creativeRow = rows[headerIdx + crOff] || [];

    for (let col = 9; col < segmentRow.length; col++) {
      const segVal = (segmentRow[col] || '').trim();
      if (!segVal) continue;
      if (segVal.toLowerCase() === 'amcom_ti') continue;
      if (segVal.toLowerCase() === 'segment') continue; // placeholder label
      if (/^NL/i.test((creativeRow[col] || '').trim())) continue;
      if ((creativeRow[col] || '').trim().toUpperCase() === 'CREATIVE') continue; // placeholder

      // Exact map lookup → keyword fallback for newer segment formats
      const type = ITERABLE_SEGMENT_TYPE_MAP.get(segVal) ??
                   ITERABLE_SEGMENT_TYPE_MAP.get(segVal.toLowerCase()) ??
                   inferIterableSegmentType(segVal);
      const entry = { headerIdx, col, crOff };
      if (type === 'GANGBUSTERS') gangOut.push(entry);
      else if (type === 'RISING') riseOut.push(entry);
      else clearOut.push(entry);
    }
  }

  const todayGang = [], todayRise = [], todayClear = [];
  const tmrGang   = [], tmrRise   = [], tmrClear   = [];

  for (const headerIdx of headerIndices) {
    classifyCols(headerIdx, 3,  1, todayGang, todayRise, todayClear);
    if (dayMode >= 1) classifyCols(headerIdx, 10, 8, tmrGang, tmrRise, tmrClear);
  }

  // Clear NEW / unrecognised columns (both sections)
  for (const { headerIdx, col, crOff } of [...todayClear, ...tmrClear]) {
    const creativeRow = rows[headerIdx + crOff];
    if (creativeRow) creativeRow[col] = '';
  }

  // Group entries by (headerIdx, crOff) pair → list of cols for that list+section
  function groupByList(items) {
    const map = new Map();
    for (const { headerIdx, col, crOff } of items) {
      const key = `${headerIdx}:${crOff}`;
      if (!map.has(key)) map.set(key, { headerIdx, crOff, cols: [] });
      map.get(key).cols.push(col);
    }
    return [...map.values()];
  }

  // usedPerList keyed by "headerIdx:crOff" — seeded with preserved NL values
  const usedPerList = new Map();
  function initUsed(headerIdx, crOff) {
    const key = `${headerIdx}:${crOff}`;
    if (usedPerList.has(key)) return usedPerList.get(key);
    const used = new Set();
    const creativeRow = rows[headerIdx + crOff] || [];
    for (let col = 9; col < creativeRow.length; col++) {
      const v = (creativeRow[col] || '').trim();
      if (/^NL/i.test(v)) used.add(v);
    }
    usedPerList.set(key, used);
    return used;
  }

  // Global 1-hour gap tracker for Iterable today rows.
  // Same workorder must be ≥3 columns apart across ALL lists on this sheet.
  const iterTodayTracker = new Map(); // Map<wo, Set<col>>
  const ITER_MIN_COL_GAP = 3;

  function iterNoConflict(wo, col) {
    const placed = iterTodayTracker.get(wo);
    if (!placed) return true;
    for (const c of placed) {
      if (Math.abs(c - col) < ITER_MIN_COL_GAP) return false;
    }
    return true;
  }

  function iterTrack(wo, col) {
    if (!iterTodayTracker.has(wo)) iterTodayTracker.set(wo, new Set());
    iterTodayTracker.get(wo).add(col);
  }

  // Fill a grouped list set with staggered rotation and strict 1-hour gap enforcement.
  //
  // For each slot on each list, scan the full ranked pool from rank 0 and pick
  // the highest-ranked workorder that:
  //   (a) has not already been placed on this list (per-list dedup), AND
  //   (b) has no existing placement within ±2 columns across ANY list (1-hour gap).
  // If no gap-respecting workorder exists the slot is left empty — the gap rule
  // is NEVER violated, there is no fallback.
  //
  // Per-list scanning (vs. a shared advancing ptr) is essential: a shared ptr
  // caused different workorders to pile up at the same column across lists,
  // producing gap=0 violations between the same workorder on different lists
  // when the gapWO fallback re-introduced already-tracked workorders.
  function fillGroups(byList, dayOffset) {
    byList.forEach(({ headerIdx, crOff, cols }, listIdx) => {
      const creativeRow = rows[headerIdx + crOff];
      if (!creativeRow || cols.length === 0) return;
      while (creativeRow.length <= Math.max(...cols)) creativeRow.push('');
      const used = initUsed(headerIdx, crOff);

      // Pre-clear every classified column so template artifacts (pre-filled
      // workorders in the CSV) don't survive in slots our algorithm skips.
      // Skipped slots must be blank, not untracked template values.
      for (const col of cols) creativeRow[col] = '';

      const step     = Math.max(1, Math.floor(cols.length / 2));
      const dayShift = dayOffset * Math.ceil(cols.length / 2);
      const rot      = ((listIdx * step) + dayShift) % cols.length;
      const staggeredCols = [...cols.slice(rot), ...cols.slice(0, rot)];

      for (const col of staggeredCols) {
        // Two-pass scan from rank 0:
        // Pass 1 — prefer a WO that wasn't in this exact column yesterday
        // Pass 2 — fall back to yesterday's occupant if no fresh alternative exists
        // The time-gap rule (iterNoConflict) is enforced in both passes.
        let placed = false;

        if (priorSheet) {
          for (const wo of regularWorkorders) {
            if (!used.has(wo) && iterNoConflict(wo, col) && !priorSheet.get(wo)?.has(col)) {
              creativeRow[col] = wo;
              used.add(wo);
              iterTrack(wo, col);
              placed = true;
              break;
            }
          }
        }

        if (!placed) {
          // Fallback: pick highest-ranked gap-respecting WO regardless of prior position
          for (const wo of regularWorkorders) {
            if (!used.has(wo) && iterNoConflict(wo, col)) {
              creativeRow[col] = wo;
              used.add(wo);
              iterTrack(wo, col);
              break;
            }
          }
        }
        // No gap-respecting WO found → slot stays blank (strict enforcement)
      }
    });
  }

  // TODAY: GANGBUSTERS first (top workorders), RISING fills remaining slots.
  // Both share the same per-list `used` set (same headerIdx:crOff key), so
  // WOs placed in GANG slots are automatically excluded from RISE slots.
  const todayGangByList = groupByList(todayGang);
  const todayRiseByList = groupByList(todayRise);
  fillGroups(todayGangByList, 0);
  fillGroups(todayRiseByList, 0);

  // TOMORROW (dayMode >= 1): mirror Acoustic's per-list approach.
  // Each list resets ptr=0 so it always gets the same top workorders as today,
  // just placed in different time-slot columns (dayMode * half-width rotation).
  // GANGBUSTERS fills first within each list, RISING continues from same ptr.
  if (dayMode >= 1) {
    // Build lookup: headerIdx → { gangCols, riseCols }
    const tmrByHi = new Map();
    for (const { headerIdx, col } of tmrGang) {
      if (!tmrByHi.has(headerIdx)) tmrByHi.set(headerIdx, { gangCols: [], riseCols: [] });
      tmrByHi.get(headerIdx).gangCols.push(col);
    }
    for (const { headerIdx, col } of tmrRise) {
      if (!tmrByHi.has(headerIdx)) tmrByHi.set(headerIdx, { gangCols: [], riseCols: [] });
      tmrByHi.get(headerIdx).riseCols.push(col);
    }

    // ── Global 1-hour time-gap enforcement ───────────────────────────────────
    // Each list resets ptr to 0 (all lists get the same top workorders), so the
    // same workorder would land on the same column across every list if we only
    // use rotation.  The tracker below records every (workorder, column) pair
    // placed across ALL lists and rejects placements within ±2 columns of an
    // existing one (±2 columns = ±40 min → enforces ≥60-min gap).
    const tmrTimeTracker = new Map(); // Map<wo, Set<col>>
    const TMR_MIN_COL_GAP = 3;        // 60 minutes at 20-min intervals

    function tmrNoConflict(wo, col) {
      const placed = tmrTimeTracker.get(wo);
      if (!placed) return true;
      for (const c of placed) {
        if (Math.abs(c - col) < TMR_MIN_COL_GAP) return false;
      }
      return true;
    }

    function tmrTrack(wo, col) {
      if (!tmrTimeTracker.has(wo)) tmrTimeTracker.set(wo, new Set());
      tmrTimeTracker.get(wo).add(col);
    }

    headerIndices.forEach((headerIdx, listIdx) => {
      const entry = tmrByHi.get(headerIdx);
      if (!entry) return;
      const { gangCols, riseCols } = entry;
      const tmrCrRow = rows[headerIdx + 8];
      if (!tmrCrRow) return;

      const allCols = [...gangCols, ...riseCols];
      if (allCols.length === 0) return;
      while (tmrCrRow.length <= Math.max(...allCols)) tmrCrRow.push('');

      const used = initUsed(headerIdx, 8); // seeded with NL values only

      function stagger(cols) {
        if (cols.length === 0) return [];
        const step      = Math.max(1, Math.floor(cols.length / 2));
        const baseShift = dayMode === 2 ? step : 0;
        const rot       = ((listIdx * step) + baseShift) % cols.length;
        return [...cols.slice(rot), ...cols.slice(0, rot)];
      }

      // For each slot, find the highest-ranked workorder that:
      //   (a) has not been placed on THIS list (no per-list duplicate), AND
      //   (b) has no existing placement within ±2 cols on ANY list (1-hour gap).
      // If no gap-respecting WO exists, pick the one placed furthest from this
      // column to minimise the violation — slot is never left empty.
      function fillTmrSlot(col, wos) {
        // Pass 1: gap-respecting
        for (const wo of wos) {
          if (!used.has(wo) && tmrNoConflict(wo, col)) {
            tmrCrRow[col] = wo;
            used.add(wo);
            tmrTrack(wo, col);
            return;
          }
        }
        // Pass 2: all conflict — pick the WO placed furthest from this column
        let bestWO = null;
        let bestDist = -1;
        for (const wo of wos) {
          if (used.has(wo)) continue;
          const placed = tmrTimeTracker.get(wo);
          if (!placed) { bestWO = wo; break; } // unplaced anywhere → use immediately
          let minDist = Infinity;
          for (const c of placed) minDist = Math.min(minDist, Math.abs(c - col));
          if (minDist > bestDist) { bestDist = minDist; bestWO = wo; }
        }
        if (bestWO) {
          tmrCrRow[col] = bestWO;
          used.add(bestWO);
          tmrTrack(bestWO, col);
        }
      }

      // Fill GANGBUSTERS first (highest priority), then RISING
      for (const col of stagger(gangCols)) fillTmrSlot(col, tmrWOs);
      for (const col of stagger(riseCols))  fillTmrSlot(col, tmrWOs);
    });
  }

  // Wipe initials / signature rows (col[8] === "Initals" or "Initials")
  rows.forEach(row => {
    const marker = (row[8] || '').trim().toLowerCase();
    if (marker === 'initals' || marker === 'initials') {
      for (let col = 9; col < row.length; col++) row[col] = '';
    }
  });

  // ── Post-fill gap validation ──────────────────────────────────────────────
  // Scan ALL today creative rows; log any workorder that appears within
  // 2 columns of itself across any two lists (≥3 columns = 60 min required).
  {
    const allPlacements = new Map(); // wo → [{listIdx, headerIdx, col}]
    headerIndices.forEach((headerIdx, listIdx) => {
      if (LISTWISE_HEADER_INDICES.has(headerIdx)) return;
      const crRow = rows[headerIdx + 1] || [];
      for (let col = 9; col < crRow.length; col++) {
        const v = (crRow[col] || '').trim();
        if (!v || /^NL/i.test(v)) continue;
        if (!allPlacements.has(v)) allPlacements.set(v, []);
        allPlacements.get(v).push({ listIdx, headerIdx, col });
      }
    });
    let violations = 0;
    for (const [wo, placements] of allPlacements) {
      for (let i = 0; i < placements.length; i++) {
        for (let j = i + 1; j < placements.length; j++) {
          const gap = Math.abs(placements[i].col - placements[j].col);
          if (gap < 3) {
            console.warn(`[GAP VIOLATION] ${wo}: list${placements[i].listIdx}(hi=${placements[i].headerIdx}) col${placements[i].col} ↔ list${placements[j].listIdx}(hi=${placements[j].headerIdx}) col${placements[j].col}  gap=${gap}`);
            violations++;
          }
        }
      }
    }
    if (violations === 0) console.log('[GAP VALIDATION] ✓ No violations found in Iterable today rows.');
    else console.error(`[GAP VALIDATION] ✗ ${violations} violation(s) found!`);
  }

  return {
    csvString: Papa.unparse(rows),
    rows,
    headerIndices,
  };
}

/**
 * Fills the hardcoded Verve deployment template.
 *
 * Block structure (14 rows per block, col[8] labels each row):
 *   hi + 0  → Time (PST) header
 *   hi + 1  → TODAY Creative     ← fill TOP PREFORMERS + GANGBUSTERS cols
 *   hi + 2  → TODAY Selection/Segment  ← read segment types here
 *   hi + 3  → Sending Domain
 *   hi + 4  → IP Pool
 *   hi + 5  → Initials           ← clear
 *   hi + 6  → blank
 *   hi + 7  → TOMORROW Creative  ← fill when dayMode >= 1
 *   hi + 8  → TOMORROW Selection/Segment
 *   hi + 9  → Sending Domain
 *   hi + 10 → IP Pool
 *   hi + 11 → Initials           ← clear
 *   hi + 12-13 → blank
 *
 * Segment classification:
 *   segment contains "TOP PRE"     → fill first (highest-ranked workorders)
 *   segment contains "GANGBUSTERS" → fill second
 *   anything else (NEW, RECENT ACTIVE, etc.) → leave completely untouched
 *
 * Cross-list 1-hour time gap enforced via global time tracker.
 *
 * @param {string[]} regularWorkorders  Ranked workorder codes for Verve
 * @param {{ dayMode?: number, tomorrowPool?: string[]|null }} options
 */
/**
 * Parse a previously-generated filled Verve CSV to extract which workorder
 * occupied each column. Used to avoid repeating the same WO in the same
 * time-slot column on consecutive deployment days.
 */
export function parsePriorVerveSheet(csvString) {
  if (!csvString) return new Map();
  const parsed = Papa.parse(csvString, { header: false, skipEmptyLines: false });
  const rows = parsed.data;
  const priorCols = new Map();

  rows.forEach((row, idx) => {
    if ((row[8] || '').trim() !== 'Time (PST)') return;
    for (const crOff of [1, 7]) { // today creative = hi+1, tomorrow = hi+7
      const cr = rows[idx + crOff] || [];
      for (let col = 9; col < cr.length; col++) {
        const wo = (cr[col] || '').trim().toUpperCase();
        if (!wo || /^NL/i.test(wo)) continue;
        if (!priorCols.has(wo)) priorCols.set(wo, new Set());
        priorCols.get(wo).add(col);
      }
    }
  });

  return priorCols;
}

export function fillVerveTemplate(regularWorkorders, { dayMode = 0, tomorrowPool = null, priorSheet = null } = {}) {
  const tmrWOs = tomorrowPool || regularWorkorders;
  const parsed = Papa.parse(VERVE_TEMPLATE_CSV, { header: false, skipEmptyLines: false });
  const rows = parsed.data.map(row => [...row]);

  // Locate all list-header rows
  const headerIndices = [];
  rows.forEach((row, idx) => {
    if ((row[8] || '').trim() === 'Time (PST)') headerIndices.push(idx);
  });

  const MIN_COL_GAP = 3; // 3 × 20-min slots = 60 minutes

  // Global time trackers (separate for today and tomorrow)
  const todayTracker = new Map(); // Map<wo, Set<col>>
  const tmrTracker   = new Map();

  function noConflict(wo, col, tracker) {
    const placed = tracker.get(wo);
    if (!placed) return true;
    for (const c of placed) {
      if (Math.abs(c - col) < MIN_COL_GAP) return false;
    }
    return true;
  }

  function trackPlacement(wo, col, tracker) {
    if (!tracker.has(wo)) tracker.set(wo, new Set());
    tracker.get(wo).add(col);
  }

  // Identify TOP_PRE and GANGBUSTERS cols from a segment row.
  // Returns { topCols, gangCols, clearCols }
  //   topCols   → fill with ranked workorders (highest priority)
  //   gangCols  → fill with ranked workorders (second priority)
  //   clearCols → NEW, RECENT ACTIVE, SEND 1/2, etc. — wipe old template
  //               values but do NOT fill with new workorders
  function classifyCols(headerIdx, segRowOff) {
    const segRowIdx = headerIdx + segRowOff;
    if (segRowIdx >= rows.length) return { topCols: [], gangCols: [], clearCols: [] };
    const segRow = rows[segRowIdx] || [];
    const topCols   = [];
    const gangCols  = [];
    const clearCols = [];
    for (let col = 9; col < segRow.length; col++) {
      const seg = (segRow[col] || '').trim().toUpperCase();
      if (!seg) continue;
      if (seg.includes('TOP PRE'))         topCols.push(col);
      else if (seg.includes('GANGBUSTER')) gangCols.push(col);
      else                                 clearCols.push(col); // NEW, RECENT ACTIVE, etc.
    }
    return { topCols, gangCols, clearCols };
  }

  // Fill a single slot: scan workorder pool for first WO that (a) is not already
  // on this block and (b) has no time conflict (≥60-min gap across all blocks).
  // Two-pass: Pass 1 avoids the same column as yesterday (priorSheet); Pass 2
  // falls back to any gap-respecting WO if no fresh alternative exists.
  // If no qualifying WO exists the slot is left empty — strict enforcement,
  // no fallback that would violate the gap rule.
  function fillSlot(col, wos, used, tracker, crRow) {
    // Pass 1: prefer a WO that wasn't in this column yesterday
    if (priorSheet) {
      for (const wo of wos) {
        if (!used.has(wo) && noConflict(wo, col, tracker) && !priorSheet.get(wo)?.has(col)) {
          crRow[col] = wo;
          used.add(wo);
          trackPlacement(wo, col, tracker);
          return;
        }
      }
    }
    // Pass 2: fallback — any gap-respecting WO regardless of prior position
    for (const wo of wos) {
      if (!used.has(wo) && noConflict(wo, col, tracker)) {
        crRow[col] = wo;
        used.add(wo);
        trackPlacement(wo, col, tracker);
        return;
      }
    }
    // No gap-respecting WO available → leave slot empty
  }

  // ── TODAY ──────────────────────────────────────────────────────────────────
  for (const headerIdx of headerIndices) {
    const { topCols, gangCols, clearCols } = classifyCols(headerIdx, 2);
    const allFill = [...topCols, ...gangCols];
    const allClear = [...allFill, ...clearCols];
    if (allClear.length === 0) continue;

    const crRow = rows[headerIdx + 1];
    if (!crRow) continue;
    while (crRow.length <= Math.max(...allClear)) crRow.push('');

    // Clear ALL classified columns (fill targets + NEW/RECENT ACTIVE) so no
    // old template values bleed through into the output
    allClear.forEach(col => { crRow[col] = ''; });

    const used = new Set();
    for (const col of topCols)  fillSlot(col, regularWorkorders, used, todayTracker, crRow);
    for (const col of gangCols) fillSlot(col, regularWorkorders, used, todayTracker, crRow);
    // clearCols are wiped above and intentionally left empty
  }

  // ── TOMORROW ───────────────────────────────────────────────────────────────
  if (dayMode >= 1) {
    for (const headerIdx of headerIndices) {
      const tmrCrRowIdx = headerIdx + 7;
      if (tmrCrRowIdx >= rows.length) continue;

      const { topCols, gangCols, clearCols } = classifyCols(headerIdx, 8);
      const allFill = [...topCols, ...gangCols];
      const allClear = [...allFill, ...clearCols];
      if (allClear.length === 0) continue;

      const tmrCrRow = rows[tmrCrRowIdx];
      if (!tmrCrRow) continue;
      while (tmrCrRow.length <= Math.max(...allClear)) tmrCrRow.push('');

      allClear.forEach(col => { tmrCrRow[col] = ''; });

      const used = new Set();
      for (const col of topCols)  fillSlot(col, tmrWOs, used, tmrTracker, tmrCrRow);
      for (const col of gangCols) fillSlot(col, tmrWOs, used, tmrTracker, tmrCrRow);
      // clearCols are wiped above and intentionally left empty
    }
  }

  // ── Clear initials rows across the entire sheet ────────────────────────────
  rows.forEach(row => {
    const marker = (row[8] || '').trim().toLowerCase();
    if (marker === 'initals' || marker === 'initials') {
      for (let col = 9; col < row.length; col++) row[col] = '';
    }
  });

  return { csvString: Papa.unparse(rows), rows, headerIndices };
}

/**
 * Convert raw 2-D rows array to TSV string for clipboard paste into Excel / Google Sheets.
 */
export function rawRowsToTsv(rows) {
  return rows.map(row => row.join('\t')).join('\n');
}

// ─── New-workorder slot filling ───────────────────────────────────────────────
//
// After regular fills (TOP PRE / GANGBUSTERS / RISING) are complete, a separate
// pass places user-supplied "New Work Orders" into the NEW / RECENT ACTIVE
// clearCol slots that the main filler leaves empty.
//
// Gap rule: same workorder may not appear in any slot within 4 columns (80 min)
// of an existing placement — enforced via a sharedTracker Map that is passed
// between Verve and Iterable so the gap holds across both ESPs.
//
// Fill order: Verve slots → Iterable slots (Verve has priority).
// Within each ESP slots are sorted by column number (soonest time first).

const NEW_WO_MIN_COL_GAP = 4;  // 80 min ÷ 20 min per column
const MAX_NEW_WO_PLACEMENTS = 5; // each new workorder appears at most 5 times total across all ESPs

function newWONoConflict(wo, col, tracker) {
  const placed = tracker.get(wo);
  if (!placed) return true;
  for (const c of placed) {
    if (Math.abs(c - col) < NEW_WO_MIN_COL_GAP) return false;
  }
  return true;
}

function newWOTrackPlacement(wo, col, tracker) {
  if (!tracker.has(wo)) tracker.set(wo, new Set());
  tracker.get(wo).add(col);
}

/**
 * Fill Verve NEW / RECENT ACTIVE (clearCol) slots with newWorkorders.
 * Slots are visited in column order (soonest first) across all blocks.
 * Mutates rows in place; updates sharedTracker with placements made.
 */
export function fillNewWOsIntoVerveRows(rows, headerIndices, newWorkorders, sharedTracker) {
  if (!newWorkorders || newWorkorders.length === 0) return;

  // Collect all clearCol slots: anything that isn't TOP PRE or GANGBUSTER
  const slots = []; // [{ headerIdx, col }]
  for (const headerIdx of headerIndices) {
    const segRowIdx = headerIdx + 2;
    if (segRowIdx >= rows.length) continue;
    const segRow = rows[segRowIdx] || [];
    for (let col = 9; col < segRow.length; col++) {
      const seg = (segRow[col] || '').trim().toUpperCase();
      if (!seg) continue;
      if (seg.includes('TOP PRE') || seg.includes('GANGBUSTER')) continue;
      slots.push({ headerIdx, col });
    }
  }

  // Soonest time first → lowest column index first
  slots.sort((a, b) => a.col - b.col);

  const usedPerBlock = new Map(); // headerIdx → Set<wo>

  for (const { headerIdx, col } of slots) {
    const crRow = rows[headerIdx + 1];
    if (!crRow) continue;
    while (crRow.length <= col) crRow.push('');
    if ((crRow[col] || '').trim()) continue; // slot already filled by regular pass

    if (!usedPerBlock.has(headerIdx)) usedPerBlock.set(headerIdx, new Set());
    const usedInBlock = usedPerBlock.get(headerIdx);

    for (const wo of newWorkorders) {
      if ((sharedTracker.get(wo)?.size ?? 0) >= MAX_NEW_WO_PLACEMENTS) continue;
      if (!usedInBlock.has(wo) && newWONoConflict(wo, col, sharedTracker)) {
        crRow[col] = wo;
        usedInBlock.add(wo);
        newWOTrackPlacement(wo, col, sharedTracker);
        break;
      }
    }
  }
}

/**
 * Fill Iterable NEW / unrecognised (clearOut) slots with newWorkorders.
 * The sharedTracker carries over Verve placements so the 80-min gap is
 * respected across both ESPs.  Mutates rows in place.
 */
export function fillNewWOsIntoIterableRows(rows, headerIndices, newWorkorders, sharedTracker, fallbackWorkorders = []) {
  if ((!newWorkorders || newWorkorders.length === 0) &&
      (!fallbackWorkorders || fallbackWorkorders.length === 0)) return;

  const LISTWISE = new Set([444]); // only Johnson has hardcoded workorders

  // Collect all clearOut slots from today creative rows (crOff=1, segOff=3)
  const slots = []; // [{ headerIdx, col }]
  for (const headerIdx of headerIndices) {
    if (LISTWISE.has(headerIdx)) continue;
    const segRowIdx = headerIdx + 3;
    if (segRowIdx >= rows.length) continue;
    const segmentRow = rows[segRowIdx] || [];
    const creativeRow = rows[headerIdx + 1] || [];

    for (let col = 9; col < segmentRow.length; col++) {
      const segVal = (segmentRow[col] || '').trim();
      if (!segVal) continue;
      if (segVal.toLowerCase() === 'amcom_ti') continue;
      if (segVal.toLowerCase() === 'segment') continue; // placeholder label
      if (/^NL/i.test((creativeRow[col] || '').trim())) continue;
      if ((creativeRow[col] || '').trim().toUpperCase() === 'CREATIVE') continue; // placeholder

      const type = ITERABLE_SEGMENT_TYPE_MAP.get(segVal) ??
                   ITERABLE_SEGMENT_TYPE_MAP.get(segVal.toLowerCase()) ??
                   inferIterableSegmentType(segVal);
      if (type !== 'GANGBUSTERS' && type !== 'RISING') {
        slots.push({ headerIdx, col });
      }
    }
  }

  // Soonest first
  slots.sort((a, b) => a.col - b.col);

  const usedPerBlock = new Map(); // headerIdx → Set<wo>

  for (const { headerIdx, col } of slots) {
    const crRow = rows[headerIdx + 1];
    if (!crRow) continue;
    while (crRow.length <= col) crRow.push('');
    if ((crRow[col] || '').trim()) continue; // already filled

    if (!usedPerBlock.has(headerIdx)) usedPerBlock.set(headerIdx, new Set());
    const usedInBlock = usedPerBlock.get(headerIdx);

    let placed = false;
    // Pass 1: prefer user-supplied newWorkorders (capped at MAX_NEW_WO_PLACEMENTS each).
    for (const wo of newWorkorders) {
      if ((sharedTracker.get(wo)?.size ?? 0) >= MAX_NEW_WO_PLACEMENTS) continue;
      if (!usedInBlock.has(wo) && newWONoConflict(wo, col, sharedTracker)) {
        crRow[col] = wo;
        usedInBlock.add(wo);
        newWOTrackPlacement(wo, col, sharedTracker);
        placed = true;
        break;
      }
    }
    // Pass 2: fall back to SECOND_TIER ("rising") workorders if no new WO fits.
    // TOP_TIER is intentionally excluded — these NEW/RECENT ACTIVE slots are
    // for new creative, never the best performers.
    if (!placed) {
      for (const wo of fallbackWorkorders) {
        if (!usedInBlock.has(wo) && newWONoConflict(wo, col, sharedTracker)) {
          crRow[col] = wo;
          usedInBlock.add(wo);
          newWOTrackPlacement(wo, col, sharedTracker);
          break;
        }
      }
    }
  }
}
