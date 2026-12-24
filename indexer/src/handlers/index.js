import { registerEventHandler } from '../router/registry.js';
import { handleBetPlacedEvent } from './betPlacedHandler.js';
import { handleClaim } from './claim.js';
import { handleFeeWithdrawn } from './feeWithdrawn.js';
import { handleOracleDispute } from './oracle_dispute.js';
import { handleOracleFinalized } from './oracle_finalized.js';
import { handleOracleSubmission } from './oracle_submission.js';
import { handleRewardPoints } from './rewardPoints.js';

function eventData(decodedEvent) {
  try {
    return JSON.parse(decodedEvent.raw_data ?? 'null');
  } catch {
    return undefined;
  }
}

const domainHandlers = {
  bet_placed: (_event, { decodedEvent }) => handleBetPlacedEvent(decodedEvent),
  claim: (_event, { decodedEvent }) => handleClaim(decodedEvent),
  fee_withdrawn: (_event, { decodedEvent }) => handleFeeWithdrawn(decodedEvent),
  reward_points: (_event, { decodedEvent }) => handleRewardPoints(decodedEvent),
  oracle_submission: (_event, { decodedEvent }) =>
    handleOracleSubmission(
      decodedEvent,
      decodedEvent.raw_topics,
      eventData(decodedEvent),
    ),
  oracle_dispute: (_event, { decodedEvent }) =>
    handleOracleDispute(
      decodedEvent,
      decodedEvent.raw_topics,
      eventData(decodedEvent),
    ),
  oracle_finalized: (_event, { decodedEvent }) =>
    handleOracleFinalized(
      decodedEvent,
      decodedEvent.raw_topics,
      eventData(decodedEvent),
    ),
  council_vote: (_event, { decodedEvent }) => decodedEvent,
};

/**
 * Register the indexer's domain handlers for every supported contract event.
 * The registry may be the module registry or a compatible test registry.
 */
export function registerAllHandlers(
  registry = { registerEventHandler },
  handlers = domainHandlers,
) {
  const register =
    typeof registry === 'function' ? registry : registry.registerEventHandler;
  if (typeof register !== 'function') {
    throw new TypeError('Registry must provide registerEventHandler');
  }

  const unregister = Object.entries(handlers).map(([action, handler]) =>
    register('*', action, handler),
  );
  return () => unregister.reverse().forEach((remove) => remove());
}

export { domainHandlers };
