import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import CouncilVotePanel from "./CouncilVotePanel";

describe("council voting panel (#1330)", () => {
  const base = {
    marketId: "m1", councilRoster: ["G_COUNCIL"], walletAddress: "G_COUNCIL",
    deadlinePassed: false, quorumReached: false,
    onSubmitVote: async () => {}, onExpire: async () => {},
  };
  it("shows vote actions only to connected council members", () => {
    const member = renderToStaticMarkup(<CouncilVotePanel {...base} />);
    expect(member).toContain("Uphold Proposed Outcome");
    expect(member).toContain("Overturn Outcome");
    const outsider = renderToStaticMarkup(<CouncilVotePanel {...base} walletAddress="G_OTHER" />);
    expect(outsider).toContain("Read-only");
    expect(outsider).not.toContain("Uphold Proposed Outcome");
  });
  it("guards duplicate votes and exposes expiry after the deadline", () => {
    const voted = renderToStaticMarkup(<CouncilVotePanel {...base} recordedVote={{ side: "submitter" }} />);
    expect(voted).toContain("You voted");
    const expired = renderToStaticMarkup(<CouncilVotePanel {...base} deadlinePassed />);
    expect(expired).toContain("Expire Stalled Dispute");
  });
});
