# Responsive, keyboard-accessible tables (#1331)

## Summary
Wide tables overflowed narrow viewports and sortable headers lacked accessible
sort state. Both tables now expose keyboard-focusable scroll regions with
labels, `th scope="col"` and `aria-sort` with real button triggers; the copy
button announces success in a polite live region.

## Changes
- `frontend/src/components/EventTable.tsx`: scroll region with
  `role="region"`/`aria-label`/`tabIndex={0}`, sortable Seq/Ledger/Function
  headers with `aria-sort` and `<button>` triggers, local sort state.
- `frontend/src/components/OracleBondsTable.tsx`: labelled, keyboard-focusable
  scroll region.
- `frontend/src/components/CopyButton.tsx`: dedicated `role="status"`
  `aria-live="polite"` announcement of copy success.
- `frontend/src/components/tableA11y.test.tsx` (new): static accessibility
  assertions.

## Acceptance criteria
- [x] Scroll regions have labels and keyboard access.
- [x] Sortable headers expose `aria-sort` and button triggers.
- [x] Copy success is announced politely.

## Validation
Static a11y test included; Playwright viewport run not executed here.

closes #1331
