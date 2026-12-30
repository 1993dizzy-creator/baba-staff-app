/**
 * Runs in the page before it is mounted: unfolds each extra-work card of the notification center once, as a user does.
 * For the tests of the rows inside; that the cards are folded at first is tested in notifications-ui-qa-fix-02-browser.
 */
export function unfoldExtraWork() {
  const done = new WeakSet();
  const unfold = () => { for (const button of document.querySelectorAll('[data-extra-work-toggle][aria-expanded="false"]')) if (!done.has(button)) { done.add(button); button.click(); } };
  new MutationObserver(unfold).observe(document.documentElement, { childList: true, subtree: true });
}
