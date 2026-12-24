'use strict';

const crypto = require('crypto');

/**
 * Persist immutable resolution audit records with raw source payloads for disputes
 */
async function recordResolutionAudit(db, marketId, outcome, rawPayload, adapterId) {
  await db.query(
    `INSERT INTO resolution_audit_records (market_id, outcome, raw_payload, adapter_id, recorded_at)
     VALUES ($1, $2, $3, $4, NOW())`,
    [marketId, outcome, JSON.stringify(rawPayload), adapterId]
  );
}

/**
 * Persist the raw adapter evidence payload into resolution_audit_logs so every
 * auto-submitter submission records the evidence it was based on.
 *
 * @param {object} db - pg pool/client with a `query` method
 * @param {string|number} marketId - market identifier
 * @param {string} adapterName - adapter that produced the evidence
 * @param {*} rawPayload - raw evidence payload (object, string, or buffer)
 * @param {Date|string} [fetchedAt] - when the evidence was fetched (defaults to NOW())
 */
async function recordResolutionAuditLog(db, marketId, adapterName, rawPayload, fetchedAt) {
  const serialized =
    typeof rawPayload === 'string'
      ? rawPayload
      : Buffer.isBuffer(rawPayload)
        ? rawPayload.toString('utf8')
        : JSON.stringify(rawPayload === undefined ? null : rawPayload);

  const payloadSha256 = crypto.createHash('sha256').update(serialized, 'utf8').digest('hex');

  await db.query(
    `INSERT INTO resolution_audit_logs (market_id, adapter_name, raw_payload, payload_sha256, fetched_at)
     VALUES ($1, $2, $3, $4, COALESCE($5, NOW()))`,
    [marketId, adapterName, serialized, payloadSha256, fetchedAt || null]
  );
}

module.exports = { recordResolutionAudit, recordResolutionAuditLog };