/**
 * Tab trapping for modal dialogs.
 *
 * A dialog that announces `aria-modal="true"` must actually keep focus
 * inside — otherwise Tab walks into the page behind it and the "modal" is a
 * lie. The palette's own bug was exactly this: the header comment claimed a
 * focus trap, but only Esc/↑/↓/Enter were handled, so Tab escaped to the top
 * bar and the project cards.
 *
 * The decision lives here as a pure function, separate from the DOM, so the
 * wrap rules can be tested without a browser.
 */

export type TabTarget = 'first' | 'last' | 'native';

export interface TabState {
  /** Shift+Tab instead of Tab. */
  shift: boolean;
  /** The focused node is the first focusable node in the dialog. */
  atFirst: boolean;
  /** The focused node is the last focusable node in the dialog. */
  atLast: boolean;
  /** Focus currently lives inside the dialog at all. */
  inside: boolean;
}

/**
 * Where focus should go on Tab.
 *
 * `native` means "let the browser move it" — the normal case in the middle of
 * the dialog. Only the two edges wrap, and focus that has escaped (or was
 * never inside) is pulled back to the near edge.
 */
export function tabTarget(s: TabState): TabTarget {
  if (!s.inside) return s.shift ? 'last' : 'first';
  if (s.shift) return s.atFirst ? 'last' : 'native';
  return s.atLast ? 'first' : 'native';
}
