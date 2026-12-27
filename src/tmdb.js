'use strict';
// TMDB integration — port of TmdbService.php (same endpoints, same fallbacks, same file cache).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { env } = require('./env');
const { STORE_DIR } = require('./store');

const cfg = () => ({
  key: String(env('TMDB_API_KEY', '')),
  base: String(env('TMDB_BASE_URL', 'https://api.themoviedb.org/3')),
  imageBase: String(env('TMDB_IMAGE_BASE', 'https://image.tmdb.org/t/p/w342')),
  vidsrc: String(env('VIDSRC_BASE_URL', 'https://vidsrc.tw/embed')),
  vidsrcFallback: String(env('VIDSRC_FALLBACK_BASE_URL', 'https://vidsrc.ir/embed')),
});
const SITE_NAME = 'CineNova';
const MIN_CATALOG_YEAR = 2010;
const CACHE_DIR = path.join(STORE_DIR, 'cache');
const CACHE_TTL = 900;

const cachePath = (k) => path.join(CACHE_DIR, k + '.json');
function cacheGet(key) {
  try {
    const e = JSON.parse(fs.readFileSync(cachePath(key), 'utf8'));
    if (e && e.data !== undefined && e.expires >= Date.now() / 1000) return e.data;
  } catch { /* miss */ }
  return null;
}
function cacheSet(key, data) {
  try {
    fs.mkdirSync(CACHE_DIR, { recursive: true });
    fs.writeFileSync(cachePath(key), JSON.stringify({ expires: Math.floor(Date.now() / 1000) + CACHE_TTL, data }));
  } catch { /* ignore */ }
}

const inflight = new Map();
async function fetchFromTMDB(endpoint, params = {}) {
  const c = cfg();
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries({ ...params, api_key: c.key })) qs.append(k, String(v));
  const url = c.base + endpoint + '?' + qs.toString();
  const key = crypto.createHash('md5').update(url).digest('hex');
  const hit = cacheGet(key);
  if (hit !== null) return hit;
  if (inflight.has(key)) return inflight.get(key);
  const p = (async () => {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(8000), headers: { Accept: 'application/json' } });
      const data = await r.json();
      if (!data || typeof data !== 'object') return null;
      cacheSet(key, data);
      return data;
    } catch (e) { console.error('TMDB API Error:', e.message); return null; }
    finally { inflight.delete(key); }
  })();
  inflight.set(key, p);
  return p;
}

// ---------- placeholders ----------
function placeholderTitles(count, mediaType = 'movie') {
  const titles = ['Midnight Frequency', 'Glass Horizon', 'The Last Reel', 'Ember & Static', 'Nocturne City', 'Paper Constellations', 'The Quiet Machine', 'Amber Road', 'Signal Lost', 'Velvet Skyline', 'Afterglow', 'The Long Take'];
  const langs = ['en', 'fr', 'ko', 'ja', 'es'];
  return Array.from({ length: count }, (_, i) => {
    const row = {
      id: i + 1, poster_path: null, backdrop_path: null,
      vote_average: Math.round((6.5 + ((i * 37) % 35) / 10) * 10) / 10,
      overview: 'Details for this title will appear here once the TMDB connection is live.',
      original_language: langs[i % langs.length],
    };
    if (mediaType === 'tv') { row.name = titles[i % titles.length]; row.first_air_date = ''; }
    else { row.title = titles[i % titles.length]; row.release_date = ''; }
    return row;
  });
}
function placeholderDetail(id, mediaType) {
  const base = placeholderTitles(1, mediaType)[0];
  const names = [['Jordan Blake', 'Lead Role'], ['Casey Morgan'], ['Riley Chen'], ['Avery Nakamura'], ['Sam Okafor'], ['Dana Petrov']];
  return {
    ...base, id, genres: [{ id: 0, name: 'Drama' }, { id: 1, name: 'Adventure' }],
    runtime: mediaType === 'movie' ? 118 : null, episode_run_time: [42],
    tagline: 'Details for this title will appear here once the TMDB connection is live.',
    status: 'Released', original_language: 'en', budget: 0, revenue: 0,
    number_of_seasons: 1, number_of_episodes: 6, seasons: [{ season_number: 1, name: 'Season 1' }],
    belongs_to_collection: null,
    credits: { cast: names.map((n) => ({ name: n[0], character: n[1] || 'Supporting Role', profile_path: null })) },
    videos: { results: [] }, similar: { results: placeholderTitles(12, mediaType) }, media_type: mediaType,
  };
}
const placeholderEpisodes = (count = 6) => Array.from({ length: count }, (_, i) => ({
  id: i + 1, episode_number: i + 1, name: 'Episode ' + (i + 1),
  overview: 'Episode details will appear here once the TMDB connection is live.', still_path: null, runtime: 42,
}));

// ---------- listings ----------
async function getTrendingMovies(window = 'week', limit = 20, page = 1) {
  const d = await fetchFromTMDB(`/trending/movie/${window}`, { language: 'en-US', page });
  if (!d || !d.results || !d.results.length) return { results: placeholderTitles(limit, 'movie'), total_pages: 1 };
  return { results: d.results.slice(0, limit), total_pages: parseInt(d.total_pages || 1, 10) };
}
async function getTrendingTV(window = 'week', limit = 20, page = 1) {
  const d = await fetchFromTMDB(`/trending/tv/${window}`, { language: 'en-US', page });
  if (!d || !d.results || !d.results.length) return { results: placeholderTitles(limit, 'tv'), total_pages: 1 };
  return { results: d.results.slice(0, limit), total_pages: parseInt(d.total_pages || 1, 10) };
}
async function getDiscover(mediaType, extra, limit = 20, page = 1) {
  const dateFilter = mediaType === 'tv'
    ? { 'first_air_date.gte': `${MIN_CATALOG_YEAR}-01-01` }
    : { 'primary_release_date.gte': `${MIN_CATALOG_YEAR}-01-01` };
  const d = await fetchFromTMDB(`/discover/${mediaType}`, { language: 'en-US', page, sort_by: 'popularity.desc', ...extra, ...dateFilter });
  if (!d || !d.results || !d.results.length) {
    if (extra.with_origin_country) return { results: [], total_pages: 0 };
    return { results: placeholderTitles(limit, mediaType), total_pages: 1 };
  }
  return { results: d.results.slice(0, limit), total_pages: parseInt(d.total_pages || 1, 10) };
}
async function searchTitles(mediaType, query, page = 1) {
  const d = await fetchFromTMDB(`/search/${mediaType}`, { query, language: 'en-US', page });
  if (!d || !d.results) return { results: [], total_pages: 0 };
  return { results: d.results, total_pages: parseInt(d.total_pages || 1, 10) };
}
async function getNowPlaying(page = 1, limit = 20) {
  const d = await fetchFromTMDB('/movie/now_playing', { language: 'en-US', page, region: 'US' });
  if (d && d.results && d.results.length) return { results: d.results.slice(0, limit), total_pages: parseInt(d.total_pages || 1, 10) };
  return { results: placeholderTitles(limit, 'movie'), total_pages: 1 };
}
async function getUpcomingMovies(page = 1, limit = 20) {
  const d = await fetchFromTMDB('/movie/upcoming', { language: 'en-US', page, region: 'US' });
  if (!d || !Array.isArray(d.results)) return { results: [], total_pages: 0 };
  const today = new Date().toISOString().slice(0, 10);
  const upcoming = d.results
    .filter((movie) => !movie.release_date || movie.release_date >= today)
    .sort((a, b) => {
      const dateOrder = String(a.release_date || '9999-12-31').localeCompare(String(b.release_date || '9999-12-31'));
      return dateOrder || Number(b.popularity || 0) - Number(a.popularity || 0);
    });
  return { results: upcoming.slice(0, limit), total_pages: parseInt(d.total_pages || 1, 10) };
}
async function getUpcomingTV(page = 1, limit = 20) {
    const today = new Date().toISOString().slice(0, 10);
    const d = await fetchFromTMDB('/discover/tv', {
      language: 'en-US', page, sort_by: 'first_air_date.asc',
      'first_air_date.gte': today, include_null_first_air_dates: false,
    });
    if (!d || !Array.isArray(d.results)) return { results: [], total_pages: 0 };
    const upcoming = d.results
      .filter((series) => series.first_air_date && series.first_air_date >= today)
      .sort((a, b) => String(a.first_air_date).localeCompare(String(b.first_air_date)));
    return { results: upcoming.slice(0, limit), total_pages: parseInt(d.total_pages || 1, 10) };
}
const FALLBACK_GENRES = {
  movie: [[12, 'Adventure'], [16, 'Animation'], [35, 'Comedy'], [80, 'Crime'], [99, 'Documentary'], [18, 'Drama'], [10751, 'Family'], [14, 'Fantasy'], [36, 'History'], [27, 'Horror'], [9648, 'Mystery'], [10749, 'Romance'], [878, 'Science Fiction'], [53, 'Thriller'], [10752, 'War'], [37, 'Western']],
  tv: [[10759, 'Action & Adventure'], [16, 'Animation'], [35, 'Comedy'], [80, 'Crime'], [99, 'Documentary'], [18, 'Drama'], [10751, 'Family'], [9648, 'Mystery'], [10765, 'Sci-Fi & Fantasy'], [10768, 'War & Politics'], [37, 'Western']],
};
async function getGenres(mediaType) {
  const d = await fetchFromTMDB(`/genre/${mediaType}/list`, { language: 'en-US' });
  if (d && d.genres && d.genres.length) return d.genres;
  return (FALLBACK_GENRES[mediaType] || FALLBACK_GENRES.movie).map(([id, name]) => ({ id, name }));
}
const COUNTRIES = {
  RW: 'Rwanda', UG: 'Uganda', KE: 'Kenya', TZ: 'Tanzania', BI: 'Burundi', NG: 'Nigeria', GH: 'Ghana', ZA: 'South Africa', EG: 'Egypt', ET: 'Ethiopia',
  US: 'United States', CA: 'Canada', GB: 'United Kingdom', IE: 'Ireland', FR: 'France', DE: 'Germany', ES: 'Spain', IT: 'Italy', PT: 'Portugal',
  NL: 'Netherlands', BE: 'Belgium', SE: 'Sweden', NO: 'Norway', DK: 'Denmark', FI: 'Finland', PL: 'Poland', RU: 'Russia', TR: 'Turkey',
  IN: 'India', PK: 'Pakistan', BD: 'Bangladesh', CN: 'China', JP: 'Japan', KR: 'South Korea', TH: 'Thailand', ID: 'Indonesia', PH: 'Philippines',
  AU: 'Australia', NZ: 'New Zealand', BR: 'Brazil', AR: 'Argentina', MX: 'Mexico', CO: 'Colombia', CL: 'Chile',
};

// ---------- helpers ----------
function getPosterUrl(p, size = 'w500') {
  if (!p) return 'https://via.placeholder.com/342x513/14131a/ff6a1a?text=' + encodeURIComponent(SITE_NAME);
  if (/^https?:\/\//i.test(p) || p.includes('uploads/')) return p;
  return `https://image.tmdb.org/t/p/${size}${p}`;
}
const getBackdropUrl = (p, size = 'original') => (p ? `https://image.tmdb.org/t/p/${size}${p}` : '');
const getProfileUrl = (p) => (p ? cfg().imageBase + p : null);
const getStillUrl = getProfileUrl;
const titleOf = (i) => i.title ?? i.name ?? 'Untitled';
function yearOf(i) {
  const d = i.release_date || i.first_air_date || '';
  if (!d) return 'TBA';
  const t = new Date(d);
  return isNaN(t) ? 'TBA' : String(t.getUTCFullYear());
}
function isModernCatalogTitle(item) {
  const date = String(item.release_date || item.first_air_date || '');
  const year = Number.parseInt(date.slice(0, 4), 10) || Number.parseInt(String(item.year || ''), 10);
  const poster = String(item.poster_path || item.poster_url || '').trim();
  return (item.source === 'local' || year >= MIN_CATALOG_YEAR) && !!poster && !/via\.placeholder\.com/i.test(poster);
}
const watchUrl = (item, mediaType = 'movie') =>
  `watch.html?id=${parseInt(item.id ?? item.tmdb_id ?? 0, 10) || 0}&type=${mediaType === 'tv' ? 'tv' : 'movie'}`;
function formatRuntime(min) {
  if (min <= 0) return '';
  const h = Math.floor(min / 60), m = min % 60;
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}
function vidsrcEmbedUrls(id, mediaType, season = null, episode = null) {
  const c = cfg(); const urls = [];
  for (let base of [c.vidsrc, c.vidsrcFallback]) {
    base = String(base || '').replace(/\/+$/, '');
    if (!base) continue;
    urls.push(mediaType === 'tv' && season !== null && episode !== null ? `${base}/tv/${id}/${season}/${episode}` : `${base}/movie/${id}`);
  }
  return [...new Set(urls)];
}

// ---------- title details ----------
async function getTitleDetails(id, mediaType) {
  mediaType = mediaType === 'tv' ? 'tv' : 'movie';
  const d = await fetchFromTMDB(`/${mediaType}/${id}`, { language: 'en-US', append_to_response: 'credits,videos,similar' });
  return d && d.id ? d : placeholderDetail(id, mediaType);
}
function getTrailerKey(details) {
  const vids = (details.videos && details.videos.results) || [];
  const t = vids.find((v) => v.site === 'YouTube' && v.type === 'Trailer') || vids.find((v) => v.site === 'YouTube');
  return t ? t.key : null;
}
async function getTitleTrailerKey(id, mediaType) {
  const media = mediaType === 'tv' ? 'tv' : 'movie';
  const videos = await fetchFromTMDB(`/${media}/${id}/videos`, { language: 'en-US' });
  return getTrailerKey({ videos });
}
const getCast = (d, limit = 10) => ((d.credits && d.credits.cast) || []).slice(0, limit);
const getSimilarTitles = (d, limit = 12) => {
  const s = (d.similar && d.similar.results) || [];
  return s.length ? s.slice(0, limit) : placeholderTitles(limit, d.media_type || 'movie');
};
async function getRecommendedTitles(details, mediaType, limit = 12) {
  mediaType = mediaType === 'tv' ? 'tv' : 'movie';
  const cur = parseInt(details.id || 0, 10);
  const merged = []; const seen = new Set([cur]);
  const add = (item) => { const id = parseInt(item.id || 0, 10); if (id > 0 && !seen.has(id)) { seen.add(id); merged.push(item); } return merged.length >= limit; };

  const rec = await fetchFromTMDB(`/${mediaType}/${cur}/recommendations`, { language: 'en-US', page: 1 });
  for (const it of (rec && rec.results) || []) if (add(it)) break;

  const castIds = [];
  for (const m of (details.credits && details.credits.cast) || []) {
    const cid = parseInt(m.id || 0, 10); if (cid > 0) castIds.push(cid); if (castIds.length >= 3) break;
  }
  if (castIds.length) {
    if (mediaType === 'movie') {
      const r = await fetchFromTMDB('/discover/movie', { language: 'en-US', page: 1, sort_by: 'popularity.desc', with_cast: castIds.join('|') });
      for (const it of (r && r.results) || []) if (add(it)) break;
    } else {
      outer: for (const pid of castIds) {
        const cr = await fetchFromTMDB(`/person/${pid}/combined_credits`, { language: 'en-US' });
        for (const it of (cr && cr.cast) || []) {
          if (it.media_type !== 'tv') continue;
          if (add(it)) break outer;
        }
      }
    }
  }
  if (merged.length < limit) for (const it of getSimilarTitles(details, limit)) if (add(it)) break;
  return merged.slice(0, limit);
}
async function getSeasonEpisodes(tvId, season) {
  const d = await fetchFromTMDB(`/tv/${tvId}/season/${season}`, { language: 'en-US' });
  return d && d.episodes && d.episodes.length ? d.episodes : placeholderEpisodes();
}
async function getCollectionParts(cid) {
  const d = await fetchFromTMDB(`/collection/${cid}`, { language: 'en-US' });
  if (!d || !d.parts || !d.parts.length) return [];
  return [...d.parts].sort((a, b) => String(a.release_date || '9999').localeCompare(String(b.release_date || '9999')));
}

module.exports = {
  cfg, fetchFromTMDB, getTrendingMovies, getTrendingTV, getDiscover, searchTitles, getNowPlaying, getUpcomingMovies, getUpcomingTV, getGenres,
  COUNTRIES, getPosterUrl, getBackdropUrl, getProfileUrl, getStillUrl, titleOf, yearOf, isModernCatalogTitle, watchUrl, formatRuntime,
  vidsrcEmbedUrls, getTitleDetails, getTrailerKey, getTitleTrailerKey, getCast, getSimilarTitles, getRecommendedTitles,
  getSeasonEpisodes, getCollectionParts, placeholderTitles, SITE_NAME,
};
