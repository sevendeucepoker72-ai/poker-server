/**
 * 2026-12-11 (player discipline step 7, "Report a player"; P7-SPEC section 6) - the table chat
 * evidence ring.
 *
 * Table chat (`chatMessage` in index.ts) is broadcast and never stored. A .online report
 * attaches the REPORTED player's last chat lines (Q20 default: no photos in v1), so this keeps a
 * short, in-memory tail of what each account said at each table:
 *   - at most `perTable` lines per table (default 50), oldest dropped first;
 *   - lines older than `maxAgeMs` (default 30 minutes) are dropped;
 *   - at most `maxTables` tables (default 2000): past it, the table whose LAST line is oldest
 *     is dropped whole.
 *
 * Pure and memory-only by design: it never writes to disk or a database, never logs a line's
 * text, and holds no names (only the LOCAL account id of the speaker). A restart loses it
 * (accepted risk, P7-SPEC "Risks"). One instance lives in index.ts; the chat handler pushes only
 * lines that were actually broadcast, and a removed table is cleared through
 * TableManager.onTableRemoved.
 */

export interface TableChatRingOptions {
  /** Lines kept per table (default 50). */
  perTable?: number;
  /** A line older than this is dropped (default 30 minutes). */
  maxAgeMs?: number;
  /** Tables tracked at most (default 2000). */
  maxTables?: number;
}

/** One stored line: the speaker's LOCAL account id, the text, when it was said (epoch ms). */
interface RingLine {
  userId: number;
  text: string;
  at: number;
}

/** A line as `linesOf` returns it: never the speaker id, never a name. */
export interface ChatRingLine {
  at: number;
  text: string;
}

/** The longest line kept (the table chat gate refuses anything longer). */
export const CHAT_RING_LINE_MAX = 200;

/**
 * 2026-12-11 review fix F01 (defence in depth; the master repairs it too): an UNPAIRED UTF-16
 * surrogate becomes U+FFFD, so the ring only ever holds well-formed text. A modified socket client
 * can send one, and a cut at CHAT_RING_LINE_MAX can split a pair. Postgres refuses a lone surrogate
 * escape in jsonb, so one such line made every .online report about its speaker answer 500 for
 * 30 minutes. One code unit becomes one code unit, so the 200 cap still holds. A regex, not
 * String.prototype.toWellFormed: tsconfig lib is ES2020.
 */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
export const wellFormedText = (s: string): string => s.replace(LONE_SURROGATE, '\uFFFD');

const positiveInt = (v: unknown, fallback: number): number => {
  const n = Number(v);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : fallback;
};

export class TableChatRing {
  readonly perTable: number;
  readonly maxAgeMs: number;
  readonly maxTables: number;
  private readonly tables = new Map<string, RingLine[]>();

  constructor({ perTable = 50, maxAgeMs = 30 * 60_000, maxTables = 2000 }: TableChatRingOptions = {}) {
    this.perTable = positiveInt(perTable, 50);
    this.maxAgeMs = positiveInt(maxAgeMs, 30 * 60_000);
    this.maxTables = positiveInt(maxTables, 2000);
  }

  /**
   * Record one broadcast line. Anything but a non-empty table id, a positive integer account id
   * and a STRING text is ignored (the ring never holds a non-string). The text is cut to
   * CHAT_RING_LINE_MAX, then an unpaired surrogate becomes U+FFFD (wellFormedText). Never throws.
   */
  push(tableId: string, localUserId: number | null | undefined, text: unknown, at: number = Date.now()): void {
    if (typeof tableId !== 'string' || !tableId) return;
    const userId = Number(localUserId);
    if (!Number.isInteger(userId) || userId <= 0) return;
    if (typeof text !== 'string' || !text) return;
    const when = Number.isFinite(at) ? at : Date.now();
    let lines = this.tables.get(tableId);
    if (!lines) {
      lines = [];
      this.tables.set(tableId, lines);
    }
    const kept = lines.filter((l) => when - l.at <= this.maxAgeMs);
    kept.push({ userId, text: wellFormedText(text.slice(0, CHAT_RING_LINE_MAX)), at: when });
    if (kept.length > this.perTable) kept.splice(0, kept.length - this.perTable);
    this.tables.set(tableId, kept);
    if (this.tables.size > this.maxTables) this.dropOldestTables();
  }

  /**
   * That account's lines at that table, still inside the age window, at most `max`, oldest
   * first (newest last). Copies: `{at, text}` only.
   */
  linesOf(tableId: string, localUserId: number | null | undefined, max: number = 10, now: number = Date.now()): ChatRingLine[] {
    const lines = typeof tableId === 'string' ? this.tables.get(tableId) : undefined;
    const userId = Number(localUserId);
    if (!lines || !Number.isInteger(userId) || userId <= 0) return [];
    const cap = positiveInt(max, 10);
    const mine = lines.filter((l) => l.userId === userId && now - l.at <= this.maxAgeMs);
    return mine.slice(Math.max(0, mine.length - cap)).map((l) => ({ at: l.at, text: l.text }));
  }

  /** Forget a table (it was removed). */
  clearTable(tableId: string): void {
    this.tables.delete(tableId);
  }

  /** Drop every expired line; a table left empty is forgotten. */
  prune(now: number = Date.now()): void {
    for (const [tableId, lines] of [...this.tables]) {
      const kept = lines.filter((l) => now - l.at <= this.maxAgeMs);
      if (kept.length === 0) this.tables.delete(tableId);
      else if (kept.length !== lines.length) this.tables.set(tableId, kept);
    }
  }

  /** Tables currently held. */
  size(): number {
    return this.tables.size;
  }

  /** Lines currently held, across every table (tests / health). */
  lineCount(): number {
    let n = 0;
    for (const lines of this.tables.values()) n += lines.length;
    return n;
  }

  private dropOldestTables(): void {
    while (this.tables.size > this.maxTables) {
      let oldestId: string | null = null;
      let oldestAt = Infinity;
      for (const [tableId, lines] of this.tables) {
        const last = lines.length ? lines[lines.length - 1].at : -Infinity;
        if (last < oldestAt) {
          oldestAt = last;
          oldestId = tableId;
        }
      }
      if (oldestId === null) return;
      this.tables.delete(oldestId);
    }
  }
}
