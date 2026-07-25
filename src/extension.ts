/**
 * ─────────────────────────────────────────────────────────────────────────────
 * extension.ts  —  THE MAIN ENTRY POINT OF THE EXTENSION
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * If you come from web development, think of this file as your "index.js".
 * VS Code calls activate() when the extension is loaded (like DOMContentLoaded)
 * and deactivate() when it's unloaded (like the beforeunload event).
 *
 * The `vscode` module is the entire VS Code API — think of it as `document`,
 * `window`, and `navigator` all rolled into one object.
 * ─────────────────────────────────────────────────────────────────────────────
 */

import * as vscode from 'vscode';                      // VS Code API — the equivalent of the browser's built-in globals
import { SessionStore, Session, Difficulty } from './sessionStore'; // our custom data-storage layer (like a localStorage wrapper)
import { TimerStatusBar } from './statusBar';           // the item shown in VS Code's bottom status bar
import { FocusTimerViewProvider } from './webviewProvider'; // the side-panel webview (an embedded HTML page)

// ─────────────────────────────────────────────────────────────────────────────
// TYPE DEFINITIONS
// A VS Code extension runs as a Node.js process — TypeScript types help catch
// mistakes before the code even runs, like PropTypes in React.
// ─────────────────────────────────────────────────────────────────────────────

type Mode = 'idle' | 'running' | 'paused';
//           │         │           └─ timer was started but user paused it
//           │         └─ a DSA session is actively counting time
//           └─ no session is in progress

// ─────────────────────────────────────────────────────────────────────────────
// CONSTANT DATA
// Plain arrays/objects that never change at runtime — like constants in any JS.
// ─────────────────────────────────────────────────────────────────────────────

// The three difficulty levels the user picks before each session
const DIFFICULTIES: Difficulty[] = ['Easy', 'Medium', 'Hard'];

// All DSA topics the user can tag a session with.
// Shown as a VS Code QuickPick dropdown (like a <select> but in a command palette style).
const TOPICS = [
  'Arrays',
  'Strings',
  'Linked Lists',
  'Stacks & Queues',
  'Trees',
  'Graphs',
  'Dynamic Programming',
  'Backtracking',
  'Binary Search',
  'Two Pointers',
  'Sliding Window',
  'Hashing',
  'Sorting',
  'Greedy',
  'Heaps',
  'Tries',
  'Math',
];

// ─────────────────────────────────────────────────────────────────────────────
// MODULE-LEVEL STATE (like top-level variables in a vanilla JS file)
// These are kept outside any function so they persist across the extension's
// lifetime — similar to variables in a JavaScript module closure.
// ─────────────────────────────────────────────────────────────────────────────

let mode: Mode = 'idle';              // current timer state
let currentDifficulty: Difficulty = 'Easy'; // last selected difficulty
let currentTopic = 'Arrays';          // last selected topic
let sessionStartWall = 0;             // Date.now() when the session started
let elapsedMs = 0;                    // total milliseconds accumulated this session

// Service singletons — created once in activate() and reused everywhere
let store: SessionStore;              // reads/writes sessions to a JSON file
let statusBar: TimerStatusBar;        // the bottom-bar timer item
let viewProvider: FocusTimerViewProvider; // the side-panel webview
let tickInterval: NodeJS.Timeout | undefined; // the setInterval handle (same as browser setInterval)

// ─────────────────────────────────────────────────────────────────────────────
// ACTIVATE  —  called ONCE by VS Code when the extension loads
//
// Think of this as the DOMContentLoaded handler for VS Code extensions.
// Everything you want to set up (commands, UI, intervals) goes here.
// The `context` argument is provided by VS Code and lets you:
//   • register things that should be cleaned up on deactivation
//   • access extension-specific storage paths
// ─────────────────────────────────────────────────────────────────────────────

export function activate(context: vscode.ExtensionContext) {

  // context.globalStorageUri is a folder VS Code provides per-extension for
  // storing persistent data — like a sandbox directory only your extension can use.
  store = new SessionStore(context.globalStorageUri);

  statusBar = new TimerStatusBar(); // creates the status bar item and shows it

  // Pass callbacks so the webview can ask the extension to stop a session
  // or refresh the panel after an outcome is saved.
  viewProvider = new FocusTimerViewProvider(store, {
    onOutcomeChanged: () => viewProvider.refresh(), // re-render panel data after a Solved/Failed click
    onStop: () => stopSession(),                    // stop & save the session when user clicks button in panel
  });

  // ── Register the webview panel provider ─────────────────────────────────
  // This tells VS Code: "when the panel with ID 'focusTimer.panel' needs to
  // be shown, use viewProvider to build its HTML".
  // Think of it as registering a component for a specific route.
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(FocusTimerViewProvider.viewType, viewProvider)
  );

  // ── Register commands ────────────────────────────────────────────────────
  // Commands in VS Code are named actions — like custom events.
  // They can be triggered by clicking a status bar item, a button, or the command palette.
  // `context.subscriptions.push(...)` ensures the command is unregistered when
  // the extension deactivates — like keeping a reference to removeEventListener.

  // This command fires when the user clicks our status bar item (see statusBar.ts)
  context.subscriptions.push(
    vscode.commands.registerCommand('focusTimer.statusBarClick', () => handleStatusBarClick())
  );

  // This command opens the side panel programmatically.
  // 'workbench.view.extension.focusTimer' is VS Code's built-in command to reveal
  // a view container by its ID (defined in package.json).
  context.subscriptions.push(
    vscode.commands.registerCommand('focusTimer.openPanel', () =>
      vscode.commands.executeCommand('workbench.view.extension.focusTimer')
    )
  );

  // ── First-run welcome message ────────────────────────────────────────────
  // context.globalState is like localStorage — key/value storage that persists
  // across VS Code restarts. We use it to show the welcome message only once.
  if (!context.globalState.get('focusTimer.hasShownWelcome')) {
    vscode.window
      .showInformationMessage(                         // shows a notification toast at the bottom of VS Code
        'DSA Timer ready! Open the side panel to track your problem-solving sessions.',
        'Start session',                               // these strings become clickable buttons on the toast
        'Open panel'
      )
      .then((choice) => {                              // .then() because the user might dismiss it — Promise-based
        if (choice === 'Start session') startSession();
        else if (choice === 'Open panel') vscode.commands.executeCommand('focusTimer.openPanel');
      });
    context.globalState.update('focusTimer.hasShownWelcome', true); // mark as shown so it never appears again
  }

  // ── Tick interval ────────────────────────────────────────────────────────
  // Same as browser setInterval — fires tick() every second to update the timer.
  // We push a disposable so VS Code clears the interval when the extension unloads.
  tickInterval = setInterval(() => tick(), 1000);
  context.subscriptions.push({ dispose: () => clearInterval(tickInterval) }); // cleanup = clearInterval
}

// ─────────────────────────────────────────────────────────────────────────────
// STATUS BAR CLICK HANDLER
// This runs whenever the user clicks the timer item in VS Code's bottom bar.
// We show a QuickPick (a native command-palette-style dropdown) so the user can
// choose an action — like a context menu but in VS Code style.
// ─────────────────────────────────────────────────────────────────────────────

async function handleStatusBarClick() {
  // 'async' because showQuickPick returns a Promise — we await the user's choice.

  if (mode === 'idle') {
    // No active session — offer to start one or open the panel
    const choice = await vscode.window.showQuickPick(
      ['Start DSA session', 'Open panel'],
      { placeHolder: 'DSA Timer' }   // the grey placeholder text inside the input
    );
    if (choice === 'Start DSA session') startSession();
    else if (choice === 'Open panel') vscode.commands.executeCommand('focusTimer.openPanel');
    return;
  }

  // Session is running or paused — offer different actions depending on state.
  // The options array changes based on current mode (running vs paused).
  const options = mode === 'paused'
    ? ['Resume', 'Stop & save', 'Open panel']  // paused: show Resume first
    : ['Pause', 'Stop & save', 'Open panel'];  // running: show Pause first

  const choice = await vscode.window.showQuickPick(options, {
    placeHolder: `${currentDifficulty} · ${currentTopic}${mode === 'paused' ? '  (paused)' : ''}`,
  });

  if (choice === 'Pause')            { mode = 'paused'; }   // stop accumulating time
  else if (choice === 'Resume')      { mode = 'running'; }  // resume accumulating time
  else if (choice === 'Stop & save') { stopSession(); }      // end session, write to disk
  else if (choice === 'Open panel')  {
    vscode.commands.executeCommand('focusTimer.openPanel');
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// SESSION LIFECYCLE
// These two functions handle starting and stopping a DSA session.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * startSession — shows two sequential QuickPick dropdowns (difficulty, then topic)
 * and begins the timer. If the user cancels either picker, we bail out.
 *
 * vscode.window.showQuickPick() is like a <select> popup. It returns the chosen
 * string or undefined if the user pressed Escape.
 */
async function startSession() {
  // Step 1: pick difficulty (Easy / Medium / Hard)
  const diff = await vscode.window.showQuickPick(DIFFICULTIES, {
    placeHolder: 'Select problem difficulty',
  }) as Difficulty | undefined;
  if (!diff) return; // user pressed Escape — abort

  // Step 2: pick topic (Arrays, Trees, etc.)
  const topic = await vscode.window.showQuickPick(TOPICS, {
    placeHolder: 'Select problem topic',
  });
  if (!topic) return; // user pressed Escape — abort

  // Both picks confirmed — start the session
  currentDifficulty = diff;
  currentTopic = topic;
  mode = 'running';                  // tick() will now accumulate time
  elapsedMs = 0;                     // reset the counter
  sessionStartWall = Date.now();     // record the real start time (for the session record)
}

/**
 * stopSession — saves the current session to disk and resets all state.
 * Also resets the panel and status bar back to idle.
 */
function stopSession() {
  if (mode === 'idle') return; // nothing to stop

  // Build the session object — this is what gets written to sessions.json
  const session: Session = {
    id: `${sessionStartWall}`,         // use start timestamp as a unique ID
    mode: 'dsa',                       // always 'dsa' now (we removed auto mode)
    tag: 'DSA',                        // internal tag, kept for data consistency
    topic: currentTopic,               // e.g. 'Arrays'
    difficulty: currentDifficulty,     // e.g. 'Medium'
    start: sessionStartWall,           // Unix timestamp (ms) when session started
    end: Date.now(),                   // Unix timestamp (ms) when session ended
    durationMs: elapsedMs,             // how many ms the timer was actively running
    project: vscode.workspace.name,    // name of the open folder/workspace (can be undefined)
    outcome: null,                     // null = not yet marked Solved or Failed
  };

  // Only save sessions longer than 1 second — avoids accidental empty sessions
  if (elapsedMs > 1000) {
    store.addSession(session); // write to sessions.json via SessionStore
  }

  // Reset all state back to idle
  mode = 'idle';
  elapsedMs = 0;
  statusBar.setIdle();                                // update the bottom bar text

  // Reset the panel timer to 0 and do a full re-render to show the new session in history.
  // We pass 0 ms — the webview will display it as 00:00 with subscript labels.
  viewProvider.update(0, 'Idle', false, false);
  viewProvider.refresh();
}

// ─────────────────────────────────────────────────────────────────────────────
// TICK  —  called every 1 second by setInterval
//
// This is the heartbeat of the extension. Each tick:
//   1. Increments elapsedMs if not paused
//   2. Passes the raw ms value to the status bar (which formats it) and to the
//      webview panel (which builds the H:MM:SS structured HTML with subscripts)
// ─────────────────────────────────────────────────────────────────────────────

function tick() {
  if (mode === 'idle') return; // no session running — do nothing

  if (mode === 'running') {
    elapsedMs += 1000; // add one second's worth of milliseconds
  }
  // If mode === 'paused', we skip the increment but still update the display

  const isPaused = mode === 'paused';

  // Update the status bar item (bottom of VS Code window)
  // statusBar.setRunning() handles its own H:MM:SS formatting internally
  statusBar.setRunning(elapsedMs, currentDifficulty, currentTopic, isPaused);

  // Pass raw elapsedMs to the webview — it builds the structured H:MM:SS display
  // with subscript h/m/s labels. isRunning=true shows the "Stop & Save" button.
  viewProvider.update(
    elapsedMs,  // raw ms — webview formats this into the H:MM:SS subscript display
    `${currentDifficulty} · ${currentTopic}${isPaused ? '  (paused)' : ''}`,
    true,       // isRunning — controls visibility of the stop button in the panel
    isPaused
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// DEACTIVATE  —  called by VS Code when the extension is unloaded
// (e.g. VS Code closes, or the extension is disabled)
//
// Think of this as the beforeunload event. We save any in-progress session
// and dispose the status bar so VS Code can clean it up.
// Everything registered via context.subscriptions is automatically disposed
// by VS Code — we only need to handle things that aren't in subscriptions.
// ─────────────────────────────────────────────────────────────────────────────

export function deactivate() {
  if (mode !== 'idle') stopSession(); // auto-save any running session
  statusBar?.dispose();               // remove the status bar item from VS Code's UI
}
