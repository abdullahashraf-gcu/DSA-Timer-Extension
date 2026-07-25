/**
 * ─────────────────────────────────────────────────────────────────────────────
 * webviewProvider.ts  —  THE SIDE PANEL (EMBEDDED HTML PAGE)
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * VS Code extensions can embed full HTML pages inside panels. This is called a
 * "Webview". Think of it as an <iframe> with a sandboxed HTML document that you
 * fully control — you write the HTML, CSS, and JavaScript yourself.
 *
 * The extension (Node.js side) and the webview (browser-like sandbox) are two
 * separate environments that communicate via postMessage — exactly like a parent
 * page communicating with an <iframe>:
 *
 *   Extension → Webview:  webview.postMessage({ type: 'tick', timerHtml, ... })
 *   Webview → Extension:  vscode.postMessage({ command: 'stopSession' })
 *                         (using acquireVsCodeApi() inside the webview's <script>)
 *
 * WHY postMessage for timer ticks?
 *   Setting webview.html completely re-renders the embedded page every second,
 *   causing a visible flicker. Instead, we render the HTML once and then only
 *   send a postMessage each second with the new timer HTML — the webview JS
 *   swaps only the timer element's innerHTML, leaving everything else untouched.
 *
 * TIMER FORMAT:
 *   Under 60 min  → 05 : 32   (MM:SS with m / s subscripts)
 *                    m    s
 *   60 min or more→  1 : 19 : 23  (H:MM:SS with h / m / s subscripts)
 *                    h    m    s
 * ─────────────────────────────────────────────────────────────────────────────
 */

import * as vscode from 'vscode';
import { SessionStore, Difficulty } from './sessionStore';

// ─────────────────────────────────────────────────────────────────────────────
// CALLBACK INTERFACE
// Defines the shape of the callbacks the extension passes to us.
// The webview provider needs to tell extension.ts when certain things happen
// (outcome saved, stop button clicked) — callbacks are how we wire that up.
// ─────────────────────────────────────────────────────────────────────────────

interface ViewCallbacks {
  onOutcomeChanged: () => void; // called after user marks a session Solved/Failed
  onStop: () => void;           // called when user clicks "Stop & Save Session" in the panel
}

// ─────────────────────────────────────────────────────────────────────────────
// FocusTimerViewProvider CLASS
//
// VS Code requires a class that implements the WebviewViewProvider interface.
// The interface has one required method: resolveWebviewView().
// VS Code calls resolveWebviewView() whenever it needs to show (or re-show)
// our panel — for example when the user clicks the activity bar icon.
//
// Web equivalent: think of this class as a React component. resolveWebviewView()
// is like componentDidMount, update() is like setState (lightweight), and
// refresh() is like a full component re-render.
// ─────────────────────────────────────────────────────────────────────────────

export class FocusTimerViewProvider implements vscode.WebviewViewProvider {
  // viewType is a static string ID that must match the "id" field in package.json
  // under contributes.views. VS Code uses it to know which provider handles which panel.
  public static readonly viewType = 'focusTimer.panel';

  // A reference to the actual webview view VS Code gave us.
  // Optional because it doesn't exist until resolveWebviewView() is called.
  private view?: vscode.WebviewView;

  // ── Cached live state ──────────────────────────────────────────────────────
  // We store the last values sent by extension.ts so that when we do a full
  // re-render (e.g. after saving a session), the timer display is restored
  // correctly without extension.ts needing to resend anything.
  private lastElapsedMs = 0;       // raw ms — used to build the timer display HTML
  private lastLiveTag   = 'Idle';  // subtitle below the timer ("Medium · Arrays")
  private lastIsRunning = false;   // whether a session is active right now
  private lastIsPaused  = false;   // whether the session is paused

  // Tracks whether the webview HTML has been fully rendered at least once.
  // Before first render, we can't safely send postMessage updates.
  private initialized = false;

  constructor(
    private store: SessionStore,        // data layer — reads/writes sessions.json
    private callbacks: ViewCallbacks    // wired to stopSession() and refresh() in extension.ts
  ) {}

  // ─────────────────────────────────────────────────────────────────────────
  // resolveWebviewView — CALLED BY VS CODE when the panel needs to be shown
  //
  // This is the one method required by the WebviewViewProvider interface.
  // VS Code gives us the webviewView object which lets us:
  //   • set .html to render the page
  //   • call .postMessage() to send data to the page
  //   • listen for messages FROM the page via .onDidReceiveMessage()
  // ─────────────────────────────────────────────────────────────────────────

  resolveWebviewView(webviewView: vscode.WebviewView) {
    this.view = webviewView; // save the reference so other methods can use it

    // enableScripts: true allows JavaScript inside the webview HTML.
    // By default, webviews block all scripts for security (like a strict CSP).
    // We need scripts so the webview can receive postMessage updates and send messages back.
    webviewView.webview.options = { enableScripts: true };

    // ── Listen for messages FROM the webview ──────────────────────────────
    // This is the webview's equivalent of window.addEventListener('message', ...)
    // on a parent page receiving messages from an <iframe>.
    webviewView.webview.onDidReceiveMessage((msg) => {
      if (msg.command === 'setOutcome') {
        // User clicked Solved or Failed on a session row.
        // Save the outcome to disk, then ask extension.ts to refresh the panel
        // so the analytics section updates immediately.
        this.store.updateOutcome(msg.sessionId, msg.outcome);
        this.callbacks.onOutcomeChanged();

      } else if (msg.command === 'stopSession') {
        // User clicked the "Stop & Save Session" button in the panel.
        // Delegate to extension.ts which owns the session lifecycle.
        this.callbacks.onStop();
      }
    });

    // Reset initialized so the next update() call does a full render
    // (panel was just opened/re-opened — we need fresh HTML, not just a postMessage)
    this.initialized = false;
    this.render(); // do the initial full render right away
  }

  // ─────────────────────────────────────────────────────────────────────────
  // update() — called every second by tick() in extension.ts
  //
  // Fast path: instead of rebuilding the entire HTML, we send a small postMessage
  // to the webview's JavaScript which swaps only the timer element's innerHTML.
  // This avoids page flicker that would happen if we replaced webview.html every second.
  //
  // @param elapsedMs  Raw milliseconds — we pass this to buildTimerHtml() which
  //                   produces the H:MM:SS structured HTML with subscript labels.
  // ─────────────────────────────────────────────────────────────────────────

  update(elapsedMs = 0, liveTag = 'Idle', isRunning = false, isPaused = false) {
    // Cache all values so render() can use them if a full re-render is needed later
    this.lastElapsedMs = elapsedMs;
    this.lastLiveTag   = liveTag;
    this.lastIsRunning = isRunning;
    this.lastIsPaused  = isPaused;

    if (!this.view) return; // panel isn't open — nothing to update

    if (!this.initialized) {
      // First update after the panel opens — do a full render instead
      this.render();
      return;
    }

    // Build the timer HTML string on the Node.js side and send it as a postMessage.
    // The webview JS sets timerEl.innerHTML = msg.timerHtml — no math happens in the browser.
    this.view.webview.postMessage({
      type: 'tick',                          // the JS listener checks msg.type === 'tick'
      timerHtml: buildTimerHtml(elapsedMs),  // pre-built H:MM:SS HTML with subscripts
      liveTag,                               // e.g. "Medium · Arrays"
      isRunning,                             // controls the Stop button visibility
      isPaused,                              // available for future use
    });
  }

  // ─────────────────────────────────────────────────────────────────────────
  // refresh() — triggers a full re-render of the panel HTML
  //
  // Called when session data changes (session saved, outcome updated).
  // Uses the cached live values so the timer keeps showing the correct time.
  // ─────────────────────────────────────────────────────────────────────────

  refresh() {
    if (!this.view) return;
    this.render(); // rebuild the entire HTML with fresh data from the store
  }

  // ─────────────────────────────────────────────────────────────────────────
  // render() — PRIVATE: builds the full HTML and sets webview.html
  //
  // This is like writing the full innerHTML of an element from scratch.
  // Setting webview.html replaces the entire embedded page — that's why we
  // avoid calling it every second (it causes a full re-render/flicker).
  //
  // We only call render() when:
  //   1. The panel is first opened (resolveWebviewView)
  //   2. A session is saved (data changed)
  //   3. An outcome is toggled (data changed)
  // ─────────────────────────────────────────────────────────────────────────

  private render() {
    if (!this.view) return;
    this.initialized = true; // mark that the page is now rendered

    // ── Pull all data from the store ──────────────────────────────────────
    const allSessions = this.store.getAll();             // full session array
    const totals      = this.store.getTotals();          // { tried, solved }
    const byDiff      = this.store.getAvgByDifficulty(); // avg ms per difficulty (solved only)
    const byTopic     = this.store.getAvgByTopic();      // avg ms per topic (solved only)
    const streak      = this.store.getStreak();          // consecutive-day streak count

    // ── Stop button visibility ────────────────────────────────────────────
    // CSS display value — 'flex' shows the button, 'none' hides it.
    // The JS postMessage handler also toggles this every second.
    const stopBtnDisplay = this.lastIsRunning ? 'flex' : 'none';

    // ── Streak bar HTML ───────────────────────────────────────────────────
    const streakIcon = streak > 0 ? '🔥' : '❄️';
    const streakHtml = `
      <div class="streak-bar">
        <span class="streak-icon">${streakIcon}</span>
        <span class="streak-num">${streak}</span>
        <span class="streak-label">day streak</span>
      </div>`;

    // ── Analytics by Difficulty ───────────────────────────────────────────
    const diffOrder: Difficulty[] = ['Easy', 'Medium', 'Hard']; // fixed display order
    let diffRows = '';

    for (const d of diffOrder) {
      if (byDiff[d]) { // only render a row if there's data for this difficulty
        const { avgMs, solved } = byDiff[d];
        diffRows += `
          <div class="stat-row">
            <span class="stat-label">${d}</span>
            <span class="stat-avg">${fmtMs(avgMs)}</span>
            <span class="stat-count">${solved} solved</span>
          </div>`;
      }
    }

    // Only show the difficulty section if at least one difficulty has solved data
    const diffSection = diffRows ? `
      <div class="subsection-title">Analytics by Difficulty</div>
      <div class="stat-header">
        <span class="stat-header-label"></span>
        <span class="stat-header-avg">Average Time</span>
        <span class="stat-header-count"></span>
      </div>
      ${diffRows}` : '';

    // ── Analytics by Topic ────────────────────────────────────────────────
    // Sort topics by number of solved problems (most solved first)
    const topicEntries = Object.entries(byTopic)
      .sort((a, b) => b[1].solved - a[1].solved);

    let topicRows = '';
    for (const [topic, { avgMs, solved }] of topicEntries) {
      topicRows += `
        <div class="stat-row">
          <span class="stat-label">${escHtml(topic)}</span>
          <span class="stat-avg">${fmtMs(avgMs)}</span>
          <span class="stat-count">${solved} solved</span>
        </div>`;
    }

    const topicSection = topicRows ? `
      <div class="subsection-title" style="margin-top:10px">Analytics by Topic</div>
      <div class="stat-header">
        <span class="stat-header-label"></span>
        <span class="stat-header-avg">Average Time</span>
        <span class="stat-header-count"></span>
      </div>
      ${topicRows}` : '';

    // ── Full analytics block ──────────────────────────────────────────────
    const analyticsHtml = `
      <div class="analytics-totals">
        <div class="totals-item">
          <span class="totals-num">${totals.tried}</span>
          <span class="totals-label">tried</span>
        </div>
        <div class="totals-divider"></div>
        <div class="totals-item">
          <span class="totals-num">${totals.solved}</span>
          <span class="totals-label">solved</span>
        </div>
        <div class="totals-divider"></div>
        <div class="totals-item">
          <span class="totals-num">${totals.tried - totals.solved}</span>
          <span class="totals-label">failed / open</span>
        </div>
      </div>
      ${diffSection}
      ${topicSection}
      ${!diffRows && !topicRows
        ? '<div class="empty">Mark sessions as Solved to see averages</div>'
        : ''}`;

    // ── Session History (last 15, newest first) ───────────────────────────
    // [...allSessions] creates a shallow copy so .reverse() doesn't mutate the original array.
    const recent = [...allSessions].reverse().slice(0, 15);
    let historyHtml = '';

    if (recent.length === 0) {
      historyHtml = '<div class="empty">No sessions yet — start your first one!</div>';
    } else {
      for (const s of recent) {
        // Format the session's start time into a human-readable date and time.
        // new Date(ms) converts a Unix timestamp to a JS Date object.
        const dt      = new Date(s.start);
        const dateStr = dt.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
        const timeStr = dt.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });

        // escHtml() prevents XSS — user-entered topic names are escaped before
        // being placed into raw HTML. Same as using textContent instead of innerHTML.
        const sid = escHtml(s.id); // safe session ID for use in onclick attributes

        // ── Outcome UI ──────────────────────────────────────────────────
        // Once outcome is set → show a permanent plain text label (no buttons).
        // While unset → show two buttons the user can click once.
        // Clicking is permanent: the buttons disappear and a label takes their place.
        let outcomeHtml = '';
        if (s.outcome === 'solved') {
          outcomeHtml = `<span class="outcome-tag">Solved</span>`;
        } else if (s.outcome === 'failed') {
          outcomeHtml = `<span class="outcome-tag">Failed</span>`;
        } else {
          // onclick calls setOutcome() defined in the <script> at the bottom of the HTML
          outcomeHtml = `
            <div class="outcome-btns">
              <button class="outcome-btn" onclick="setOutcome('${sid}','solved')">Solved</button>
              <button class="outcome-btn" onclick="setOutcome('${sid}','failed')">Failed</button>
            </div>`;
        }

        // fmtMs() on session duration — shows H:MM:SS if the session exceeded 60 min
        historyHtml += `
          <div class="hist-row">
            <div class="hist-top">
              <span class="hist-diff">${s.difficulty}</span>
              <span class="hist-topic">${escHtml(s.topic)}</span>
              <span class="hist-dur">${fmtMs(s.durationMs)}</span>
            </div>
            <div class="hist-bottom">
              <span class="hist-date">${dateStr}, ${timeStr}</span>
              ${outcomeHtml}
            </div>
          </div>`;
      }
    }

    // ── Set webview.html — this replaces the entire embedded page ─────────
    // CSS variables like var(--vscode-foreground) automatically adapt to the
    // user's VS Code theme (dark, light, high-contrast). Always prefer them
    // over hardcoded colours so the UI feels native.
    this.view.webview.html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<style>
  /* Box-sizing reset — same as a standard CSS reset in any web project */
  * { box-sizing: border-box; margin: 0; padding: 0; }

  body {
    font-family: var(--vscode-font-family);   /* VS Code theme font */
    font-size: 13px;
    color: var(--vscode-foreground);          /* adapts to dark/light theme */
    padding: 10px 12px 28px;
    line-height: 1.5;
  }

  /* ── Timer block ── */
  /* The outer wrapper — vertically stacks the timer and subtitle */
  .timer-block { padding: 8px 0 4px; }

  /*
   * timer-wrap: a flex row that holds the unit blocks and colons.
   * align-items: flex-start so the colon separators sit at the top,
   * aligned with the digit spans, not the subscript labels below them.
   *
   * Renders as:
   *   [05]  [:]  [32]         (under 60 min)
   *   [ m]       [ s]
   *
   *   [1]  [:]  [19]  [:]  [23]   (60 min or more)
   *   [h]        [m]        [s]
   */
  .timer-wrap {
    display: flex;
    align-items: flex-start;  /* colon aligns with top of digit, not bottom of label */
    justify-content: center;
    gap: 2px;
  }

  /* One "column" unit: digit on top, subscript label below — like a flex column */
  .t-unit {
    display: inline-flex;
    flex-direction: column;
    align-items: center;
    min-width: 28px;           /* keeps columns a consistent width */
  }

  /* The digit span inside each unit (the large number) */
  .t-num {
    font-family: 'Courier New', monospace; /* monospaced keeps width stable as digits change */
    font-size: 34px;
    font-weight: 700;
    line-height: 1;
  }

  /* The subscript label below the digit (h / m / s) */
  .t-sub {
    font-size: 9px;
    color: var(--vscode-descriptionForeground); /* slightly muted, theme-aware */
    margin-top: 3px;
    line-height: 1;
    letter-spacing: 0.04em;
  }

  /* The colon separator between units — sits at flex-start (top) of the row */
  .t-sep {
    font-family: 'Courier New', monospace;
    font-size: 30px;
    font-weight: 700;
    line-height: 1;
    margin-top: 2px;           /* nudge down slightly to optically centre with digits */
    padding: 0 1px;
  }

  /* Subtitle line below the timer ("Medium · Arrays" or "Idle") */
  .live-tag {
    text-align: center;
    font-size: 12px;
    color: var(--vscode-descriptionForeground);
    margin-top: 6px;
    min-height: 17px; /* prevents layout shift when text appears/disappears */
  }

  /* ── Stop & Save button ── */
  /* Shown only while a session is running. Visibility toggled via JS postMessage. */
  .stop-btn-wrap {
    display: flex;
    justify-content: center;
    margin-top: 8px;
  }

  .stop-btn {
    font-size: 11px;
    padding: 3px 14px;
    border: 1px solid var(--vscode-widget-border, #555);
    border-radius: 4px;
    background: transparent;
    color: var(--vscode-foreground);
    cursor: pointer;
    letter-spacing: 0.02em;
  }

  .stop-btn:hover {
    background: var(--vscode-list-hoverBackground);
  }

  /* ── Streak bar ── */
  /* A faint grey pill — the only background tint in the entire panel */
  .streak-bar {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 5px;
    margin: 8px 0 2px;
    padding: 4px 10px;
    background: rgba(128, 128, 128, 0.07); /* barely-visible tint */
    border-radius: 6px;
    font-size: 12px;
  }

  .streak-icon  { font-size: 13px; }
  .streak-num   { font-weight: 700; font-size: 14px; }
  .streak-label { color: var(--vscode-descriptionForeground); }

  /* ── Horizontal rule divider ── */
  .divider {
    border: none;
    border-top: 1px solid var(--vscode-widget-border, #333);
    margin: 9px 0 7px;
  }

  /* ── Main section titles (DSA Analytics, Session History) ── */
  .section-title {
    font-size: 10px;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.09em;
    color: var(--vscode-descriptionForeground);
    margin-bottom: 5px;
  }

  /* ── Subsection titles (Analytics by Difficulty, Analytics by Topic) ── */
  .subsection-title {
    font-size: 10px;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.07em;
    color: var(--vscode-descriptionForeground);
    opacity: 0.85;
    margin-bottom: 2px;
  }

  /* ── Analytics totals row (Tried / Solved / Failed·Open) ── */
  .analytics-totals {
    display: flex;
    justify-content: space-around;
    align-items: center;
    padding: 6px 0 8px;
    margin-bottom: 6px;
    border-bottom: 1px solid var(--vscode-widget-border, #333);
  }

  .totals-item  { text-align: center; }
  .totals-num   { display: block; font-size: 20px; font-weight: 700; line-height: 1.15; }
  .totals-label { font-size: 10px; color: var(--vscode-descriptionForeground); }

  /* Thin vertical line between the three totals */
  .totals-divider {
    width: 1px;
    height: 26px;
    background: var(--vscode-widget-border, #333);
  }

  /* ── Column header row that labels the Average Time column ── */
  .stat-header {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 1px 0 2px;
    border-bottom: 1px solid var(--vscode-widget-border, #333);
    margin-bottom: 2px;
  }

  .stat-header-label { flex: 1; } /* takes up left side, pushes the avg header right */

  .stat-header-avg {
    font-size: 9px;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    color: var(--vscode-descriptionForeground);
    min-width: 58px;  /* wider to fit "H:MM:SS" strings */
    text-align: right;
  }

  .stat-header-count { min-width: 58px; } /* spacer to align with .stat-count */

  /* ── Stat data rows (one per difficulty or topic) ── */
  .stat-row {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 3px 0;
  }

  /* Left column: difficulty or topic name — bold as requested */
  .stat-label {
    font-size: 12px;
    font-weight: 700;
    flex: 1;
  }

  /* Middle column: average time (MM:SS or H:MM:SS) — monospaced for alignment */
  .stat-avg {
    font-family: 'Courier New', monospace;
    font-size: 12px;
    min-width: 58px;  /* wider to accommodate H:MM:SS format */
    text-align: right;
  }

  /* Right column: "N solved" count */
  .stat-count {
    font-size: 10px;
    color: var(--vscode-descriptionForeground);
    min-width: 58px;
    text-align: right;
  }

  /* ── Session history rows ── */
  .hist-row {
    padding: 5px 0;
    border-bottom: 1px solid var(--vscode-widget-border, #2a2a2a);
  }
  .hist-row:last-child { border-bottom: none; }

  /* Top line: difficulty · topic · duration */
  .hist-top {
    display: flex;
    align-items: center;
    gap: 7px;
    margin-bottom: 3px;
  }

  /* Difficulty label — bold, plain foreground colour */
  .hist-diff {
    font-size: 12px;
    font-weight: 700;
    flex-shrink: 0;
  }

  /* Topic name — bold, slightly muted */
  .hist-topic {
    font-size: 12px;
    font-weight: 700;
    color: var(--vscode-descriptionForeground);
    flex: 1;
  }

  /* Duration (MM:SS or H:MM:SS) */
  .hist-dur {
    font-family: 'Courier New', monospace;
    font-size: 12px;
    flex-shrink: 0;
  }

  /* Bottom line: date + outcome buttons/label */
  .hist-bottom {
    display: flex;
    align-items: center;
    justify-content: space-between;
  }

  .hist-date { font-size: 10px; color: var(--vscode-descriptionForeground); }

  /* ── Outcome buttons (shown while outcome is null) ── */
  .outcome-btns { display: flex; gap: 4px; }

  .outcome-btn {
    font-size: 10px;
    padding: 1px 9px;
    border-radius: 3px;
    border: 1px solid var(--vscode-widget-border, #555);
    background: transparent;
    color: var(--vscode-foreground);
    cursor: pointer;
  }
  .outcome-btn:hover { background: var(--vscode-list-hoverBackground); }

  /* ── Outcome label (shown permanently after outcome is set) ── */
  /* Plain bordered label — no colour, just text in a box */
  .outcome-tag {
    font-size: 10px;
    padding: 1px 9px;
    border-radius: 3px;
    border: 1px solid var(--vscode-widget-border, #555);
    font-weight: 600;
  }

  .empty { font-size: 12px; color: var(--vscode-descriptionForeground); padding: 3px 0; }
</style>
</head>
<body>

  <!-- ── Live Timer ──────────────────────────────────────────────────────── -->
  <!--
    id="live-timer" is a flex container. Its innerHTML is replaced via postMessage.
    buildTimerHtml() produces either:
      MM:SS with m/s subscripts   (under 60 min)
      H:MM:SS with h/m/s subscripts  (60 min or more)
  -->
  <div class="timer-block">
    <div class="timer-wrap" id="live-timer">${buildTimerHtml(this.lastElapsedMs)}</div>
    <div class="live-tag"   id="live-tag">${escHtml(this.lastLiveTag)}</div>
  </div>

  <!-- ── Stop & Save button ────────────────────────────────────────────── -->
  <!-- Initially shown/hidden based on isRunning; toggled via postMessage each tick -->
  <div class="stop-btn-wrap" id="stop-wrap" style="display:${stopBtnDisplay}">
    <button class="stop-btn" onclick="stopSession()">Stop &amp; Save Session</button>
  </div>

  <!-- ── Streak bar ────────────────────────────────────────────────────── -->
  ${streakHtml}

  <hr class="divider">

  <!-- ── DSA Analytics ─────────────────────────────────────────────────── -->
  <div class="section-title">DSA Analytics</div>
  ${analyticsHtml}

  <hr class="divider">

  <!-- ── Session History ───────────────────────────────────────────────── -->
  <div class="section-title">Session History</div>
  ${historyHtml}

<!-- ── Webview JavaScript ──────────────────────────────────────────────── -->
<script>
  /**
   * acquireVsCodeApi() is a special function only available inside VS Code webviews.
   * It returns an object with a postMessage() method to send messages TO the extension.
   * Must be called exactly once — calling it twice throws an error.
   */
  const vscodeApi = acquireVsCodeApi();

  /**
   * Listen for messages FROM the extension (Node.js side).
   * Equivalent to window.addEventListener('message', ...) in a normal browser page.
   * The extension sends these via webview.postMessage() in update() above.
   */
  window.addEventListener('message', event => {
    const msg = event.data;
    if (msg.type !== 'tick') return;

    const timerEl  = document.getElementById('live-timer');
    const tagEl    = document.getElementById('live-tag');
    const stopWrap = document.getElementById('stop-wrap');

    // Use innerHTML (not textContent) because timerHtml contains child elements
    // (.t-unit, .t-num, .t-sub, .t-sep) — it's structured HTML, not plain text.
    if (timerEl)  timerEl.innerHTML   = msg.timerHtml;
    if (tagEl)    tagEl.textContent   = msg.liveTag;  // plain text — safe with textContent

    // Show or hide the Stop button based on whether a session is active
    if (stopWrap) stopWrap.style.display = msg.isRunning ? 'flex' : 'none';
  });

  /**
   * setOutcome — called by the Solved / Failed button onclick handlers.
   * Sends the session ID and chosen outcome to the extension (Node.js side).
   * The extension saves it, then calls refresh() to re-render with updated analytics.
   */
  function setOutcome(sessionId, outcome) {
    vscodeApi.postMessage({ command: 'setOutcome', sessionId, outcome });
  }

  /**
   * stopSession — called by the "Stop & Save Session" button.
   * Tells the extension to end the current session and save it to disk.
   */
  function stopSession() {
    vscodeApi.postMessage({ command: 'stopSession' });
  }
</script>
</body>
</html>`;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// HELPER FUNCTIONS
// Pure utility functions — no VS Code API, no side effects.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * buildTimerHtml — converts raw milliseconds into the structured timer display HTML.
 *
 * Under 60 minutes → two units (mm and ss) with m / s subscripts
 * 60 minutes or more → three units (h, mm, ss) with h / m / s subscripts
 *
 * The HTML consists of:
 *   .t-unit  — a flex column: digit on top, subscript label below
 *   .t-sep   — a colon character between units
 *   .t-num   — the large digit span
 *   .t-sub   — the small subscript label (h, m, or s)
 *
 * Example output for 1h 19m 23s:
 *   <div class="t-unit"><span class="t-num">1</span><span class="t-sub">h</span></div>
 *   <span class="t-sep">:</span>
 *   <div class="t-unit"><span class="t-num">19</span><span class="t-sub">m</span></div>
 *   ...
 */
function buildTimerHtml(ms: number): string {
  const h    = Math.floor(ms / 3600000);                   // whole hours
  const mins = Math.floor((ms % 3600000) / 60000);         // remaining whole minutes
  const secs = Math.floor((ms % 60000) / 1000);            // remaining whole seconds

  // Helper: one unit block (digit + subscript label)
  const unit = (val: number, label: string, pad = true) =>
    `<div class="t-unit"><span class="t-num">${pad ? String(val).padStart(2, '0') : val}</span><span class="t-sub">${label}</span></div>`;

  const sep = `<span class="t-sep">:</span>`;

  if (h > 0) {
    // Show H : MM : SS — hours are never zero-padded (1 not 01)
    return `${unit(h, 'h', false)}${sep}${unit(mins, 'm')}${sep}${unit(secs, 's')}`;
  }
  // Show MM : SS
  return `${unit(mins, 'm')}${sep}${unit(secs, 's')}`;
}

/**
 * fmtMs — formats a duration in milliseconds to a plain text time string.
 * Used for session history durations and analytics average times.
 *
 * Under 60 min → "04:30"
 * 60 min or more → "1:19:23"
 */
function fmtMs(ms: number): string {
  const h    = Math.floor(ms / 3600000);
  const mins = Math.floor((ms % 3600000) / 60000);
  const secs = Math.floor((ms % 60000) / 1000);
  if (h > 0) {
    // H:MM:SS — only hours are un-padded, minutes and seconds are always 2 digits
    return `${h}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

/**
 * escHtml — escapes special HTML characters to prevent XSS.
 * Any user-controlled text placed into raw HTML must be escaped first.
 * e.g. escHtml('<script>') → '&lt;script&gt;'
 *
 * This is the same protection React's JSX gives you automatically,
 * but since we're building raw HTML strings we do it manually here.
 */
function escHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  } as Record<string, string>)[c]);
}
