'use strict';

const https = require('https');
const http = require('http');
const fs = require('fs');
const path = require('path');

const { config, validateConfiguration } = require('./src/config');
const {
  fetchWithTimeout,
  getFetchImplementation,
  setFetchImplementation,
} = require('./src/http-client');
const {
  classifySkyhookError,
  fetchSkyhook,
  fetchSkyhookResponse,
  normalizeSkyhookPath,
} = require('./src/skyhook-client');
const {
  handleSonarrProxy,
  handleSonarrSeries,
  handleSonarrUpgrade,
  isSonarrProxyRequest,
  replaceMissingNextAiring,
} = require('./src/sonarr-proxy');
const { ensureCertificates } = require('./src/tls');

const {
  language: LANGUAGE,
  tvdbApiKey: TVDB_API_KEY,
  tmdbApiKey: TMDB_API_KEY,
  tmdbRegion: TMDB_REGION,
  primarySource: PRIMARY_SOURCE,
  secondarySource: SECONDARY_SOURCE,
  showTitleMode: SHOW_TITLE_MODE,
  showOverviewMode: SHOW_OVERVIEW_MODE,
  showPosterMode: SHOW_POSTER_MODE,
  seasonTitleMode: SEASON_TITLE_MODE,
  seasonOverviewMode: SEASON_OVERVIEW_MODE,
  episodeTitleMode: EPISODE_TITLE_MODE,
  episodeOverviewMode: EPISODE_OVERVIEW_MODE,
  showTitlePlaceholderFallback: SHOW_TITLE_PLACEHOLDER_FALLBACK,
  showOverviewPlaceholderFallback: SHOW_OVERVIEW_PLACEHOLDER_FALLBACK,
  seasonTitlePlaceholderFallback: SEASON_TITLE_PLACEHOLDER_FALLBACK,
  seasonOverviewPlaceholderFallback: SEASON_OVERVIEW_PLACEHOLDER_FALLBACK,
  episodeTitlePlaceholderFallback: EPISODE_TITLE_PLACEHOLDER_FALLBACK,
  episodeOverviewPlaceholderFallback: EPISODE_OVERVIEW_PLACEHOLDER_FALLBACK,
  placeholderValues: PLACEHOLDER_VALUES,
  certDir: CERT_DIR,
  animePrimarySource: ANIME_PRIMARY_SOURCE,
  animeSecondarySource: ANIME_SECONDARY_SOURCE,
  animeLanguage: ANIME_LANGUAGE,
  translationMaxConcurrency: TRANSLATION_MAX_CONCURRENCY,
  sonarrProxyHostname: SONARR_PROXY_HOSTNAME,
  portHttp: PORT_HTTP,
  portHttps: PORT_HTTPS,
} = config;

const needsTvdb = PRIMARY_SOURCE === 'tvdb' || SECONDARY_SOURCE === 'tvdb';
const needsTmdb = PRIMARY_SOURCE === 'tmdb' || SECONDARY_SOURCE === 'tmdb' || SHOW_POSTER_MODE !== 'never';

// ---------------------------------------------------------------------------
// Anime mapping — chargement au démarrage depuis Fribb/anime-lists
// Map tvdb_id (int) → { anilist_id, kitsu_id }
// ---------------------------------------------------------------------------

const animeMap = new Map();

async function loadAnimeMapping() {
  try {
    const res = await getFetchImplementation()('https://raw.githubusercontent.com/Fribb/anime-lists/master/anime-list-full.json');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    for (const entry of data) {
      if (entry.type === 'TV' && entry.tvdb_id) {
        animeMap.set(entry.tvdb_id, {
          anilist_id: entry.anilist_id ?? null,
          kitsu_id:   entry.kitsu_id   ?? null,
        });
      }
    }
    console.log(`Anime mapping loaded: ${animeMap.size} entries`);
  } catch (err) {
    console.warn('Failed to load anime mapping — ANIME_* sources disabled:', formatError(err));
  }
}

// ---------------------------------------------------------------------------
// AniList — traduction anime
// Retourne { name, overview, source: 'anilist' } ou null
// ---------------------------------------------------------------------------

async function getAnilistTranslation(anilistId, lang) {
  try {
    const res = await getFetchImplementation()('https://graphql.anilist.co', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        query: `query($id:Int){Media(id:$id,type:ANIME){title{romaji english native}description}}`,
        variables: { id: anilistId },
      }),
    });
    if (!res.ok) return null;

    const { data } = await res.json();
    const media = data?.Media;
    if (!media) return null;

    // AniList supporte uniquement eng (english/romaji) et jpn (native)
    // Pour toute autre langue, on retourne null pour laisser le fallback TVDB/TMDB prendre le relais
    const effectiveLangIso1 = LANG_MAP[lang]?.iso1 ?? lang.slice(0, 2);
    if (effectiveLangIso1 !== 'en' && effectiveLangIso1 !== 'ja') return null;

    const title = media.title;
    const name = lang === 'jpn'
      ? (title.native || title.romaji || title.english)
      : (title.english || title.romaji);

    const overview = media.description?.replace(/<[^>]+>/g, '').trim() || null;

    return { name: name || null, overview, source: 'anilist' };
  } catch (err) {
    console.warn(`AniList translation failed for anilistId ${anilistId}:`, formatError(err));
    return null;
  }
}

// ---------------------------------------------------------------------------
// Kitsu — traduction anime
// Retourne { name, overview, source: 'kitsu' } ou null
// ---------------------------------------------------------------------------

async function getKitsuTranslation(kitsuId, lang) {
  try {
    const res = await getFetchImplementation()(`https://kitsu.io/api/edge/anime/${kitsuId}`);
    if (!res.ok) return null;

    const { data } = await res.json();
    const attrs = data?.attributes;
    if (!attrs) return null;

    // Kitsu supporte uniquement eng (titles.en) et jpn (titles.ja_jp)
    // Pour toute autre langue, on retourne null pour laisser le fallback TVDB/TMDB prendre le relais
    const effectiveLangIso1 = LANG_MAP[lang]?.iso1 ?? lang.slice(0, 2);
    if (effectiveLangIso1 !== 'en' && effectiveLangIso1 !== 'ja') return null;

    const name = lang === 'jpn'
      ? (attrs.titles?.ja_jp || attrs.titles?.en_jp || attrs.canonicalTitle)
      : (attrs.titles?.en    || attrs.titles?.en_jp || attrs.canonicalTitle);

    const overview = attrs.synopsis || attrs.description || null;

    return { name: name || null, overview, source: 'kitsu' };
  } catch (err) {
    console.warn(`Kitsu translation failed for kitsuId ${kitsuId}:`, formatError(err));
    return null;
  }
}

// ---------------------------------------------------------------------------
// Mapping ISO 639-2 (TVDB/LANGUAGE) → locale TMDB + ISO 639-1
// ---------------------------------------------------------------------------

const LANG_MAP = {
  ara: { tmdbLocale: 'ar-SA', iso1: 'ar' },
  bul: { tmdbLocale: 'bg-BG', iso1: 'bg' },
  ces: { tmdbLocale: 'cs-CZ', iso1: 'cs' },
  dan: { tmdbLocale: 'da-DK', iso1: 'da' },
  deu: { tmdbLocale: 'de-DE', iso1: 'de' },
  ell: { tmdbLocale: 'el-GR', iso1: 'el' },
  eng: { tmdbLocale: 'en-US', iso1: 'en' },
  fin: { tmdbLocale: 'fi-FI', iso1: 'fi' },
  fra: { tmdbLocale: 'fr-FR', iso1: 'fr' },
  hun: { tmdbLocale: 'hu-HU', iso1: 'hu' },
  ind: { tmdbLocale: 'id-ID', iso1: 'id' },
  ita: { tmdbLocale: 'it-IT', iso1: 'it' },
  jpn: { tmdbLocale: 'ja-JP', iso1: 'ja' },
  kor: { tmdbLocale: 'ko-KR', iso1: 'ko' },
  nld: { tmdbLocale: 'nl-NL', iso1: 'nl' },
  nor: { tmdbLocale: 'nb-NO', iso1: 'nb' },
  pol: { tmdbLocale: 'pl-PL', iso1: 'pl' },
  por: { tmdbLocale: 'pt-PT', iso1: 'pt' },
  ron: { tmdbLocale: 'ro-RO', iso1: 'ro' },
  rus: { tmdbLocale: 'ru-RU', iso1: 'ru' },
  spa: { tmdbLocale: 'es-ES', iso1: 'es' },
  swe: { tmdbLocale: 'sv-SE', iso1: 'sv' },
  tha: { tmdbLocale: 'th-TH', iso1: 'th' },
  tur: { tmdbLocale: 'tr-TR', iso1: 'tr' },
  ukr: { tmdbLocale: 'uk-UA', iso1: 'uk' },
  vie: { tmdbLocale: 'vi-VN', iso1: 'vi' },
  zho: { tmdbLocale: 'zh-CN', iso1: 'zh' },
};

const tmdbLocale = LANG_MAP[LANGUAGE]?.tmdbLocale ?? `${LANGUAGE.slice(0, 2)}-${LANGUAGE.slice(0, 2).toUpperCase()}`;
const langIso1   = LANG_MAP[LANGUAGE]?.iso1       ?? LANGUAGE.slice(0, 2);

function buildTmdbRequest(url, apiKey = TMDB_API_KEY, options = {}) {
  const headers = { ...(options.headers || {}) };
  const isReadAccessToken = apiKey?.split('.').length === 3;

  if (isReadAccessToken) {
    headers.Authorization = `Bearer ${apiKey}`;
    return { url, options: { ...options, headers } };
  }

  const requestUrl = new URL(url);
  requestUrl.searchParams.set('api_key', apiKey);
  return { url: requestUrl, options: { ...options, headers } };
}

function tmdbRequest(url, options = {}) {
  const request = buildTmdbRequest(url, TMDB_API_KEY, options);
  return getFetchImplementation()(request.url, request.options);
}

function selectTmdbTranslation(translations, iso1 = langIso1, region = TMDB_REGION) {
  const languageMatches = (translations ?? []).filter(translation => translation.iso_639_1 === iso1);
  if (!region) return languageMatches[0] ?? null;

  return languageMatches.find(translation => translation.iso_3166_1?.toUpperCase() === region)
    ?? languageMatches[0]
    ?? null;
}

function selectTmdbPoster(posters, iso1 = langIso1) {
  return (posters ?? []).find(poster => poster?.iso_639_1 === iso1 && poster.file_path)
    ?? (posters ?? []).find(poster => poster?.iso_639_1 == null && poster.file_path)
    ?? null;
}

function selectTmdbBackdrop(backdrops, iso1 = langIso1) {
  return (backdrops ?? []).find(backdrop => backdrop?.iso_639_1 === iso1 && backdrop.file_path)
    ?? (backdrops ?? []).find(backdrop => backdrop?.iso_639_1 == null && backdrop.file_path)
    ?? null;
}

function applyLocalizedPoster(show, poster) {
  if (!poster?.file_path || !Array.isArray(show?.images)) return show;

  const imageUrl = `https://image.tmdb.org/t/p/original${poster.file_path}`;
  const posterIndex = show.images.findIndex(
    image => String(image?.coverType || '').toLowerCase() === 'poster',
  );
  if (posterIndex < 0) return show;

  const current = show.images[posterIndex];
  show.images[posterIndex] = {
    ...current,
    url: imageUrl,
    remoteUrl: imageUrl,
    ...(Number.isInteger(poster.width) ? { width: poster.width } : {}),
    ...(Number.isInteger(poster.height) ? { height: poster.height } : {}),
    language: poster.iso_639_1,
  };
  return show;
}

function applyLocalizedBanner(show, banner) {
  if ((!banner?.file_path && !banner?.image) || !Array.isArray(show?.images)) return show;

  const imageUrl = banner.image || `https://image.tmdb.org/t/p/original${banner.file_path}`;
  const bannerIndex = show.images.findIndex(
    image => String(image?.coverType || '').toLowerCase() === 'banner',
  );
  if (bannerIndex < 0) return show;

  const current = show.images[bannerIndex];
  show.images[bannerIndex] = {
    ...current,
    url: imageUrl,
    remoteUrl: imageUrl,
    ...(Number.isInteger(banner.width) ? { width: banner.width } : {}),
    ...(Number.isInteger(banner.height) ? { height: banner.height } : {}),
    language: banner.iso_639_1 || banner.language || null,
  };
  return show;
}

function getPosterLanguage(translationData) {
  if (SHOW_POSTER_MODE === 'always') return langIso1;
  if (SHOW_POSTER_MODE !== 'native' || !translationData?.originalLanguage) return null;

  const originalLanguage = translationData.originalLanguage;
  return LANG_MAP[originalLanguage]?.iso1 ?? originalLanguage.slice(0, 2);
}

const SONARR_LANGUAGE_IDS = {
  1: 'en', 2: 'fr', 3: 'es', 4: 'it', 5: 'de', 6: 'ja', 7: 'pt', 8: 'ru',
  9: 'sv', 10: 'no', 11: 'da', 12: 'nl', 13: 'pl', 14: 'fi', 15: 'tr',
  16: 'el', 17: 'zh', 18: 'ko',
};

function getSeriesPosterLanguage(series) {
  if (SHOW_POSTER_MODE === 'always') return langIso1;
  if (SHOW_POSTER_MODE !== 'native') return null;

  const originalLanguage = series?.originalLanguage;
  if (typeof originalLanguage === 'string') {
    return LANG_MAP[originalLanguage]?.iso1 ?? originalLanguage.slice(0, 2);
  }
  return SONARR_LANGUAGE_IDS[originalLanguage?.id] ?? null;
}

async function enrichSonarrSeries(series) {
  if ((!Array.isArray(series) && !series) || SHOW_POSTER_MODE === 'never') return series;

  const isList = Array.isArray(series);
  const entries = isList ? series : [series];

  const enriched = await Promise.all(entries.map(async (show) => {
    if (!show?.tvdbId || !Array.isArray(show.images)) return show;
    const posterLanguage = getSeriesPosterLanguage(show);
    const enriched = await optionalCall(
      () => enrichShowArtwork(show, {
        source: PRIMARY_SOURCE,
        originalLanguage: posterLanguage,
      }),
      `Artwork lookup for series list ${show.tvdbId}`,
    );
    return enriched ?? show;
  }));

  return isList ? enriched : enriched[0];
}

// ---------------------------------------------------------------------------
// TVDB — authentification et cache du token JWT (valide ~1 mois, on rafraîchit à 23h)
// ---------------------------------------------------------------------------

let tvdbToken       = null;
let tvdbTokenExpiry = 0;

async function getTvdbToken() {
  if (tvdbToken && Date.now() < tvdbTokenExpiry) return tvdbToken;

  const res = await getFetchImplementation()('https://api4.thetvdb.com/v4/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ apikey: TVDB_API_KEY }),
  });

  if (!res.ok) throw new Error(`TVDB login failed: ${res.status}`);

  const { data } = await res.json();
  tvdbToken       = data.token;
  tvdbTokenExpiry = Date.now() + 23 * 60 * 60 * 1000;

  console.log('TVDB token refreshed');
  return tvdbToken;
}

// ---------------------------------------------------------------------------
// TMDB — résolution tvdbId → tmdbId (avec cache)
// ---------------------------------------------------------------------------

const tmdbIdCache = new Map();

async function resolveTmdbId(tvdbId) {
  if (tmdbIdCache.has(tvdbId)) return tmdbIdCache.get(tvdbId);

  const res = await tmdbRequest(
    `https://api.themoviedb.org/3/find/${tvdbId}?external_source=tvdb_id`,
  );

  const tmdbId = res.ok ? ((await res.json()).tv_results?.[0]?.id ?? null) : null;
  tmdbIdCache.set(tvdbId, tmdbId);
  return tmdbId;
}

// ---------------------------------------------------------------------------
// TMDB — détail série avec cache (évite les appels dupliqués)
// ---------------------------------------------------------------------------

const tmdbDetailCache = new Map();
const tmdbPosterCache = new Map();
const tmdbBannerCache = new Map();
const tvdbArtworkCache = new Map();

async function fetchTmdbShowDetail(tmdbId) {
  if (tmdbDetailCache.has(tmdbId)) return tmdbDetailCache.get(tmdbId);

  const res = await tmdbRequest(
    `https://api.themoviedb.org/3/tv/${tmdbId}`,
  );

  const data = res.ok ? await res.json() : null;
  tmdbDetailCache.set(tmdbId, data);
  return data;
}

async function getTmdbShowPoster(tvdbId, translationData) {
  if (SHOW_POSTER_MODE === 'never') return null;
  const posterLanguage = getPosterLanguage(translationData);
  if (!posterLanguage) return null;

  try {
    const tmdbId = await resolveTmdbId(tvdbId);
    if (!tmdbId) return null;
    const cacheKey = `${tmdbId}:${posterLanguage}`;
    if (tmdbPosterCache.has(cacheKey)) return tmdbPosterCache.get(cacheKey);

    const requestUrl = new URL(`https://api.themoviedb.org/3/tv/${tmdbId}/images`);
    requestUrl.searchParams.set('include_image_language', `${posterLanguage},null`);
    const res = await tmdbRequest(requestUrl);
    if (!res.ok) return null;

    const { posters } = await res.json();
    const poster = selectTmdbPoster(posters, posterLanguage);
    tmdbPosterCache.set(cacheKey, poster);
    return poster;
  } catch (err) {
    console.warn(`TMDB poster fetch failed for tvdbId ${tvdbId}:`, formatError(err));
    return null;
  }
}

async function getTmdbShowBanner(tvdbId, translationData) {
  if (SHOW_POSTER_MODE === 'never') return null;
  const bannerLanguage = getPosterLanguage(translationData);
  if (!bannerLanguage) return null;

  try {
    const tmdbId = await resolveTmdbId(tvdbId);
    if (!tmdbId) return null;
    const cacheKey = `${tmdbId}:${bannerLanguage}`;
    if (tmdbBannerCache.has(cacheKey)) return tmdbBannerCache.get(cacheKey);

    const requestUrl = new URL(`https://api.themoviedb.org/3/tv/${tmdbId}/images`);
    requestUrl.searchParams.set('include_image_language', `${bannerLanguage},null`);
    const res = await tmdbRequest(requestUrl);
    if (!res.ok) return null;

    const { backdrops } = await res.json();
    const banner = selectTmdbBackdrop(backdrops, bannerLanguage);
    tmdbBannerCache.set(cacheKey, banner);
    return banner;
  } catch (err) {
    console.warn(`TMDB banner fetch failed for tvdbId ${tvdbId}:`, formatError(err));
    return null;
  }
}

async function getTvdbArtworks(tvdbId) {
  if (tvdbArtworkCache.has(tvdbId)) return tvdbArtworkCache.get(tvdbId);

  try {
    const token = await getTvdbToken();
    const res = await getFetchImplementation()(`https://api4.thetvdb.com/v4/series/${tvdbId}/artworks`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (res.status === 401) {
      tvdbToken = null;
      return getTvdbArtworks(tvdbId);
    }
    if (!res.ok) return [];

    const { data } = await res.json();
    const artworks = Array.isArray(data?.artworks) ? data.artworks : [];
    tvdbArtworkCache.set(tvdbId, artworks);
    return artworks;
  } catch (err) {
    console.warn(`TVDB artwork fetch failed for ${tvdbId}:`, formatError(err));
    return [];
  }
}

function selectTvdbBanner(artworks, language) {
  const banners = (artworks ?? []).filter(artwork => artwork?.type === 3 && artwork.image);
  return banners.find(artwork => artwork.language === language)
    ?? banners.find(artwork => artwork.language == null)
    ?? null;
}

function getTvdbLanguage(language) {
  if (!language) return null;
  if (LANG_MAP[language]) return language;
  return Object.entries(LANG_MAP).find(([, value]) => value.iso1 === language)?.[0] ?? language;
}

async function getTvdbShowBanner(tvdbId, translationData) {
  if (SHOW_POSTER_MODE === 'never') return null;
  const bannerLanguage = SHOW_POSTER_MODE === 'always'
    ? LANGUAGE
    : getTvdbLanguage(translationData?.originalLanguage);
  if (!bannerLanguage) return null;
  return selectTvdbBanner(await getTvdbArtworks(tvdbId), bannerLanguage);
}

async function getLocalizedBanner(tvdbId, translationData) {
  const primaryFn = PRIMARY_SOURCE === 'tvdb' ? getTvdbShowBanner : getTmdbShowBanner;
  const secondaryFn = SECONDARY_SOURCE === 'tvdb' ? getTvdbShowBanner : getTmdbShowBanner;
  const [primary, secondary] = await Promise.all([
    primaryFn(tvdbId, translationData),
    SECONDARY_SOURCE ? secondaryFn(tvdbId, translationData) : Promise.resolve(null),
  ]);
  return primary ?? secondary;
}

async function getCanonicalArtworkTranslationData(tvdbId, fallback) {
  try {
    const tmdbId = await resolveTmdbId(tvdbId);
    const detail = tmdbId ? await fetchTmdbShowDetail(tmdbId) : null;
    if (detail?.original_language) {
      return { source: 'tmdb', originalLanguage: detail.original_language };
    }
  } catch (err) {
    console.warn(`TMDB original language lookup failed for artwork ${tvdbId}:`, formatError(err));
  }
  return fallback;
}

async function enrichShowArtwork(show, translationData) {
  const canonicalTranslationData = await getCanonicalArtworkTranslationData(
    show.tvdbId,
    translationData,
  );
  const [poster, banner] = await Promise.all([
    getTmdbShowPoster(show.tvdbId, canonicalTranslationData),
    getLocalizedBanner(show.tvdbId, canonicalTranslationData),
  ]);
  applyLocalizedPoster(show, poster);
  return applyLocalizedBanner(show, banner);
}

// ---------------------------------------------------------------------------
// TVDB — traduction série
// Retourne { name, overview, originalLanguage (ISO 639-2), source: 'tvdb' } ou null
// ---------------------------------------------------------------------------

async function getTvdbTranslation(tvdbId) {
  try {
    const token = await getTvdbToken();
    const needsOrigLang = SHOW_TITLE_MODE === 'native'
      || SHOW_OVERVIEW_MODE === 'native'
      || SHOW_POSTER_MODE === 'native';

    const [transRes, seriesRes] = await Promise.all([
      getFetchImplementation()(`https://api4.thetvdb.com/v4/series/${tvdbId}/translations/${LANGUAGE}`, {
        headers: { Authorization: `Bearer ${token}` },
      }),
      needsOrigLang
         ? getFetchImplementation()(`https://api4.thetvdb.com/v4/series/${tvdbId}`, {
            headers: { Authorization: `Bearer ${token}` },
          })
        : Promise.resolve(null),
    ]);

    if (transRes.status === 401 || seriesRes?.status === 401) {
      tvdbToken = null;
      return getTvdbTranslation(tvdbId);
    }

    if (transRes.status === 404) return null;
    if (!transRes.ok) return null;

    const { data: transData } = await transRes.json();

    let originalLanguage = null;
    if (seriesRes?.ok) {
      const { data: seriesData } = await seriesRes.json();
      originalLanguage = seriesData?.originalLanguage ?? null;
    }

    return {
      name:     transData?.name     || null,
      overview: transData?.overview || null,
      originalLanguage,
      source: 'tvdb',
    };
  } catch (err) {
    console.warn(`TVDB translation fetch failed for ${tvdbId}:`, formatError(err));
    return null;
  }
}

// ---------------------------------------------------------------------------
// TVDB — IDs des saisons d'une série (map seasonNumber → tvdbSeasonId)
// ---------------------------------------------------------------------------

async function getTvdbSeasonIds(tvdbId) {
  try {
    const token = await getTvdbToken();
    const res = await getFetchImplementation()(`https://api4.thetvdb.com/v4/series/${tvdbId}/seasons`, {
      headers: { Authorization: `Bearer ${token}` },
    });

    if (res.status === 401) { tvdbToken = null; return getTvdbSeasonIds(tvdbId); }
    if (!res.ok) return {};

    const { data } = await res.json();
    // Filtre sur le type "official" pour correspondre au numérotage Skyhook
    const official = (data ?? []).filter(s => !s.type?.type || s.type.type === 'official');
    return Object.fromEntries(official.map(s => [s.number, s.id]));
  } catch (err) {
    console.warn(`TVDB season IDs fetch failed for ${tvdbId}:`, formatError(err));
    return {};
  }
}

// ---------------------------------------------------------------------------
// TVDB — traduction saison
// ---------------------------------------------------------------------------

async function getTvdbSeasonTranslation(seasonId, lang = LANGUAGE) {
  try {
    const token = await getTvdbToken();
    const res = await getFetchImplementation()(
      `https://api4.thetvdb.com/v4/seasons/${seasonId}/translations/${lang}`,
      { headers: { Authorization: `Bearer ${token}` } },
    );

    if (res.status === 401) { tvdbToken = null; return getTvdbSeasonTranslation(seasonId, lang); }
    if (!res.ok) return null;

    const { data } = await res.json();
    return { name: data?.name || null, overview: data?.overview || null };
  } catch (err) {
    console.warn(`TVDB season translation fetch failed for season ${seasonId}:`, formatError(err));
    return null;
  }
}

// ---------------------------------------------------------------------------
// TVDB — traduction épisode
// ---------------------------------------------------------------------------

async function getTvdbEpisodeTranslation(episodeId, lang = LANGUAGE) {
  try {
    const token = await getTvdbToken();
    const res = await getFetchImplementation()(
      `https://api4.thetvdb.com/v4/episodes/${episodeId}/translations/${lang}`,
      { headers: { Authorization: `Bearer ${token}` } },
    );

    if (res.status === 404) return null;
    if (res.status === 401) { tvdbToken = null; return getTvdbEpisodeTranslation(episodeId, lang); }
    if (!res.ok) return null;

    const { data } = await res.json();
    return { name: data?.name || null, overview: data?.overview || null };
  } catch (err) {
    console.warn(`TVDB episode translation fetch failed for ${episodeId}:`, formatError(err));
    return null;
  }
}

// ---------------------------------------------------------------------------
// TMDB — traduction série
// Retourne { name, overview, originalLanguage (ISO 639-1), source: 'tmdb' } ou null
// ---------------------------------------------------------------------------

async function getTmdbTranslation(tvdbId) {
  try {
    const tmdbId = await resolveTmdbId(tvdbId);
    if (!tmdbId) return null;

    const [transRes, detail] = await Promise.all([
      tmdbRequest(`https://api.themoviedb.org/3/tv/${tmdbId}/translations`),
      fetchTmdbShowDetail(tmdbId),
    ]);

    if (!transRes.ok) return null;

    const { translations } = await transRes.json();
    const langTrans = selectTmdbTranslation(translations);

    return {
      name:             langTrans?.data?.name     || null,
      overview:         langTrans?.data?.overview || null,
      originalLanguage: detail?.original_language || null,
      source: 'tmdb',
    };
  } catch (err) {
    console.warn(`TMDB translation fetch failed for tvdbId ${tvdbId}:`, formatError(err));
    return null;
  }
}

// ---------------------------------------------------------------------------
// TMDB — traduction saison
// ---------------------------------------------------------------------------

async function getTmdbSeasonTranslation(tmdbId, seasonNumber, iso1 = langIso1) {
  try {
    const res = await tmdbRequest(
      `https://api.themoviedb.org/3/tv/${tmdbId}/season/${seasonNumber}/translations`,
    );
    if (!res.ok) return null;

    const { translations } = await res.json();
    const langTrans = selectTmdbTranslation(translations, iso1);
    return { name: langTrans?.data?.name || null, overview: langTrans?.data?.overview || null };
  } catch (err) {
    console.warn(`TMDB season translation fetch failed (tmdbId ${tmdbId}, season ${seasonNumber}):`, formatError(err));
    return null;
  }
}

// ---------------------------------------------------------------------------
// TMDB — traduction épisode
// ---------------------------------------------------------------------------

async function getTmdbEpisodeTranslation(tmdbId, seasonNumber, episodeNumber, iso1 = langIso1) {
  try {
    const res = await tmdbRequest(
      `https://api.themoviedb.org/3/tv/${tmdbId}/season/${seasonNumber}/episode/${episodeNumber}/translations`,
    );
    if (!res.ok) return null;

    const { translations } = await res.json();
    const langTrans = selectTmdbTranslation(translations, iso1);
    return { name: langTrans?.data?.name || null, overview: langTrans?.data?.overview || null };
  } catch (err) {
    console.warn(`TMDB episode translation fetch failed (tmdbId ${tmdbId}, S${seasonNumber}E${episodeNumber}):`, formatError(err));
    return null;
  }
}

// ---------------------------------------------------------------------------
// TMDB — valeur par défaut (langue originale) pour série / saison / épisode
// Utilisée quand aucune traduction n'est disponible dans aucune source
// ---------------------------------------------------------------------------

async function getTmdbShowDefault(tmdbId) {
  try {
    const detail = await fetchTmdbShowDetail(tmdbId); // utilise le cache
    return detail ? { name: detail.name || null, overview: detail.overview || null } : null;
  } catch (err) {
    console.warn(`TMDB show default fetch failed (tmdbId ${tmdbId}):`, formatError(err));
    return null;
  }
}

async function getTmdbSeasonDefault(tmdbId, seasonNumber) {
  try {
    const res = await tmdbRequest(
      `https://api.themoviedb.org/3/tv/${tmdbId}/season/${seasonNumber}`,
    );
    if (!res.ok) return null;
    const data = await res.json();
    return { name: data.name || null, overview: data.overview || null };
  } catch (err) {
    console.warn(`TMDB season default fetch failed (tmdbId ${tmdbId}, season ${seasonNumber}):`, formatError(err));
    return null;
  }
}

async function getTmdbEpisodeDefault(tmdbId, seasonNumber, episodeNumber) {
  try {
    const res = await tmdbRequest(
      `https://api.themoviedb.org/3/tv/${tmdbId}/season/${seasonNumber}/episode/${episodeNumber}`,
    );
    if (!res.ok) return null;
    const data = await res.json();
    return { name: data.name || null, overview: data.overview || null };
  } catch (err) {
    console.warn(`TMDB episode default fetch failed (tmdbId ${tmdbId}, S${seasonNumber}E${episodeNumber}):`, formatError(err));
    return null;
  }
}

// ---------------------------------------------------------------------------
// Résolution de la source de traduction série avec fallback + default
// Chaîne : primary (fr) → secondary (fr) → primary (défaut) → secondary (défaut)
// ---------------------------------------------------------------------------

async function getTvdbTmdbTranslationData(tvdbId) {
  const primaryFn   = PRIMARY_SOURCE   === 'tvdb' ? getTvdbTranslation : getTmdbTranslation;
  const secondaryFn = SECONDARY_SOURCE === 'tvdb' ? getTvdbTranslation :
                      SECONDARY_SOURCE === 'tmdb' ? getTmdbTranslation : null;

  const [primary, secondary] = await Promise.all([
    primaryFn(tvdbId),
    secondaryFn ? secondaryFn(tvdbId) : Promise.resolve(null),
  ]);

  // Pas de résultat du tout → essayer le default TMDB si disponible
  if (!primary && !secondary) {
    if (needsTmdb) {
      const tmdbId = await resolveTmdbId(tvdbId);
      if (tmdbId) {
        const def = await getTmdbShowDefault(tmdbId);
        if (def) return { ...def, originalLanguage: null, source: 'tmdb' };
      }
    }
    return null;
  }

  const base = primary ?? secondary;
  if (!primary) console.log(`[translation] ${tvdbId} — primary not found, using secondary`);

  const merged = { ...base };

  // Fallback champ par champ entre translations
  if (primary && secondary) {
    if (merged.name     === null && secondary.name)     merged.name     = secondary.name;
    if (merged.overview === null && secondary.overview) merged.overview = secondary.overview;

    if (merged.name !== primary.name || merged.overview !== primary.overview) {
      const fields = [
        merged.name     !== primary.name     ? 'title'    : null,
        merged.overview !== primary.overview ? 'overview' : null,
      ].filter(Boolean).join(', ');
      console.log(`[translation] ${tvdbId} — field-level fallback from ${PRIMARY_SOURCE} to ${SECONDARY_SOURCE} (${fields})`);
    }
  }

  // Fallback vers valeur par défaut si des champs sont encore null
  if (merged.name === null || merged.overview === null) {
    const tmdbDefaultFn = needsTmdb ? async () => {
      const tmdbId = await resolveTmdbId(tvdbId);
      return tmdbId ? getTmdbShowDefault(tmdbId) : null;
    } : null;

    const primaryDefFn   = PRIMARY_SOURCE   === 'tmdb' ? tmdbDefaultFn : null;
    const secondaryDefFn = SECONDARY_SOURCE === 'tmdb' ? tmdbDefaultFn : null;

    if (primaryDefFn || secondaryDefFn) {
      const [primaryDef, secondaryDef] = await Promise.all([
        primaryDefFn?.()   ?? Promise.resolve(null),
        secondaryDefFn?.() ?? Promise.resolve(null),
      ]);
      if (merged.name     === null) merged.name     = primaryDef?.name     ?? secondaryDef?.name     ?? null;
      if (merged.overview === null) merged.overview = primaryDef?.overview ?? secondaryDef?.overview ?? null;
    }
  }

  return merged;
}

// ---------------------------------------------------------------------------
// getTranslationData — point d'entrée principal
// Anime détecté + ANIME_* configuré → chaîne anime avec fallback TVDB/TMDB
// Sinon → chaîne TVDB/TMDB standard
// ---------------------------------------------------------------------------

function makeAnimeFn(source, animeEntry, lang) {
  if (source === 'anilist' && animeEntry.anilist_id) return () => getAnilistTranslation(animeEntry.anilist_id, lang);
  if (source === 'kitsu'   && animeEntry.kitsu_id)   return () => getKitsuTranslation(animeEntry.kitsu_id, lang);
  return null;
}

async function getTranslationData(tvdbId) {
  if ((ANIME_PRIMARY_SOURCE || ANIME_SECONDARY_SOURCE) && animeMap.size > 0) {
    const animeEntry = animeMap.get(parseInt(tvdbId, 10));
    if (animeEntry) {
      const effectiveLang = ANIME_LANGUAGE || LANGUAGE;

      // Étape 1 — sources anime avec la langue effective
      const primaryFn   = makeAnimeFn(ANIME_PRIMARY_SOURCE,   animeEntry, effectiveLang);
      const secondaryFn = makeAnimeFn(ANIME_SECONDARY_SOURCE, animeEntry, effectiveLang);

      const [primary, secondary] = await Promise.all([
        primaryFn?.()   ?? Promise.resolve(null),
        secondaryFn?.() ?? Promise.resolve(null),
      ]);

      const merged = {
        name:             primary?.name     ?? secondary?.name     ?? null,
        overview:         primary?.overview ?? secondary?.overview ?? null,
        originalLanguage: null,
        source:           primary?.source   ?? secondary?.source   ?? null,
      };

      // Étape 2 — fallback TVDB/TMDB champ par champ
      if (merged.name === null || merged.overview === null) {
        const fallback = await getTvdbTmdbTranslationData(tvdbId);
        if (merged.name     === null) merged.name             = fallback?.name             ?? null;
        if (merged.overview === null) merged.overview         = fallback?.overview         ?? null;
        if (!merged.originalLanguage) merged.originalLanguage = fallback?.originalLanguage ?? null;
      }

      // Étape 3 — défaut anime en anglais (jamais Skyhook pour les animes)
      if (merged.name === null || merged.overview === null) {
        const defPrimaryFn   = makeAnimeFn(ANIME_PRIMARY_SOURCE,   animeEntry, 'eng');
        const defSecondaryFn = makeAnimeFn(ANIME_SECONDARY_SOURCE, animeEntry, 'eng');
        const [defPrimary, defSecondary] = await Promise.all([
          defPrimaryFn?.()   ?? Promise.resolve(null),
          defSecondaryFn?.() ?? Promise.resolve(null),
        ]);
        if (merged.name     === null) merged.name     = defPrimary?.name     ?? defSecondary?.name     ?? null;
        if (merged.overview === null) merged.overview = defPrimary?.overview ?? defSecondary?.overview ?? null;
      }

      return merged; // toujours retourner pour les animes, jamais Skyhook
    }
  }

  return getTvdbTmdbTranslationData(tvdbId);
}

// ---------------------------------------------------------------------------
// Résolution avec fallback pour saisons et épisodes
// Chaîne : primary (fr) → secondary (fr) → primary (défaut) → secondary (défaut)
// TVDB default = valeur Skyhook (déjà présente) → pas d'appel supplémentaire
// ---------------------------------------------------------------------------

async function mergeSubTranslations(primaryTransFn, secondaryTransFn, primaryDefaultFn, secondaryDefaultFn) {
  const [primary, secondary] = await Promise.all([
    primaryTransFn?.()   ?? Promise.resolve(null),
    secondaryTransFn?.() ?? Promise.resolve(null),
  ]);

  const merged = {
    name:     primary?.name     ?? secondary?.name     ?? null,
    overview: primary?.overview ?? secondary?.overview ?? null,
  };

  // Si des champs sont encore null, on tente les valeurs par défaut
  if ((merged.name === null || merged.overview === null) && (primaryDefaultFn || secondaryDefaultFn)) {
    const [primaryDef, secondaryDef] = await Promise.all([
      primaryDefaultFn?.()   ?? Promise.resolve(null),
      secondaryDefaultFn?.() ?? Promise.resolve(null),
    ]);
    if (merged.name     === null) merged.name     = primaryDef?.name     ?? secondaryDef?.name     ?? null;
    if (merged.overview === null) merged.overview = primaryDef?.overview ?? secondaryDef?.overview ?? null;
  }

  return merged;
}

async function getSeasonTranslation(seasonNumber, tvdbSeasonIds, tmdbId, lang = LANGUAGE, iso1 = langIso1) {
  const tvdbSeasonId = tvdbSeasonIds?.[seasonNumber] ?? null;

  const tvdbTransFn   = tvdbSeasonId ? () => getTvdbSeasonTranslation(tvdbSeasonId, lang)        : null;
  const tmdbTransFn   = tmdbId       ? () => getTmdbSeasonTranslation(tmdbId, seasonNumber, iso1) : null;
  const tmdbDefaultFn = tmdbId       ? () => getTmdbSeasonDefault(tmdbId, seasonNumber)           : null;
  // TVDB default = Skyhook, pas d'appel supplémentaire

  const primaryTransFn     = PRIMARY_SOURCE   === 'tvdb' ? tvdbTransFn   : tmdbTransFn;
  const secondaryTransFn   = SECONDARY_SOURCE === 'tvdb' ? tvdbTransFn   :
                             SECONDARY_SOURCE === 'tmdb' ? tmdbTransFn   : null;
  const primaryDefaultFn   = PRIMARY_SOURCE   === 'tmdb' ? tmdbDefaultFn : null;
  const secondaryDefaultFn = SECONDARY_SOURCE === 'tmdb' ? tmdbDefaultFn : null;

  if (!primaryTransFn && !primaryDefaultFn) return null;
  return mergeSubTranslations(primaryTransFn, secondaryTransFn, primaryDefaultFn, secondaryDefaultFn);
}

async function getEpisodeTranslation(episode, tmdbId, lang = LANGUAGE, iso1 = langIso1) {
  const tvdbTransFn   = episode.tvdbId ? () => getTvdbEpisodeTranslation(episode.tvdbId, lang)                                                        : null;
  const tmdbTransFn   = tmdbId         ? () => getTmdbEpisodeTranslation(tmdbId, episode.seasonNumber, episode.episodeNumber, iso1)                    : null;
  const tmdbDefaultFn = tmdbId         ? () => getTmdbEpisodeDefault(tmdbId, episode.seasonNumber, episode.episodeNumber)                              : null;
  // TVDB default = Skyhook, pas d'appel supplémentaire

  const primaryTransFn     = PRIMARY_SOURCE   === 'tvdb' ? tvdbTransFn   : tmdbTransFn;
  const secondaryTransFn   = SECONDARY_SOURCE === 'tvdb' ? tvdbTransFn   :
                             SECONDARY_SOURCE === 'tmdb' ? tmdbTransFn   : null;
  const primaryDefaultFn   = PRIMARY_SOURCE   === 'tmdb' ? tmdbDefaultFn : null;
  const secondaryDefaultFn = SECONDARY_SOURCE === 'tmdb' ? tmdbDefaultFn : null;

  if (!primaryTransFn && !primaryDefaultFn) return null;
  return mergeSubTranslations(primaryTransFn, secondaryTransFn, primaryDefaultFn, secondaryDefaultFn);
}

// ---------------------------------------------------------------------------
// Application des traductions selon SHOW_TITLE_MODE / SHOW_OVERVIEW_MODE
// ---------------------------------------------------------------------------

function isNativeLanguage(translationData) {
  if (!translationData?.originalLanguage) return false;
  // TVDB retourne ISO 639-2 (ex: 'fra'), TMDB retourne ISO 639-1 (ex: 'fr')
  if (translationData.source === 'tvdb') return translationData.originalLanguage === LANGUAGE;
  return translationData.originalLanguage === langIso1;
}

function toSkyhookLanguage(language) {
  if (!language) return null;
  if (language.length === 3) return language;

  return Object.entries(LANG_MAP).find(([, value]) => value.iso1 === language)?.[0] ?? language;
}

function applyTranslations(show, translationData, context = '', nativeShow = null) {
  if (!translationData) return;

  const native     = isNativeLanguage(translationData);
  const doTitle    = SHOW_TITLE_MODE    === 'always' || (SHOW_TITLE_MODE    === 'native' && native);
  const doOverview = SHOW_OVERVIEW_MODE === 'always' || (SHOW_OVERVIEW_MODE === 'native' && native);
  const fallbackTitle = SHOW_TITLE_MODE !== 'never'
    && SHOW_TITLE_PLACEHOLDER_FALLBACK
    && isPlaceholder(translationData.name)
    && !isPlaceholder(nativeShow?.title);
  const fallbackOverview = SHOW_OVERVIEW_MODE !== 'never'
    && SHOW_OVERVIEW_PLACEHOLDER_FALLBACK
    && isPlaceholder(translationData.overview)
    && !isPlaceholder(nativeShow?.overview);

  if (fallbackTitle) {
    show.title = nativeShow.title;
  } else if (doTitle && translationData.name) {
    console.log(`[${context}] title "${show.title}" → "${translationData.name}" (${translationData.source})`);
    show.title = translationData.name;
  } else if (SHOW_TITLE_MODE === 'native' && nativeShow?.title) {
    show.title = nativeShow.title;
  }
  if (fallbackOverview) {
    show.overview = nativeShow.overview;
  } else if (doOverview && translationData.overview) {
    show.overview = translationData.overview;
  }
}

async function optionalCall(fn, context) {
  if (!fn) return null;
  try {
    return await fn();
  } catch (err) {
    console.warn(`${context} failed:`, formatError(err));
    return null;
  }
}

function formatError(err) {
  const causeCode = err?.cause?.code;
  return causeCode ? `${err.message} (cause: ${causeCode})` : err.message;
}

function isPlaceholder(value) {
  if (value == null) return true;
  if (typeof value !== 'string') return false;
  if (value.trim() === '') return true;
  return PLACEHOLDER_VALUES.has(value.trim().toLowerCase());
}

async function mapWithConcurrency(items, concurrency, mapper) {
  const results = new Array(items.length);
  let nextIndex = 0;

  async function worker() {
    while (nextIndex < items.length) {
      const index = nextIndex;
      nextIndex += 1;
      results[index] = await mapper(items[index], index);
    }
  }

  const workerCount = Math.min(Math.max(1, concurrency), items.length);
  await Promise.all(Array.from({ length: workerCount }, worker));
  return results;
}

// ---------------------------------------------------------------------------
// Gestionnaire de requêtes
// ---------------------------------------------------------------------------

async function handleRequest(req, res) {
  const url = new URL(req.url, 'http://localhost');
  let fallbackBody = null;

  try {
    if (await handleSonarrSeries(req, res, url, enrichSonarrSeries)) return;
    if (await handleSonarrProxy(req, res, url)) return;

    // GET /v{1,2}/tvdb/shows/{language}/:tvdbId/:seasonType — fiche détaillée
    // V4 utilise v1 avec un chemin de langue, V5 utilise v2 avec ISO-639-2.
    const showMatch = url.pathname.match(/^\/(v1|v2)\/tvdb\/shows\/([a-z]{2,3})\/(\d+)(?:\/([a-z]+))?$/);
    if (req.method === 'GET' && showMatch) {
      const tvdbId = showMatch[3];
      const show = await fetchSkyhook(url.pathname + url.search);
      const originalShow = structuredClone(show);
      fallbackBody = originalShow;
      const translationData = await optionalCall(
        () => getTranslationData(tvdbId),
        `Translation lookup for show ${tvdbId}`,
      );

      const nativeLanguage = toSkyhookLanguage(translationData?.originalLanguage);
      let nativeShow = null;
      const needsNativeFallback = nativeLanguage && (
        (SHOW_TITLE_PLACEHOLDER_FALLBACK && SHOW_TITLE_MODE !== 'never' && isPlaceholder(translationData?.name))
        || (SHOW_OVERVIEW_PLACEHOLDER_FALLBACK && SHOW_OVERVIEW_MODE !== 'never' && isPlaceholder(translationData?.overview))
        || (SEASON_TITLE_PLACEHOLDER_FALLBACK && SEASON_TITLE_MODE !== 'never' && show.seasons?.length > 0)
        || (SEASON_OVERVIEW_PLACEHOLDER_FALLBACK && SEASON_OVERVIEW_MODE !== 'never' && show.seasons?.length > 0)
        || (EPISODE_TITLE_PLACEHOLDER_FALLBACK && EPISODE_TITLE_MODE !== 'never' && show.episodes?.length > 0)
        || (EPISODE_OVERVIEW_PLACEHOLDER_FALLBACK && EPISODE_OVERVIEW_MODE !== 'never' && show.episodes?.length > 0)
      );
      if (nativeLanguage && (needsNativeFallback || (SHOW_TITLE_MODE === 'native' && !isNativeLanguage(translationData)))) {
        try {
          nativeShow = isNativeLanguage(translationData)
            ? originalShow
            : await fetchSkyhook(url.pathname.replace(/\/shows\/[a-z]{2,3}\//, `/shows/${nativeLanguage}/`));
        } catch (err) {
          console.warn(`Native Skyhook data unavailable for ${tvdbId}:`, formatError(err));
        }
      }

      applyTranslations(show, translationData, `shows/${tvdbId}`, nativeShow);

      await optionalCall(
        () => enrichShowArtwork(show, translationData),
        `Artwork lookup for show ${tvdbId}`,
      );

      const native            = isNativeLanguage(translationData);
      const doSeasonTitle     = SEASON_TITLE_MODE     === 'always' || (SEASON_TITLE_MODE     === 'native' && native);
      const doSeasonOverview  = SEASON_OVERVIEW_MODE  === 'always' || (SEASON_OVERVIEW_MODE  === 'native' && native);
      const doEpisodeTitle    = EPISODE_TITLE_MODE    === 'always' || (EPISODE_TITLE_MODE    === 'native' && native);
      const doEpisodeOverview = EPISODE_OVERVIEW_MODE === 'always' || (EPISODE_OVERVIEW_MODE === 'native' && native);

      // Langue effective pour saisons/épisodes — anime_language si anime, sinon language global
      const isAnime       = (ANIME_PRIMARY_SOURCE || ANIME_SECONDARY_SOURCE) && animeMap.size > 0 && animeMap.has(parseInt(tvdbId, 10));
      const subLang       = isAnime ? (ANIME_LANGUAGE || LANGUAGE) : LANGUAGE;
      const subLangIso1   = LANG_MAP[subLang]?.iso1 ?? subLang.slice(0, 2);

      const needsSeasons  = (doSeasonTitle  || doSeasonOverview)  && Array.isArray(show.seasons)  && show.seasons.length  > 0;
      const needsEpisodes = (doEpisodeTitle || doEpisodeOverview) && Array.isArray(show.episodes) && show.episodes.length > 0;

      if (needsSeasons || needsEpisodes) {
        const [tmdbId, tvdbSeasonIds] = await Promise.all([
          optionalCall(
            needsTmdb ? () => resolveTmdbId(tvdbId) : null,
            `TMDB ID lookup for show ${tvdbId}`,
          ),
          optionalCall(
            needsTvdb && needsSeasons ? () => getTvdbSeasonIds(tvdbId) : null,
            `TVDB season lookup for show ${tvdbId}`,
          ).then(value => value ?? {}),
        ]);

        if (needsSeasons) {
          const nativeSeasons = new Map((nativeShow?.seasons ?? []).map(season => [season.seasonNumber, season]));
          show.seasons = await mapWithConcurrency(
            show.seasons,
            TRANSLATION_MAX_CONCURRENCY,
            async (season) => {
              try {
                const t = await getSeasonTranslation(season.seasonNumber, tvdbSeasonIds, tmdbId, subLang, subLangIso1);
                const nativeSeason = nativeSeasons.get(season.seasonNumber);
                if (SEASON_TITLE_MODE !== 'never'
                  && SEASON_TITLE_PLACEHOLDER_FALLBACK
                  && isPlaceholder(t?.name)
                  && !isPlaceholder(nativeSeason?.name)) {
                  season.name = nativeSeason.name;
                } else if (doSeasonTitle && t?.name) {
                  season.name = t.name;
                } else if (SEASON_TITLE_MODE === 'native' && nativeSeason?.name) {
                  season.name = nativeSeason.name;
                }
                if (SEASON_OVERVIEW_MODE !== 'never'
                  && SEASON_OVERVIEW_PLACEHOLDER_FALLBACK
                  && isPlaceholder(t?.overview)
                  && !isPlaceholder(nativeSeason?.overview)) {
                  season.overview = nativeSeason.overview;
                } else if (doSeasonOverview && t?.overview) {
                  season.overview = t.overview;
                }
              } catch (err) {
                console.warn(`Season ${season.seasonNumber} translation failed for ${tvdbId}:`, formatError(err));
              }
              return season;
            },
          );
          console.log(`[shows/${tvdbId}] ${show.seasons.length} seasons processed`);
        }

        if (needsEpisodes) {
          const nativeEpisodes = new Map((nativeShow?.episodes ?? []).map(episode => [
            `${episode.seasonNumber}:${episode.episodeNumber}`,
            episode,
          ]));
          show.episodes = await mapWithConcurrency(
            show.episodes,
            TRANSLATION_MAX_CONCURRENCY,
            async (episode) => {
              try {
                const t = await getEpisodeTranslation(episode, tmdbId, subLang, subLangIso1);
                const nativeEpisode = nativeEpisodes.get(`${episode.seasonNumber}:${episode.episodeNumber}`);
                if (EPISODE_TITLE_MODE !== 'never'
                  && EPISODE_TITLE_PLACEHOLDER_FALLBACK
                  && isPlaceholder(t?.name)
                  && !isPlaceholder(nativeEpisode?.title)) {
                  episode.title = nativeEpisode.title;
                } else if (doEpisodeTitle && t?.name) {
                  episode.title = t.name;
                } else if (EPISODE_TITLE_MODE === 'native' && nativeEpisode?.title) {
                  episode.title = nativeEpisode.title;
                }
                if (EPISODE_OVERVIEW_MODE !== 'never'
                  && EPISODE_OVERVIEW_PLACEHOLDER_FALLBACK
                  && isPlaceholder(t?.overview)
                  && !isPlaceholder(nativeEpisode?.overview)) {
                  episode.overview = nativeEpisode.overview;
                } else if (doEpisodeOverview && t?.overview) {
                  episode.overview = t.overview;
                }
              } catch (err) {
                console.warn(`Episode ${episode.seasonNumber}x${episode.episodeNumber} translation failed for ${tvdbId}:`, formatError(err));
              }
              return episode;
            },
          );
          console.log(`[shows/${tvdbId}] ${show.episodes.length} episodes processed`);
        }
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(show));
    }

    // V4 utilise /v1/tvdb/search/{language}/, V5 utilise /v2/tvdb/search/
    // avec la langue dans la query string.
    const searchMatch = /^\/v1\/tvdb\/search\/[a-z]{2,3}\/?$/.test(url.pathname) ||
                        /^\/v2\/tvdb\/search\/?$/.test(url.pathname);
    if (req.method === 'GET' && searchMatch) {
      const shows      = await fetchSkyhook(url.pathname + url.search);
      const translated = await Promise.all(
        shows.map(async (show) => {
          const originalShow = structuredClone(show);
          try {
            const translationData = await getTranslationData(show.tvdbId);
            applyTranslations(show, translationData, `search/${show.tvdbId}`);
            await optionalCall(
              () => enrichShowArtwork(show, translationData),
              `Artwork lookup for search result ${show.tvdbId}`,
            );
          } catch (err) {
            console.warn(`Translation failed for search result ${show.tvdbId}:`, formatError(err));
            return originalShow;
          }
          return show;
        }),
      );

      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(translated));
    }

    // GET /health — healthcheck Docker
    if (req.method === 'GET' && url.pathname === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ status: 'ok', language: LANGUAGE, primary: PRIMARY_SOURCE, secondary: SECONDARY_SOURCE, anime_primary: ANIME_PRIMARY_SOURCE, anime_secondary: ANIME_SECONDARY_SOURCE, anime_language: ANIME_LANGUAGE || LANGUAGE }));
    }

    // Catch-all — passthrough transparent vers Skyhook
    const upstream = await fetchSkyhookResponse(url.pathname + url.search);
    const body     = await upstream.text();
    res.writeHead(upstream.status, {
      'Content-Type': upstream.headers.get('content-type') || 'application/json',
    });
    res.end(body);

  } catch (err) {
    if (fallbackBody !== null) {
      console.warn(`Translation enrichment failed for ${req.method} ${req.url}, returning original Skyhook data:`, formatError(err));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(fallbackBody));
    }
    console.error(`Error handling ${req.method} ${req.url}:`, formatError(err));
    res.writeHead(502, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Bad gateway', detail: err.message }));
  }
}

// ---------------------------------------------------------------------------
// Démarrage async — chargement du mapping anime si nécessaire, puis serveurs
// ---------------------------------------------------------------------------

async function startServer() {
  validateConfiguration();
  ensureCertificates(CERT_DIR, SONARR_PROXY_HOSTNAME);

  if (ANIME_PRIMARY_SOURCE || ANIME_SECONDARY_SOURCE) {
    await loadAnimeMapping();
  }

  const logLine = `language: ${LANGUAGE}, primary: ${PRIMARY_SOURCE}, secondary: ${SECONDARY_SOURCE ?? 'none'}, anime: ${ANIME_PRIMARY_SOURCE ?? 'none'}/${ANIME_SECONDARY_SOURCE ?? 'none'}, show: ${SHOW_TITLE_MODE}/${SHOW_OVERVIEW_MODE}/${SHOW_POSTER_MODE}, season: ${SEASON_TITLE_MODE}/${SEASON_OVERVIEW_MODE}, episode: ${EPISODE_TITLE_MODE}/${EPISODE_OVERVIEW_MODE}`;

  // HTTP — toujours actif (healthcheck + mode dev)
  const httpServer = http.createServer(handleRequest);
  httpServer.on('upgrade', (req, socket, head) => {
    if (!handleSonarrUpgrade(req, socket, head)) socket.destroy();
  });
  httpServer.listen(PORT_HTTP, () => {
    console.log(`HTTP  listening on :${PORT_HTTP}  (${logLine})`);
  });

  // HTTPS — uniquement en prod quand CERT_DIR est défini
  if (CERT_DIR) {
    const key  = fs.readFileSync(path.join(CERT_DIR, 'server.key'));
    const cert = fs.readFileSync(path.join(CERT_DIR, 'server.crt'));
    const httpsServer = https.createServer({ key, cert }, handleRequest);
    httpsServer.on('upgrade', (req, socket, head) => {
      if (!handleSonarrUpgrade(req, socket, head)) socket.destroy();
    });
    httpsServer.listen(PORT_HTTPS, () => {
      console.log(`HTTPS listening on :${PORT_HTTPS} (${logLine})`);
    });
  }
}

if (require.main === module) {
  startServer().catch(err => {
    console.error('Failed to start Glossarr:', formatError(err));
    process.exitCode = 1;
  });
}

module.exports = {
  fetchSkyhook,
  fetchSkyhookResponse,
  replaceMissingNextAiring,
  buildTmdbRequest,
  selectTmdbTranslation,
  selectTmdbPoster,
  selectTmdbBackdrop,
  selectTvdbBanner,
  applyLocalizedPoster,
  applyLocalizedBanner,
  getPosterLanguage,
  getTmdbShowPoster,
  isSonarrProxyRequest,
  handleSonarrSeries,
  handleSonarrProxy,
  fetchWithTimeout,
  handleRequest,
  classifySkyhookError,
  normalizeSkyhookPath,
  setFetchImplementation,
  startServer,
};
