/**
 * What the address bar should show.
 *
 * Two rules, both from Firefox:
 *
 *  1. while the bar is unfocused it mirrors the active tab;
 *  2. while it is focused the user's draft wins — a page load must not yank
 *     the text out from under the caret.
 *
 * The bug was the missing third rule: switching tabs (Ctrl+Tab) while the
 * caret sat in the bar is NOT "a page load". The draft belonged to the old
 * tab, so Enter navigated the NEW tab to the OLD page. A tab change always
 * re-mirrors, and focus stays in the bar (again, Firefox's behaviour).
 */

export interface DraftInput {
  /** The tab the current draft was written against. */
  prevTabId: string | null;
  /** The tab that is active now. */
  tabId: string | null;
  /** The active tab's real URL, already mapped (blank tab → ''). */
  url: string;
  /** Whether the input currently has DOM focus. */
  focused: boolean;
  /** The current draft text. */
  draft: string;
}

export interface DraftState {
  draft: string;
  tabId: string | null;
}

export function nextDraft(s: DraftInput): DraftState {
  if (s.tabId !== s.prevTabId) return { draft: s.url, tabId: s.tabId };
  return { draft: s.focused ? s.draft : s.url, tabId: s.tabId };
}
