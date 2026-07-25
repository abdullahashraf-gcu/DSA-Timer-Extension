
/**
 * ─────────────────────────────────────────────────────────────────────────────
 * sessionStore.ts  —  DATA PERSISTENCE LAYER
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * This file has nothing to do with VS Code's UI. It's purely about storing and
 * retrieving session data — like a mini database backed by a local JSON file.
 *
 * Web equivalent: think of this as a wrapper around localStorage, except instead
 * of localStorage.setItem(key, JSON.stringify(data)), we write to a .json file
 * on disk using Node.js's built-in `fs` (file system) module.
 *
 * Why a file instead of globalState?
 *   context.globalState (VS Code's key-value store) has size limits and is
 *   harder to inspect/debug. A plain JSON file is easy to open and read manually.
 * ─────────────────────────────────────────────────────────────────────────────
 */

import * as vscode from 'vscode'; // needed only for the Uri type (file path wrapper)
import * as fs from 'fs';         // Node.js built-in: read/write files (no equivalent in browser JS)
import * as path from 'path';     // Node.js built-in: join folder paths safely (like URL joining)

// ─────────────────────────────────────────────────────────────────────────────
// TYPE / INTERFACE DEFINITIONS
// TypeScript interfaces are like JSDoc @typedef — they describe the shape of an
// object. They disappear at runtime and only exist to help the compiler catch errors.
// ─────────────────────────────────────────────────────────────────────────────

// These are the three difficulty levels a user can pick for a DSA session.
// Exporting it lets other files (extension.ts) import and reuse the same type.
export type Difficulty = 'Easy' | 'Medium' | 'Hard';

// After the user marks a session, it becomes 'solved' or 'failed'.
// null means "not yet marked" — the user hasn't decided yet.
export type Outcome = 'solved' | 'failed' | null;

/**
 * Session — one record for each DSA problem attempt.
 * Every session is saved as one object in the sessions.json array.
 *
 * If you've used MongoDB or Firebase, think of this as a single document.
 */
export interface Session {
  id: string;           // unique ID — we use the start timestamp (e.g. "1721800000000")
  mode: 'dsa';          // always 'dsa'; kept for potential future modes
  tag: string;          // always 'DSA'; legacy field kept for data compatibility
  topic: string;        // e.g. 'Arrays', 'Trees', 'Dynamic Programming'
  difficulty: Difficulty; // 'Easy' | 'Medium' | 'Hard'
  start: number;        // Unix timestamp in ms when the session started (Date.now())
  end: number;          // Unix timestamp in ms when the session was stopped
  durationMs: number;   // how many ms the timer was actively running (not paused time)
  project?: string;     // name of the VS Code workspace folder (optional — can be undefined)
  outcome: Outcome;     // 'solved' | 'failed' | null
}

// ─────────────────────────────────────────────────────────────────────────────
// SESSIONSTORE CLASS
// A class that wraps all file I/O and analytics logic.
// Think of it as a service class in Angular, or a custom hook that handles state.
// ─────────────────────────────────────────────────────────────────────────────

export class SessionStore {
  private filePath: string;       // absolute path to sessions.json on disk
  private sessions: Session[] = []; // in-memory array — the "cache" of what's on disk

  /**
   * Constructor — called once when the extension activates.
   *
   * @param storageDir  VS Code provides this Uri pointing to a private folder for
   *                    this extension (like a sandboxed directory only we can write to).
   *                    Example path:
   *                    C:\Users\User\AppData\Roaming\Code\User\globalStorage\<publisher>.<name>\
   */
  constructor(storageDir: vscode.Uri) {
    // storageDir.fsPath converts a VS Code Uri to a plain OS file path string.
    // We create the directory if it doesn't exist yet (first-ever launch).
    // { recursive: true } = equivalent to `mkdir -p` — creates parent dirs too.
    if (!fs.existsSync(storageDir.fsPath)) {
      fs.mkdirSync(storageDir.fsPath, { recursive: true });
    }

    // Build the full path to sessions.json inside the storage directory.
    // path.join() handles OS path separators correctly (\ on Windows, / on Mac/Linux).
    this.filePath = path.join(storageDir.fsPath, 'sessions.json');

    this.load(); // read existing sessions from disk into this.sessions
  }

  // ── Public getter for the data file path ──────────────────────────────────
  // Exposed so the extension could show the user where their data lives if needed.
  get dataFilePath(): string { return this.filePath; }

  // ─────────────────────────────────────────────────────────────────────────
  // PRIVATE: load()
  // Reads sessions.json from disk into memory on startup.
  // Also migrates old session formats to the current schema (like a DB migration).
  // ─────────────────────────────────────────────────────────────────────────

  private load() {
    try {
      if (fs.existsSync(this.filePath)) {
        // fs.readFileSync reads the entire file as a string synchronously.
        // 'utf8' means "decode the bytes as text" (like TextDecoder in the browser).
        const raw = fs.readFileSync(this.filePath, 'utf8');

        // JSON.parse converts the JSON string back to a JavaScript array.
        // We cast to Partial<Session>[] because old sessions might be missing new fields.
        const parsed = JSON.parse(raw) as Partial<Session>[];

        // Map over every stored session and fill in any missing fields.
        // This is a "migration" — if we added new fields after the user already has
        // saved data, we backfill sensible defaults so the code doesn't crash.
        this.sessions = parsed.map(s => ({
          id: s.id ?? `${s.start}`,           // ?? = "if null or undefined, use this fallback"
          mode: 'dsa',                         // always normalise to 'dsa'
          tag: 'DSA',                          // always normalise tag
          topic: s.topic ?? 'Unknown',         // old sessions had no topic field
          difficulty: s.difficulty ?? 'Easy',  // old sessions had no difficulty field
          start: s.start ?? 0,
          end: s.end ?? 0,
          durationMs: s.durationMs ?? 0,
          project: s.project,
          outcome: s.outcome ?? null,          // old sessions had no outcome field
        } as Session));
      }
      // If the file doesn't exist yet (first run), this.sessions stays as []
    } catch {
      // If the file is corrupted or unreadable, start fresh rather than crashing.
      this.sessions = [];
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // PRIVATE: save()
  // Writes the current in-memory sessions array back to disk.
  // Called after every mutation (add session, update outcome).
  // Like calling localStorage.setItem after updating state.
  // ─────────────────────────────────────────────────────────────────────────

  private save() {
    // JSON.stringify converts the JS array to a JSON string.
    // null, 2 = pretty-print with 2-space indentation (makes the file human-readable).
    // 'utf8' = write as UTF-8 text.
    fs.writeFileSync(this.filePath, JSON.stringify(this.sessions, null, 2), 'utf8');
  }

  // ─────────────────────────────────────────────────────────────────────────
  // PUBLIC API — methods used by extension.ts and webviewProvider.ts
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * addSession — appends a new session to the list and saves to disk.
   * Called when the user stops a DSA session.
   */
  addSession(session: Session) {
    this.sessions.push(session); // add to in-memory array
    this.save();                 // persist to disk immediately
  }

  /**
   * getAll — returns the full list of all saved sessions.
   * Used by webviewProvider.ts to build the history list.
   */
  getAll(): Session[] {
    return this.sessions;
  }

  /**
   * updateOutcome — permanently marks a session as 'solved' or 'failed'.
   * Once set, the outcome cannot be unset (by design — it's a permanent record).
   * The user CAN switch from 'solved' → 'failed' or vice versa.
   */
  updateOutcome(sessionId: string, outcome: 'solved' | 'failed') {
    // Array.find() returns the first element matching the condition, or undefined.
    const s = this.sessions.find(x => x.id === sessionId);
    if (!s) return; // session not found — do nothing

    s.outcome = outcome; // update in memory (object reference — mutates the array item)
    this.save();         // persist to disk
  }

  // ─────────────────────────────────────────────────────────────────────────
  // ANALYTICS METHODS
  // These crunch the sessions array into summary statistics.
  // Equivalent to SQL GROUP BY queries or Array.reduce() pipelines in web apps.
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * getTotals — returns how many sessions were attempted vs how many were solved.
   * Used to show the "X tried / Y solved" summary at the top of the analytics panel.
   */
  getTotals(): { tried: number; solved: number } {
    return {
      tried: this.sessions.length,                                          // total sessions ever started
      solved: this.sessions.filter(s => s.outcome === 'solved').length,    // only the ones marked Solved
    };
  }

  /**
   * getAvgByDifficulty — calculates the average solve time per difficulty level.
   *
   * IMPORTANT: only sessions marked 'solved' are included in the average.
   * Sessions that are failed, or not yet marked, are excluded.
   * This gives a meaningful "how long does it actually take me to solve an Easy problem" metric.
   *
   * Returns an object like:
   *   { Easy: { avgMs: 270000, solved: 5 }, Medium: { avgMs: 720000, solved: 3 } }
   */
  getAvgByDifficulty(): Record<Difficulty, { avgMs: number; solved: number }> {
    // Accumulator — stores running total and count per difficulty key
    const buckets: Record<string, { totalMs: number; count: number }> = {};

    for (const s of this.sessions) {
      if (s.outcome !== 'solved') continue; // skip failed / unmarked sessions

      // If this difficulty key hasn't been seen yet, initialise its bucket
      if (!buckets[s.difficulty]) buckets[s.difficulty] = { totalMs: 0, count: 0 };

      buckets[s.difficulty].totalMs += s.durationMs; // add this session's duration
      buckets[s.difficulty].count += 1;              // increment solved count
    }

    // Convert { totalMs, count } into { avgMs, solved }
    const result = {} as Record<Difficulty, { avgMs: number; solved: number }>;
    for (const [diff, { totalMs, count }] of Object.entries(buckets)) {
      result[diff as Difficulty] = {
        avgMs: Math.round(totalMs / count), // integer division — gives milliseconds
        solved: count,
      };
    }
    return result;
  }

  /**
   * getAvgByTopic — same logic as getAvgByDifficulty but grouped by topic name.
   * Returns something like:
   *   { Arrays: { avgMs: 480000, solved: 6 }, Trees: { avgMs: 900000, solved: 2 } }
   */
  getAvgByTopic(): Record<string, { avgMs: number; solved: number }> {
    const buckets: Record<string, { totalMs: number; count: number }> = {};

    for (const s of this.sessions) {
      if (s.outcome !== 'solved') continue; // only count solved problems

      if (!buckets[s.topic]) buckets[s.topic] = { totalMs: 0, count: 0 };
      buckets[s.topic].totalMs += s.durationMs;
      buckets[s.topic].count += 1;
    }

    const result: Record<string, { avgMs: number; solved: number }> = {};
    for (const [topic, { totalMs, count }] of Object.entries(buckets)) {
      result[topic] = { avgMs: Math.round(totalMs / count), solved: count };
    }
    return result;
  }

  /**
   * getStreak — counts how many consecutive days (going backwards from today)
   * had at least one session started, regardless of outcome.
   *
   * Even starting a problem (then failing it) keeps the streak alive.
   * If no session happened today, the streak is 0.
   */
  getStreak(): number {
    if (this.sessions.length === 0) return 0;

    // Build a Set of date strings like "2025-07-24" for every day that had a session.
    // A Set automatically deduplicates — so if you had 5 sessions on one day, it counts as 1 day.
    const daySet = new Set<string>();
    for (const s of this.sessions) {
      const d = new Date(s.start);  // convert Unix ms timestamp to a Date object
      d.setHours(0, 0, 0, 0);       // zero out the time portion so we only compare dates
      daySet.add(d.toISOString().slice(0, 10)); // format as "YYYY-MM-DD" and add to set
    }

    // Walk backwards from today, counting how many days are in the set.
    // Stop as soon as we hit a day with no session (the streak is broken).
    let streak = 0;
    const check = new Date();
    check.setHours(0, 0, 0, 0); // start from today at midnight

    while (true) {
      const key = check.toISOString().slice(0, 10); // format current day as "YYYY-MM-DD"
      if (daySet.has(key)) {
        streak++;                              // this day had a session — extend streak
        check.setDate(check.getDate() - 1);   // go back one day
      } else {
        break; // no session on this day — streak ends here
      }
    }
    return streak;
  }
}
