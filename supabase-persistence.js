'use strict';

// Transport-neutral PostgreSQL adapter. The caller must supply a parameterized
// query function backed by a dedicated, TLS-verified database connection.
// No local fallback, automatic seed, retries after ambiguous commit, or browser key.
const READ = 'SELECT revision, payload FROM dleague_legacy.league_state WHERE id = 1';
const WRITE = 'UPDATE dleague_legacy.league_state SET payload = $1::jsonb, revision = revision + 1, updated_at = now() WHERE id = 1 AND revision = $2::bigint RETURNING revision';

function validate(snapshot, floors = {}) {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) throw new Error('Invalid league snapshot');
  for (const key of ['managers', 'payments', 'ledger']) {
    const floor = floors[key] ?? (key === 'managers' ? 1 : 0);
    if (!Number.isSafeInteger(floor) || floor < 0 || !Array.isArray(snapshot[key]) || snapshot[key].length < floor) {
      throw new Error('League snapshot below required baseline: ' + key);
    }
  }
  if (!snapshot.settings || typeof snapshot.settings !== 'object' || Array.isArray(snapshot.settings)) throw new Error('Invalid league settings');
  return snapshot;
}

function revisionOf(value) {
  const revision = String(value);
  if (!/^[1-9][0-9]*$/.test(revision)) throw new Error('Invalid database revision');
  return revision;
}

function createPersistence({query, floors = {}}) {
  if (typeof query !== 'function') throw new TypeError('query function required');
  let revision = null;
  let failed = false;
  let loading = false;
  let tail = Promise.resolve();

  async function load() {
    if (failed || loading || revision !== null) throw new Error('Persistence already initialized or unavailable; restart required');
    loading = true;
    try {
      const result = await query(READ, []);
      if (result.rows.length !== 1) throw new Error('Verified initial import required; refusing to seed');
      const row = result.rows[0];
      const snapshot = validate(row.payload, floors);
      revision = revisionOf(row.revision);
      return JSON.parse(JSON.stringify(snapshot));
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      loading = false;
    }
  }

  function save(snapshot) {
    if (failed || revision === null) return Promise.reject(new Error('Persistence unavailable or not initialized'));
    let payload;
    try {
      payload = JSON.stringify(validate(snapshot, floors));
      validate(JSON.parse(payload), floors);
    } catch (error) {
      failed = true;
      return Promise.reject(error);
    }
    const next = tail.then(async () => {
      if (failed) throw new Error('Persistence stopped; reconciliation required');
      try {
        const result = await query(WRITE, [payload, revision]);
        if (result.rows.length !== 1) throw new Error('Revision conflict; refusing stale overwrite');
        const newRevision = revisionOf(result.rows[0].revision);
        if (BigInt(newRevision) !== BigInt(revision) + 1n) throw new Error('Unexpected database revision');
        revision = newRevision;
        return revision;
      } catch (error) {
        failed = true;
        throw error;
      }
    });
    // Preserve serialization without swallowing the error for the originating caller.
    tail = next.catch(() => {});
    return next;
  }

  return {load, save, status: () => ({revision, failed})};
}

module.exports = {createPersistence, validate, READ, WRITE};
