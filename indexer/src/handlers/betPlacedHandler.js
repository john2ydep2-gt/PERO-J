import { pool } from '../db.js';

function parseData(decodedEvent) {
  try {
    return JSON.parse(decodedEvent.raw_data ?? '{}');
  } catch (error) {
    throw new Error('bet_placed event data is not valid JSON', {
      cause: error,
    });
  }
}

function required(value, name) {
  if (value === undefined || value === null || value === '') {
    throw new Error(`bet_placed event is missing ${name}`);
  }
  return value;
}

/** Persist a decoded bet_placed event using the same transactional schema as bet-placed.ts. */
export async function handleBetPlacedEvent(decodedEvent, database = pool) {
  const data = parseData(decodedEvent);
  const topics = decodedEvent.raw_topics ?? [];
  const isYesValue = data.isYes ?? data.is_yes ?? topics[3];
  const isYes =
    isYesValue === true || isYesValue === 'true'
      ? true
      : isYesValue === false || isYesValue === 'false'
        ? false
        : null;
  if (isYes === null) {
    throw new Error('bet_placed event is missing a boolean outcome');
  }

  const client = await database.connect();
  try {
    await client.query('BEGIN');
    const inserted = await client.query(
      `INSERT INTO bets
         (tx_hash, event_index, market_id, bettor, is_yes, gross_amount, net_amount, placed_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, to_timestamp($8))
       ON CONFLICT (tx_hash, event_index) DO NOTHING`,
      [
        required(decodedEvent.tx_hash, 'tx_hash'),
        required(
          data.eventIndex ??
            data.event_index ??
            decodedEvent.event_index ??
            decodedEvent.seq,
          'event_index',
        ),
        required(data.marketId ?? data.market_id ?? topics[1], 'market_id'),
        required(data.bettor ?? data.user ?? topics[2], 'bettor'),
        isYes,
        required(
          data.grossAmount ?? data.gross_amount ?? data.amount ?? topics[4],
          'gross_amount',
        ),
        required(
          data.netAmount ?? data.net_amount ?? data.amount ?? topics[5],
          'net_amount',
        ),
        required(data.timestamp ?? topics[6], 'timestamp'),
      ],
    );

    if (inserted.rowCount === 0) {
      await client.query('ROLLBACK');
      return false;
    }

    const marketId = data.marketId ?? data.market_id ?? topics[1];
    const netAmount =
      data.netAmount ?? data.net_amount ?? data.amount ?? topics[5];
    await client.query(
      `INSERT INTO markets (market_id, total_yes, total_no, bet_count)
       VALUES ($1, $2, $3, 1)
       ON CONFLICT (market_id) DO UPDATE SET
         total_yes = markets.total_yes + EXCLUDED.total_yes,
         total_no = markets.total_no + EXCLUDED.total_no,
         bet_count = markets.bet_count + 1`,
      [marketId, isYes ? netAmount : 0, isYes ? 0 : netAmount],
    );
    await client.query('COMMIT');
    return true;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
