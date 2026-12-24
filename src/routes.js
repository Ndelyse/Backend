'use strict';
// API routes — one handler per PHP endpoint, same request/response contract.
const os = require('os');
const store = require('./store');
const auth = require('./auth');
const t = require('./tmdb');
const cat = require('./catalog');
const svc = require('./services');
const { ApiError } = require('./http');

const param = (ctx, k, d = '') => (ctx.body[k] !== undefined ? ctx.body[k] : ctx.query[k] !== undefined ? ctx.query[k] : d);
const str = (v) => (v === undefined || v === null ? '' : String(v));
const phpEmpty = (v) => v === undefined || v === null || v === '' || v === '0' || v === 0 || v === false;
const num = (v) => { const n = parseInt(v, 10); return isNaN(n) ? 0 : n; };
const ok = (data, message) => { const o = { success: true }; if (data !== undefined) o.data = data; if (message) o.message = message; return o; };
const needPost = (ctx) => { if (ctx.method !== 'POST') throw new ApiError('Method not allowed.', 405); };
const needGet = (ctx) => { if (ctx.method !== 'GET') throw new ApiError('Method not allowed.', 405); };

// ============ auth ============
async function authRoute(ctx) {
  const action = str(param(ctx, 'action'));
  if (ctx.method === 'GET' && action === 'csrf') return ok({ csrf_token: auth.csrfToken(ctx) });
  if (ctx.method === 'GET' && (action === 'me' || action === '')) {
    const u = await auth.currentUser(ctx);
    return ok({ authenticated: u !== null, user: u ? auth.publicUser(u) : null });
  }
  needPost(ctx);
  auth.requireCsrf(ctx);

  if (action === 'login') {
    const remaining = auth.lockoutRemaining(ctx);
    if (remaining > 0) throw new ApiError(`Too many failed attempts. Try again in ${remaining}s.`, 429);
    const username = str(ctx.body.username).trim(), password = str(ctx.body.password);
    if (!username || !password) throw new ApiError('Username and password are required.', 422);
    const user = await auth.attemptLogin(ctx, username, password);
    if (!user) throw new ApiError('Invalid username or password.', 401);
    return ok({ user: auth.publicUser(user), return_url: auth.safeReturnUrl(ctx.body.return_url) }, 'Welcome back!');
  }
  if (action === 'signup') {
    if (str(ctx.body.password) !== str(ctx.body.confirm_password)) throw new ApiError('Passwords do not match.', 422);
    const r = await auth.register(str(ctx.body.username), str(ctx.body.email), str(ctx.body.password));
    if (!r.ok) throw new ApiError(r.errors.join(' '), 422, { errors: r.errors });
    auth.loginRecord(ctx, r.user);
    return ok({ user: auth.publicUser(r.user) }, 'Account created — welcome to CineNova!');
  }
  if (action === 'logout') { auth.destroySession(ctx); return { success: true, message: 'Logged out.' }; }
  if (action === 'update_profile') {
    const me = await auth.requireLogin(ctx);
    const name = str(ctx.body.name).trim(), email = str(ctx.body.email).trim();
    const cur = str(ctx.body.current_password), neu = str(ctx.body.new_password);
    const errors = [];
    if (!auth.validEmail(email)) errors.push('A valid email is required.');
    if ([...name].length > 120) errors.push('Your name must be 120 characters or fewer.');
    if (neu !== '' && Buffer.byteLength(neu) < 8) errors.push('New password must be at least 8 characters.');
    if (neu !== '' && !auth.verifyPassword(cur, me.password_hash)) errors.push('Your current password is incorrect.');
    const emailOwner = await auth.findByEmail(email);
    if (emailOwner && Number(emailOwner.id) !== Number(me.id)) errors.push('That email is already used by another account.');
    if (errors.length) throw new ApiError(errors.join(' '), 422, { errors });
    let updated;
    try {
      updated = await auth.updateUser(me.id, {
        name: name !== '' ? name : me.name,
        email,
        ...(neu !== '' ? { password_hash: auth.hashPassword(neu) } : {}),
      });
    } catch (error) {
      if (error.code !== '23505') throw error;
      throw new ApiError('That email is already used by another account.', 422);
    }
    return ok({ user: auth.publicUser(updated) }, 'Your profile was updated.');
  }
  throw new ApiError('Unknown action.', 400);
}

// ============ catalog ============
function decorate(items, mediaType) {
  return items.filter(t.isModernCatalogTitle).map((i) => {
    const it = { ...i };
    it.media_type = it.media_type ?? mediaType;
    it.title = t.titleOf(it); it.year = t.yearOf(it);
    it.poster_url = t.getPosterUrl(it.poster_path || null);
    it.backdrop_url = t.getBackdropUrl(it.backdrop_path || null, 'w1280');
    it.watch_url = t.watchUrl(it, it.media_type);
    return it;
  });
}
async function splitCatalogAvailability(items, mediaType) {
  const trailerStatus = Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(6, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      const item = items[index];
      const id = num(item.id);
      const entry = await cat.findEmbedCatalogEntry(id, mediaType);
      const curatedSources = entry && entry.episodes
        ? Object.values(entry.episodes).some((url) => str(url).trim())
        : false;
      const releaseDate = str(mediaType === 'tv'
        ? (item.last_air_date || item.first_air_date)
        : item.release_date);
      const released = releaseDate !== '' && !Number.isNaN(Date.parse(releaseDate))
        && Date.parse(releaseDate) <= Date.now();
      const configuredSources = curatedSources || (released && t.vidsrcEmbedUrls(
        id, mediaType, mediaType === 'tv' ? 1 : null, mediaType === 'tv' ? 1 : null,
      ).length > 0);
      const hasTrailer = id > 0 && !!(await t.getTitleTrailerKey(id, mediaType));
      trailerStatus[index] = hasTrailer && configuredSources;
    }
  });
  await Promise.all(workers);
  return items.reduce((result, item, index) => {
    result[trailerStatus[index] ? 'playable' : 'upcoming'].push(item);
    return result;
  }, { playable: [], upcoming: [] });
}
async function catalogResponse(items, mediaType, totalPages, page, classify) {
  const decorated = decorate(items, mediaType);
  if (!classify) return { items: decorated, total_pages: totalPages, page };
  const split = await splitCatalogAvailability(decorated, mediaType);
  return { items: split.playable, upcoming: split.upcoming, total_pages: totalPages, page };
}
async function catalogRoute(ctx) {
  needGet(ctx);
  const type = str(ctx.query.type || 'trending');
  const media = ctx.query.media === 'tv' ? 'tv' : 'movie';
  const limit = Math.max(1, Math.min(60, num(ctx.query.limit ?? 20) || 20));
  const page = Math.max(1, num(ctx.query.page) || 1);
  const classify = ctx.query.availability === '1';
  switch (type) {
    case 'trending': {
      const win = ctx.query.window === 'day' ? 'day' : 'week';
      let result = await t.getTrendingMovies(win, limit, page);
      if (media === 'tv') result = await t.getTrendingTV(win, limit, page);
      return ok(await catalogResponse(result.results, media, result.total_pages, page, classify));
    }
    case 'now_playing': {
      const r = await t.getNowPlaying(page, limit);
      return ok(await catalogResponse(r.results, 'movie', r.total_pages, page, classify));
    }
    case 'discover': {
      const p = {};
      if (ctx.query.genre && ctx.query.genre !== '0') p.with_genres = str(ctx.query.genre);
      if (ctx.query.country && ctx.query.country !== '0') p.with_origin_country = str(ctx.query.country);
      if (ctx.query.sort && ctx.query.sort !== '0') p.sort_by = str(ctx.query.sort);
      const r = await t.getDiscover(media, p, limit, page);
      return ok(await catalogResponse(r.results, media, r.total_pages, page, classify));
    }
    case 'search': {
      const q = str(ctx.query.q).trim();
      if (!q) return ok({ items: [], total_pages: 0, page });
      const [m, v] = await Promise.all([t.searchTitles('movie', q, page), t.searchTitles('tv', q, page)]);
      const items = [...decorate(m.results, 'movie'), ...decorate(v.results, 'tv')].sort((a, b) => (b.popularity || 0) - (a.popularity || 0));
      return ok({ items: items.slice(0, limit), total_pages: Math.max(m.total_pages, v.total_pages), page });
    }
    case 'genres': return ok({ genres: await t.getGenres(media) });
    case 'countries': return ok({ countries: Object.entries(t.COUNTRIES).map(([code, name]) => ({ code, name })) });
    case 'preview': {
      const id = num(ctx.query.id);
      if (!id) throw new ApiError('A valid title id is required.', 400);
      const details = await t.getTitleDetails(id, media);
      return ok({
        id,
        media_type: media,
        title: t.titleOf(details),
        trailer_key: t.getTrailerKey(details),
        backdrop_url: t.getBackdropUrl(details.backdrop_path || null, 'w1280'),
        ...(media === 'tv' ? {
          number_of_seasons: details.number_of_seasons || 0,
          number_of_episodes: details.number_of_episodes || 0,
        } : {}),
      });
    }
    case 'agasobanuye': {
      const rows = (await cat.getAgasobanuyeMovies()).map(([genre, movies]) => ({
        genre,
        items: movies.filter(t.isModernCatalogTitle).map((m) => ({ ...m, watch_url: t.watchUrl({ id: m.tmdb_id }, m.media_type), poster_url: t.getPosterUrl(m.poster_path || null) })),
      })).filter((row) => row.items.length);
      return ok({ rows });
    }
    case 'hero': return ok({ slides: decorate((await t.getTrendingMovies('week', 12)).results, 'movie') });
    default: throw new ApiError('Unknown catalog type.', 400);
  }
}

// ============ watch ============
async function watchRoute(ctx, req) {
  needGet(ctx);
  const id = num(ctx.query.id);
  const mediaType = ctx.query.type === 'tv' ? 'tv' : 'movie';
  const entry = await cat.findEmbedCatalogEntry(id, mediaType);
  const isLocal = !!entry && (entry.source || 'tmdb') === 'local';

  let details = await t.getTitleDetails(id, mediaType);
  if (isLocal) {
    const local = cat.buildLocalTitleDetails(entry, id, mediaType);
    if (!details.id || str(details.overview).includes('Details for this title will appear here')) details = local;
  }
  const title = t.titleOf(details);
  await svc.trackVisit(req, `watch:${mediaType}:${id}:${title}`);

  const season = ctx.query.season !== undefined ? Math.max(1, num(ctx.query.season)) : 1;
  const episodeNum = ctx.query.episode !== undefined ? Math.max(1, num(ctx.query.episode)) : 1;

  const curatedItems = [];
  const curated = (entry && entry.episodes) || {};
  if (mediaType === 'movie' && curated && typeof curated === 'object') {
    for (const [label, raw] of Object.entries(curated)) {
      const url = str(raw).trim(); if (!url) continue;
      const direct = /(?:^|\/)uploads\/videos\//i.test(url) || /\.(mp4|webm|m4v|mov)(?:[?#].*)?$/i.test(url);
      curatedItems.push({ label: str(label) || 'Full Movie', url, source_type: direct ? 'direct' : 'embed' });
    }
  }

  let episodeList = [], collectionParts = [], switcherHeading = 'This Title';
  if (mediaType === 'movie' && curatedItems.length) {
    const labelsAreSources = curatedItems.length > 1 && (
      curatedItems.every((item) => /\b(?:backup|server|mirror)\b/i.test(item.label))
      || (curatedItems.slice(1).every((item) => /\b(?:backup|server|mirror)\b/i.test(item.label))
        && /\b(?:full\s+)?movie\b/i.test(curatedItems[0].label))
    );
    const isMultiPart = curatedItems.length > 1 && !labelsAreSources;
    switcherHeading = isMultiPart ? 'Movie Parts' : 'This Title';
    episodeList = isMultiPart
      ? curatedItems.map((item) => ({
        kind: 'movie_part', label: item.label, url: item.url, source_type: item.source_type,
        download_url: ['upload', 'direct'].includes(item.source_type) ? item.url : null,
      }))
      : [{
        kind: 'embed', label: curatedItems[0].label, url: curatedItems[0].url,
        fallback_url: labelsAreSources ? curatedItems[1].url : null,
        source_type: curatedItems[0].source_type,
        download_url: ['upload', 'direct'].includes(curatedItems[0].source_type) ? curatedItems[0].url : null,
      }];
  } else if (mediaType === 'movie' && id > 0) {
    const urls = t.vidsrcEmbedUrls(id, 'movie');
    if (urls.length) {
      episodeList = [{
        kind: 'embed', label: 'Full Movie', url: urls[0], fallback_url: urls[1] || null,
        source_type: 'vidsrc', download_url: null,
      }];
    }
  } else if (mediaType === 'tv') {
    const seasonNumber = season;
    const raw = await t.getSeasonEpisodes(id, seasonNumber);
    switcherHeading = 'Episodes — Season ' + seasonNumber;
    episodeList = raw.map((ep, i) => {
      const n = parseInt(ep.episode_number ?? i + 1, 10);
      const urls = t.vidsrcEmbedUrls(id, 'tv', seasonNumber, n);
      return { kind: 'episode', episode_number: n, name: ep.name || 'Episode ' + n, overview: ep.overview || 'No summary available.',
        still_url: t.getStillUrl(ep.still_path || null), watch_url: urls[0] || null, fallback_watch_url: urls[1] || null };
    });
  } else if (mediaType === 'movie' && details.belongs_to_collection && details.belongs_to_collection.id) {
    collectionParts = await t.getCollectionParts(details.belongs_to_collection.id);
    switcherHeading = details.belongs_to_collection.name || 'Collection';
    episodeList = collectionParts.map((p) => ({
      kind: 'part', id: p.id, title: t.titleOf(p), poster_url: t.getPosterUrl(p.poster_path || null, 'w92'),
      watch_url: t.watchUrl(p, 'movie'), year: p.release_date ? p.release_date.slice(0, 4) : '', is_current: Number(p.id) === id,
    }));
  }

  const usd = (n) => '$' + n.toLocaleString('en-US');
  let facts = [['Status', details.status ?? ''], ['Original Language', str(details.original_language).toUpperCase()], ['Release Date', details.release_date ?? details.first_air_date ?? '']];
  if (mediaType === 'movie') {
    const b = num(details.budget), r = num(details.revenue);
    facts.push(['Budget', b > 0 ? usd(b) : 'Not disclosed'], ['Revenue', r > 0 ? usd(r) : 'Not disclosed']);
  } else facts.push(['Seasons', str(details.number_of_seasons ?? '')], ['Episodes', str(details.number_of_episodes ?? '')]);
  facts = facts.filter((f) => str(f[1]) !== '');

  const cast = (isLocal ? [] : t.getCast(details, 30)).map((m) => ({ name: m.name || '', character: m.character || '', profile_url: t.getProfileUrl(m.profile_path || null) }));
  const genreMap = {}; (await t.getGenres(mediaType)).forEach((g) => { genreMap[Number(g.id)] = g.name; });
  const recs = isLocal ? [] : await t.getRecommendedTitles(details, mediaType, 12);
  const similar = recs.filter(t.isModernCatalogTitle).map((it) => ({
    id: it.id, title: t.titleOf(it), poster_url: t.getPosterUrl(it.poster_path || null), vote_average: it.vote_average ?? 0,
    year: t.yearOf(it), watch_url: t.watchUrl(it, it.media_type || mediaType),
    genres: (it.genre_ids || []).slice(0, 3).map((g) => genreMap[Number(g)]).filter(Boolean), media_type: it.media_type || mediaType,
  }));

  const country = (details.production_countries && details.production_countries[0] && details.production_countries[0].name) || (entry && entry.country) || '';
  const runtimeMin = mediaType === 'movie' ? num(details.runtime) : num(details.episode_run_time && details.episode_run_time[0]);
  const backdrop = t.getBackdropUrl(details.backdrop_path || null, 'original');
  const vids = mediaType === 'movie' ? t.vidsrcEmbedUrls(id, 'movie') : t.vidsrcEmbedUrls(id, 'tv', season, episodeNum);

  return ok({
    id, media_type: mediaType, title, tagline: str(details.tagline).trim(),
    overview: details.overview || 'No description available yet.',
    poster_url: t.getPosterUrl(details.poster_path || null), backdrop_url: backdrop,
    player_image: backdrop || t.getPosterUrl(details.poster_path || null, 'w780'),
    vote_average: Number(details.vote_average || 0).toFixed(1), year: t.yearOf(details),
    runtime: t.formatRuntime(runtimeMin), genres: (details.genres || []).slice(0, 4).map((g) => g.name), country,
    trailer_key: isLocal ? null : t.getTrailerKey(details), cast, facts, similar,
    vidsrc_base_url: t.cfg().vidsrc.replace(/\/+$/, ''), vidsrc_urls: vids, vidsrc_url: vids[0] || null,
    switcher_heading: switcherHeading, episode_items: episodeList, season, episode: episodeNum,
    number_of_seasons: mediaType === 'tv' ? num(details.number_of_seasons) : 0,
    seasons: mediaType === 'tv'
      ? (details.seasons || []).filter((item) => Number(item.season_number) > 0).map((item) => ({
        season_number: Number(item.season_number), name: str(item.name || ''),
      }))
      : [],
    watch_full_label: mediaType === 'movie' ? 'Watch Full Movie' : 'Watch Full Episode',
    browse_href: mediaType === 'tv' ? 'series.html' : 'movies.html', browse_label: mediaType === 'tv' ? 'Series' : 'Movies',
    comments_key: `cinenova_comments_${mediaType}_${id}`, is_curated: entry !== null,
  });
}

// ============ account media ============
function parseJsonArray(value, label, maximum) {
  let items = value;
  if (typeof items === 'string') {
    try { items = JSON.parse(items); }
    catch { throw new ApiError(`${label} must be valid JSON.`, 422); }
  }
  if (!Array.isArray(items) || items.length > maximum) throw new ApiError(`${label} must be a list of at most ${maximum} items.`, 422);
  return items;
}
function mediaTypeOf(value) {
  const mediaType = str(value).toLowerCase();
  if (!['movie', 'tv'].includes(mediaType)) throw new ApiError('Media type must be movie or tv.', 422);
  return mediaType;
}
function normalizeMediaItem(value, { progress = false } = {}) {
  const item = value && typeof value === 'object' ? value : {};
  const media_type = mediaTypeOf(item.media_type);
  const item_id = str(item.item_id ?? item.id).trim();
  const title = str(item.title).trim();
  const watch_url = str(item.watch_url).trim();
  if (!item_id || item_id.length > 100) throw new ApiError('A valid title id is required.', 422);
  if (!title || title.length > 255) throw new ApiError('Title must be between 1 and 255 characters.', 422);
  if (str(item.poster_url).length > 2048 || watch_url.length > 2048) throw new ApiError('A media URL is too long.', 422);
  const normalized = {
    media_type, item_id, title,
    poster_url: str(item.poster_url).trim() || null,
    watch_url: watch_url || null,
  };
  if (progress) {
    const position_seconds = Number(item.position_seconds ?? item.position);
    const duration_seconds = Number(item.duration_seconds ?? item.duration);
    const season_number = Number(item.season_number || 0);
    const episode_number = Number(item.episode_number || 0);
    if (!Number.isFinite(position_seconds) || position_seconds < 0
      || !Number.isFinite(duration_seconds) || duration_seconds <= 0
      || position_seconds > duration_seconds
      || !Number.isSafeInteger(season_number) || season_number < 0
      || !Number.isSafeInteger(episode_number) || episode_number < 0
      || !normalized.watch_url) {
      throw new ApiError('Playback progress is invalid.', 422);
    }
    Object.assign(normalized, { position_seconds, duration_seconds, season_number, episode_number });
  }
  return normalized;
}

async function watchlistRoute(ctx) {
  const user = await auth.requireLogin(ctx);
  if (ctx.method === 'GET') return ok({ items: await svc.listWatchlist(user.id) });
  needPost(ctx); auth.requireCsrf(ctx);
  const action = str(ctx.body.action || 'add');
  if (action === 'sync') {
    const items = parseJsonArray(ctx.body.items, 'Watchlist', 200).map((item) => normalizeMediaItem(item));
    return ok({ items: await svc.syncWatchlist(user.id, items) });
  }
  if (action === 'add') {
    let item = ctx.body.item;
    if (typeof item === 'string') {
      try { item = JSON.parse(item); } catch { throw new ApiError('Watchlist item must be valid JSON.', 422); }
    }
    return ok({ item: await svc.saveWatchlistItem(user.id, normalizeMediaItem(item)) });
  }
  if (action === 'remove') {
    const media_type = mediaTypeOf(ctx.body.media_type);
    const item_id = str(ctx.body.item_id).trim();
    if (!item_id || item_id.length > 100) throw new ApiError('A valid title id is required.', 422);
    if (!await svc.deleteWatchlistItem(user.id, media_type, item_id)) throw new ApiError('Watchlist item not found.', 404);
    return { success: true };
  }
  throw new ApiError('Unknown action.', 400);
}

async function watchProgressRoute(ctx) {
  const user = await auth.requireLogin(ctx);
  if (ctx.method === 'GET') return ok({ items: await svc.listWatchProgress(user.id) });
  needPost(ctx); auth.requireCsrf(ctx);
  const action = str(ctx.body.action || 'save');
  if (action === 'sync') {
    const items = parseJsonArray(ctx.body.items, 'Playback progress', 100)
      .map((item) => normalizeMediaItem(item, { progress: true }));
    return ok({ items: await svc.syncWatchProgress(user.id, items) });
  }
  if (action === 'save') {
    let item = ctx.body.progress;
    if (typeof item === 'string') {
      try { item = JSON.parse(item); } catch { throw new ApiError('Playback progress must be valid JSON.', 422); }
    }
    const progress = normalizeMediaItem(item, { progress: true });
    if (progress.duration_seconds - progress.position_seconds < 10
      || progress.position_seconds / progress.duration_seconds >= 0.95) {
      await svc.deleteWatchProgress(user.id, progress.media_type, progress.item_id, progress.season_number, progress.episode_number);
      return ok({ completed: true });
    }
    return ok({ progress: await svc.saveWatchProgress(user.id, progress) });
  }
  if (action === 'complete') {
    const media_type = mediaTypeOf(ctx.body.media_type);
    const item_id = str(ctx.body.item_id).trim();
    const season_number = Math.max(0, num(ctx.body.season_number));
    const episode_number = Math.max(0, num(ctx.body.episode_number));
    if (!item_id || item_id.length > 100) throw new ApiError('A valid title id is required.', 422);
    await svc.deleteWatchProgress(user.id, media_type, item_id, season_number, episode_number);
    return { success: true };
  }
  throw new ApiError('Unknown action.', 400);
}

async function commentsRoute(ctx) {
  const media_type = mediaTypeOf(ctx.method === 'GET' ? ctx.query.type : ctx.body.type);
  const item_id = str(ctx.method === 'GET' ? ctx.query.id : ctx.body.id).trim();
  if (!item_id || item_id.length > 100) throw new ApiError('A valid title id is required.', 422);
  if (ctx.method === 'GET') return ok({ comments: await svc.listComments(media_type, item_id) });
  needPost(ctx); auth.requireCsrf(ctx);
  const user = await auth.currentUser(ctx);
  const comments = parseJsonArray(ctx.body.comments, 'Comments', 100);
  for (const comment of comments) {
    const name = str(comment && comment.name).trim() || 'Guest';
    const text = str(comment && comment.text).trim();
    const clientId = str(comment && comment.client_id).trim();
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(clientId)) {
      throw new ApiError('A comment id is invalid.', 422);
    }
    if (!text || [...text].length > 600 || [...name].length > 40) {
      throw new ApiError('Comments must have a name of at most 40 characters and text of 1–600 characters.', 422);
    }
    const result = await svc.addComment({ clientId, userId: user ? user.id : null, mediaType: media_type, itemId: item_id, name, text });
    if (!result.comment) throw new ApiError('A comment id is already in use for another title.', 409);
  }
  return ok({ comments: await svc.listComments(media_type, item_id) });
}

// ============ updates / newsletter / track ============
async function updatesRoute(ctx) {
  if (ctx.method === 'GET') return ok({ updates: await svc.latestUpdates(num(ctx.query.limit ?? 5) || 5) });
  needPost(ctx);
  await auth.requireAdmin(ctx); auth.requireCsrf(ctx);
  const message = str(ctx.body.message).trim();
  if (!message) throw new ApiError('Please enter an update message.', 422);
  if ([...message].length > 300) throw new ApiError('Update message must be 300 characters or fewer.', 422);
  try { return ok({ update: await svc.addUpdate(message) }, 'Update published and email delivery processed.'); }
  catch { throw new ApiError('Could not save the update.', 500); }
}
async function newsletterRoute(ctx) {
  auth.startSession(ctx); needPost(ctx); auth.requireCsrf(ctx);
  if (str(ctx.body.website).trim() !== '') return { success: true, message: 'Thanks! You are subscribed.' };
  const email = str(ctx.body.email).trim().toLowerCase();
  if (!auth.validEmail(email)) throw new ApiError('Please enter a valid email address.', 422);
  if (email.length > 190) throw new ApiError('Email address is too long.', 422);
  const now = Math.floor(Date.now() / 1000), last = ctx.session.newsletter_last_submit || 0;
  if (last > 0 && now - last < 3) throw new ApiError('Please wait a moment and try again.', 429);
  ctx.session.newsletter_last_submit = now;
  try {
    const r = await svc.subscribe(email);
    return { success: true, data: { subscribed: true, already_subscribed: !r.created },
      message: r.created ? 'You are subscribed to CineNova movie updates.' : 'This email is already subscribed to CineNova updates.' };
  } catch { throw new ApiError('Could not save your subscription. Please try again.', 500); }
}
async function trackRoute(ctx, req) { needPost(ctx); await svc.trackVisit(req, str(ctx.body.path || '/').slice(0, 200)); return { success: true }; }

// ============ admin ============
const SITE = { site_name: 'CineNova', tagline: 'Stream the Future of Entertainment',
  description: 'CineNova is a premium streaming destination for movies and series — trending titles, curated picks, and a library that keeps growing.',
  maintenance_mode: false, contact_email: 'support@cinenova.example', tmdb_enabled: true };

async function adminDashboard(ctx) {
  await auth.requireAdmin(ctx); needGet(ctx);
  const view = str(ctx.query.view || 'summary');
  if (view === 'summary') {
    const catalog = await store.readCatalog(), all = await svc.visits(), today = new Date().toISOString().slice(0, 10);
    let movies = 0, series = 0;
    for (const e of catalog.values()) (e.media_type || 'movie') === 'tv' ? series++ : movies++;
    return ok({
      total_titles: catalog.size, movie_count: movies, series_count: series, total_users: (await auth.readUsers()).length,
      total_categories: (await store.readJson('categories.json', [])).length, total_countries: (await store.readJson('countries.json', [])).length,
      visits_today: all.filter((v) => str(v.timestamp).startsWith(today)).length, visits_total: all.length,
      recent_titles: [...catalog].map(([slug, e]) => ({ slug, title: e.title || 'Untitled', media_type: e.media_type || 'movie' })).reverse().slice(0, 8),
    });
  }
  if (view === 'analytics') return ok(await svc.analyticsSummary(Math.max(1, Math.min(365, num(ctx.query.days ?? 30) || 30))));
  if (view === 'visitors') return ok({ visits: await svc.recentVisits(Math.max(1, Math.min(500, num(ctx.query.limit ?? 100) || 100))) });
  if (view === 'system') {
    const fs = require('fs');
    const writable = (p) => { try { fs.mkdirSync(p, { recursive: true }); fs.accessSync(p, fs.constants.W_OK); return true; } catch { return false; } };
    const ffprobe = await new Promise((r) => require('child_process').execFile('ffprobe', ['-version'], (e) => r(!e)));
    return ok({
      php_version: 'Node.js ' + process.version, node_version: process.version,
      server_software: 'Node.js (http)', os: `${os.type()} ${os.release()}`,
      memory_limit: Math.round(os.totalmem() / 1048576) + 'M', upload_max_filesize: '2G', post_max_size: '2G',
      curl_enabled: typeof fetch === 'function', ffprobe_available: ffprobe,
      storage_writable: writable(store.STORE_DIR), uploads_writable: writable(store.UPLOAD_ROOT),
      db_connected: true, tmdb_api_key_set: t.cfg().key !== '',
    });
  }
  throw new ApiError('Unknown view.', 400);
}

function simpleListRoute(file, listKey, label, extra) {
  return async (ctx) => {
    await auth.requireAdmin(ctx);
    const action = str(param(ctx, 'action'));
    if (ctx.method === 'GET') return ok({ [listKey]: await store.readJson(file, []) });
    needPost(ctx); auth.requireCsrf(ctx);
    let rows = await store.readJson(file, []);
    const nm = str(ctx.body.name).trim();
    if (action === 'create') {
      if (!nm) throw new ApiError(`${label} name is required.`, 422);
      if (rows.some((c) => str(c.name).toLowerCase() === nm.toLowerCase())) throw new ApiError(`That ${label.toLowerCase()} already exists.`, 422);
      const item = extra.make(rows, nm, ctx);
      rows.push(item); await store.writeJson(file, rows);
      return ok({ [extra.single]: item }, `${label} added.`);
    }
    if (action === 'update') {
      const id = num(ctx.body.id);
      if (!nm) throw new ApiError(`${label} name is required.`, 422);
      const row = rows.find((c) => Number(c.id) === id);
      if (!row) throw new ApiError(`${label} not found.`, 404);
      const old = row.name; extra.apply(row, nm, ctx); await store.writeJson(file, rows);
      if (old !== nm) {
        const catalog = await store.readCatalog();
        for (const e of catalog.values()) if ((e[extra.field] || '') === old) e[extra.field] = nm;
        await store.writeCatalog(catalog);
      }
      return { success: true, message: `${label} updated.` };
    }
    if (action === 'delete') {
      const id = num(ctx.body.id);
      await store.writeJson(file, rows.filter((c) => Number(c.id) !== id));
      return { success: true, message: `${label} removed.` };
    }
    throw new ApiError('Unknown action.', 400);
  };
}
const adminCategories = simpleListRoute('categories.json', 'categories', 'Category', {
  single: 'category', field: 'genre',
  make: (rows, name) => ({ id: store.nextId(rows), name, slug: store.slugify(name) }),
  apply: (row, name) => { row.name = name; row.slug = store.slugify(name); },
});
const adminCountries = simpleListRoute('countries.json', 'countries', 'Country', {
  single: 'country', field: 'country',
  make: (rows, name, ctx) => ({ id: store.nextId(rows), name, code: str(ctx.body.code).trim().toUpperCase() }),
  apply: (row, name, ctx) => { row.name = name; row.code = str(ctx.body.code).trim().toUpperCase(); },
});

async function adminSettings(ctx) {
  if (ctx.method === 'GET') return ok({ settings: { ...SITE, ...await store.readJson('settings.json', {}) } });
  needPost(ctx); await auth.requireAdmin(ctx); auth.requireCsrf(ctx);
  const s = { ...SITE, ...await store.readJson('settings.json', {}) };
  for (const f of ['site_name', 'tagline', 'description', 'contact_email']) if (ctx.body[f] !== undefined) s[f] = str(ctx.body[f]).trim();
  for (const f of ['maintenance_mode', 'tmdb_enabled']) if (ctx.body[f] !== undefined) s[f] = ['1', 'true', 'on', true].includes(ctx.body[f]);
  await store.writeJson('settings.json', s);
  return ok({ settings: s }, 'Settings saved.');
}

async function adminUsers(ctx) {
  const me = await auth.requireAdmin(ctx);
  const action = str(param(ctx, 'action'));
  if (ctx.method === 'GET') return ok({ users: (await auth.readUsers()).map(({ password_hash, ...u }) => u) });
  needPost(ctx); auth.requireCsrf(ctx);
  const id = num(ctx.body.id);
  if (action === 'update') {
    if (id === Number(me.id) && ctx.body.role !== 'admin') throw new ApiError('You cannot remove your own admin role.', 422);
    const changes = {};
    if (['user', 'admin'].includes(ctx.body.role)) changes.role = ctx.body.role;
    if (ctx.body.plan !== undefined && str(ctx.body.plan).trim() !== '') changes.plan = str(ctx.body.plan).trim();
    if (['active', 'suspended'].includes(ctx.body.status)) changes.status = ctx.body.status;
    const updated = await auth.updateUser(id, changes);
    if (!updated) throw new ApiError('User not found.', 404);
    return { success: true, message: 'User updated.' };
  }
  if (action === 'delete') {
    if (id === Number(me.id)) throw new ApiError('You cannot delete your own account.', 422);
    if (!await auth.deleteUser(id)) throw new ApiError('User not found.', 404);
    return { success: true, message: 'User removed.' };
  }
  throw new ApiError('Unknown action.', 400);
}

async function adminUpload(ctx) {
  await auth.requireAdmin(ctx); needPost(ctx); auth.requireCsrf(ctx);
  const kind = str(ctx.body.kind || 'video');
  if (!ctx.files.file) throw new ApiError('No file was uploaded.', 422);
  const r = kind === 'poster' ? svc.handlePoster(ctx.files.file) : await svc.handleVideo(ctx.files.file);
  if (!r.ok) throw new ApiError(r.error, 422);
  if (kind !== 'poster' && r.size !== undefined) r.size_formatted = svc.fmtBytes(r.size);
  return ok(r, 'Upload complete.');
}

async function adminMovies(ctx) {
  await auth.requireAdmin(ctx);
  const action = str(param(ctx, 'action'));
  const catalog = await store.readCatalog();
  if (ctx.method === 'GET') {
    const slug = str(ctx.query.slug);
    if (slug) {
      if (!catalog.has(slug)) throw new ApiError('Title not found.', 404);
      const e = { ...catalog.get(slug), slug }; e.episodes_text = store.episodesToLines(e.episodes || {});
      return ok({ movie: e });
    }
    return ok({ movies: [...catalog].map(([slug, e]) => ({
      slug, title: e.title || 'Untitled', tmdb_id: e.tmdb_id ?? null, media_type: e.media_type || 'movie', genre: e.genre || '',
      country: e.country || '', year: e.year || '', source: e.source || 'tmdb', poster_url: e.poster_url || null,
      episode_count: Object.keys(e.episodes || {}).length, use_vidsrc: !!e.use_vidsrc })) });
  }
  needPost(ctx); auth.requireCsrf(ctx);

  async function readForm() {
    const errors = [], b = ctx.body;
    const title = str(b.title).trim(); if (!title) errors.push('Title is required.');
    const mediaType = b.media_type === 'tv' ? 'tv' : 'movie';
    const source = b.source === 'local' ? 'local' : 'tmdb';
    const tmdbId = num(b.tmdb_id);
    const useVidsrc = !phpEmpty(b.use_vidsrc);
    const episodes = store.parseEpisodeLines(str(b.episodes_text));
    let posterUrl = null;
    if (ctx.files.poster_file) { const r = svc.handlePoster(ctx.files.poster_file); if (!r.ok) errors.push(r.error); else posterUrl = r.url; }
    if (ctx.files.video_file) {
      const r = await svc.handleVideo(ctx.files.video_file);
      if (!r.ok) errors.push(r.error); else episodes[str(b.video_label ?? 'Full Movie').trim()] = r.url;
    }
    // Validate AFTER uploads so a freshly uploaded video counts as a playable source.
    if (!useVidsrc && !Object.keys(episodes).length) errors.push('At least one playable source is required (an embed/upload line, or enable VidSrc).');
    if (source === 'tmdb' && tmdbId <= 0 && !useVidsrc) errors.push('A TMDB id is required to use VidSrc for a non-local title.');
    return { errors, entry: {
      title, tmdb_id: source === 'local' && tmdbId <= 0 ? null : tmdbId, source, media_type: mediaType,
      genre: str(b.genre).trim(), country: str(b.country).trim(), year: str(b.year).trim(),
      rating: parseFloat(b.rating) || 0, description: str(b.description).trim(),
      poster_url: svc.resolvePoster(b.poster_url, posterUrl), use_vidsrc: useVidsrc, episodes } };
  }

  if (action === 'create') {
    const form = await readForm();
    if (form.errors.length) throw new ApiError(form.errors.join(' '), 422, { errors: form.errors });
    const entry = form.entry;
    if (!entry.tmdb_id && entry.source === 'local') entry.tmdb_id = store.syntheticId(store.slugify(entry.title));
    let slug = store.slugify(entry.title);
    if (catalog.has(slug)) slug += '-' + require('crypto').randomBytes(2).toString('hex');
    catalog.set(slug, entry); await store.writeCatalog(catalog);
    try { await svc.addUpdate(`New ${entry.media_type === 'tv' ? 'series' : 'movie'} added: ${entry.title}`, slug, entry.title); } catch { /* never block publishing */ }
    return ok({ slug }, 'Title added to the catalog.');
  }
  if (action === 'update') {
    const slug = str(ctx.body.slug);
    if (!catalog.has(slug)) throw new ApiError('Title not found.', 404);
    const form = await readForm();
    if (form.errors.length) throw new ApiError(form.errors.join(' '), 422, { errors: form.errors });
    const entry = form.entry, old = catalog.get(slug);
    if (!entry.tmdb_id) entry.tmdb_id = old.tmdb_id || store.syntheticId(slug);
    if (!entry.poster_url) entry.poster_url = old.poster_url || null;
    catalog.set(slug, entry); await store.writeCatalog(catalog);
    return { success: true, message: 'Title updated.' };
  }
  if (action === 'duplicate') {
    const slug = str(ctx.body.slug);
    if (!catalog.has(slug)) throw new ApiError('Title not found.', 404);
    const copy = JSON.parse(JSON.stringify(catalog.get(slug)));
    const base = str(copy.title || 'Untitled');
    copy.title = base + ' (Copy)';
    let newSlug = store.slugify(base) + '-copy', n = 2;
    while (catalog.has(newSlug)) newSlug = store.slugify(base) + '-copy-' + n++;
    if ((copy.source || 'tmdb') === 'local') copy.tmdb_id = store.syntheticId(newSlug);
    const rebuilt = new Map();
    for (const [k, v] of catalog) { rebuilt.set(k, v); if (k === slug) rebuilt.set(newSlug, copy); }
    await store.writeCatalog(rebuilt);
    return ok({ slug: newSlug, title: copy.title }, 'Title duplicated.');
  }
  if (action === 'delete') { catalog.delete(str(ctx.body.slug)); await store.writeCatalog(catalog); return { success: true, message: 'Title removed from the catalog.' }; }
  if (action === 'toggle_vidsrc') {
    const slug = str(ctx.body.slug);
    if (!catalog.has(slug)) throw new ApiError('Title not found.', 404);
    const e = catalog.get(slug); e.use_vidsrc = !e.use_vidsrc; await store.writeCatalog(catalog);
    return ok({ use_vidsrc: e.use_vidsrc }, 'Updated.');
  }
  throw new ApiError('Unknown action.', 400);
}

module.exports = {
  'auth': authRoute, 'catalog': catalogRoute, 'watch': watchRoute, 'updates': updatesRoute,
  'newsletter': newsletterRoute, 'track': trackRoute, 'watchlist': watchlistRoute,
  'watch-progress': watchProgressRoute, 'comments': commentsRoute,
  'admin/dashboard': adminDashboard, 'admin/categories': adminCategories, 'admin/countries': adminCountries,
  'admin/settings': adminSettings, 'admin/users': adminUsers, 'admin/upload': adminUpload, 'admin/movies': adminMovies,
};
