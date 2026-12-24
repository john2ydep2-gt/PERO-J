import { useState } from "react";
import type { CouncilSide } from "../disputes/types";

interface Props {
  marketId: string;
  councilRoster: string[];
  walletAddress: string | null;
  recordedVote?: { side: CouncilSide } | null;
  deadlinePassed: boolean;
  quorumReached: boolean;
  onSubmitVote: (side: CouncilSide) => Promise<void>;
  onExpire: () => Promise<void>;
}

/** Council voting action panel for disputed markets (#1330). */
export default function CouncilVotePanel({
  councilRoster, walletAddress, recordedVote, deadlinePassed, quorumReached,
  onSubmitVote, onExpire,
}: Props) {
  const [confirming, setConfirming] = useState<CouncilSide | null>(null);
  const isMember = Boolean(walletAddress) && councilRoster.some(
    (w) => w.toLowerCase() === walletAddress?.toLowerCase(),
  );

  if (!isMember) {
    return <p style={{ color: "var(--muted)" }}>Read-only: council votes are visible to everyone.</p>;
  }

  return (
    <div>
      {recordedVote ? (
        <p role="status">You voted: <strong>{recordedVote.side}</strong></p>
      ) : (
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          {(["submitter", "challenger"] as CouncilSide[]).map((side) => (
            <button
              key={side}
              type="button"
              disabled={Boolean(confirming)}
              onClick={() => setConfirming(side)}
            >
              {side === "submitter" ? "Uphold Proposed Outcome" : "Overturn Outcome"}
            </button>
          ))}
        </div>
      )}

      {confirming && (
        <div role="dialog" aria-label="Confirm council vote">
          <p>Confirm your {confirming} vote? This cannot be changed.</p>
          <button type="button" onClick={async () => { await onSubmitVote(confirming); setConfirming(null); }}>
            Confirm vote
          </button>
          <button type="button" onClick={() => setConfirming(null)}>Cancel</button>
        </div>
      )}

      {deadlinePassed && !quorumReached && (
        <button type="button" onClick={() => void onExpire()}>
          Expire Stalled Dispute &amp; Refund Bonds
        </button>
      )}
    </div>
  );
}
