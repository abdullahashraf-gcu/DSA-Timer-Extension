/**
 * ─────────────────────────────────────────────────────────────────────────────
 * statusBar.ts  —  THE BOTTOM STATUS BAR ITEM
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * VS Code has a thin bar at the very bottom of the window (like a footer).
 * Extensions can add their own items to it — text, icons, click handlers.
 *
 * Web equivalent: imagine a `<div>` fixed to the bottom of the page with an
 * `onclick` attribute. That's essentially what a StatusBarItem is.
 *
 * This file wraps VS Code's StatusBarItem API into a simple class with
 * three states: idle, running, and running+paused.
 * ─────────────────────────────────────────────────────────────────────────────
 */

import * as vscode from 'vscode'; // gives us access to vscode.window, StatusBarAlignment, etc.

export class TimerStatusBar {
  // The actual VS Code StatusBarItem object — like a DOM element we hold a reference to
  private item: vscode.StatusBarItem;

  /**
   * Constructor — creates the status bar item and shows it immediately.
   * Called once when the extension activates.
   */
  constructor() {
    // createStatusBarItem creates a new item in the status bar.
    //   StatusBarAlignment.Right  = pin it to the right side (like `float: right` in CSS)
    //   100 = priority — higher number = further right; controls order among other items
    this.item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);

    // .command is the VS Code command to fire when the user clicks this item.
    // It's like setting onclick="focusTimer.statusBarClick" on a DOM element,
    // except VS Code routes it through its command registry.
    this.item.command = 'focusTimer.statusBarClick';

    // Make the item visible in the status bar right away.
    // (Items can also be hidden with .hide() if you don't want to show them yet.)
    this.item.show();

    // Set the initial idle appearance
    this.setIdle();
  }

  // ─────────────────────────────────────────────────────────────────────────
  // setIdle — displayed when no session is running
  // ─────────────────────────────────────────────────────────────────────────

  setIdle() {
    // item.text is what's shown in the status bar.
    // The $(clock) syntax renders a Codicon icon — VS Code's built-in icon font.
    // Codicons work like icon fonts (Font Awesome, Lucide) but are built into VS Code.
    // Full list: https://code.visualstudio.com/api/references/icons-in-labels
    this.item.text = '$(clock) DSA Timer';

    // item.tooltip is the text shown on hover — like the HTML `title` attribute.
    this.item.tooltip = 'Click to start a DSA session';
  }

  // ─────────────────────────────────────────────────────────────────────────
  // setRunning — displayed while a session is active (running or paused)
  //
  // Called every second by tick() in extension.ts.
  // ─────────────────────────────────────────────────────────────────────────

  setRunning(elapsedMs: number, difficulty: string, topic: string, paused = false) {
    // Break elapsed milliseconds into hours, minutes, and seconds.
    const h    = Math.floor(elapsedMs / 3600000);                    // whole hours
    const mins = Math.floor((elapsedMs % 3600000) / 60000);          // remaining whole minutes
    const secs = Math.floor((elapsedMs % 60000) / 1000);             // remaining whole seconds

    // Format as H:MM:SS when an hour or more has passed, MM:SS otherwise.
    // Status bar has limited space, so we keep it compact (no subscript labels here).
    const time = h > 0
      ? `${h}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
      : `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;

    // Switch icon based on state: pause icon when paused, clock when running.
    // $(debug-pause) and $(clock) are both built-in VS Code Codicons.
    const icon = paused ? '$(debug-pause)' : '$(clock)';

    // Compose the status bar text: e.g. "$(clock) 1:19:23  Medium · Arrays"
    this.item.text = `${icon} ${time}  ${difficulty} · ${topic}`;

    // Contextual tooltip depending on the current state
    this.item.tooltip = paused
      ? `DSA session paused — ${difficulty} · ${topic} — click to resume or stop`
      : `DSA session running — ${difficulty} · ${topic} — click to pause or stop`;
  }

  // ─────────────────────────────────────────────────────────────────────────
  // dispose — removes the item from the status bar entirely.
  // Called in extension.ts's deactivate() to clean up the UI.
  // Like calling element.remove() in the DOM.
  // ─────────────────────────────────────────────────────────────────────────

  dispose() {
    this.item.dispose(); // VS Code frees the item's resources and hides it
  }
}
