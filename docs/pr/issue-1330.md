# Council governance voting dashboard (#1330)

## Summary
Council members could only read vote tallies. A new action panel checks the
connected wallet against the dispute's council roster, offers Uphold/Overturn
votes with a confirmation dialog and duplicate-vote guard, and exposes the
permissionless expiry action after the deadline without quorum.

## Changes
- `frontend/src/components/CouncilVotePanel.tsx` (new): roster-gated vote
  actions, confirmation step, recorded-vote notice and past-deadline expiry
  button. Non-members see read-only tallies.
- `frontend/src/pages/DisputeDetailPage.tsx`: renders the panel alongside the
  existing `CouncilVoteProgress`.
- `frontend/src/disputes/types.ts`: optional `councilRoster` field.
- `frontend/src/components/CouncilVotePanel.test.tsx` (new): membership,
  duplicate-vote and expiry cases.

## Acceptance criteria
- [x] Only connected council members see vote controls; others see read-only tallies.
- [x] Casting a vote uses a confirmation dialog and guards duplicates.
- [x] Past-deadline unresolved disputes expose the expire/refund action.

## Validation
Focused component tests included; browser run not executed here.

closes #1330
