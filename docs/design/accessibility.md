# Accessibility

No mockup sets accessibility rules, so these rules have none behind them unless named. Found by reading code; nothing was tested in a browser or with a screen reader.

## Rules

- Contrast: text is at least 4.5:1. Calculated from the [tokens](../../app/globals.css), `text`, `muted`, `accent`, `accentAlt`, `success`, `warning` and `danger` all pass on `bg` and `panel` (lowest: `danger` on `panel`, about 5:1). Opacity and tinted fills were not calculated.
- Never say something with colour alone: add a word or symbol.
- Every control has a label: wrap it in `<label>` (as in ProjectListScreen), or give an `aria-label`.
- Use real `button`, `a` and `details` elements, so the keyboard works.
- Announce changes: `role="alert"` for failures, `role="status"` or `aria-live` for progress.
- Animation that carries meaning respects reduced motion, as the [workflow views](../../app/components/workflows/live-workflows.tsx) do.
- A graphic has a text equivalent, as the [workflow graph](../../app/components/workflows/workflow-graph.tsx) does with its list.

## Dialogs

No mockup is behind these rules.

- A pop-up that blocks the page uses [Dialog](../../components/dialog.tsx). It has `role="dialog"`, `aria-modal`, and its visible heading as its name.
- Focus moves into it on opening, unless a field inside already took it. Tab and Shift+Tab stay inside. On closing, focus returns to what opened it, if that is still in the page.
- Escape does what Cancel or Close does, and does nothing while a delete is running. A held key and text composition are ignored. An Escape that a native suggestion list takes without telling the page cannot be detected.
- On a permission request, Escape means Deny. Focus starts on the dialog, not on Allow or Deny, and goes back there when a new request replaces the one shown. The request can appear while the user is typing elsewhere.
- The [feedback box](../../components/feedback-widget.tsx) does not block the page: it has a title link but no `aria-modal` or focus trap, and Escape closes it only from inside, keeping an unsent comment.

## Current focus and keyboard behaviour

- The `rf-button-*` styles and `rf-input` in [app/globals.css](../../app/globals.css) show a solid 2px `accent` outline, offset by 2px, on `:focus-visible`. No mockup is behind the ring. Browsers also show it on a text field clicked with the mouse. `rf-input` changes its border colour on focus too.
- A control that uses none of these styles, links and hand-styled buttons included, has no focus style of its own; the browser default applies.
- A container that clips (`overflow-*`, `rf-clip`) needs at least 4px between its edge and a ringed control, or the ring is cut off.
- The [phone menu](../../components/mobile-menu.tsx) is a button named "Menu" with `aria-expanded` and `aria-controls`; the attention count is its description, not part of its name. Its closed panel is `hidden`, so Tab skips it. Escape closes it and returns focus to the button. It does not move focus on opening or trap it. It sets `aria-current` to `page` on the current page and `true` on a page inside a section.

## Known gaps

- No skip link to `main`.
- Some controls rely on a placeholder or nothing for their name, for example "Critical error summary" on the session page.
- Most messages after a form post have no live-region role.
- The wide navigation does not set `aria-current`.
- The disabled "Export Report" link on investigations is very faint, and `aria-disabled` alone does not remove it from the tab order.
- Loading pulses ignore reduced motion, except in the workflow graph and the route [loading screen](<../../app/(workspace)/loading.tsx>).
