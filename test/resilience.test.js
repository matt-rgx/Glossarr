'use strict';

process.env.TVDB_API_KEY = 'test-key';
// These fixtures exercise the TVDB-primary fallback path explicitly.
process.env.PRIMARY_TRANSLATION_SOURCE = 'tvdb';
process.env.SECONDARY_TRANSLATION_SOURCE = 'tmdb';
process.env.TRANSLATION_MAX_CONCURRENCY = '2';
process.env.SHOW_TITLE_PLACEHOLDER_FALLBACK = 'true';
process.env.SHOW_OVERVIEW_PLACEHOLDER_FALLBACK = 'true';
process.env.SEASON_TITLE_PLACEHOLDER_FALLBACK = 'true';
process.env.SEASON_OVERVIEW_PLACEHOLDER_FALLBACK = 'true';
process.env.EPISODE_TITLE_PLACEHOLDER_FALLBACK = 'true';
process.env.EPISODE_OVERVIEW_PLACEHOLDER_FALLBACK = 'true';
process.env.SONARR_UPSTREAM_URL = 'http://sonarr.test';
process.env.SONARR_PROXY_HOSTNAME = 'sonarr.test';
process.env.SONARR_ACTIVITY_AS_NEXT_AIRING = 'true';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  fetchSkyhook,
  fetchWithTimeout,
  buildTmdbRequest,
  selectTmdbTranslation,
  replaceMissingNextAiring,
  handleRequest,
  classifySkyhookError,
  setFetchImplementation,
} = require('../proxy');

function jsonResponse(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function request(path, host = 'skyhook.sonarr.tv') {
  return { method: 'GET', url: path, headers: { host } };
}

function responseCapture() {
  return {
    status: null,
    headers: null,
    body: '',
    writeHead(status, headers) {
      this.status = status;
      this.headers = headers;
    },
    end(body = '') {
      this.body = body;
    },
  };
}

test.afterEach(() => setFetchImplementation(globalThis.fetch));

test('uses the correct TMDB authentication mode for each credential type', () => {
  const apiKeyRequest = buildTmdbRequest(
    'https://api.themoviedb.org/3/tv/123?language=es-MX',
    'a'.repeat(32),
  );
  assert.equal(apiKeyRequest.url.searchParams.get('api_key'), 'a'.repeat(32));
  assert.equal(apiKeyRequest.options.headers.Authorization, undefined);

  const tokenRequest = buildTmdbRequest(
    'https://api.themoviedb.org/3/tv/123',
    'eyJheader.payload.signature',
  );
  assert.equal(tokenRequest.url, 'https://api.themoviedb.org/3/tv/123');
  assert.equal(tokenRequest.options.headers.Authorization, 'Bearer eyJheader.payload.signature');
});

test('prefers the requested TMDB region and falls back to the language', () => {
  const translations = [
    { iso_639_1: 'es', iso_3166_1: 'MX', data: { name: 'México' } },
    { iso_639_1: 'es', iso_3166_1: 'ES', data: { name: 'España' } },
    { iso_639_1: 'en', iso_3166_1: 'US', data: { name: 'English' } },
  ];

  assert.equal(selectTmdbTranslation(translations, 'es', 'ES').data.name, 'España');
  assert.equal(selectTmdbTranslation(translations, 'es', 'AR').data.name, 'México');
  assert.equal(selectTmdbTranslation(translations, 'es').data.name, 'México');
});

test('uses lastAired as the live nextAiring fallback without changing input data', () => {
  const series = [
    { title: 'Continuing', nextAiring: '2027-01-10T20:00:00Z', lastAired: '2026-12-01T20:00:00Z' },
    { title: 'Ended recently', nextAiring: null, lastAired: '2026-12-08T20:00:00Z' },
    { title: 'No date', nextAiring: null, lastAired: null },
  ];

  const transformed = replaceMissingNextAiring(series);

  assert.equal(transformed[0].nextAiring, '2027-01-10T20:00:00Z');
  assert.equal(transformed[1].nextAiring, '2026-12-08T20:00:00Z');
  assert.equal(transformed[2].nextAiring, null);
  assert.equal(series[1].nextAiring, null);
});

test('rewrites the Sonarr series API response in the live proxy path', async () => {
  const original = [
    { id: 1, title: 'Ended recently', nextAiring: null, lastAired: '2026-12-08T20:00:00Z' },
    { id: 2, title: 'Continuing', nextAiring: '2027-01-10T20:00:00Z', lastAired: '2026-12-01T20:00:00Z' },
  ];

  setFetchImplementation(async (url) => {
    assert.equal(url.toString(), 'http://sonarr.test/api/v3/series?includeSeasonImages=true');
    return jsonResponse(original);
  });

  const res = responseCapture();
  await handleRequest(request('/api/v3/series?includeSeasonImages=true', 'sonarr.test'), res);

  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(res.body), [
    { id: 1, title: 'Ended recently', nextAiring: '2026-12-08T20:00:00Z', lastAired: '2026-12-08T20:00:00Z' },
    { id: 2, title: 'Continuing', nextAiring: '2027-01-10T20:00:00Z', lastAired: '2026-12-01T20:00:00Z' },
  ]);
});

test('rewrites the Sonarr series API response with a trailing slash', async () => {
  setFetchImplementation(async (url) => {
    assert.equal(url.toString(), 'http://sonarr.test/api/v3/series/?includeSeasonImages=true');
    return jsonResponse([{ nextAiring: null, lastAired: '2026-12-08T20:00:00Z' }]);
  });

  const res = responseCapture();
  await handleRequest(request('/api/v3/series/?includeSeasonImages=true', 'sonarr.test'), res);

  assert.equal(JSON.parse(res.body)[0].nextAiring, '2026-12-08T20:00:00Z');
});

test('forwards non-series Sonarr routes through the configured upstream', async () => {
  setFetchImplementation(async (url, options) => {
    assert.equal(url.toString(), 'http://sonarr.test/');
    assert.equal(options.method, 'GET');
    return new Response('<html>Sonarr</html>', {
      status: 200,
      headers: { 'content-type': 'text/html' },
    });
  });

  const res = responseCapture();
  await handleRequest(request('/', 'sonarr.test'), res);

  assert.equal(res.status, 200);
  assert.equal(res.headers['content-type'], 'text/html');
  assert.equal(res.body.toString(), '<html>Sonarr</html>');
});

test('disables caching for transformed Sonarr series responses', async () => {
  setFetchImplementation(async () => jsonResponse([
    { tvdbId: 123, images: [{ coverType: 'poster', url: 'https://skyhook/poster.jpg' }] },
  ]));

  const res = responseCapture();
  await handleRequest(request('/api/v3/series', 'sonarr.test'), res);

  assert.equal(res.status, 200);
  assert.equal(res.headers['Cache-Control'], 'no-store, max-age=0');
  assert.equal(res.headers.Pragma, 'no-cache');
});

test('only retries known transient network errors', () => {
  assert.deepEqual(classifySkyhookError({ code: 'ECONNRESET' }), {
    retryable: true,
    reason: 'ECONNRESET',
  });
  assert.deepEqual(classifySkyhookError({ cause: { code: 'ENOTFOUND' } }), {
    retryable: true,
    reason: 'ENOTFOUND',
  });
  assert.deepEqual(classifySkyhookError(new TypeError('invalid URL')), {
    retryable: false,
    reason: 'unknown',
  });
});

test('retries transient Skyhook failures and succeeds on the third attempt', async () => {
  let attempts = 0;
  setFetchImplementation(async () => {
    attempts += 1;
    return attempts < 3 ? jsonResponse({ error: 'temporary' }, 503) : jsonResponse({ ok: true });
  });

  assert.deepEqual(await fetchSkyhook('/v2/test'), { ok: true });
  assert.equal(attempts, 3);
});

test('stops after the bounded number of Skyhook attempts', async () => {
  let attempts = 0;
  setFetchImplementation(async () => {
    attempts += 1;
    return jsonResponse({ error: 'temporary' }, 503);
  });

  await assert.rejects(() => fetchSkyhook('/v2/test'), /Skyhook returned 503/);
  assert.equal(attempts, 3);
});

test('does not retry permanent HTTP errors', async () => {
  let attempts = 0;
  setFetchImplementation(async () => {
    attempts += 1;
    return jsonResponse({ error: 'not found' }, 404);
  });

  await assert.rejects(() => fetchSkyhook('/v2/test'), /Skyhook returned 404/);
  assert.equal(attempts, 1);
});

test('respects Retry-After for rate-limited Skyhook responses', async () => {
  let attempts = 0;
  setFetchImplementation(async () => {
    attempts += 1;
    return attempts === 1
      ? jsonResponse({ error: 'rate limited' }, 429, { 'retry-after': '0' })
      : jsonResponse({ ok: true });
  });

  assert.deepEqual(await fetchSkyhook('/v2/test'), { ok: true });
  assert.equal(attempts, 2);
});

test('returns the original show when enrichment fails', async () => {
  const original = {
    tvdbId: 123,
    title: 'Original title',
    overview: 'Original overview',
    seasons: [],
    episodes: [],
  };
  setFetchImplementation(async (url) => {
    if (url.startsWith('https://skyhook.sonarr.tv/')) return jsonResponse(original);
    throw new Error('translation provider unavailable');
  });

  const res = responseCapture();
  await handleRequest(request('/v2/tvdb/shows/fra/123'), res);

  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(res.body), original);
});

test('falls back to original-language values for configured placeholders', async () => {
  const localized = {
    tvdbId: 123,
    title: 'Skyhook title',
    overview: 'Skyhook overview',
    seasons: [{ seasonNumber: 1, name: 'Localized season', overview: 'Localized overview' }],
    episodes: [
      { tvdbId: 10, seasonNumber: 1, episodeNumber: 1, title: 'Localized episode', overview: 'Localized episode overview' },
      { tvdbId: 11, seasonNumber: 1, episodeNumber: 2, title: 'Localized episode 2', overview: 'Localized episode overview 2' },
    ],
  };
  const originalLanguage = {
    ...localized,
    title: 'Original title',
    overview: 'Original overview',
    seasons: [{ seasonNumber: 1, name: 'Original season', overview: 'Original season overview' }],
    episodes: [
      { tvdbId: 10, seasonNumber: 1, episodeNumber: 1, title: 'Original episode', overview: 'Original episode overview' },
      { tvdbId: 11, seasonNumber: 1, episodeNumber: 2, title: 'Original episode 2', overview: 'Original episode overview 2' },
    ],
  };

  setFetchImplementation(async (url) => {
    if (url.includes('/v2/tvdb/shows/eng/123')) return jsonResponse(originalLanguage);
    if (url.startsWith('https://skyhook.sonarr.tv/')) return jsonResponse(localized);
    if (url.endsWith('/login')) return jsonResponse({ data: { token: 'test-token' } });
    if (url.includes('/series/123/translations/fra')) {
      return jsonResponse({ data: { name: 'TBA', overview: 'TBD' } });
    }
    if (url.endsWith('/series/123')) return jsonResponse({ data: { originalLanguage: 'eng' } });
    if (url.endsWith('/series/123/seasons')) {
      return jsonResponse({ data: [{ number: 1, id: 101, type: { type: 'official' } }] });
    }
    if (url.includes('/seasons/101/translations/fra')) {
      return jsonResponse({ data: { name: 'TBA', overview: 'TBD' } });
    }
    if (url.includes('/episodes/10/translations/fra')) {
      return jsonResponse({ data: { name: 'TBA', overview: '' } });
    }
    if (url.includes('/episodes/11/translations/fra')) {
      return jsonResponse({ data: { name: 'Localized episode 2', overview: 'Localized episode overview 2' } });
    }
    throw new Error(`Unexpected URL in test: ${url}`);
  });

  const res = responseCapture();
  await handleRequest(request('/v2/tvdb/shows/fra/123'), res);

  const result = JSON.parse(res.body);
  assert.equal(res.status, 200);
  assert.equal(result.title, 'Original title');
  assert.equal(result.overview, 'Original overview');
  assert.deepEqual(result.seasons[0], {
    seasonNumber: 1,
    name: 'Original season',
    overview: 'Original season overview',
  });
  assert.deepEqual(result.episodes.map(({ title, overview }) => ({ title, overview })), [
    { title: 'Original episode', overview: 'Original episode overview' },
    { title: 'Original episode 2', overview: 'Localized episode overview 2' },
  ]);
});

test('preserves translated siblings when one episode translation fails', async () => {
  const original = {
    tvdbId: 123,
    title: 'Original show',
    overview: 'Original overview',
    seasons: [],
    episodes: [
      { tvdbId: 10, seasonNumber: 1, episodeNumber: 1, title: 'Episode one', overview: 'Overview one' },
      { tvdbId: 11, seasonNumber: 1, episodeNumber: 2, title: 'Episode two', overview: 'Overview two' },
    ],
  };

  setFetchImplementation(async (url) => {
    if (url.startsWith('https://skyhook.sonarr.tv/')) return jsonResponse(original);
    if (url.endsWith('/login')) return jsonResponse({ data: { token: 'test-token' } });
    if (url.includes('/series/123/translations/fra')) {
      return jsonResponse({ data: { name: 'Série originale', overview: 'Synopsis original' } });
    }
    if (url.endsWith('/series/123')) return jsonResponse({ data: { originalLanguage: 'eng' } });
    if (url.includes('/episodes/10/translations/fra')) {
      return jsonResponse({ data: { name: 'Épisode traduit', overview: 'Synopsis traduit' } });
    }
    if (url.includes('/episodes/11/translations/fra')) {
      throw new Error('simulated episode translation failure');
    }
    throw new Error(`Unexpected URL in test: ${url}`);
  });

  const res = responseCapture();
  await handleRequest(request('/v2/tvdb/shows/fra/123'), res);

  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(res.body).episodes, [
    { tvdbId: 10, seasonNumber: 1, episodeNumber: 1, title: 'Episode one', overview: 'Synopsis traduit' },
    { tvdbId: 11, seasonNumber: 1, episodeNumber: 2, title: 'Episode two', overview: 'Overview two' },
  ]);
});

test('bounds concurrent episode translations without reordering them', async () => {
  const episodes = Array.from({ length: 6 }, (_, index) => ({
    tvdbId: index + 10,
    seasonNumber: 1,
    episodeNumber: index + 1,
    title: `Episode ${index + 1}`,
    overview: `Overview ${index + 1}`,
  }));
  const original = { tvdbId: 123, title: 'Original show', overview: 'Original overview', seasons: [], episodes };
  let active = 0;
  let maximumActive = 0;

  setFetchImplementation(async (url) => {
    if (url.startsWith('https://skyhook.sonarr.tv/')) return jsonResponse(original);
    if (url.endsWith('/login')) return jsonResponse({ data: { token: 'test-token' } });
    if (url.includes('/series/123/translations/fra')) {
      return jsonResponse({ data: { name: 'Série originale', overview: 'Synopsis original' } });
    }
    if (url.endsWith('/series/123')) return jsonResponse({ data: { originalLanguage: 'eng' } });
    if (url.includes('/episodes/')) {
      active += 1;
      maximumActive = Math.max(maximumActive, active);
      await new Promise(resolve => setTimeout(resolve, 5));
      active -= 1;
      return jsonResponse({ data: { name: 'Épisode traduit', overview: 'Synopsis traduit' } });
    }
    throw new Error(`Unexpected URL in test: ${url}`);
  });

  const res = responseCapture();
  await handleRequest(request('/v2/tvdb/shows/fra/123'), res);

  assert.equal(res.status, 200);
  assert.equal(maximumActive, 2);
  assert.deepEqual(JSON.parse(res.body).episodes.map(episode => episode.episodeNumber), [1, 2, 3, 4, 5, 6]);
});

test('preserves translated siblings when one season translation fails', async () => {
  const original = {
    tvdbId: 123,
    title: 'Original show',
    overview: 'Original overview',
    seasons: [
      { seasonNumber: 1, name: 'Season one', overview: 'Overview one' },
      { seasonNumber: 2, name: 'Season two', overview: 'Overview two' },
    ],
    episodes: [],
  };

  setFetchImplementation(async (url) => {
    if (url.startsWith('https://skyhook.sonarr.tv/')) return jsonResponse(original);
    if (url.endsWith('/login')) return jsonResponse({ data: { token: 'test-token' } });
    if (url.includes('/series/123/translations/fra')) {
      return jsonResponse({ data: { name: 'Série originale', overview: 'Synopsis original' } });
    }
    if (url.endsWith('/series/123')) return jsonResponse({ data: { originalLanguage: 'eng' } });
    if (url.endsWith('/series/123/seasons')) {
      return jsonResponse({ data: [
        { number: 1, id: 101, type: { type: 'official' } },
        { number: 2, id: 102, type: { type: 'official' } },
      ] });
    }
    if (url.includes('/seasons/101/translations/fra')) {
      return jsonResponse({ data: { name: 'Saison traduite', overview: 'Synopsis traduit' } });
    }
    if (url.includes('/seasons/102/translations/fra')) {
      throw new Error('simulated season translation failure');
    }
    throw new Error(`Unexpected URL in test: ${url}`);
  });

  const res = responseCapture();
  await handleRequest(request('/v2/tvdb/shows/fra/123'), res);

  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(res.body).seasons, [
    { seasonNumber: 1, name: 'Season one', overview: 'Synopsis traduit' },
    { seasonNumber: 2, name: 'Season two', overview: 'Overview two' },
  ]);
});

test('keeps search results available when one translation fails', async () => {
  const original = [
    { tvdbId: 123, title: 'First' },
    { tvdbId: 456, title: 'Second' },
  ];
  setFetchImplementation(async (url) => {
    if (url.startsWith('https://skyhook.sonarr.tv/')) return jsonResponse(original);
    throw new Error('translation provider unavailable');
  });

  const res = responseCapture();
  await handleRequest(request('/v2/tvdb/search?language=fra'), res);

  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(res.body), original);
});

test('keeps successful search translations when another result fails', async () => {
  const original = [
    { tvdbId: 123, title: 'First', overview: 'First overview' },
    { tvdbId: 456, title: 'Second', overview: 'Second overview' },
  ];
  setFetchImplementation(async (url) => {
    if (url.startsWith('https://skyhook.sonarr.tv/')) return jsonResponse(original);
    if (url.includes('/series/123/translations/fra')) {
      return jsonResponse({ data: { name: 'First translated', overview: 'First translated overview' } });
    }
    if (url.endsWith('/series/123')) return jsonResponse({ data: { originalLanguage: 'eng' } });
    if (url.includes('/series/456')) throw new Error('simulated search translation failure');
    throw new Error(`Unexpected URL in test: ${url}`);
  });

  const res = responseCapture();
  await handleRequest(request('/v2/tvdb/search?language=fra'), res);

  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(res.body), [
    { tvdbId: 123, title: 'First', overview: 'First translated overview' },
    { tvdbId: 456, title: 'Second', overview: 'Second overview' },
  ]);
});

test('aborts a fetch when its timeout expires', async () => {
  setFetchImplementation((url, { signal }) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => {
      const error = new Error(`aborted ${url}`);
      error.name = 'AbortError';
      reject(error);
    });
  }));

  await assert.rejects(
    () => fetchWithTimeout('https://skyhook.sonarr.tv/slow', {}, 10),
    error => error.code === 'ETIMEDOUT',
  );
});

test('keeps Skyhook errors as gateway errors', async () => {
  setFetchImplementation(async () => jsonResponse({ error: 'upstream down' }, 503));

  const res = responseCapture();
  await handleRequest(request('/v2/tvdb/shows/fra/123'), res);

  assert.equal(res.status, 502);
  assert.match(res.body, /Bad gateway/);
});
