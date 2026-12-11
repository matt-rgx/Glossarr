'use strict';

const https = require('https');
const http = require('http');
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const LANGUAGE              = process.env.LANGUAGE                     || 'fra';
const TVDB_API_KEY          = process.env.TVDB_API_KEY;
const TMDB_API_KEY          = process.env.TMDB_API_KEY;
const TMDB_REGION            = (process.env.TMDB_REGION || '').trim().toUpperCase() || null;
const PRIMARY_SOURCE        = process.env.PRIMARY_TRANSLATION_SOURCE   || 'tvdb';
const SECONDARY_SOURCE      = process.env.SECONDARY_TRANSLATION_SOURCE || null;
const SHOW_TITLE_MODE       = process.env.SHOW_TITLE_MODE              || 'native';
const SHOW_OVERVIEW_MODE    = process.env.SHOW_OVERVIEW_MODE           || 'always';
const SEASON_TITLE_MODE     = process.env.SEASON_TITLE_MODE            || 'native';
const SEASON_OVERVIEW_MODE  = process.env.SEASON_OVERVIEW_MODE         || 'always';
const EPISODE_TITLE_MODE    = process.env.EPISODE_TITLE_MODE           || 'native';
const EPISODE_OVERVIEW_MODE = process.env.EPISODE_OVERVIEW_MODE        || 'always';
const CERT_DIR              = process.env.CERT_DIR;
const ANIME_PRIMARY_SOURCE   = process.env.ANIME_PRIMARY_SOURCE   || null;
const ANIME_SECONDARY_SOURCE = process.env.ANIME_SECONDARY_SOURCE || null;
const ANIME_LANGUAGE         = process.env.ANIME_LANGUAGE         || null; // si null, utilise LANGUAGE
const SKYHOOK_TIMEOUT_MS     = parseInt(process.env.SKYHOOK_TIMEOUT_MS, 10) || 5000;
const SKYHOOK_MAX_ATTEMPTS   = parseInt(process.env.SKYHOOK_MAX_ATTEMPTS, 10) || 3;
const SKYHOOK_MAX_TOTAL_MS   = parseInt(process.env.SKYHOOK_MAX_TOTAL_MS, 10) || 10000;
const SKYHOOK_RETRY_DELAYS   = [250, 500];
const SONARR_UPSTREAM_URL    = process.env.SONARR_UPSTREAM_URL || null;
const SONARR_API_KEY         = process.env.SONARR_API_KEY || null;
const SONARR_TIMEOUT_MS      = parseInt(process.env.SONARR_TIMEOUT_MS, 10) || 5000;
const SONARR_ACTIVITY_AS_NEXT_AIRING = process.env.SONARR_ACTIVITY_AS_NEXT_AIRING === 'true';
const SONARR_PROXY_HOSTNAME  = process.env.SONARR_PROXY_HOSTNAME || null;

let fetchImplementation = globalThis.fetch;

function setFetchImplementation(fetchFn) {
  if (typeof fetchFn !== 'function') throw new TypeError('fetch implementation must be a function');
  fetchImplementation = fetchFn;
}

const PORT_HTTP  = 3000;
const PORT_HTTPS = parseInt(process.env.GLOSSARR_PORT, 10) || 3443;

const needsTvdb = PRIMARY_SOURCE === 'tvdb' || SECONDARY_SOURCE === 'tvdb';
const needsTmdb = PRIMARY_SOURCE === 'tmdb' || SECONDARY_SOURCE === 'tmdb';

const VALID_ANIME_SOURCES = ['anilist', 'kitsu'];
function validateConfiguration() {
  if (needsTvdb && !TVDB_API_KEY) {
    throw new Error('TVDB_API_KEY is required when TRANSLATION_SOURCE includes tvdb');
  }
  if (needsTmdb && !TMDB_API_KEY) {
    throw new Error('TMDB_API_KEY is required when TRANSLATION_SOURCE includes tmdb');
  }
  if (ANIME_PRIMARY_SOURCE && !VALID_ANIME_SOURCES.includes(ANIME_PRIMARY_SOURCE)) {
    throw new Error(`Invalid ANIME_PRIMARY_SOURCE: "${ANIME_PRIMARY_SOURCE}". Valid values: ${VALID_ANIME_SOURCES.join(', ')}`);
  }
  if (ANIME_SECONDARY_SOURCE && !VALID_ANIME_SOURCES.includes(ANIME_SECONDARY_SOURCE)) {
    throw new Error(`Invalid ANIME_SECONDARY_SOURCE: "${ANIME_SECONDARY_SOURCE}". Valid values: ${VALID_ANIME_SOURCES.join(', ')}`);
  }
  if (SONARR_PROXY_HOSTNAME && !/^[A-Za-z0-9.-]+$/.test(SONARR_PROXY_HOSTNAME)) {
    throw new Error('SONARR_PROXY_HOSTNAME must contain only letters, numbers, dots, and hyphens');
  }
  if (TMDB_REGION && !/^[A-Z]{2}$/.test(TMDB_REGION)) {
    throw new Error('TMDB_REGION must be a two-letter ISO 3166-1 alpha-2 code');
  }
}

// ---------------------------------------------------------------------------
// Anime mapping — chargement au démarrage depuis Fribb/anime-lists
// Map tvdb_id (int) → { anilist_id, kitsu_id }
// ---------------------------------------------------------------------------

const animeMap = new Map();

async function loadAnimeMapping() {
  try {
    const res = await fetchImplementation('https://raw.githubusercontent.com/Fribb/anime-lists/master/anime-list-full.json');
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
    console.warn('Failed to load anime mapping — ANIME_* sources disabled:', err.message);
  }
}

// ---------------------------------------------------------------------------
// AniList — traduction anime
// Retourne { name, overview, source: 'anilist' } ou null
// ---------------------------------------------------------------------------

async function getAnilistTranslation(anilistId, lang) {
  try {
    const res = await fetchImplementation('https://graphql.anilist.co', {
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
    console.warn(`AniList translation failed for anilistId ${anilistId}:`, err.message);
    return null;
  }
}

// ---------------------------------------------------------------------------
// Kitsu — traduction anime
// Retourne { name, overview, source: 'kitsu' } ou null
// ---------------------------------------------------------------------------

async function getKitsuTranslation(kitsuId, lang) {
  try {
    const res = await fetchImplementation(`https://kitsu.io/api/edge/anime/${kitsuId}`);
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
    console.warn(`Kitsu translation failed for kitsuId ${kitsuId}:`, err.message);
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
  return fetchImplementation(request.url, request.options);
}

function selectTmdbTranslation(translations, iso1 = langIso1, region = TMDB_REGION) {
  const languageMatches = (translations ?? []).filter(translation => translation.iso_639_1 === iso1);
  if (!region) return languageMatches[0] ?? null;

  return languageMatches.find(translation => translation.iso_3166_1?.toUpperCase() === region)
    ?? languageMatches[0]
    ?? null;
}

// ---------------------------------------------------------------------------
// TVDB — authentification et cache du token JWT (valide ~1 mois, on rafraîchit à 23h)
// ---------------------------------------------------------------------------

let tvdbToken       = null;
let tvdbTokenExpiry = 0;

async function getTvdbToken() {
  if (tvdbToken && Date.now() < tvdbTokenExpiry) return tvdbToken;

  const res = await fetchImplementation('https://api4.thetvdb.com/v4/login', {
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

async function fetchTmdbShowDetail(tmdbId) {
  if (tmdbDetailCache.has(tmdbId)) return tmdbDetailCache.get(tmdbId);

  const res = await tmdbRequest(
    `https://api.themoviedb.org/3/tv/${tmdbId}`,
  );

  const data = res.ok ? await res.json() : null;
  tmdbDetailCache.set(tmdbId, data);
  return data;
}

// ---------------------------------------------------------------------------
// TVDB — traduction série
// Retourne { name, overview, originalLanguage (ISO 639-2), source: 'tvdb' } ou null
// ---------------------------------------------------------------------------

async function getTvdbTranslation(tvdbId) {
  try {
    const token = await getTvdbToken();
    const needsOrigLang = SHOW_TITLE_MODE === 'native' || SHOW_OVERVIEW_MODE === 'native';

    const [transRes, seriesRes] = await Promise.all([
      fetchImplementation(`https://api4.thetvdb.com/v4/series/${tvdbId}/translations/${LANGUAGE}`, {
        headers: { Authorization: `Bearer ${token}` },
      }),
      needsOrigLang
         ? fetchImplementation(`https://api4.thetvdb.com/v4/series/${tvdbId}`, {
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
    console.warn(`TVDB translation fetch failed for ${tvdbId}:`, err.message);
    return null;
  }
}

// ---------------------------------------------------------------------------
// TVDB — IDs des saisons d'une série (map seasonNumber → tvdbSeasonId)
// ---------------------------------------------------------------------------

async function getTvdbSeasonIds(tvdbId) {
  try {
    const token = await getTvdbToken();
    const res = await fetchImplementation(`https://api4.thetvdb.com/v4/series/${tvdbId}/seasons`, {
      headers: { Authorization: `Bearer ${token}` },
    });

    if (res.status === 401) { tvdbToken = null; return getTvdbSeasonIds(tvdbId); }
    if (!res.ok) return {};

    const { data } = await res.json();
    // Filtre sur le type "official" pour correspondre au numérotage Skyhook
    const official = (data ?? []).filter(s => !s.type?.type || s.type.type === 'official');
    return Object.fromEntries(official.map(s => [s.number, s.id]));
  } catch (err) {
    console.warn(`TVDB season IDs fetch failed for ${tvdbId}:`, err.message);
    return {};
  }
}

// ---------------------------------------------------------------------------
// TVDB — traduction saison
// ---------------------------------------------------------------------------

async function getTvdbSeasonTranslation(seasonId, lang = LANGUAGE) {
  try {
    const token = await getTvdbToken();
    const res = await fetchImplementation(
      `https://api4.thetvdb.com/v4/seasons/${seasonId}/translations/${lang}`,
      { headers: { Authorization: `Bearer ${token}` } },
    );

    if (res.status === 401) { tvdbToken = null; return getTvdbSeasonTranslation(seasonId, lang); }
    if (!res.ok) return null;

    const { data } = await res.json();
    return { name: data?.name || null, overview: data?.overview || null };
  } catch (err) {
    console.warn(`TVDB season translation fetch failed for season ${seasonId}:`, err.message);
    return null;
  }
}

// ---------------------------------------------------------------------------
// TVDB — traduction épisode
// ---------------------------------------------------------------------------

async function getTvdbEpisodeTranslation(episodeId, lang = LANGUAGE) {
  try {
    const token = await getTvdbToken();
    const res = await fetchImplementation(
      `https://api4.thetvdb.com/v4/episodes/${episodeId}/translations/${lang}`,
      { headers: { Authorization: `Bearer ${token}` } },
    );

    if (res.status === 404) return null;
    if (res.status === 401) { tvdbToken = null; return getTvdbEpisodeTranslation(episodeId, lang); }
    if (!res.ok) return null;

    const { data } = await res.json();
    return { name: data?.name || null, overview: data?.overview || null };
  } catch (err) {
    console.warn(`TVDB episode translation fetch failed for ${episodeId}:`, err.message);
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
    console.warn(`TMDB translation fetch failed for tvdbId ${tvdbId}:`, err.message);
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
    console.warn(`TMDB season translation fetch failed (tmdbId ${tmdbId}, season ${seasonNumber}):`, err.message);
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
    console.warn(`TMDB episode translation fetch failed (tmdbId ${tmdbId}, S${seasonNumber}E${episodeNumber}):`, err.message);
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
    console.warn(`TMDB show default fetch failed (tmdbId ${tmdbId}):`, err.message);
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
    console.warn(`TMDB season default fetch failed (tmdbId ${tmdbId}, season ${seasonNumber}):`, err.message);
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
    console.warn(`TMDB episode default fetch failed (tmdbId ${tmdbId}, S${seasonNumber}E${episodeNumber}):`, err.message);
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

  if (doTitle && translationData.name) {
    console.log(`[${context}] title "${show.title}" → "${translationData.name}" (${translationData.source})`);
    show.title = translationData.name;
  } else if (SHOW_TITLE_MODE === 'native' && nativeShow?.title) {
    show.title = nativeShow.title;
  }
  if (doOverview && translationData.overview) {
    show.overview = translationData.overview;
  }
}

async function optionalCall(fn, context) {
  if (!fn) return null;
  try {
    return await fn();
  } catch (err) {
    console.warn(`${context} failed:`, err.message);
    return null;
  }
}

// ---------------------------------------------------------------------------
// Skyhook — forward vers le vrai skyhook.sonarr.tv
// ---------------------------------------------------------------------------

const RETRYABLE_SKYHOOK_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504]);

function delay(milliseconds) {
  return new Promise(resolve => setTimeout(resolve, milliseconds));
}

function getRetryAfterMilliseconds(response) {
  const value = response.headers?.get?.('retry-after');
  if (!value) return null;

  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, Math.min(seconds * 1000, 5000));

  const date = Date.parse(value);
  return Number.isNaN(date) ? null : Math.max(0, Math.min(date - Date.now(), 5000));
}

async function fetchWithTimeout(url, options = {}, timeoutMs = SKYHOOK_TIMEOUT_MS) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    return await fetchImplementation(url, { ...options, signal: controller.signal });
  } catch (err) {
    if (err.name === 'AbortError') {
      const timeoutError = new Error(`Request timed out after ${timeoutMs}ms`);
      timeoutError.code = 'ETIMEDOUT';
      throw timeoutError;
    }
    throw err;
  } finally {
    clearTimeout(timeout);
  }
}

function classifySkyhookError(err) {
  const code = err?.cause?.code || err?.code;
  const retryableCodes = new Set([
    'EAI_AGAIN',
    'ECONNREFUSED',
    'ECONNRESET',
    'ENOTFOUND',
    'ETIMEDOUT',
    'UND_ERR_CONNECT_TIMEOUT',
    'UND_ERR_SOCKET',
  ]);

  return {
    retryable: retryableCodes.has(code),
    reason: code || 'unknown',
  };
}

async function fetchSkyhookResponse(urlPath) {
  const url = `https://skyhook.sonarr.tv${urlPath}`;
  const deadline = Date.now() + SKYHOOK_MAX_TOTAL_MS;

  for (let attempt = 1; attempt <= SKYHOOK_MAX_ATTEMPTS; attempt += 1) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      const timeoutError = new Error(`Skyhook retry deadline exceeded after ${SKYHOOK_MAX_TOTAL_MS}ms`);
      timeoutError.code = 'ETIMEDOUT';
      throw timeoutError;
    }

    let response;
    try {
      response = await fetchWithTimeout(url, {}, Math.min(SKYHOOK_TIMEOUT_MS, remaining));
    } catch (err) {
      const classification = classifySkyhookError(err);
      if (!classification.retryable || attempt === SKYHOOK_MAX_ATTEMPTS) throw err;
      console.warn(`Skyhook request failed (attempt ${attempt}/${SKYHOOK_MAX_ATTEMPTS}):`, err.message);
      const retryDelay = Math.min(
        SKYHOOK_RETRY_DELAYS[attempt - 1] ?? SKYHOOK_RETRY_DELAYS.at(-1),
        Math.max(0, deadline - Date.now()),
      );
      await delay(retryDelay);
      continue;
    }

    if (response.ok || !RETRYABLE_SKYHOOK_STATUSES.has(response.status) || attempt === SKYHOOK_MAX_ATTEMPTS) {
      return response;
    }

    const retryAfter = response.status === 429 ? getRetryAfterMilliseconds(response) : null;
    const retryDelay = retryAfter ?? SKYHOOK_RETRY_DELAYS[attempt - 1] ?? SKYHOOK_RETRY_DELAYS.at(-1);
    console.warn(`Skyhook returned ${response.status} (attempt ${attempt}/${SKYHOOK_MAX_ATTEMPTS}), retrying in ${retryDelay}ms`);
    await delay(Math.min(retryDelay, Math.max(0, deadline - Date.now())));
  }
}

function replaceMissingNextAiring(series) {
  if (!Array.isArray(series)) return series;

  return series.map(item => {
    if (item && item.nextAiring == null && item.lastAired != null) {
      return { ...item, nextAiring: item.lastAired };
    }
    return item;
  });
}

function replaceMissingNextAiringDeep(value) {
  if (Array.isArray(value)) return value.map(replaceMissingNextAiringDeep);
  if (!value || typeof value !== 'object') return value;

  const transformed = Object.fromEntries(
    Object.entries(value).map(([key, child]) => [key, replaceMissingNextAiringDeep(child)]),
  );
  if (transformed.nextAiring == null && transformed.lastAired != null) {
    transformed.nextAiring = transformed.lastAired;
  }
  return transformed;
}

function isSonarrProxyRequest(req) {
  if (!SONARR_UPSTREAM_URL) return false;
  if (!SONARR_PROXY_HOSTNAME) return true;

  const hostname = String(req.headers?.host || '').split(':')[0].toLowerCase();
  return hostname === SONARR_PROXY_HOSTNAME.toLowerCase();
}

async function handleSonarrSeries(req, res, url) {
  const seriesPath = url.pathname.replace(/\/+$/, '');
  if (!isSonarrProxyRequest(req) || req.method !== 'GET' || seriesPath !== '/api/v3/series') {
    return false;
  }

  const upstreamUrl = new URL(url.pathname + url.search, SONARR_UPSTREAM_URL);
  const headers = {};
  if (SONARR_API_KEY) headers['X-Api-Key'] = SONARR_API_KEY;

  const upstream = await fetchWithTimeout(upstreamUrl, { headers }, SONARR_TIMEOUT_MS);
  const contentType = upstream.headers.get('content-type') || 'application/json';
  let body = await upstream.text();

  if (SONARR_ACTIVITY_AS_NEXT_AIRING && upstream.ok && contentType.includes('json')) {
    try {
      body = JSON.stringify(replaceMissingNextAiring(JSON.parse(body)));
    } catch (err) {
      console.warn('Sonarr series response is not valid JSON:', err.message);
    }
  }

  res.writeHead(upstream.status, { 'Content-Type': contentType });
  res.end(body);
  return true;
}

async function handleSonarrProxy(req, res, url) {
  if (!isSonarrProxyRequest(req) || url.pathname === '/health') return false;

  const upstreamUrl = new URL(url.pathname + url.search, SONARR_UPSTREAM_URL);
  const headers = { ...req.headers };
  delete headers.host;
  delete headers.connection;
  if (SONARR_API_KEY) headers['x-api-key'] = SONARR_API_KEY;
  if (req.headers?.host) {
    headers.host = req.headers.host;
    headers['x-forwarded-host'] = req.headers.host;
  }
  headers['x-forwarded-proto'] = req.headers?.['x-forwarded-proto'] || (req.socket?.encrypted ? 'https' : 'http');

  const options = { method: req.method, headers, redirect: 'manual' };
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    options.body = req;
    options.duplex = 'half';
  }

  const upstream = await fetchWithTimeout(upstreamUrl, options, SONARR_TIMEOUT_MS);
  let responseBody = Buffer.from(await upstream.arrayBuffer());
  const contentType = upstream.headers.get('content-type') || '';
  if (SONARR_ACTIVITY_AS_NEXT_AIRING && upstream.ok && contentType.includes('json')) {
    try {
      responseBody = Buffer.from(JSON.stringify(replaceMissingNextAiringDeep(JSON.parse(responseBody.toString()))));
    } catch (err) {
      console.warn('Sonarr JSON response could not be transformed:', err.message);
    }
  }

  const responseHeaders = {};
  upstream.headers.forEach((value, key) => {
    if (!['connection', 'content-encoding', 'content-length', 'transfer-encoding'].includes(key)) {
      responseHeaders[key] = value;
    }
  });
  const location = upstream.headers.get('location');
  if (location && req.headers?.host) {
    const target = new URL(location, upstreamUrl);
    const protocol = req.headers['x-forwarded-proto'] || (req.socket?.encrypted ? 'https' : 'http');
    responseHeaders.location = `${protocol}://${req.headers.host}${target.pathname}${target.search}${target.hash}`;
  }

  res.writeHead(upstream.status, responseHeaders);
  res.end(responseBody);
  return true;
}

async function fetchSkyhook(urlPath) {
  const res = await fetchSkyhookResponse(urlPath);
  if (!res.ok) throw new Error(`Skyhook returned ${res.status} for ${urlPath}`);
  return res.json();
}

// ---------------------------------------------------------------------------
// Gestionnaire de requêtes
// ---------------------------------------------------------------------------

async function handleRequest(req, res) {
  const url = new URL(req.url, 'http://localhost');
  let fallbackBody = null;

  try {
    if (await handleSonarrSeries(req, res, url)) return;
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
      if (SHOW_TITLE_MODE === 'native' && nativeLanguage && !isNativeLanguage(translationData)) {
        try {
          nativeShow = await fetchSkyhook(url.pathname.replace(/\/shows\/[a-z]{2,3}\//, `/shows/${nativeLanguage}/`));
        } catch (err) {
          console.warn(`Native Skyhook data unavailable for ${tvdbId}:`, err.message);
        }
      }

      applyTranslations(show, translationData, `shows/${tvdbId}`, nativeShow);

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
          show.seasons = await Promise.all(
            show.seasons.map(async (season) => {
              try {
                const t = await getSeasonTranslation(season.seasonNumber, tvdbSeasonIds, tmdbId, subLang, subLangIso1);
                const nativeSeason = nativeSeasons.get(season.seasonNumber);
                if (doSeasonTitle && t?.name) {
                  season.name = t.name;
                } else if (SEASON_TITLE_MODE === 'native' && nativeSeason?.name) {
                  season.name = nativeSeason.name;
                }
                if (doSeasonOverview && t?.overview) season.overview = t.overview;
              } catch (err) {
                console.warn(`Season ${season.seasonNumber} translation failed for ${tvdbId}:`, err.message);
              }
              return season;
            }),
          );
          console.log(`[shows/${tvdbId}] ${show.seasons.length} seasons processed`);
        }

        if (needsEpisodes) {
          const nativeEpisodes = new Map((nativeShow?.episodes ?? []).map(episode => [
            `${episode.seasonNumber}:${episode.episodeNumber}`,
            episode,
          ]));
          show.episodes = await Promise.all(
            show.episodes.map(async (episode) => {
              try {
                const t = await getEpisodeTranslation(episode, tmdbId, subLang, subLangIso1);
                const nativeEpisode = nativeEpisodes.get(`${episode.seasonNumber}:${episode.episodeNumber}`);
                if (doEpisodeTitle && t?.name) {
                  episode.title = t.name;
                } else if (EPISODE_TITLE_MODE === 'native' && nativeEpisode?.title) {
                  episode.title = nativeEpisode.title;
                }
                if (doEpisodeOverview && t?.overview) episode.overview = t.overview;
              } catch (err) {
                console.warn(`Episode ${episode.seasonNumber}x${episode.episodeNumber} translation failed for ${tvdbId}:`, err.message);
              }
              return episode;
            }),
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
          } catch (err) {
            console.warn(`Translation failed for search result ${show.tvdbId}:`, err.message);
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
      console.warn(`Translation enrichment failed for ${req.method} ${req.url}, returning original Skyhook data:`, err.message);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(fallbackBody));
    }
    console.error(`Error handling ${req.method} ${req.url}:`, err.message);
    res.writeHead(502, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Bad gateway', detail: err.message }));
  }
}

// ---------------------------------------------------------------------------
// Génération automatique des certificats TLS si absents
// ---------------------------------------------------------------------------

function ensureCertificates() {
  if (!CERT_DIR) return;

  const caKey  = path.join(CERT_DIR, 'ca.key');
  const caCrt  = path.join(CERT_DIR, 'ca.crt');
  const srvKey = path.join(CERT_DIR, 'server.key');
  const srvCrt = path.join(CERT_DIR, 'server.crt');
  const csrTmp = path.join(CERT_DIR, 'server.csr');
  const sanTmp = path.join(CERT_DIR, 'san.cnf');

  if (!fs.existsSync(srvCrt) || !fs.existsSync(srvKey)) {
    console.log('TLS certificates not found — generating...');
    fs.mkdirSync(CERT_DIR, { recursive: true });
    const certificateNames = ['skyhook.sonarr.tv'];
    if (SONARR_PROXY_HOSTNAME && !certificateNames.includes(SONARR_PROXY_HOSTNAME)) {
      certificateNames.push(SONARR_PROXY_HOSTNAME);
    }
    const certificateSubject = SONARR_PROXY_HOSTNAME || 'skyhook.sonarr.tv';
    fs.writeFileSync(sanTmp, `subjectAltName=${certificateNames.map(name => `DNS:${name}`).join(',')}`);
    try {
      execSync(`openssl genrsa -out "${caKey}" 4096 2>/dev/null`);
      execSync(`openssl req -new -x509 -days 3650 -key "${caKey}" -out "${caCrt}" -subj "/CN=Glossarr CA"`);
      execSync(`openssl genrsa -out "${srvKey}" 2048 2>/dev/null`);
      execSync(`openssl req -new -key "${srvKey}" -out "${csrTmp}" -subj "/CN=${certificateSubject}"`);
      execSync(`openssl x509 -req -days 3650 -in "${csrTmp}" -CA "${caCrt}" -CAkey "${caKey}" -CAcreateserial -out "${srvCrt}" -extfile "${sanTmp}"`);
      console.log(`TLS certificates generated in ${CERT_DIR}`);
      console.log(`  → ca.crt: mount this into Sonarr to trust Glossarr`);
    } finally {
      for (const f of [csrTmp, sanTmp, path.join(CERT_DIR, 'ca.srl')]) {
        fs.rmSync(f, { force: true });
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Démarrage async — chargement du mapping anime si nécessaire, puis serveurs
// ---------------------------------------------------------------------------

async function startServer() {
  validateConfiguration();
  ensureCertificates();

  if (ANIME_PRIMARY_SOURCE || ANIME_SECONDARY_SOURCE) {
    await loadAnimeMapping();
  }

  const logLine = `language: ${LANGUAGE}, primary: ${PRIMARY_SOURCE}, secondary: ${SECONDARY_SOURCE ?? 'none'}, anime: ${ANIME_PRIMARY_SOURCE ?? 'none'}/${ANIME_SECONDARY_SOURCE ?? 'none'}, show: ${SHOW_TITLE_MODE}/${SHOW_OVERVIEW_MODE}, season: ${SEASON_TITLE_MODE}/${SEASON_OVERVIEW_MODE}, episode: ${EPISODE_TITLE_MODE}/${EPISODE_OVERVIEW_MODE}`;

  // HTTP — toujours actif (healthcheck + mode dev)
  http.createServer(handleRequest).listen(PORT_HTTP, () => {
    console.log(`HTTP  listening on :${PORT_HTTP}  (${logLine})`);
  });

  // HTTPS — uniquement en prod quand CERT_DIR est défini
  if (CERT_DIR) {
    const key  = fs.readFileSync(path.join(CERT_DIR, 'server.key'));
    const cert = fs.readFileSync(path.join(CERT_DIR, 'server.crt'));
    https.createServer({ key, cert }, handleRequest).listen(PORT_HTTPS, () => {
      console.log(`HTTPS listening on :${PORT_HTTPS} (${logLine})`);
    });
  }
}

if (require.main === module) {
  startServer().catch(err => {
    console.error('Failed to start Glossarr:', err.message);
    process.exitCode = 1;
  });
}

module.exports = {
  fetchSkyhook,
  fetchSkyhookResponse,
  replaceMissingNextAiring,
  buildTmdbRequest,
  selectTmdbTranslation,
  isSonarrProxyRequest,
  handleSonarrSeries,
  handleSonarrProxy,
  fetchWithTimeout,
  handleRequest,
  classifySkyhookError,
  setFetchImplementation,
  startServer,
};
