'use strict';
// Read-only smoke test. No Clubhouse database access, tokens or writes.
const { fetchH2HFixtures } = require('../h2h-fixtures');
const origin = 'https://fantasy.premierleague.com/api';
class FeedUnavailable extends Error {}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function fetchFpl(url, { fetcher = fetch, pause = sleep, attempts = 3 } = {}) {
  for (let attempt = 1; attempt <= attempts; attempt++) {
    let response;
    try {
      response = await fetcher(url, {
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; DLeagueFixtureVerification/2.0)', Accept: 'application/json' },
        signal: AbortSignal.timeout(10000),
      });
    } catch (e) {
      if (attempt === attempts) throw new FeedUnavailable('FPL network unavailable after retries');
      await pause(attempt * 1500);
      continue;
    }
    if (response.status === 429 || response.status === 403 || response.status >= 500) {
      if (attempt === attempts) throw new FeedUnavailable('FPL returned HTTP ' + response.status + ' after retries');
      await pause(attempt * 1500);
      continue;
    }
    if (!response.ok) throw new Error('Unexpected FPL HTTP ' + response.status);
    const type = response.headers.get('content-type') || '';
    if (!type.includes('json')) throw new FeedUnavailable('FPL returned a non-JSON response');
    return response.json();
  }
  throw new FeedUnavailable('FPL feed unavailable');
}

async function probe({ leagueId = '346910', fetchJSON = fetchFpl } = {}) {
  if (!/^[1-9]\d*$/.test(String(leagueId))) throw new Error('Invalid H2H league ID');
  const bootstrap = await fetchJSON(origin + '/bootstrap-static/');
  if (!Array.isArray(bootstrap?.events)) throw new Error('FPL event schema invalid');
  const current = bootstrap.events.find(e => e.is_current === true);
  if (!current) return { status: 'not-current', reason: 'No current gameweek; no fixture validation attempted' };
  const gw = Number(current.id);
  if (!Number.isInteger(gw) || gw < 1 || gw > 38) throw new Error('Invalid current gameweek');
  // FPL can withhold pairings before a new season/gameweek deadline. Never
  // substitute historical fixtures or treat missing unpublished data as a pass.
  const standings = await fetchJSON(origin + '/leagues-h2h/' + leagueId + '/standings/');
  if (!Array.isArray(standings?.standings?.results)) throw new Error('H2H standings schema invalid');
  const result = await fetchH2HFixtures({ leagueId, gameweek: gw, fetchJSON });
  if (Object.keys(result.fixtures).length !== result.matchCount * 2) throw new Error('H2H pair count mismatch');
  for (const [entry, opponent] of Object.entries(result.fixtures)) {
    if (result.fixtures[opponent] !== entry) throw new Error('H2H pairing is not reciprocal');
  }
  return { status: 'verified', gw, matches: result.matchCount, pages: result.pages, standingsRows: standings.standings.results.length };
}

async function main() {
  try {
    const result = await probe({ leagueId: process.env.FPL_H2H_LEAGUE_ID || '346910' });
    if (result.status !== 'verified') {
      console.log('::warning::H2H live probe not verified: ' + result.reason);
      return;
    }
    console.log('H2H live probe verified: GW' + result.gw + ', ' + result.matches + ' reciprocal matches, ' + result.pages + ' page(s).');
  } catch (e) {
    if (e instanceof FeedUnavailable) {
      console.log('::warning::H2H live probe inconclusive: ' + e.message + '. No production data changed.');
      return;
    }
    console.error('H2H live validation failed: ' + (e.message || e));
    process.exitCode = 1;
  }
}
if (require.main === module) main();
module.exports = { probe, fetchFpl, FeedUnavailable };
