'use strict';

process.env.TMDB_API_KEY = 'test-key';
process.env.PRIMARY_TRANSLATION_SOURCE = 'tmdb';
process.env.SECONDARY_TRANSLATION_SOURCE = '';
process.env.SHOW_POSTER_MODE = 'always';
process.env.SONARR_UPSTREAM_URL = 'http://sonarr.test';
process.env.SONARR_PROXY_HOSTNAME = 'sonarr.test';
process.env.SONARR_ACTIVITY_AS_NEXT_AIRING = 'true';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  applyLocalizedBanner,
  applyLocalizedPoster,
  handleRequest,
  selectTmdbBackdrop,
  selectTmdbPoster,
  selectTvdbBanner,
  setFetchImplementation,
} = require('../proxy');

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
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

test('selects a poster in the requested language', () => {
  const posters = [
    { iso_639_1: 'en', file_path: '/english.jpg' },
    { iso_639_1: null, file_path: '/undetermined.jpg' },
    { iso_639_1: 'fr', file_path: '/french.jpg' },
  ];

  assert.deepEqual(selectTmdbPoster(posters, 'fr'), posters[2]);
  assert.deepEqual(selectTmdbPoster(posters, 'de'), posters[1]);
});

test('selects a TMDB backdrop in the requested language', () => {
  const backdrops = [
    { iso_639_1: null, file_path: '/undetermined.jpg' },
    { iso_639_1: 'fr', file_path: '/french.jpg' },
  ];

  assert.deepEqual(selectTmdbBackdrop(backdrops, 'fr'), backdrops[1]);
  assert.deepEqual(selectTmdbBackdrop(backdrops, 'de'), backdrops[0]);
});

test('selects a TVDB banner and replaces only the existing Sonarr banner', () => {
  const artworks = [
    { type: 2, language: 'fra', image: 'https://tvdb/poster.jpg' },
    { type: 3, language: 'eng', image: 'https://tvdb/banner-en.jpg' },
    { type: 3, language: 'fra', image: 'https://tvdb/banner-fr.jpg', width: 758, height: 140 },
  ];
  const show = {
    images: [
      { coverType: 'poster', url: 'https://skyhook/poster.jpg' },
      { coverType: 'Banner', url: 'https://skyhook/banner.jpg' },
    ],
  };

  const banner = selectTvdbBanner(artworks, 'fra');
  applyLocalizedBanner(show, banner);

  assert.equal(show.images[1].url, 'https://tvdb/banner-fr.jpg');
  assert.equal(show.images[1].remoteUrl, 'https://tvdb/banner-fr.jpg');
  assert.equal(show.images[1].language, 'fra');
  assert.equal(show.images[1].width, 758);
  assert.equal(show.images[0].url, 'https://skyhook/poster.jpg');
});

test('replaces only the existing series poster and preserves other artwork', () => {
  const show = {
    images: [
      { coverType: 'Poster', url: 'https://skyhook/poster.jpg', remoteUrl: 'https://skyhook/poster.jpg' },
      { coverType: 'fanart', url: 'https://skyhook/fanart.jpg' },
    ],
  };

  applyLocalizedPoster(show, { file_path: '/french.jpg', iso_639_1: 'fr', width: 1000, height: 1500 });

  assert.equal(show.images[0].url, 'https://image.tmdb.org/t/p/original/french.jpg');
  assert.equal(show.images[0].remoteUrl, 'https://image.tmdb.org/t/p/original/french.jpg');
  assert.equal(show.images[0].language, 'fr');
  assert.equal(show.images[0].width, 1000);
  assert.equal(show.images[1].url, 'https://skyhook/fanart.jpg');
});

test('keeps SkyHook artwork when no localized poster is available', () => {
  const show = {
    images: [{ coverType: 'poster', url: 'https://skyhook/poster.jpg' }],
  };

  applyLocalizedPoster(show, null);

  assert.equal(show.images[0].url, 'https://skyhook/poster.jpg');
});

test('enriches the Sonarr show response with a localized TMDB poster', async () => {
  const original = {
    tvdbId: 123,
    title: 'Original title',
    overview: 'Original overview',
    images: [
      { coverType: 'poster', url: 'https://skyhook/poster.jpg' },
      { coverType: 'Banner', url: 'https://skyhook/banner.jpg' },
      { coverType: 'fanart', url: 'https://skyhook/fanart.jpg' },
    ],
    seasons: [],
    episodes: [],
  };

  setFetchImplementation(async (url) => {
    const requestUrl = url.toString();
    if (requestUrl.startsWith('https://skyhook.sonarr.tv/')) return jsonResponse(original);
    if (requestUrl.includes('/find/123')) return jsonResponse({ tv_results: [{ id: 42 }] });
    if (requestUrl.includes('/tv/42/translations')) {
      return jsonResponse({ translations: [{ iso_639_1: 'fr', iso_3166_1: 'FR', data: { name: 'Titre français', overview: 'Résumé français' } }] });
    }
    if (requestUrl.includes('/tv/42?')) return jsonResponse({ original_language: 'fr' });
    if (requestUrl.includes('/tv/42/images')) {
      return jsonResponse({
        posters: [{ iso_639_1: 'fr', file_path: '/poster-fr.jpg' }],
        backdrops: [{ iso_639_1: 'fr', file_path: '/banner-fr.jpg', width: 1920, height: 1080 }],
      });
    }
    throw new Error(`Unexpected request: ${requestUrl}`);
  });

  const res = responseCapture();
  await handleRequest({ method: 'GET', url: '/v2/tvdb/shows/fra/123', headers: { host: 'skyhook.sonarr.tv' } }, res);

  const enriched = JSON.parse(res.body);
  assert.equal(res.status, 200);
    assert.equal(enriched.title, 'Titre français');
    assert.equal(enriched.images[0].url, 'https://image.tmdb.org/t/p/original/poster-fr.jpg');
    assert.equal(enriched.images[1].url, 'https://image.tmdb.org/t/p/original/banner-fr.jpg');
    assert.equal(enriched.images[2].url, 'https://skyhook/fanart.jpg');
});

test('enriches search results with the localized series poster', async () => {
  setFetchImplementation(async (url) => {
    const requestUrl = url.toString();
    if (requestUrl.includes('/v2/tvdb/search')) {
      return jsonResponse([{
        tvdbId: 789,
        title: 'Original title',
        images: [{ coverType: 'Poster', url: 'https://skyhook/poster.jpg' }],
      }]);
    }
    if (requestUrl.includes('/find/789')) return jsonResponse({ tv_results: [{ id: 89 }] });
    if (requestUrl.includes('/tv/89/translations')) {
      return jsonResponse({ translations: [{ iso_639_1: 'fr', data: { name: 'Titre français', overview: 'Résumé français' } }] });
    }
    if (requestUrl.includes('/tv/89?')) return jsonResponse({ original_language: 'fr' });
    if (requestUrl.includes('/tv/89/images')) {
      return jsonResponse({ posters: [{ iso_639_1: 'fr', file_path: '/poster-fr.jpg' }] });
    }
    throw new Error(`Unexpected request: ${requestUrl}`);
  });

  const res = responseCapture();
  await handleRequest({ method: 'GET', url: '/v2/tvdb/search?language=fra', headers: { host: 'skyhook.sonarr.tv' } }, res);

  const result = JSON.parse(res.body)[0];
  assert.equal(res.status, 200);
  assert.equal(result.images[0].url, 'https://image.tmdb.org/t/p/original/poster-fr.jpg');
});

test('enriches the Sonarr series list with the localized poster', async () => {
  setFetchImplementation(async (url) => {
    const requestUrl = url.toString();
    if (requestUrl.startsWith('http://sonarr.test/api/v3/series')) {
      return jsonResponse([{
        tvdbId: 987,
        originalLanguage: { id: 1, name: 'English' },
        images: [{ coverType: 'Poster', url: 'https://skyhook/poster.jpg' }],
        nextAiring: null,
        lastAired: '2026-01-01T00:00:00Z',
      }]);
    }
    if (requestUrl.includes('/find/987')) return jsonResponse({ tv_results: [{ id: 98 }] });
    if (requestUrl.includes('/tv/98/images')) {
      return jsonResponse({ posters: [{ iso_639_1: 'fr', file_path: '/poster-fr.jpg' }] });
    }
    throw new Error(`Unexpected request: ${requestUrl}`);
  });

  const res = responseCapture();
  await handleRequest({ method: 'GET', url: '/api/v3/series', headers: { host: 'sonarr.test' } }, res);

  const result = JSON.parse(res.body)[0];
  assert.equal(res.status, 200);
  assert.equal(result.nextAiring, '2026-01-01T00:00:00Z');
  assert.equal(result.images[0].url, 'https://image.tmdb.org/t/p/original/poster-fr.jpg');
});

test('enriches the Sonarr series detail endpoint with the localized poster', async () => {
  setFetchImplementation(async (url) => {
    const requestUrl = url.toString();
    if (requestUrl === 'http://sonarr.test/api/v3/series/42') {
      return jsonResponse({
        id: 42,
        tvdbId: 987,
        originalLanguage: { id: 1, name: 'English' },
        images: [{ coverType: 'Poster', url: 'https://skyhook/poster.jpg' }],
      });
    }
    if (requestUrl.includes('/find/987')) return jsonResponse({ tv_results: [{ id: 98 }] });
    if (requestUrl.includes('/tv/98/images')) {
      return jsonResponse({ posters: [{ iso_639_1: 'fr', file_path: '/poster-fr.jpg' }] });
    }
    throw new Error(`Unexpected request: ${requestUrl}`);
  });

  const res = responseCapture();
  await handleRequest({ method: 'GET', url: '/api/v3/series/42', headers: { host: 'sonarr.test' } }, res);

  const result = JSON.parse(res.body);
  assert.equal(res.status, 200);
  assert.equal(result.id, 42);
  assert.equal(result.images[0].url, 'https://image.tmdb.org/t/p/original/poster-fr.jpg');
});
