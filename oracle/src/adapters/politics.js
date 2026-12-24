import { AdapterDataError } from "./base.js";

/** Create a certified-election source for the PoliticsAdapter wrapper. */
export function createPoliticsAdapter({ endpoint, apiKey, fetchImpl }) {
  if (!endpoint || typeof fetchImpl !== "function") {
    throw new TypeError("Politics feed endpoint and fetch function are required");
  }

  return {
    async resolve({ electionId, raceId, candidateId } = {}) {
      if (![electionId, raceId, candidateId].every((value) => typeof value === "string" && value)) {
        throw new AdapterDataError("politics: electionId, raceId, and candidateId are required");
      }

      const base = endpoint.replace(/\/+$/, "");
      const response = await fetchImpl(
        `${base}/${encodeURIComponent(electionId)}`,
        { headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {} },
      );
      let payload;
      try {
        payload = await response.json();
      } catch (cause) {
        throw new AdapterDataError("politics: response is not valid JSON", { cause });
      }

      const election = payload?.election;
      if (election?.status !== "certified") {
        return { status: "pending", reason: "election is not certified" };
      }
      const race = election.races?.find((item) => item.id === raceId);
      if (race?.status !== "certified") {
        return { status: "pending", reason: "race is not certified" };
      }
      const candidate = race.candidates?.find((item) => item.id === candidateId);
      if (typeof candidate?.winner !== "boolean") {
        throw new AdapterDataError("politics: candidate winner must be a boolean");
      }
      return { status: "resolved", outcome: candidate.winner };
    },
  };
}
