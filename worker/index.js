// Written by AI on 2026.10.16 by model gpt-6.1-sol; named areas added on 2026.10.17 by model gpt-6.1-sol.
const GRID = {
  width: 43202, height: 21384,
  west: -180.00791593130032, north: 89.0995831776456,
  pixelWidth: 0.008333333300326923, pixelHeight: 0.00833333329979504, tileSize: 120,
};
const EARTH_RADIUS_KM = 6371.0088;
const RADIANS = Math.PI / 180;
const TILE_CELLS = GRID.tileSize ** 2;
const TILE_BYTES = TILE_CELLS * 4;
const LAYERS = ['gdp', 'population', 'bus_stops', 'tram_stops', 'rail_stops', 'land_value', 'building_value'];
const PLACES_KEY = 'places/cities.json';
let placesPromise;

async function nearestPlace(bucket, latitude, longitude) {
  if (!placesPromise) {
    placesPromise = (async () => {
      const object = await bucket.get(PLACES_KEY);
      if (!object) {
        placesPromise = undefined;
        return [];
      }
      return JSON.parse(new TextDecoder().decode(await object.arrayBuffer()));
    })().catch(error => { placesPromise = undefined; throw error; });
  }
  const places = await placesPromise;
  // The best-known nearby place: the largest population divided by distance squared
  // (distances under 1 km count as 1 km), within 200 km. Bank picks London, not a
  // small district that happens to be nearer.
  const latitudeRadians = latitude * RADIANS;
  const maximumAngle = 200 / EARTH_RADIUS_KM;
  let best = null, bestScore = 0, bestDistance = 0;
  for (const place of places) {
    const placeLatitude = place[2] * RADIANS;
    if (Math.abs(placeLatitude - latitudeRadians) > maximumAngle) continue;
    const haversine = Math.sin((placeLatitude - latitudeRadians) / 2) ** 2 +
      Math.cos(latitudeRadians) * Math.cos(placeLatitude) * Math.sin((place[3] - longitude) * RADIANS / 2) ** 2;
    const distance = 2 * EARTH_RADIUS_KM * Math.asin(Math.sqrt(Math.min(1, haversine)));
    if (distance > 200) continue;
    const score = place[4] / Math.max(distance, 1) ** 2;
    if (score > bestScore) {
      best = place;
      bestScore = score;
      bestDistance = distance;
    }
  }
  return best ? { name: best[0], country: best[1], distance_km: bestDistance } : null;
}

function circleParameters(searchParams) {
  const values = ['lat', 'long', 'distance_km'].map(name => {
    const value = searchParams.get(name);
    return value === null || value.trim() === '' ? NaN : Number(value);
  });
  const [latitude, longitude, radius] = values;
  if (!values.every(Number.isFinite) || latitude < -90 || latitude > 90 ||
      longitude < -180 || longitude > 180 || radius < 3 || radius > 100) {
    return null;
  }
  return { latitude, longitude, radius };
}

function totals(gdp, population, busStops, tramStops, railStops, landValue, buildingValue) {
  return { gdp, population, land_value: landValue, building_value: buildingValue, gdp_per_head: population > 0 ? gdp / population : null,
    bus_stops: Math.round(busStops), tram_stops: Math.round(tramStops), rail_stops: Math.round(railStops) };
}

async function circle(bucket, { latitude, longitude, radius }) {
  const latitudeRadians = latitude * RADIANS;
  const angularRadius = radius / EARTH_RADIUS_KM;
  const latitudeOffset = angularRadius / RADIANS;
  const reachesPole = Math.abs(latitudeRadians) + angularRadius >= Math.PI / 2;
  const longitudeOffset = reachesPole ? 180 :
    Math.asin(Math.sin(angularRadius) / Math.cos(latitudeRadians)) / RADIANS;
  const firstRow = Math.max(0, Math.floor((GRID.north - latitude - latitudeOffset) / GRID.pixelHeight));
  const lastRow = Math.min(GRID.height - 1, Math.floor((GRID.north - latitude + latitudeOffset) / GRID.pixelHeight));
  const firstColumn = Math.max(0, Math.floor(((reachesPole ? -180 : longitude - longitudeOffset) - GRID.west) / GRID.pixelWidth));
  const lastColumn = Math.min(GRID.width - 1, Math.floor(((reachesPole ? 180 : longitude + longitudeOffset) - GRID.west) / GRID.pixelWidth));
  const gdpByKilometre = new Float64Array(Math.ceil(radius) + 1);
  const populationByKilometre = new Float64Array(Math.ceil(radius) + 1);
  const busStopsByKilometre = new Float64Array(Math.ceil(radius) + 1);
  const tramStopsByKilometre = new Float64Array(Math.ceil(radius) + 1);
  const railStopsByKilometre = new Float64Array(Math.ceil(radius) + 1);
  const landValueByKilometre = new Float64Array(Math.ceil(radius) + 1);
  const buildingValueByKilometre = new Float64Array(Math.ceil(radius) + 1);
  const tileCoordinates = [];
  for (let tileRow = Math.floor(firstRow / GRID.tileSize); tileRow <= Math.floor(lastRow / GRID.tileSize); tileRow++) {
    for (let tileColumn = Math.floor(firstColumn / GRID.tileSize); tileColumn <= Math.floor(lastColumn / GRID.tileSize); tileColumn++) {
      tileCoordinates.push([tileRow, tileColumn]);
    }
  }
  for (let batchStart = 0; batchStart < tileCoordinates.length; batchStart += 16) {
    await Promise.all(tileCoordinates.slice(batchStart, batchStart + 16).map(async ([tileRow, tileColumn]) => {
      const layers = await Promise.all(LAYERS.map(async layer => {
        const object = await bucket.get(`layers/${layer}/${tileRow}/${tileColumn}.bin`);
        if (!object) return null;
        const bytes = await object.arrayBuffer();
        if (bytes.byteLength !== TILE_BYTES) throw new Error(`Invalid tile size: ${layer}/${tileRow}/${tileColumn}`);
        return new DataView(bytes);
      }));
      const [gdpValues, populationValues, busStopValues, tramStopValues, railStopValues, landValues, buildingValues] = layers;
      if (layers.every(layer => layer === null)) return;
      const rowStart = tileRow * GRID.tileSize;
      const columnStart = tileColumn * GRID.tileSize;
      for (let row = Math.max(firstRow, rowStart); row <= Math.min(lastRow, rowStart + GRID.tileSize - 1); row++) {
        const cellLatitude = (GRID.north - (row + 0.5) * GRID.pixelHeight) * RADIANS;
        const latitudeDistance = Math.sin((cellLatitude - latitudeRadians) / 2) ** 2;
        const cosineProduct = Math.cos(latitudeRadians) * Math.cos(cellLatitude);
        for (let column = Math.max(firstColumn, columnStart); column <= Math.min(lastColumn, columnStart + GRID.tileSize - 1); column++) {
          const cellIndex = (row - rowStart) * GRID.tileSize + column - columnStart;
          const gdp = gdpValues ? gdpValues.getFloat32(cellIndex * 4, true) : 0;
          const population = populationValues ? populationValues.getFloat32(cellIndex * 4, true) : 0;
          const busStops = busStopValues ? busStopValues.getFloat32(cellIndex * 4, true) : 0;
          const tramStops = tramStopValues ? tramStopValues.getFloat32(cellIndex * 4, true) : 0;
          const railStops = railStopValues ? railStopValues.getFloat32(cellIndex * 4, true) : 0;
          const landValue = landValues ? landValues.getFloat32(cellIndex * 4, true) : 0;
          const buildingValue = buildingValues ? buildingValues.getFloat32(cellIndex * 4, true) : 0;
          if (gdp === 0 && population === 0 && busStops === 0 && tramStops === 0 && railStops === 0 && landValue === 0 && buildingValue === 0) continue;
          const cellLongitude = GRID.west + (column + 0.5) * GRID.pixelWidth;
          const haversine = latitudeDistance + cosineProduct * Math.sin((cellLongitude - longitude) * RADIANS / 2) ** 2;
          const distance = 2 * EARTH_RADIUS_KM * Math.asin(Math.sqrt(Math.min(1, haversine)));
          if (distance <= radius) {
            const kilometre = Math.ceil(distance);
            gdpByKilometre[kilometre] += gdp;
            populationByKilometre[kilometre] += population;
            busStopsByKilometre[kilometre] += busStops;
            tramStopsByKilometre[kilometre] += tramStops;
            railStopsByKilometre[kilometre] += railStops;
            landValueByKilometre[kilometre] += landValue;
            buildingValueByKilometre[kilometre] += buildingValue;
          }
        }
      }
    }));
  }
  let gdp = gdpByKilometre[0];
  let population = populationByKilometre[0];
  let busStops = busStopsByKilometre[0];
  let tramStops = tramStopsByKilometre[0];
  let railStops = railStopsByKilometre[0];
  let landValue = landValueByKilometre[0];
  let buildingValue = buildingValueByKilometre[0];
  const cumulative = [];
  for (let kilometre = 1; kilometre <= Math.ceil(radius); kilometre++) {
    gdp += gdpByKilometre[kilometre];
    population += populationByKilometre[kilometre];
    busStops += busStopsByKilometre[kilometre];
    tramStops += tramStopsByKilometre[kilometre];
    railStops += railStopsByKilometre[kilometre];
    landValue += landValueByKilometre[kilometre];
    buildingValue += buildingValueByKilometre[kilometre];
    if (kilometre <= radius) cumulative.push({ distance_km: kilometre, ...totals(gdp, population, busStops, tramStops, railStops, landValue, buildingValue) });
  }
  return { lat: latitude, long: longitude, distance_km: radius, ...totals(gdp, population, busStops, tramStops, railStops, landValue, buildingValue), cumulative };
}

function shapeParameters(searchParams) {
  const text = searchParams.get('points');
  if (!text) return null;
  const points = text.split(';').map(pair => pair.split(',').map(Number));
  const valid = points.length >= 3 && points.length <= MAXIMUM_SHAPE_CORNERS && points.every(point =>
    point.length === 2 && point.every(Number.isFinite) && Math.abs(point[0]) <= 90 && Math.abs(point[1]) <= 180);
  return valid ? points : null;
}

// About the same number of tiles as the largest circles, so a shape costs no more to add up.
const MAXIMUM_SHAPE_TILES = 36;
const MAXIMUM_SHAPE_CORNERS = 100;

function shapeAreaKm2(points) {
  const meanLatitude = points.reduce((sum, point) => sum + point[0], 0) / points.length;
  const kilometresPerDegree = EARTH_RADIUS_KM * RADIANS;
  let twiceArea = 0;
  for (let index = 0; index < points.length; index++) {
    const [latitudeA, longitudeA] = points[index];
    const [latitudeB, longitudeB] = points[(index + 1) % points.length];
    twiceArea += longitudeA * latitudeB - longitudeB * latitudeA;
  }
  return Math.abs(twiceArea) / 2 * kilometresPerDegree ** 2 * Math.cos(meanLatitude * RADIANS);
}

// The longitudes where the shape's edges cross a line of latitude, west to east.
// A cell centre is inside the shape when an odd number of crossings lie west of it.
function edgeCrossings(points, latitude) {
  const crossings = [];
  for (let index = 0; index < points.length; index++) {
    const [latitudeA, longitudeA] = points[index];
    const [latitudeB, longitudeB] = points[(index + 1) % points.length];
    if ((latitudeA > latitude) !== (latitudeB > latitude)) {
      crossings.push(longitudeA + (latitude - latitudeA) * (longitudeB - longitudeA) / (latitudeB - latitudeA));
    }
  }
  return crossings.sort((a, b) => a - b);
}

async function shape(bucket, points) {
  const latitudes = points.map(point => point[0]);
  const longitudes = points.map(point => point[1]);
  const firstRow = Math.max(0, Math.floor((GRID.north - Math.max(...latitudes)) / GRID.pixelHeight));
  const lastRow = Math.min(GRID.height - 1, Math.floor((GRID.north - Math.min(...latitudes)) / GRID.pixelHeight));
  const firstColumn = Math.max(0, Math.floor((Math.min(...longitudes) - GRID.west) / GRID.pixelWidth));
  const lastColumn = Math.min(GRID.width - 1, Math.floor((Math.max(...longitudes) - GRID.west) / GRID.pixelWidth));
  const tileCoordinates = [];
  for (let tileRow = Math.floor(firstRow / GRID.tileSize); tileRow <= Math.floor(lastRow / GRID.tileSize); tileRow++) {
    for (let tileColumn = Math.floor(firstColumn / GRID.tileSize); tileColumn <= Math.floor(lastColumn / GRID.tileSize); tileColumn++) {
      tileCoordinates.push([tileRow, tileColumn]);
    }
  }
  if (tileCoordinates.length > MAXIMUM_SHAPE_TILES) return null;
  const sums = new Float64Array(LAYERS.length);
  await Promise.all(tileCoordinates.map(async ([tileRow, tileColumn]) => {
    const layers = await Promise.all(LAYERS.map(async layer => {
      const object = await bucket.get(`layers/${layer}/${tileRow}/${tileColumn}.bin`);
      if (!object) return null;
      const bytes = await object.arrayBuffer();
      if (bytes.byteLength !== TILE_BYTES) throw new Error(`Invalid tile size: ${layer}/${tileRow}/${tileColumn}`);
      return new DataView(bytes);
    }));
    if (layers.every(layer => layer === null)) return;
    const rowStart = tileRow * GRID.tileSize;
    const columnStart = tileColumn * GRID.tileSize;
    for (let row = Math.max(firstRow, rowStart); row <= Math.min(lastRow, rowStart + GRID.tileSize - 1); row++) {
      const crossings = edgeCrossings(points, GRID.north - (row + 0.5) * GRID.pixelHeight);
      let crossingsToTheWest = 0;
      for (let column = Math.max(firstColumn, columnStart); column <= Math.min(lastColumn, columnStart + GRID.tileSize - 1); column++) {
        const cellLongitude = GRID.west + (column + 0.5) * GRID.pixelWidth;
        while (crossingsToTheWest < crossings.length && crossings[crossingsToTheWest] <= cellLongitude) crossingsToTheWest++;
        if (crossingsToTheWest % 2 === 0) continue;
        const cellIndex = (row - rowStart) * GRID.tileSize + column - columnStart;
        layers.forEach((values, layerIndex) => {
          if (values) sums[layerIndex] += values.getFloat32(cellIndex * 4, true);
        });
      }
    }
  }));
  const value = layer => sums[LAYERS.indexOf(layer)];
  return {
    points, area_km2: shapeAreaKm2(points), lat: (Math.min(...latitudes) + Math.max(...latitudes)) / 2,
    long: (Math.min(...longitudes) + Math.max(...longitudes)) / 2,
    ...totals(value('gdp'), value('population'), value('bus_stops'), value('tram_stops'), value('rail_stops'), value('land_value'), value('building_value')),
    cumulative: [],
  };
}

// deploy/sync-tiles.mjs lists, writes and deletes data here. Without the token these paths do not exist.
// GET /__upload/layers/<layer>/ returns {key: etag}; R2's etag is the MD5 of the tile.
// PUT and DELETE /__upload/layers/<layer>/<tileRow>/<tileColumn>.bin write or remove one tile.
const TILE_SYNC_PATH = new RegExp(`^/__upload/(layers/(?:${LAYERS.join('|')})/)(?:(\\d+)/(\\d+)\\.bin)?$`);
const AREA_OBJECT_KEY = /^areas\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+\.(?:json(?:\.gz)?|md|csv)$/;
const notFound = () => new Response('Not found', { status: 404 });

async function serveAreaFile(request, bucket, key) {
  if (!AREA_OBJECT_KEY.test(key)) return notFound();
  const object = await bucket.get(key);
  if (!object) return notFound();
  const headers = {
    'content-type': key.endsWith('.gz') ? 'application/gzip' : key.endsWith('.json') ? 'application/json; charset=utf-8'
      : key.endsWith('.csv') ? 'text/csv; charset=utf-8' : 'text/plain; charset=utf-8',
    'cache-control': 'public, max-age=0, must-revalidate',
  };
  if (object.etag) {
    headers.etag = `"${object.etag}"`;
    if (request.headers.get('If-None-Match') === headers.etag) return new Response(null, { status: 304, headers });
  }
  return new Response(request.method === 'HEAD' ? null : object.body || await object.arrayBuffer(), { headers });
}

async function objectEtags(bucket, prefix) {
  const etags = {};
  let cursor;
  do {
    const page = await bucket.list({ prefix, cursor });
    for (const object of page.objects) etags[object.key] = object.etag;
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return etags;
}

async function handleTileSyncRequest(request, env, pathname) {
  if (!env.UPLOAD_TOKEN || request.headers.get('Authorization') !== `Bearer ${env.UPLOAD_TOKEN}`) return notFound();
  if (pathname === '/__upload/areas/') {
    return request.method === 'GET' ? Response.json(await objectEtags(env.TILES, 'areas/')) : notFound();
  }
  const areaKey = pathname.slice('/__upload/'.length);
  if (AREA_OBJECT_KEY.test(areaKey)) {
    if (request.method === 'PUT') {
      const bytes = await request.arrayBuffer();
      if (bytes.byteLength > 20_000_000) return new Response('Area file exceeds 20 MB', { status: 413 });
      await env.TILES.put(areaKey, bytes);
      return new Response(null, { status: 201 });
    }
    if (request.method === 'DELETE') {
      await env.TILES.delete(areaKey);
      return new Response(null, { status: 204 });
    }
    return notFound();
  }
  if (pathname === '/__upload/places/') {
    if (request.method !== 'GET') return notFound();
    const etags = await objectEtags(env.TILES, PLACES_KEY);
    return Response.json(Object.fromEntries(Object.entries(etags).filter(([key]) => key === PLACES_KEY)));
  }
  if (pathname === `/__upload/${PLACES_KEY}`) {
    if (request.method !== 'PUT') return notFound();
    const bytes = await request.arrayBuffer();
    try { JSON.parse(new TextDecoder().decode(bytes)); }
    catch { return new Response('Invalid place JSON', { status: 400 }); }
    await env.TILES.put(PLACES_KEY, bytes);
    placesPromise = undefined;
    return new Response(null, { status: 201 });
  }
  const match = TILE_SYNC_PATH.exec(pathname);
  if (!match) return notFound();
  const [, layerPrefix, tileRow, tileColumn] = match;
  if (tileRow === undefined) {
    return request.method === 'GET' ? Response.json(await objectEtags(env.TILES, layerPrefix)) : notFound();
  }
  if (Number(tileRow) >= Math.ceil(GRID.height / GRID.tileSize) || Number(tileColumn) >= Math.ceil(GRID.width / GRID.tileSize)) {
    return new Response('Invalid tile coordinates', { status: 400 });
  }
  const key = `${layerPrefix}${tileRow}/${tileColumn}.bin`;
  if (request.method === 'PUT') {
    const bytes = await request.arrayBuffer();
    if (bytes.byteLength !== TILE_BYTES) return new Response('Invalid tile size', { status: 400 });
    await env.TILES.put(key, bytes);
    return new Response(null, { status: 201 });
  }
  if (request.method === 'DELETE') {
    await env.TILES.delete(key);
    return new Response(null, { status: 204 });
  }
  return notFound();
}

function referralSource(request) {
  const referrer = request.headers.get('referer');
  if (!referrer) return 'unknown';
  let url;
  try { url = new URL(referrer); } catch { return 'unknown'; }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return 'unknown';
  const host = url.hostname.replace(/\.$/, '');
  if (host === new URL(request.url).hostname) return 'internal';
  if (/(^|\.)google\.(com|[a-z]{2}|co\.[a-z]{2}|com\.[a-z]{2})$/.test(host)) return 'google';
  const sources = {
    'x.com': 'x', 'twitter.com': 'x', 't.co': 'x', 'bing.com': 'bing',
    'duckduckgo.com': 'duckduckgo', 'github.com': 'github', 'linkedin.com': 'linkedin',
    'lnkd.in': 'linkedin', 'reddit.com': 'reddit', 'redd.it': 'reddit',
    'ycombinator.com': 'hackernews', 'chatgpt.com': 'chatgpt', 'perplexity.ai': 'perplexity',
    'claude.ai': 'claude', 'facebook.com': 'facebook', 'instagram.com': 'instagram',
    'youtube.com': 'youtube', 'youtu.be': 'youtube',
  };
  if (host === 'chat.openai.com') return 'chatgpt';
  const domain = host.split('.').slice(-2).join('.');
  return Object.hasOwn(sources, domain) ? sources[domain] : 'other';
}

function countPage(request, response, ctx) {
  if (!ctx || request.method !== 'GET' || response.status !== 200 ||
      !/^text\/html\b/i.test(response.headers.get('content-type') || '')) return;
  const { headers } = request;
  const destination = headers.get('sec-fetch-dest');
  if ((destination && destination !== 'document') || headers.has('next-router-prefetch') ||
      ['purpose', 'sec-purpose', 'x-purpose', 'x-moz'].some(key => /prefetch|prerender|preview/i.test(headers.get(key) || ''))) return;
  const ua = headers.get('user-agent') || '';
  const automated = /bot|crawl|spider|preview|headless|lighthouse|httpclient|facebookexternalhit|fetcher|curl|wget|python|monitor|scanner|censys|chatgpt-user|claude-user|perplexity|google-extended|bytespider|slack|discord|whatsapp|telegram|skypeuripreview|meta-external|embedly|iframely|unfurl|linkexpander/i;
  const kind = /Mozilla\//i.test(ua) && !automated.test(ua) ? 'human' : 'bot';
  const code = request.cf?.country || headers.get('cf-ipcountry') || '';
  const country = /^[A-Z]{2}$/.test(code) && code !== 'XX' ? code : 'ZZ';
  const endpoint = 'https://jjpcodes.com/_site-count/moneymap/' + referralSource(request) + '/' + kind + '/' + country;
  ctx.waitUntil(fetch(endpoint, {
    redirect: 'manual',
    headers: { 'CF-Connecting-IP': '192.0.2.1', 'X-Forwarded-For': '192.0.2.1', 'X-Real-IP': '192.0.2.1' },
  }).catch(() => {}));
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/__upload/')) return handleTileSyncRequest(request, env, url.pathname);
    if (['GET', 'HEAD'].includes(request.method) && url.pathname.startsWith('/areas/')) {
      return serveAreaFile(request, env.TILES, url.pathname.slice(1));
    }
    if (request.method === 'GET' && url.pathname === '/') {
      const response = new Response(page, { headers: { 'content-type': 'text/html; charset=utf-8' } });
      countPage(request, response, ctx);
      return response;
    }
    if (request.method === 'GET' && url.pathname === '/api/circle') {
      const parameters = circleParameters(url.searchParams);
      if (!parameters) return new Response('Use lat from -90 to 90, long from -180 to 180 and distance_km from 3 to 100.', { status: 400 });
      const [result, place] = await Promise.all([
        circle(env.TILES, parameters), nearestPlace(env.TILES, parameters.latitude, parameters.longitude),
      ]);
      return Response.json({ ...result, place });
    }
    if (request.method === 'GET' && url.pathname === '/api/shape') {
      const points = shapeParameters(url.searchParams);
      if (!points) return new Response(`Use points=lat,long;lat,long;... with 3 to ${MAXIMUM_SHAPE_CORNERS} corners.`, { status: 400 });
      const result = await shape(env.TILES, points);
      if (!result) return new Response('That shape is too big. Keep it under about 400 km across.', { status: 400 });
      return Response.json({ ...result, place: await nearestPlace(env.TILES, result.lat, result.long) });
    }
    return notFound();
  },
};

// deploy/build.sh replaces the placeholder with the deployed git commit.
const SOURCE_COMMIT = '__MONEYMAP_SOURCE_COMMIT__';
const SOURCE_REPOSITORY = 'https://github.com/joshp123/moneymap';
const deployedCommit = SOURCE_COMMIT.replace(/-dirty$/, '');
const liveVersion = SOURCE_COMMIT.startsWith('__') ? 'local preview'
  : `<a href="${SOURCE_REPOSITORY}/commit/${deployedCommit}">${deployedCommit.slice(0, 7)}</a>` +
    (SOURCE_COMMIT.endsWith('-dirty') ? ' plus uncommitted changes' : '');

const page = `<!doctype html>
<html lang="en-GB">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>moneymap: population around a point</title>
<link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css" integrity="sha256-p4NxAoJBhIIN+hmNHrzRCf9tD/miZyoHS5obTRR9BMY=" crossorigin="">
<script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js" integrity="sha256-20nQCchB9co0qIjJZRGuk2/Z9VM+kNiyxNV1lvTlZBo=" crossorigin=""></script>
<link rel="stylesheet" href="https://unpkg.com/maplibre-gl@5.24.0/dist/maplibre-gl.css" integrity="sha384-uTttxo/aOKbdE5RlD/SPzSDoDmNvGlUYPjONi2MN/b7c9HPSvW07OIuyP7uL6jxK" crossorigin="">
<script src="https://unpkg.com/maplibre-gl@5.24.0/dist/maplibre-gl.js" integrity="sha384-5+cfbwT0iiub6VsQAdn6yz16nr6sDiQoHx6tm4O8OVYXHYOxcffFmCJBL0dgdvGp" crossorigin=""></script>
<script src="https://unpkg.com/@maplibre/maplibre-gl-leaflet@0.1.4/leaflet-maplibre-gl.js" integrity="sha384-tXYNKOHx4T02jMP7YYCtBxPIv1B5gaA5mcVPBzqMp6d7VzWzxJgI2aWF/nJLrQdS" crossorigin=""></script>
    <style>
        input[type="range"] {
            width: 220px;
            max-width: 80%;
        }

        #map {
            margin: auto;
            width: 100%;
            max-width: 900px;
            height: 100%;
            border: 1px solid #333;
            box-sizing: border-box;
        }

        p {
            text-align: left;
            font-size: smaller;
        }

        body {
            max-width: 900px;
            margin: 0 auto;
            font-family: sans-serif;
            text-align: center;
            padding: 0 2px;
            box-sizing: border-box;
        }

        h1 {
            text-transform: uppercase;
            background-color: #183551;
            color: white;
            margin: 0;
            padding: 0.2em;
        }

        h2,
        h3,
        h4 {
            text-align: left;
        }

        h3 {
            margin-top: 2.5em;
            font-size: 0.9em;
        }

        #pageHolder {
            text-align: left;
        }

        p {
            margin: 1em;
            text-align: left;
        }

        #bringSitesMapHolder {
            position: relative;
            height: min(540px, 58vh);
        }

        #leftMask {
            position: absolute;
            background-color: rgba(60, 0, 0, 0);
            top: 0;
            left: 0;
            height: 100%;
            display: block;
            z-index: 999;
            width: 4%;
        }

        #rightMask {
            position: absolute;
            background-color: rgba(60, 0, 0, 0);
            top: 0;
            right: 0;
            height: 100%;
            display: block;
            z-index: 999;
            width: 4%;
        }

        #table {
            overflow-x: auto;
        }

        table {
            width: 100%;
            text-align: center;
            border: 1px solid black;
        }

        th, td {
            padding: 4px 2px;
        }

        th {
            background-color: #F0F0F0;
        }

        td {
            background-color: #F8F8F8;
        }

        #myChart {
            height: 400px;
        }

        #maincounter {
            line-height: 1;
            margin-top: 0.1em;
            margin-bottom: 0.15em;
            font-size: 3.6em;
            font-weight: bold;
        }

        .mode-switch {
            display: flex;
            justify-content: center;
            margin: 0.5em;
        }

        .mode-switch button {
            min-height: 38px;
            padding: 0.35em 0.9em;
            border: 1px solid #183551;
            background: #F0F0F0;
            color: #183551;
            font: inherit;
            cursor: pointer;
        }

        .mode-switch button[aria-pressed="true"] {
            background: #183551;
            color: white;
        }

        .tagline {
            text-align: center;
            font-style: italic;
            font-size: smaller;
            color: #555;
            margin: 0.3em;
        }

        .controls {
            text-align: center;
            margin: 0.4em;
        }

        .controls input {
            vertical-align: middle;
        }

        #areaparents small {
            color: #666;
        }

        #areaparents a[aria-current] {
            font-weight: bold;
            color: #183551;
        }

        .link-button {
            border: none;
            background: none;
            padding: 0;
            color: #183551;
            text-decoration: underline;
            font: inherit;
            cursor: pointer;
        }

        #finishshape {
            border: 1px solid #183551;
            background: #183551;
            color: white;
            font: inherit;
            padding: 0.2em 0.7em;
            cursor: pointer;
        }

        #finishshape:disabled {
            background: #F0F0F0;
            color: #888;
            border-color: #ccc;
            cursor: default;
        }

        #resultlabel, #secondarycounter, #stopcounter, #billionairecounter {
            margin: 0.35em 1em;
        }

        #resultlabel {
            text-align: center;
            color: #444;
        }

        #copyimage {
            border: 1px solid #183551;
            background: #183551;
            color: white;
            font: inherit;
            padding: 0.3em 0.9em;
            cursor: pointer;
        }

        #copyimage:disabled {
            background: #F0F0F0;
            color: #888;
            border-color: #ccc;
            cursor: default;
        }

        #secondarycounter, #stopcounter, #billionairecounter {
            text-align: center;
        }

        .share-image {
            margin: 0.5em 1em;
            text-align: center;
        }

        #copyimage {
            padding: 0.35em 0.7em;
            font: inherit;
        }

        .methodology-note {
            background: rgba(255, 255, 255, 0.92);
            padding: 3px 7px;
            font-size: 13px;
            font-weight: 600;
            line-height: 1.4;
        }

        .methodology-note a {
            color: #183551;
        }


        .howitworks {
            margin-top: 1.5em;
        }

        #areaparents a, #areaparents a:visited {
            color: #183551;
        }

        div.controls {
            font-size: smaller;
        }

        .narrow-only {
            display: none;
        }

        #areaparents a small {
            display: inline-block;
            margin-left: 0.3em;
        }

        /* Phones: a map-first screen. The header, controls, map and result fill exactly one
           screen (the map takes whatever height is left), controls become tappable chips and
           the row of areas scrolls sideways instead of wrapping. */
        @media (max-width: 600px) {
            html { -webkit-text-size-adjust: 100%; }
            body { padding: 0; }
            .first-screen { display: flex; flex-direction: column; min-height: 100vh; min-height: 100svh; }
            .first-screen > * { flex-shrink: 0; }
            h1 { font-size: 17px; padding: 8px 6px 2px; letter-spacing: 0.02em; }
            .tagline { margin: 0; padding: 0 8px 7px; font-size: 11px; color: #c9d6e3; background: #183551; }
            .mode-switch { margin: 8px 10px 4px; }
            .mode-switch button { flex: 1; min-height: 38px; padding: 0 6px; font-size: 15px; }
            .instruction, .wide-only, .area-separator, .leaflet-control-zoom { display: none; }
            .narrow-only { display: inline; }
            div.controls { font-size: 14px; margin: 4px 10px; }
            .radius { display: flex; align-items: center; gap: 10px; }
            input[type="range"] { flex: 1; width: auto; max-width: none; height: 32px; margin: 0; }
            .radius label { white-space: nowrap; font-variant-numeric: tabular-nums; }
            .chips { display: flex; gap: 6px; overflow-x: auto; scrollbar-width: none; margin-top: 4px; }
            .chips button { flex: none; min-height: 36px; padding: 0 12px; border: 1px solid #b9c7d6; border-radius: 18px;
                background: white; color: #183551; font-size: 14px; text-decoration: none; }
            .chips #finishshape { border-color: #183551; }
            #areaparents { display: flex; gap: 6px; overflow-x: auto; scrollbar-width: none; margin: 4px 0 6px;
                padding: 0 10px; align-items: center; font-size: 14px; white-space: nowrap; }
            #areaparents small { font-size: 12.5px; }
            #areaparents > small { flex: none; color: #555; }
            #areaparents a { flex: none; display: inline-flex; align-items: center; min-height: 34px; padding: 0 12px;
                border: 1px solid #b9c7d6; border-radius: 17px; background: white; text-decoration: none; }
            #areaparents a[aria-current] { background: #183551; border-color: #183551; color: white; }
            #areaparents a[aria-current] small { color: #c9d6e3; }
            #areaoutlinestatus { font-size: 12px; margin: 0 10px 4px; }
            #bringSitesMapHolder { flex: 1 0 200px; height: auto; }
            #map { border-left: none; border-right: none; }
            .methodology-note { font-size: 11px; line-height: 1.3; padding: 2px 6px; }
            .leaflet-bottom.leaflet-left .methodology-note { margin: 0 0 16px 6px; }
            .leaflet-control-attribution { font-size: 9px; }
            #resultlabel { font-size: 12.5px; margin: 8px 10px 0; color: #555; }
            #maincounter { font-size: 34px; margin: 2px 0 2px; }
            #secondarycounter, #stopcounter, #billionairecounter { font-size: 13px; line-height: 1.35; margin: 2px 12px; }
            .share-image { margin: 6px 10px; }
            #copyimage { min-height: 38px; padding: 0 18px; font-size: 15px; }
            #status { font-size: 13px; margin: 0 10px 6px; }
            #status:empty { display: none; }
            .first-screen { padding-bottom: env(safe-area-inset-bottom); }
            table { font-size: 12px; }
            .population-table { font-size: 10px; }
        }

        @media (max-width: 389px) {
            .methodology-note { font-size: 10px; }
        }

        ul,
        ol {
            text-align: left;
            font-size: smaller;
        }

        pre,
        code {
            background: whitesmoke !important;
            padding: 3px !important;
            text-align: left;
            max-width: 95%;
            overflow-x: scroll;
        }

        img {
            display: block;
            text-align: left;
            max-width: 95%;
            width: 600px;
        }

        th {
            background-color: #F0F0F0;
            position: sticky;
            top: 0;
        }

        footer p {
            margin-top: 2em;
            text-align: center;
            font-size: smaller;
        }

        .top {
            margin-top: 0.2em;
            margin-bottom: 0.4em;
            text-align: center;
            font-size: smaller;
        }
    </style>
</head>
<body>
<div class="first-screen">
<h1 id="heading">Population around a point</h1>
<p class="tagline">&ldquo;This is the worst website I&rsquo;ve seen in my life.&rdquo; Some guy on Twitter, 2026</p>
<div class="mode-switch" role="group" aria-label="Display">
<button type="button" id="populationmode" aria-pressed="true">Population</button>
<button type="button" id="gdpmode" aria-pressed="false">GDP</button>
<button type="button" id="propertymode" aria-pressed="false">Property value</button>
</div>
<div class="controls" id="circlecontrols"><span class="radius"><span class="instruction">Pick a radius, then click anywhere on the map: </span><input type="range" id="range" min="3" value="5" max="100" step="1" aria-label="Radius in kilometres"> <label for="range"><span id="rangelabel">5</span> km<span class="wide-only">.</span></label></span> <span class="chips"><button type="button" class="link-button" id="drawshape"><span class="wide-only">Or draw</span><span class="narrow-only">Draw</span> a shape</button> <button type="button" class="link-button" id="pickarea"><span class="wide-only">Or pick</span><span class="narrow-only">Pick</span> an area</button> <button type="button" class="link-button use-location" title="Rounded to about 1 km and never stored">Use my location</button></span></div>
<div class="controls" id="shapecontrols" hidden><span class="instruction">Click the map to add corners, then </span><span class="chips"><button type="button" id="finishshape" disabled>Finish shape</button> <button type="button" class="link-button" id="backtocircle">Back to circles</button></span></div>
<div class="controls" id="areacontrols" hidden><span class="instruction">Click the map to pick an area, then step up with the links below. </span><span class="chips"><button type="button" class="link-button use-location" title="Rounded to about 1 km and never stored">Use my location</button> <button type="button" class="link-button" id="areabacktocircle">Back to circles</button></span></div>
<nav class="controls" id="areaparents" aria-label="Containing areas" hidden></nav>
<p class="controls" id="areaoutlinestatus" role="status" hidden></p>
<div id="bringSitesMapHolder"><div id="leftMask"></div><div id="rightMask"></div><div id="map"></div></div>
<p id="resultlabel">Population within circle in 2025:</p>
<p style="text-align:center" id="maincounter" aria-live="polite">--</p>
<p id="stopcounter" hidden></p>
<p id="secondarycounter"></p>
<p id="billionairecounter" hidden></p>
<p class="share-image"><button type="button" id="copyimage" disabled>Copy image</button> <span id="imagestatus" role="status"></span></p>
<p id="status" role="status" style="text-align:center">Click on the map to calculate.</p>
</div>
<h2>Give me the data!</h2>
<div id="table"></div>
<p class="howitworks">How property value works: Each country's total value of land and of buildings comes from its official national balance sheet, or from a simple model based on GDP where none is published. Within each country, land follows population, local density, local income and GDP, and buildings follow population and GDP. <a href="${SOURCE_REPOSITORY}/blob/main/docs/methodology.md">Full methodology</a>.</p>
<h2>Sources and credits</h2>
<p>Based on <a href="https://www.tomforth.co.uk/circlepopulations/">Tom Forth's Population around a point tool and page</a> (<a href="https://creativecommons.org/licenses/by/4.0/">CC BY 4.0</a>).</p>
<p>GDP, 2024: <a href="https://doi.org/10.1038/s41597-025-04487-x">Kummu et al. (2025)</a>, <a href="https://zenodo.org/records/18429133">March 2026 release</a> (<a href="https://creativecommons.org/licenses/by/4.0/">CC BY 4.0</a>).</p>
<p>Regional GDP: <a href="https://www.bea.gov/data/gdp/gdp-county-metro-and-other-areas">BEA (2024)</a>, <a href="https://www.ons.gov.uk/economy/grossdomesticproductgdp">ONS (2023)</a>, <a href="https://ec.europa.eu/eurostat/web/regions/database">Eurostat (2023)</a> and <a href="https://www.cbs.nl/en-gb/figures">CBS (2023)</a>. Built-up volume and surface, 2025: GHSL <a href="https://ghsl.jrc.ec.europa.eu/ghs_buV2023.php">GHS-BUILT-V</a> and <a href="https://ghsl.jrc.ec.europa.eu/ghs_buS2023.php">GHS-BUILT-S</a> R2023A, European Commission Joint Research Centre (<a href="https://creativecommons.org/licenses/by/4.0/">CC BY 4.0</a>).</p>
<p>Population, 2025: <a href="https://ghsl.jrc.ec.europa.eu/ghs_pop2023.php">GHS-POP R2023A, European Commission Joint Research Centre</a> (<a href="https://creativecommons.org/licenses/by/4.0/">CC BY 4.0</a>).</p>
<p>Workplace places: <a href="https://overturemaps.org/">Overture Maps Foundation</a>, September 2026 (<a href="https://cdla.dev/permissive-2-0/">CDLA Permissive 2.0</a> and <a href="https://www.apache.org/licenses/LICENSE-2.0">Apache 2.0</a>).</p>
<p>US workplace jobs: US Census Bureau, <a href="https://lehd.ces.census.gov/data/lodes/LODES8/">LEHD Origin-Destination Employment Statistics</a> (public domain).</p>
<p>Transit stops: &copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap contributors</a>, via <a href="https://overturemaps.org/">Overture Maps Foundation</a> (<a href="https://opendatacommons.org/licenses/odbl/1-0/">ODbL</a>).</p>
<p>Land and building value, 2024: <a href="https://data-explorer.oecd.org/vis?df[ag]=OECD.SDD.NAD&amp;df[id]=DSD_NASEC10@DF_TABLE9B">OECD Table 9B</a> and <a href="https://eng.stat.gov.tw/cl.aspx?n=2411">Taiwan DGBAS national wealth statistics</a>. <a href="https://data.worldbank.org/indicator/NY.GDP.MKTP.CD">GDP</a> and <a href="https://data.worldbank.org/indicator/EN.URB.MCTY.TL.ZS">population in large cities</a>: World Bank (<a href="https://creativecommons.org/licenses/by/4.0/">CC BY 4.0</a>). Additional GDP: <a href="https://unstats.un.org/unsd/snaama/">UN Statistics Division</a> and <a href="https://eng.stat.gov.tw/News_Content.aspx?n=2336&amp;s=235628">Taiwan DGBAS national accounts</a>. Taiwan exchange rate: <a href="https://www.cbc.gov.tw/en/">Taiwan Central Bank</a>.</p>
<p>Billionaire net worths: Forbes real-time profiles, for example <a href="https://www.forbes.com/profile/elon-musk/">Elon Musk</a>, 16 October 2026.</p>
<p>Map: &copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap contributors</a>, map tiles from <a href="https://openfreemap.org">OpenFreeMap</a> using <a href="https://www.openmaptiles.org/">OpenMapTiles</a> (<a href="https://github.com/openmaptiles/openmaptiles/blob/master/LICENSE.md">CC BY 4.0</a>) and drawn with <a href="https://maplibre.org/">MapLibre</a>.</p>
<p>Place names: <a href="https://www.geonames.org/">GeoNames</a> (<a href="https://creativecommons.org/licenses/by/4.0/">CC BY 4.0</a>).</p>
<p>Boundaries and statistics notices: <a href="https://ec.europa.eu/eurostat/web/gisco/geodata/administrative-units">Eurostat GISCO</a>, &copy; EuroGeographics for the administrative boundaries. Source: Eurostat; moneymap derives regional shares from these figures, and Eurostat is not responsible for the results. <a href="https://www.census.gov/geographies/mapping-files/time-series/geo/cartographic-boundary.html">US Census Bureau cartographic boundaries</a> are public domain. Contains public sector information licensed under the <a href="https://www.nationalarchives.gov.uk/doc/open-government-licence/version/3/">Open Government Licence v3.0</a>. Contains OS data &copy; Crown copyright and database right 2026. Copyright Scottish Government, contains Ordnance Survey data &copy; Crown copyright and database right 2026. Source: NISRA; contains Ordnance Survey of Northern Ireland information licensed under the Open Government Licence v3.0. Full citations are in <a href="${SOURCE_REPOSITORY}/blob/main/docs/methodology.md">How the numbers are calculated</a>.</p>
<footer><p>Source code (MIT licence): <a href="${SOURCE_REPOSITORY}">github.com/joshp123/moneymap</a> · <a href="${SOURCE_REPOSITORY}/blob/main/docs/methodology.md">How the numbers are calculated</a> · Live version: ${liveVersion}</p></footer>
<script>
var map = L.map('map').setView([20, 0], 2);
var CirclesLayer = L.featureGroup().addTo(map);
map.createPane('areaOutlines');
map.getPane('areaOutlines').style.zIndex = 410;
map.createPane('areaHits');
map.getPane('areaHits').style.zIndex = 420;
var areaOutlinesLayer = L.featureGroup().addTo(map);
var areaHitsLayer = L.featureGroup().addTo(map);
var areaOutlineRenderer = L.canvas({ pane: 'areaOutlines' });
var areaHitRenderer = L.canvas({ pane: 'areaHits' });
var selectedPoint = null;
var pendingRequest = null;
var lastResult = null;
var pickingArea = false;
var selectedArea = null;
var areaFilesBase = '/areas/';
var areaFileCache = new Map();
var areaFileCacheBytes = 0;
var areaTrail = [];
var linkedAreaZoom = null;
var areaClick = null;
var areaBoundaryCredit = '';
var selectedAreaLevel = null;
var pendingAreaOutlines = null;
var hoveredAreaId = null;
var areaOutlineTimer = null;
var viewportHasGisco = false;
var params = new URLSearchParams(location.search);
var mode = params.get('mode') === 'land' ? 'property' : ['gdp', 'property'].includes(params.get('mode')) ? params.get('mode') : 'population';
if (params.get('mode') === 'land') {
  params.set('mode', 'property');
  history.replaceState({}, '', '?' + params);
}
var range = document.getElementById('range');
var numberFormat = new Intl.NumberFormat('en-GB', { maximumFractionDigits: 0 });
function money(value) {
  if (value === null) return 'No population';
  if (value >= 1e12) return '$' + Number((value / 1e12).toPrecision(3)) + ' trillion';
  if (value >= 1e9) return '$' + Number((value / 1e9).toPrecision(3)) + ' billion';
  if (value >= 1e6) return '$' + Number((value / 1e6).toPrecision(3)) + ' million';
  return '$' + numberFormat.format(value);
}
// What the circle could buy, said the way a person would: the two nearest comparisons, at most
// one of them a billionaire, from ladders with at least one rung per order of magnitude, then Elon.
// People: Forbes real-time profiles, 16 October 2026. Companies: market values on 16 October
// 2026. Twitter, Chelsea and Salvator Mundi: what their buyers paid in 2022, 2022 and 2017.
// Other things: approximate US list prices, 2025-26; a Big Mac from the Economist's January
// 2026 index; a Freddo is about 30p.
// [singular, plural, value in US dollars, price shown if not dollars]
var ELON_MUSK = ['Elon Musk', 'Elon Musks', 908.5e9];
var FREDDO_BAR = ['Freddo bar', 'Freddo bars', 0.40, '30p'];
var BILLIONAIRES = [
  ['Jeff Bezos', 'Jeff Bezoses', 369.8e9], ['Larry Page', 'Larry Pages', 279.3e9],
  ['Mark Zuckerberg', 'Mark Zuckerbergs', 243.3e9], ['Jensen Huang', 'Jensen Huangs', 186e9],
  ['Warren Buffett', 'Warren Buffetts', 151.1e9], ['Bill Gates', 'Bill Gateses', 117.7e9],
  ['Michael Bloomberg', 'Michael Bloombergs', 94.9e9], ['Mukesh Ambani', 'Mukesh Ambanis', 83.4e9],
  ['Masayoshi Son', 'Masayoshi Sons', 60.4e9], ['Peter Thiel', 'Peter Thiels', 36.4e9],
  ['Phil Knight', 'Phil Knights', 25.4e9], ['James Dyson', 'James Dysons', 14.7e9],
  ['Steven Spielberg', 'Steven Spielbergs', 7.9e9], ['George Lucas', 'George Lucases', 5.4e9],
  ['Michael Jordan', 'Michael Jordans', 4.7e9], ['Oprah', 'Oprahs', 3.4e9],
  ['Taylor Swift', 'Taylor Swifts', 2.0e9], ['Rihanna', 'Rihannas', 1.0e9],
];
var THINGS = [
  ['Apple', 'Apples', 5.01e12], ['Meta', 'Metas', 1.81e12], ['Coca-Cola', 'Coca-Colas', 404e9],
  ['Twitter', 'Twitters', 44e9], ['Chelsea FC', 'Chelsea FCs', 3.1e9, '£2.5bn'],
  ['Salvator Mundi', 'Salvator Mundis', 450.3e6], ['Gulfstream G700', 'Gulfstream G700s', 78e6],
  ['Bugatti Tourbillon', 'Bugatti Tourbillons', 4.1e6], ['Lamborghini Revuelto', 'Lamborghini Revueltos', 608e3],
  ['Tesla Model Y', 'Tesla Model Ys', 45e3], ['iPhone 17 Pro', 'iPhone 17 Pros', 1099],
  ['Big Mac', 'Big Macs', 6.12], FREDDO_BAR,
];
var CLOSEST_RATIO = 0.25, FURTHEST_RATIO = 10;
function shortMoney(value) {
  var scaled = function (amount, suffix) { return '$' + (amount >= 10 ? numberFormat.format(Math.round(amount)) : amount.toFixed(1)) + suffix; };
  if (value >= 1e12) return scaled(value / 1e12, 'tn');
  if (value >= 1e9) return scaled(value / 1e9, 'bn');
  if (value >= 1e6) return scaled(value / 1e6, 'm');
  if (value >= 1e4) return '$' + numberFormat.format(Math.round(value / 1e3)) + 'k';
  if (value >= 100) return '$' + numberFormat.format(Math.round(value));
  return '$' + value.toFixed(2);
}
function inWords(count) {
  var rounded = function (amount) { return String(Number(amount.toPrecision(2))); };
  if (count >= 1e12) return rounded(count / 1e12) + ' trillion';
  if (count >= 1e9) return rounded(count / 1e9) + ' billion';
  if (count >= 1e6) return rounded(count / 1e6) + ' million';
  return numberFormat.format(Number(Math.round(count).toPrecision(2)));
}
function howMany(ratio, item) {
  var article = /^(?:[AEIOaeio]|[Uu][a-z])/.test(item[0]) ? 'an ' : 'a ';
  if (ratio < 0.3) return 'a quarter of ' + article + item[0];
  if (ratio < 0.4) return 'a third of ' + article + item[0];
  if (ratio < 0.6) return 'half ' + article + item[0];
  if (ratio < 0.85) return 'three-quarters of ' + article + item[0];
  if (ratio < 1.3) return 'one ' + item[0];
  if (ratio < 1.75) return 'one and a half ' + item[1];
  return (ratio >= 1e6 ? inWords(ratio) : numberFormat.format(Math.round(ratio))) + ' ' + item[1];
}
function withPrice(ratio, item) {
  return howMany(ratio, item) + ' (' + (item[3] || shortMoney(item[2])) + (ratio >= 1.3 ? ' each' : '') + ')';
}
function nearestOnLadder(value, ladder) {
  return ladder
    .map(function (item) { return { item: item, ratio: value / item[2] }; })
    .filter(function (match) { return match.ratio >= CLOSEST_RATIO && match.ratio <= FURTHEST_RATIO; })
    .sort(function (a, b) { return Math.abs(Math.log(a.ratio)) - Math.abs(Math.log(b.ratio)); });
}
function whatElonCouldDo(value) {
  var elon = ELON_MUSK[0] + ' (' + shortMoney(ELON_MUSK[2]) + ')';
  var ratio = value / ELON_MUSK[2], timesOver = 1 / ratio;
  if (ratio >= 1.3) return 'It would take ' + howMany(ratio, ELON_MUSK) + ' (' + shortMoney(ELON_MUSK[2]) + ' each) to buy it.';
  if (ratio >= 0.85) return "It would take all of Elon Musk's money (" + shortMoney(ELON_MUSK[2]) + ') to buy it.';
  if (timesOver < 1.75) return elon + ' could buy it one and a half times over.';
  if (timesOver < 2.5) return elon + ' could buy it twice over.';
  return elon + ' could buy it ' + inWords(timesOver) + ' times over.';
}
function inBillionaires(value) {
  if (!(value >= 0.1)) return { text: "That's not even one Freddo bar, or 0% of an Elon Musk." };
  var nearest = [], hasBillionaire = false;
  nearestOnLadder(value, BILLIONAIRES.concat(THINGS)).forEach(function (match) {
    var isBillionaire = BILLIONAIRES.indexOf(match.item) >= 0;
    if (nearest.length === 2 || (isBillionaire && hasBillionaire)) return;
    nearest.push(match);
    hasBillionaire = hasBillionaire || isBillionaire;
  });
  if (nearest.length < 2 && !nearest.some(function (match) { return match.item === FREDDO_BAR; })) {
    nearest.push({ item: FREDDO_BAR, ratio: value / FREDDO_BAR[2] });
  }
  var phrases = nearest.map(function (match) { return withPrice(match.ratio, match.item); });
  return { text: "That's about " + phrases.join(' or ') + '. ' + whatElonCouldDo(value) };
}
function perHead(value) {
  return value === null ? '' : '$' + numberFormat.format(value);
}
// Where the circle is, from the nearest named place the API returns.
function whereText() {
  if (lastResult && lastResult.area_name) return 'in ' + lastResult.area_name;
  if (!lastResult) return pickingArea ? 'in the selected area' : drawingShape ? 'in the shape' : 'within the circle';
  var isShape = lastResult.points !== undefined;
  var radius = isShape ? 'in a ' + numberFormat.format(Number(lastResult.area_km2.toPrecision(2))) + ' km² shape around ' : 'within ' + lastResult.distance_km + ' km of ';
  var place = lastResult.place;
  if (!place) return radius + Math.abs(lastResult.lat).toFixed(2) + '°' + (lastResult.lat >= 0 ? 'N' : 'S') + ' ' + Math.abs(lastResult.long).toFixed(2) + '°' + (lastResult.long >= 0 ? 'E' : 'W');
  var name = place.name + ', ' + place.country.replace(/^The /, 'the ');
  return place.distance_km <= 10 ? radius + name : radius + 'a point ' + Math.round(place.distance_km) + ' km from ' + name;
}
function resultLabel() {
  if (mode === 'property') return 'Land and buildings ' + whereText() + ' (2024, US dollars):';
  if (mode === 'gdp') return 'GDP ' + whereText() + ' in 2024 (PPP, international dollars):';
  return 'People living ' + whereText() + ' in 2025:';
}
function renderResult() {
  var isGDP = mode === 'gdp';
  var isProperty = mode === 'property';
  var heading = isProperty ? 'Property value' : isGDP ? 'GDP' : 'Population';
  var locationKind = pickingArea ? ' in an area' : ' around a point';
  document.getElementById('heading').textContent = heading + locationKind;
  document.title = 'moneymap: ' + (isGDP ? 'GDP' : heading.toLowerCase()) + locationKind;
  document.getElementById('populationmode').setAttribute('aria-pressed', String(mode === 'population'));
  document.getElementById('gdpmode').setAttribute('aria-pressed', String(isGDP));
  document.getElementById('propertymode').setAttribute('aria-pressed', String(isProperty));
  document.getElementById('resultlabel').textContent = resultLabel();
  document.getElementById('maincounter').textContent = lastResult ? (isProperty ? money(lastResult.land_value + lastResult.building_value) : isGDP ? money(lastResult.gdp) : numberFormat.format(lastResult.population)) : '--';
  var secondary = '';
  if (lastResult) {
    if (isProperty) secondary = 'Land ' + money(lastResult.land_value) + ' · Buildings ' + money(lastResult.building_value);
    else secondary = (isGDP ? 'Population in 2025: ' + numberFormat.format(lastResult.population) : 'GDP in 2024: ' + money(lastResult.gdp)) + (lastResult.gdp_per_head === null ? '' : ' · ' + perHead(lastResult.gdp_per_head) + ' per person');
  }
  document.getElementById('secondarycounter').textContent = secondary;
  document.getElementById('billionairecounter').hidden = !isProperty || !lastResult;
  var scale = isProperty && lastResult ? inBillionaires(lastResult.land_value + lastResult.building_value) : null;
  document.getElementById('billionairecounter').textContent = scale ? scale.text : '';
  document.getElementById('stopcounter').hidden = mode !== 'population' || !lastResult;
  document.getElementById('stopcounter').textContent = lastResult ? (lastResult.area_name ? 'The area' : lastResult.points ? 'The shape' : 'The circle') + ' also contains ' + numberFormat.format(lastResult.bus_stops) + ' bus stops, ' + numberFormat.format(lastResult.tram_stops) + ' tram stops, and ' + numberFormat.format(lastResult.rail_stops) + ' metro and train stops.' : '';
  document.getElementById('copyimage').disabled = !lastResult;
  document.getElementById('imagestatus').textContent = '';
  renderTable();
}
function drawShareCard() {
  var width = 1200, height = 675, headerHeight = 64, mapSide = height - headerHeight;
  var panelLeft = mapSide + 36, panelWidth = width - panelLeft - 36;
  var canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  var context = canvas.getContext('2d');
  context.textBaseline = 'top';
  context.fillStyle = 'white';
  context.fillRect(0, 0, width, height);
  context.fillStyle = '#183551';
  context.fillRect(0, 0, width, headerHeight);
  context.fillStyle = 'white';
  context.textAlign = 'center';
  context.font = 'bold 34px sans-serif';
  context.fillText(document.getElementById('heading').textContent.toUpperCase(), width / 2, 15);

  // A square of the map around the circle, scaled to fill the left of the card.
  var mapElement = map.getContainer();
  var mapBounds = mapElement.getBoundingClientRect();
  var mapSize = map.getSize();
  var side = Math.min(mapSize.x, mapSize.y);
  var centre = selectedPoint ? map.latLngToContainerPoint(selectedPoint) : L.point(mapSize.x / 2, mapSize.y / 2);
  var cropLeft = Math.min(Math.max(centre.x - side / 2, 0), mapSize.x - side);
  var cropTop = Math.min(Math.max(centre.y - side / 2, 0), mapSize.y - side);
  var scale = mapSide / side;
  context.save();
  context.beginPath();
  context.rect(0, headerHeight, mapSide, mapSide);
  context.clip();
  context.translate(0, headerHeight);
  context.scale(scale, scale);
  context.translate(-cropLeft, -cropTop);
  context.fillStyle = '#ddd';
  context.fillRect(0, 0, mapSize.x, mapSize.y);
  var baseCanvas = baseMap.getCanvas(), baseBounds = baseCanvas.getBoundingClientRect();
  context.drawImage(baseCanvas, baseBounds.left - mapBounds.left - mapElement.clientLeft,
    baseBounds.top - mapBounds.top - mapElement.clientTop, baseBounds.width, baseBounds.height);
  context.globalAlpha = 1;
  if (selectedArea && lastResult && lastResult.area_name) {
    var polygons = selectedArea.geometry.type === 'Polygon' ? [selectedArea.geometry.coordinates] : selectedArea.geometry.coordinates;
    context.beginPath();
    polygons.forEach(function (polygon) {
      polygon.forEach(function (ring) {
        ring.forEach(function (coordinate, index) {
          var point = map.latLngToContainerPoint([coordinate[1], coordinate[0]]);
          if (index === 0) context.moveTo(point.x, point.y);
          else context.lineTo(point.x, point.y);
        });
        context.closePath();
      });
    });
    context.fillStyle = '#3388ff';
    context.globalAlpha = 0.2;
    context.fill('evenodd');
    context.strokeStyle = '#3388ff';
    context.lineWidth = 3 / scale;
    context.globalAlpha = 1;
    context.stroke();
  } else CirclesLayer.eachLayer(function (circle) {
    context.beginPath();
    if (circle instanceof L.Polygon) {
      circle.getLatLngs()[0].forEach(function (corner) {
        var point = map.latLngToContainerPoint(corner);
        context.lineTo(point.x, point.y);
      });
      context.closePath();
    } else {
      var bounds = circle.getBounds();
      var northWest = map.latLngToContainerPoint(bounds.getNorthWest());
      var southEast = map.latLngToContainerPoint(bounds.getSouthEast());
      context.ellipse((northWest.x + southEast.x) / 2, (northWest.y + southEast.y) / 2,
        (southEast.x - northWest.x) / 2, (southEast.y - northWest.y) / 2, 0, 0, 2 * Math.PI);
    }
    context.fillStyle = circle.options.fillColor || circle.options.color;
    context.globalAlpha = circle.options.fillOpacity;
    context.fill();
    context.strokeStyle = circle.options.color;
    context.lineWidth = 3 / scale;
    context.globalAlpha = circle.options.opacity;
    context.stroke();
  });
  context.restore();
  context.textAlign = 'right';
  context.font = '13px sans-serif';
  var credits = ['© OpenStreetMap contributors · OpenFreeMap'];
  if (selectedArea && selectedArea.source === 'gisco') credits.unshift('© EuroGeographics for the administrative boundaries. Source: Eurostat');
  credits.forEach(function (credit, index) {
    var creditWidth = context.measureText(credit).width + 12;
    var creditTop = height - 20 * (credits.length - index);
    context.fillStyle = 'rgba(255, 255, 255, 0.9)';
    context.fillRect(mapSide - creditWidth, creditTop, creditWidth, 20);
    context.fillStyle = '#183551';
    context.fillText(credit, mapSide - 6, creditTop + 3);
  });

  // The figures, left-aligned in the right-hand panel.
  context.textAlign = 'left';
  function drawWrapped(text, y, font, colour, lineHeight) {
    context.font = font;
    context.fillStyle = colour;
    var line = '';
    text.split(' ').forEach(function (word) {
      var next = line ? line + ' ' + word : word;
      if (line && context.measureText(next).width > panelWidth) {
        context.fillText(line, panelLeft, y);
        y += lineHeight;
        line = word;
      } else line = next;
    });
    context.fillText(line, panelLeft, y);
    return y + lineHeight;
  }
  var where = whereText();
  var y = drawWrapped(where.charAt(0).toUpperCase() + where.slice(1), headerHeight + 34, 'bold 30px sans-serif', '#183551', 38);
  var unit = mode === 'property' ? 'Land and buildings, 2024, US dollars' : mode === 'gdp' ? 'GDP in 2024, PPP international dollars' : 'People living there in 2025';
  y = drawWrapped(unit, y + 18, '20px sans-serif', '#555', 26);
  y = drawWrapped(document.getElementById('maincounter').textContent, y + 4, 'bold 64px sans-serif', 'black', 72);
  y = drawWrapped(document.getElementById('secondarycounter').textContent, y + 4, '22px sans-serif', 'black', 30);
  var detail = document.getElementById(mode === 'property' ? 'billionairecounter' : 'stopcounter');
  if (!detail.hidden) y = drawWrapped(detail.textContent, y + 10, '20px sans-serif', 'black', 27);
  // For a named area, every area containing it, smallest to largest, with its value.
  var trail = selectedArea ? areaTrail.filter(function (reference) { return areaTrailTotals[reference.id]; }) : [];
  if (trail.length > 1) {
    var rowHeight = Math.min(26, Math.floor((height - 112 - y) / trail.length));
    trail.forEach(function (reference, index) {
      var rowTop = y + 12 + index * rowHeight;
      var isSelected = reference.id === selectedArea.id;
      context.font = (isSelected ? 'bold ' : '') + Math.min(19, rowHeight - 4) + 'px sans-serif';
      context.fillStyle = isSelected ? '#183551' : '#333';
      var value = areaValueText(areaTrailTotals[reference.id]);
      var valueWidth = context.measureText(value).width;
      var name = areaDisplayName(reference) + (areaLevelName(reference) ? ' (' + areaLevelName(reference) + ')' : '');
      while (name.length > 4 && context.measureText(name).width > panelWidth - valueWidth - 16) name = name.slice(0, -2) + '…';
      context.textAlign = 'left';
      context.fillText(name, panelLeft, rowTop);
      context.textAlign = 'right';
      context.fillText(value, panelLeft + panelWidth, rowTop);
    });
    context.textAlign = 'left';
  }
  drawWrapped('moneymap.jjpcodes.com', height - 92, 'bold 34px sans-serif', '#183551', 40);
  drawWrapped('Plz read the methodology b4 posting a screenshot on Twitter pwning me', height - 44, '15px sans-serif', '#183551', 20);
  return new Promise(function (resolve, reject) {
    canvas.toBlob(function (blob) {
      if (blob) resolve(blob);
      else reject(new Error('Could not create the PNG'));
    }, 'image/png');
  });
}
var areaTrailTotals = {};
async function loadAreaTrailTotals() {
  if (!selectedArea) return;
  await Promise.all(areaTrail.map(async function (reference) {
    if (!areaTrailTotals[reference.id]) areaTrailTotals[reference.id] = (await loadNamedArea(reference)).totals;
  }));
}
function areaValueText(totals) {
  if (mode === 'population') return numberFormat.format(Math.round(totals.population)) + ' people';
  return money(mode === 'gdp' ? totals.gdp : totals.land_value + totals.building_value).replace(' trillion', 'tn').replace(' billion', 'bn').replace(' million', 'm');
}
async function copyImage() {
  var button = document.getElementById('copyimage');
  var status = document.getElementById('imagestatus');
  button.disabled = true;
  status.textContent = '';
  var blobPromise = Promise.resolve().then(loadAreaTrailTotals).then(drawShareCard);
  try {
    if (navigator.clipboard && window.ClipboardItem) {
      try {
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': blobPromise })]);
        status.textContent = 'Image copied. Paste it into your post.';
        return;
      } catch (error) {
        // The same PNG is still available when clipboard permission is denied.
      }
    }
    var url = URL.createObjectURL(await blobPromise);
    var link = document.createElement('a');
    link.href = url;
    link.download = 'moneymap.png';
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 10000);
    status.textContent = 'Image downloaded.';
  } catch (error) {
    status.textContent = 'Could not create the image. Please try again.';
  } finally {
    button.disabled = !lastResult;
  }
}
function renderTable() {
  if (!lastResult || !lastResult.cumulative.length) {
    document.getElementById('table').textContent = '';
    return;
  }
  var showStops = mode === 'population';
  var showProperty = mode === 'property';
  var tableHTML = '<table' + (showStops ? ' class="population-table"' : '') + '><thead><tr><th>Radius (km)</th>' + (showProperty ? '<th>Land</th><th>Buildings</th><th>Total</th>' : '<th>Population</th><th>GDP</th><th>GDP per head</th>') + (showStops ? '<th>Bus stops</th><th>Tram stops</th><th>Metro and train stops</th>' : '') + '</tr></thead><tbody>';
  lastResult.cumulative.forEach(function (row) {
    tableHTML += '<tr><td>' + row.distance_km + '</td>' + (showProperty ? '<td>' + money(row.land_value) + '</td><td>' + money(row.building_value) + '</td><td>' + money(row.land_value + row.building_value) + '</td>' : '<td>' + numberFormat.format(row.population) + '</td><td>' + money(row.gdp) + '</td><td>' + perHead(row.gdp_per_head) + '</td>') + (showStops ? '<td>' + numberFormat.format(row.bus_stops) + '</td><td>' + numberFormat.format(row.tram_stops) + '</td><td>' + numberFormat.format(row.rail_stops) + '</td>' : '') + '</tr>';
  });
  document.getElementById('table').innerHTML = tableHTML + '</tbody></table>';
}
function changeMode(nextMode) {
  mode = nextMode;
  var url = new URL(location.href);
  if (mode !== 'population') url.searchParams.set('mode', mode);
  else url.searchParams.delete('mode');
  history.replaceState({}, '', url);
  renderResult();
  if (areaTrail.length) renderAreaLinks();
}
document.getElementById('populationmode').addEventListener('click', function () { changeMode('population'); });
document.getElementById('gdpmode').addEventListener('click', function () { changeMode('gdp'); });
document.getElementById('propertymode').addEventListener('click', function () { changeMode('property'); });
document.getElementById('copyimage').addEventListener('click', copyImage);
renderResult();
// OpenFreeMap's vector map, labelled in English, or in Latin script where a place has no English name.
// Labels that exist only in another script (some small suburbs) are left off.
var baseMap = L.maplibreGL({
  style: 'https://tiles.openfreemap.org/styles/liberty',
  canvasContextAttributes: { preserveDrawingBuffer: true },
  attribution: '<a href="https://openfreemap.org">OpenFreeMap</a> &copy; <a href="https://www.openmaptiles.org/">OpenMapTiles</a> &copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
}).addTo(map);
baseMap.getMaplibreMap().on('style.load', function () {
  var englishName = ['case', ['has', 'name:en'], ['get', 'name:en'], ['has', 'name:latin'], ['get', 'name:latin'],
    ['has', 'name:nonlatin'], '', ['get', 'name']];
  var maplibreMap = baseMap.getMaplibreMap();
  maplibreMap.getStyle().layers.forEach(function (layer) {
    var label = layer.layout && layer.layout['text-field'];
    if (label && JSON.stringify(label).indexOf('name') !== -1) maplibreMap.setLayoutProperty(layer.id, 'text-field', englishName);
  });
});
var reloadControl = L.Control.extend({
  options: { position: 'topright' },
  onAdd: function () {
    var container = L.DomUtil.create('div', 'leaflet-bar leaflet-control');
    var button = L.DomUtil.create('a', '', container);
    button.href = '#';
    button.style.cssText = 'padding:4px;width:70px;cursor:pointer';
    button.textContent = 'Reset Map';
    L.DomEvent.disableClickPropagation(container);
    L.DomEvent.on(button, 'click', function (event) {
      L.DomEvent.preventDefault(event);
      if (pendingRequest) pendingRequest.abort();
      selectedPoint = null;
      selectedArea = null;
      selectedAreaLevel = null;
      clearAreaOutlines();
      setAreaBoundaryCredit(null);
      document.getElementById('areaparents').hidden = true;
      document.getElementById('areaparents').textContent = '';
      shapeCorners = [];
      shapeFinished = false;
      document.getElementById('finishshape').disabled = true;
      CirclesLayer.clearLayers();
      map.setView([20, 0], 2);
      lastResult = null;
      renderResult();
      document.getElementById('table').textContent = '';
      document.getElementById('status').textContent = pickingArea ? 'Click the map to pick an area.' : drawingShape ? 'Click the map to add corners.' : 'Click on the map to calculate.';
      history.replaceState({}, '', location.pathname + (mode === 'population' ? '' : '?mode=' + mode));
    });
    return container;
  }
});
map.addControl(new reloadControl());
var methodologyNote = L.control({ position: 'bottomleft' });
methodologyNote.onAdd = function () {
  var note = L.DomUtil.create('div', 'leaflet-control methodology-note');
  note.innerHTML = '<a href="${SOURCE_REPOSITORY}/blob/main/docs/methodology.md">Plz read the methodology b4 posting a screenshot on Twitter pwning me</a>';
  L.DomEvent.disableClickPropagation(note);
  return note;
};
methodologyNote.addTo(map);
// On phones the map takes whatever height is left, which changes when the row of areas
// appears; tell Leaflet, and keep a circle fully in view.
new ResizeObserver(function () {
  map.invalidateSize();
  if (!pickingArea && !drawingShape && CirclesLayer.getLayers().length && !map.getBounds().contains(CirclesLayer.getBounds())) {
    map.fitBounds(CirclesLayer.getBounds());
  }
}).observe(document.getElementById('map'));
function drawcircles(latitude, longitude, zoom) {
  CirclesLayer.clearLayers();
  L.circle([latitude, longitude], { radius: 1000 * Number(range.value) }).addTo(CirclesLayer);
  // A shared link's zoom, but never closer than shows the whole circle on this screen.
  // A map with no size yet (a background tab) cannot say what fits, so it keeps the link's zoom.
  if (zoom !== undefined) map.setView([latitude, longitude], map.getSize().x ? Math.min(zoom, map.getBoundsZoom(CirclesLayer.getBounds())) : zoom);
  else map.fitBounds(CirclesLayer.getBounds());
}
async function requestData(latitude, longitude) {
  if (pendingRequest) pendingRequest.abort();
  var controller = new AbortController();
  pendingRequest = controller;
  lastResult = null;
  renderResult();
  document.getElementById('table').textContent = '';
  document.getElementById('status').textContent = 'Calculating…';
  var params = new URLSearchParams({ lat: latitude.toFixed(5), long: longitude.toFixed(5), distance_km: range.value, zoom: map.getZoom() });
  if (mode !== 'population') params.set('mode', mode);
  history.replaceState({}, '', '?' + params);
  try {
    var response = await fetch('/api/circle?' + params, { signal: controller.signal });
    if (!response.ok) throw new Error(await response.text());
    var result = await response.json();
    lastResult = result;
    renderResult();
    document.getElementById('status').textContent = '';
  } catch (error) {
    if (error.name !== 'AbortError') document.getElementById('status').textContent = 'Could not calculate: ' + error.message;
  }
}
map.on('click', function (event) {
  if (pickingArea) {
    pickAreaAt(event.latlng.lat, event.latlng.wrap().lng);
    return;
  }
  if (drawingShape) {
    addShapeCorner([event.latlng.lat, Math.max(-180, Math.min(180, event.latlng.wrap().lng))]);
    return;
  }
  selectedPoint = [event.latlng.lat, Math.max(-180, Math.min(180, event.latlng.wrap().lng))];
  drawcircles(selectedPoint[0], selectedPoint[1]);
  requestData(selectedPoint[0], selectedPoint[1]);
  showAreasAroundCircle(selectedPoint[0], selectedPoint[1]);
});
map.on('zoomend', function () {
  var url = new URL(location.href);
  if (url.searchParams.has('lat') || url.searchParams.has('shape') || url.searchParams.has('area')) {
    url.searchParams.set('zoom', map.getZoom());
    history.replaceState({}, '', url);
  }
});
range.addEventListener('input', function () { document.getElementById('rangelabel').textContent = range.value; });
range.addEventListener('change', function () {
  if (selectedPoint) {
    drawcircles(selectedPoint[0], selectedPoint[1]);
    requestData(selectedPoint[0], selectedPoint[1]);
  }
});
// Shapes: click corners, then Finish shape. The link keeps the corners as shape=lat,long;lat,long;...
var drawingShape = false;
var shapeCorners = [];
var shapeFinished = false;
var MAXIMUM_SHAPE_CORNERS = 100;
function pointInAreaRing(longitude, latitude, ring) {
  var inside = false;
  for (var current = 0, previous = ring.length - 1; current < ring.length; previous = current++) {
    var a = ring[current], b = ring[previous];
    if ((a[1] > latitude) !== (b[1] > latitude) && longitude < (b[0] - a[0]) * (latitude - a[1]) / (b[1] - a[1]) + a[0]) inside = !inside;
  }
  return inside;
}
function areaContainsPoint(area, longitude, latitude) {
  var polygons = area.geometry.type === 'Polygon' ? [area.geometry.coordinates] : area.geometry.coordinates;
  return polygons.some(function (polygon) {
    return pointInAreaRing(longitude, latitude, polygon[0]) && !polygon.slice(1).some(function (hole) {
      return pointInAreaRing(longitude, latitude, hole);
    });
  });
}
async function loadAreaFile(path, signal, missingOkay) {
  if (areaFileCache.has(path)) return areaFileCache.get(path).data;
  var response = await fetch(areaFilesBase + path, { signal: signal });
  if (response.status === 404 && missingOkay) return null;
  if (!response.ok) throw new Error('Could not load area data (' + response.status + ').');
  var text = path.endsWith('.gz')
    ? await new Response(response.body.pipeThrough(new DecompressionStream('gzip'))).text()
    : await response.text();
  var data = JSON.parse(text), bytes = text.length * 2;
  while (areaFileCache.size && (areaFileCache.size >= 64 || areaFileCacheBytes + bytes > 64 * 1024 * 1024)) {
    var oldest = areaFileCache.keys().next().value;
    areaFileCacheBytes -= areaFileCache.get(oldest).bytes;
    areaFileCache.delete(oldest);
  }
  if (bytes <= 64 * 1024 * 1024) {
    areaFileCache.set(path, { data: data, bytes: bytes });
    areaFileCacheBytes += bytes;
  }
  return data;
}
async function loadNamedArea(reference, signal) {
  var file = await loadAreaFile(reference.file, signal);
  return file.areas[reference.id];
}
// The census names New York City's boroughs by their county names; people know them as boroughs.
var NEW_YORK_BOROUGHS = { 'us-county-36061': 'Manhattan', 'us-county-36047': 'Brooklyn', 'us-county-36081': 'Queens', 'us-county-36005': 'The Bronx', 'us-county-36085': 'Staten Island' };
function areaDisplayName(area) {
  return NEW_YORK_BOROUGHS[area.id] ? NEW_YORK_BOROUGHS[area.id] + ' (' + area.name + ')' : area.name;
}
// The level shown after a name, or nothing when the name already says it ("Cook County").
function areaLevelName(reference) {
  if (reference.level === 'county' && / County$/.test(reference.name)) return '';
  return { lau: 'municipality', place: 'city', county: 'county', state: 'state', nuts3: 'NUTS 3', nuts2: 'NUTS 2', nuts1: 'NUTS 1' }[reference.level] || '';
}
function areaLevelRank(level) {
  return { lau: 0, place: 0, nuts3: 1, county: 1, nuts2: 2, state: 2, nuts1: 3, country: 4 }[level];
}
async function findNamedAreasAt(latitude, longitude, signal) {
  var manifest = await loadAreaFile('manifest.json', signal);
  var degrees = manifest.tile_degrees;
  var path = 'tiles/' + (Math.floor(longitude / degrees) * degrees) + '_' + (Math.floor(latitude / degrees) * degrees) + '.json.gz';
  var tile = await loadAreaFile(path, signal, true);
  var matches = tile ? tile.features.filter(function (feature) { return areaContainsPoint(feature, longitude, latitude); }) : [];
  matches.sort(function (a, b) {
    return (a.properties.km2 || 0) - (b.properties.km2 || 0) || areaLevelRank(a.properties.level) - areaLevelRank(b.properties.level);
  });
  return matches.map(function (feature) { return feature.properties; });
}
function chooseNamedArea(references, level, linkedId) {
  return references.find(function (reference) { return reference.id === linkedId; }) ||
    references.find(function (reference) { return reference.level === level; }) ||
    references.find(function (reference) { return areaLevelRank(reference.level) >= areaLevelRank(level); }) || references[0];
}
function preferredAreaLevel(previous, reference, explicitChoice) {
  return explicitChoice || !previous ? reference.level : previous;
}
function mainAreaBounds(geometry) {
  var polygons = geometry.type === 'Polygon' ? [geometry.coordinates] : geometry.coordinates;
  var parts = polygons.map(function (polygon) {
    var ring = polygon[0], area = 0, bounds = [Infinity, Infinity, -Infinity, -Infinity];
    ring.forEach(function (coordinate, index) {
      var next = ring[(index + 1) % ring.length];
      area += coordinate[0] * next[1] - next[0] * coordinate[1];
      bounds[0] = Math.min(bounds[0], coordinate[0]); bounds[1] = Math.min(bounds[1], coordinate[1]);
      bounds[2] = Math.max(bounds[2], coordinate[0]); bounds[3] = Math.max(bounds[3], coordinate[1]);
    });
    return { area: Math.abs(area), bounds: bounds };
  }).sort(function (a, b) { return b.area - a.area; });
  var main = parts[0].bounds, longitudeScale = Math.cos((main[1] + main[3]) / 2 * Math.PI / 180);
  var nearby = Math.hypot((main[2] - main[0]) * longitudeScale, main[3] - main[1]) / 4;
  var result = main.slice();
  parts.slice(1).forEach(function (part) {
    var bounds = part.bounds;
    var gap = Math.hypot(Math.max(main[0] - bounds[2], bounds[0] - main[2], 0) * longitudeScale,
      Math.max(main[1] - bounds[3], bounds[1] - main[3], 0));
    if (gap <= nearby) {
      result[0] = Math.min(result[0], bounds[0]); result[1] = Math.min(result[1], bounds[1]);
      result[2] = Math.max(result[2], bounds[2]); result[3] = Math.max(result[3], bounds[3]);
    }
  });
  return result;
}
function planAreaOutlines(index, bounds, level) {
  var levels = Object.keys(index.levels).filter(function (candidate) { return areaLevelRank(candidate) === areaLevelRank(level || 'lau'); });
  var degrees = index.tile_degrees, files = [], count = 0;
  levels.forEach(function (candidate) {
    Object.keys(index.levels[candidate]).forEach(function (key) {
      var coordinate = key.split('_').map(Number);
      if (coordinate[0] >= bounds[2] || coordinate[0] + degrees <= bounds[0] || coordinate[1] >= bounds[3] || coordinate[1] + degrees <= bounds[1]) return;
      var tile = index.levels[candidate][key];
      files.push(tile.file); count += tile.count;
    });
  });
  return { files: files.length > 64 || count > 1200 ? [] : files, count: count, skipped: files.length > 64 || count > 1200 };
}
function areaOutlineStyle(id, hoveredId) {
  return { pane: 'areaOutlines', color: '#183551', weight: id === hoveredId ? 2.5 : 1, opacity: id === hoveredId ? 0.9 : 0.45, dashArray: id === hoveredId ? null : '4 3', interactive: false };
}
function showAreaControls() {
  showShapeControls(false);
  pickingArea = true;
  document.getElementById('circlecontrols').hidden = true;
  document.getElementById('areacontrols').hidden = false;
  document.getElementById('status').textContent = 'Click the map to pick an area.';
  renderResult();
  scheduleAreaOutlines();
}
function clearAreaOutlines() {
  if (pendingAreaOutlines) pendingAreaOutlines.abort();
  clearTimeout(areaOutlineTimer);
  areaOutlinesLayer.clearLayers();
  areaHitsLayer.clearLayers();
  hoveredAreaId = null;
  viewportHasGisco = false;
  setAreaBoundaryCredit(selectedArea);
  document.getElementById('areaoutlinestatus').hidden = true;
}
function highlightAreaOutline(id) {
  hoveredAreaId = id;
  areaOutlinesLayer.eachLayer(function (collection) {
    collection.setStyle(function (feature) { return areaOutlineStyle(feature.properties.id, id); });
  });
}
function scheduleAreaOutlines() {
  clearTimeout(areaOutlineTimer);
  if (pickingArea) areaOutlineTimer = setTimeout(refreshAreaOutlines, 120);
}
async function refreshAreaOutlines() {
  if (!pickingArea) return;
  if (pendingAreaOutlines) pendingAreaOutlines.abort();
  var controller = new AbortController();
  pendingAreaOutlines = controller;
  var status = document.getElementById('areaoutlinestatus');
  try {
    var manifest = await loadAreaFile('manifest.json', controller.signal);
    var index = await loadAreaFile(manifest.viewport.index, controller.signal);
    var view = map.getBounds();
    var plan = planAreaOutlines(index, [view.getWest(), view.getSouth(), view.getEast(), view.getNorth()], selectedArea ? selectedArea.level : selectedAreaLevel);
    if (controller.signal.aborted) return;
    areaOutlinesLayer.clearLayers(); areaHitsLayer.clearLayers(); hoveredAreaId = null;
    viewportHasGisco = false;
    setAreaBoundaryCredit(selectedArea);
    status.hidden = !plan.skipped;
    status.textContent = plan.skipped ? 'Zoom in to see area outlines.' : '';
    if (plan.skipped) return;
    var shards = await Promise.all(plan.files.map(function (file) { return loadAreaFile(file, controller.signal); }));
    if (controller.signal.aborted || !pickingArea) return;
    viewportHasGisco = shards.some(function (shard) {
      return shard.features.some(function (feature) { return feature.properties.source === 'gisco'; });
    });
    setAreaBoundaryCredit(selectedArea);
    shards.forEach(function (shard) {
      L.geoJSON(shard.outlines, {
        pane: 'areaOutlines', renderer: areaOutlineRenderer, interactive: false,
        style: function (feature) { return areaOutlineStyle(feature.properties.id, hoveredAreaId); },
      }).addTo(areaOutlinesLayer);
      L.geoJSON(shard, {
        pane: 'areaHits', renderer: areaHitRenderer, style: { stroke: false, fillOpacity: 0 },
        onEachFeature: function (feature, layer) {
          layer.on('mouseover', function () { highlightAreaOutline(feature.properties.id); });
          layer.on('mouseout', function () { highlightAreaOutline(null); });
        },
      }).addTo(areaHitsLayer);
    });
  } catch (error) {
    if (error.name !== 'AbortError') {
      status.hidden = false;
      status.textContent = 'Area outlines could not load. Click the map to pick an area.';
    }
  }
}
map.on('moveend', scheduleAreaOutlines);
function setAreaBoundaryCredit(area) {
  if (areaBoundaryCredit) map.attributionControl.removeAttribution(areaBoundaryCredit);
  areaBoundaryCredit = (area && area.source === 'gisco') || viewportHasGisco ? '&copy; EuroGeographics for the administrative boundaries. Source: Eurostat' : '';
  if (areaBoundaryCredit) map.attributionControl.addAttribution(areaBoundaryCredit);
}
function areaLink(id) {
  var link = new URLSearchParams({ area: id, areaLat: areaClick[0].toFixed(5), areaLong: areaClick[1].toFixed(5), zoom: map.getZoom() });
  if (mode !== 'population') link.set('mode', mode);
  return '?' + link;
}
function renderAreaLinks() {
  var navigation = document.getElementById('areaparents');
  navigation.textContent = '';
  navigation.hidden = !areaTrail.length;
  if (!pickingArea) {
    var prefix = document.createElement('small');
    prefix.textContent = 'Areas here: ';
    navigation.appendChild(prefix);
  }
  areaTrail.forEach(function (reference, index) {
    if (index) {
      var separator = document.createElement('span');
      separator.className = 'area-separator';
      separator.textContent = ' › ';
      navigation.appendChild(separator);
    }
    var link = document.createElement('a');
    link.textContent = areaDisplayName(reference);
    link.href = areaLink(reference.id);
    if (selectedArea && reference.id === selectedArea.id) link.setAttribute('aria-current', 'true');
    link.addEventListener('click', function (event) {
      event.preventDefault();
      if (!pickingArea) {
        var trail = areaTrail, click = areaClick;
        showAreaControls();
        areaTrail = trail;
        areaClick = click;
      }
      selectNamedArea(reference);
    });
    var levelName = areaLevelName(reference);
    if (levelName) {
      var label = document.createElement('small');
      label.textContent = levelName;
      link.appendChild(label);
    }
    navigation.appendChild(link);
  });
}
async function selectNamedArea(reference, controller) {
  var explicitChoice = !controller;
  if (!controller) {
    if (pendingRequest) pendingRequest.abort();
    controller = new AbortController();
    pendingRequest = controller;
  }
  lastResult = null;
  renderResult();
  document.getElementById('status').textContent = 'Loading area…';
  try {
    var area = await loadNamedArea(reference, controller.signal);
    if (controller.signal.aborted) return;
    selectedArea = area;
    selectedAreaLevel = preferredAreaLevel(selectedAreaLevel, reference, explicitChoice);
    setAreaBoundaryCredit(area);
    CirclesLayer.clearLayers();
    L.geoJSON(area.geometry, { interactive: false }).addTo(CirclesLayer);
    var mainBounds = mainAreaBounds(area.geometry);
    var bounds = L.latLngBounds([mainBounds[1], mainBounds[0]], [mainBounds[3], mainBounds[2]]);
    var size = map.getSize(), side = Math.min(size.x, size.y);
    // A tab opened in the background has no size yet; fall back to the zoom the link was shared at.
    if (side > 0) map.fitBounds(bounds, { padding: L.point((size.x - side) / 2 + 24, (size.y - side) / 2 + 24) });
    else map.setView(bounds.getCenter(), linkedAreaZoom !== null ? linkedAreaZoom : 10);
    linkedAreaZoom = null;
    var centre = bounds.getCenter();
    selectedPoint = [centre.lat, centre.lng];
    lastResult = Object.assign({}, area.totals, {
      area_name: areaDisplayName(area), cumulative: [],
      gdp_per_head: area.totals.population > 0 ? area.totals.gdp / area.totals.population : null,
    });
    history.replaceState({}, '', areaLink(area.id));
    renderAreaLinks();
    loadAreaTrailTotals().catch(function (error) { console.warn('Totals for the larger areas could not load', error); });
    renderResult();
    document.getElementById('status').textContent = '';
    scheduleAreaOutlines();
  } catch (error) {
    if (error.name !== 'AbortError') document.getElementById('status').textContent = 'Could not load the area: ' + error.message;
  }
}
var circleAreasRequest = null;
async function showAreasAroundCircle(latitude, longitude) {
  if (circleAreasRequest) circleAreasRequest.abort();
  var controller = new AbortController();
  circleAreasRequest = controller;
  document.getElementById('areaparents').hidden = true;
  try {
    var references = await findNamedAreasAt(latitude, longitude, controller.signal);
    if (controller.signal.aborted || pickingArea || drawingShape) return;
    areaClick = [latitude, longitude];
    areaTrail = references;
    renderAreaLinks();
  } catch (error) {
    if (error.name !== 'AbortError') console.warn('Areas for the circle could not load', error);
  }
}
async function pickAreaAt(latitude, longitude, linkedId) {
  if (pendingRequest) pendingRequest.abort();
  var controller = new AbortController();
  pendingRequest = controller;
  areaClick = [latitude, longitude];
  areaTrail = [];
  selectedArea = null;
  setAreaBoundaryCredit(null);
  lastResult = null;
  CirclesLayer.clearLayers();
  document.getElementById('areaparents').hidden = true;
  renderResult();
  document.getElementById('status').textContent = 'Finding an area…';
  try {
    areaTrail = await findNamedAreasAt(latitude, longitude, controller.signal);
    if (controller.signal.aborted) return;
    if (!areaTrail.length) {
      document.getElementById('status').textContent = 'No named area is available here. Try a point in Europe or the United States.';
      return;
    }
    var reference = chooseNamedArea(areaTrail, selectedAreaLevel, linkedId);
    await selectNamedArea(reference, controller);
  } catch (error) {
    if (error.name !== 'AbortError') document.getElementById('status').textContent = 'Could not find an area: ' + error.message;
  }
}
function showShapeControls(showShape) {
  pickingArea = false;
  clearAreaOutlines();
  selectedAreaLevel = null;
  selectedArea = null;
  setAreaBoundaryCredit(null);
  areaTrail = [];
  document.getElementById('areacontrols').hidden = true;
  document.getElementById('areaparents').hidden = true;
  document.getElementById('areaparents').textContent = '';
  drawingShape = showShape;
  document.getElementById('circlecontrols').hidden = showShape;
  document.getElementById('shapecontrols').hidden = !showShape;
  if (pendingRequest) pendingRequest.abort();
  selectedPoint = null;
  shapeCorners = [];
  shapeFinished = false;
  document.getElementById('finishshape').disabled = true;
  CirclesLayer.clearLayers();
  lastResult = null;
  renderResult();
  document.getElementById('status').textContent = showShape ? 'Click the map to add corners.' : 'Click on the map to calculate.';
  history.replaceState({}, '', location.pathname + (mode === 'population' ? '' : '?mode=' + mode));
}
function drawShapeCorners() {
  CirclesLayer.clearLayers();
  if (shapeFinished) {
    L.polygon(shapeCorners).addTo(CirclesLayer);
    return;
  }
  if (shapeCorners.length > 1) L.polyline(shapeCorners, { dashArray: '6 6' }).addTo(CirclesLayer);
  shapeCorners.forEach(function (corner) { L.circleMarker(corner, { radius: 4 }).addTo(CirclesLayer); });
}
function addShapeCorner(corner) {
  if (shapeFinished) {
    shapeCorners = [];
    shapeFinished = false;
    lastResult = null;
    renderResult();
  }
  if (shapeCorners.length >= MAXIMUM_SHAPE_CORNERS) return;
  shapeCorners.push(corner);
  document.getElementById('finishshape').disabled = shapeCorners.length < 3;
  document.getElementById('status').textContent = shapeCorners.length < 3 ? 'Click the map to add corners.' : 'Add more corners or finish the shape.';
  drawShapeCorners();
}
async function finishShape() {
  if (shapeCorners.length < 3) return;
  shapeFinished = true;
  document.getElementById('finishshape').disabled = true;
  drawShapeCorners();
  selectedPoint = CirclesLayer.getBounds().getCenter();
  selectedPoint = [selectedPoint.lat, selectedPoint.lng];
  if (pendingRequest) pendingRequest.abort();
  var controller = new AbortController();
  pendingRequest = controller;
  lastResult = null;
  renderResult();
  document.getElementById('status').textContent = 'Calculating…';
  var corners = shapeCorners.map(function (corner) { return corner[0].toFixed(5) + ',' + corner[1].toFixed(5); }).join(';');
  var link = new URLSearchParams({ shape: corners, zoom: map.getZoom() });
  if (mode !== 'population') link.set('mode', mode);
  history.replaceState({}, '', '?' + link);
  try {
    var response = await fetch('/api/shape?' + new URLSearchParams({ points: corners }), { signal: controller.signal });
    if (!response.ok) throw new Error(await response.text());
    lastResult = await response.json();
    renderResult();
    document.getElementById('status').textContent = '';
  } catch (error) {
    if (error.name !== 'AbortError') document.getElementById('status').textContent = 'Could not calculate: ' + error.message;
  }
}
document.getElementById('drawshape').addEventListener('click', function () { showShapeControls(true); });
document.getElementById('backtocircle').addEventListener('click', function () { showShapeControls(false); });
document.getElementById('pickarea').addEventListener('click', showAreaControls);
document.getElementById('areabacktocircle').addEventListener('click', function () { showShapeControls(false); });
document.getElementById('finishshape').addEventListener('click', finishShape);
function useMyLocation() {
  var status = document.getElementById('status');
  if (!navigator.geolocation) {
    status.textContent = 'This browser cannot share its location.';
    return;
  }
  status.textContent = 'Asking for your location. moneymap rounds it to about 1 km and never stores it.';
  navigator.geolocation.getCurrentPosition(function (position) {
    var latitude = Math.round(position.coords.latitude * 100) / 100;
    var longitude = Math.round(position.coords.longitude * 100) / 100;
    if (pickingArea) {
      map.setView([latitude, longitude], 11);
      pickAreaAt(latitude, longitude);
      return;
    }
    selectedPoint = [latitude, longitude];
    drawcircles(latitude, longitude);
    requestData(latitude, longitude);
    showAreasAroundCircle(latitude, longitude);
  }, function (error) {
    status.textContent = 'Could not get your location: ' + error.message;
  }, { timeout: 15000, maximumAge: 600000 });
}
document.querySelectorAll('.use-location').forEach(function (button) { button.addEventListener('click', useMyLocation); });
if (params.has('area') && params.has('areaLat') && params.has('areaLong')) {
  if (params.has('zoom') && Number.isFinite(Number(params.get('zoom')))) linkedAreaZoom = Number(params.get('zoom'));
  var areaLatitude = Number(params.get('areaLat')), areaLongitude = Number(params.get('areaLong'));
  if (Number.isFinite(areaLatitude) && Math.abs(areaLatitude) <= 90 && Number.isFinite(areaLongitude) && Math.abs(areaLongitude) <= 180) {
    showAreaControls();
    pickAreaAt(areaLatitude, areaLongitude, params.get('area'));
  }
}
if (params.has('shape')) {
  var linkedCorners = params.get('shape').split(';').map(function (pair) { return pair.split(',').map(Number); });
  if (linkedCorners.length >= 3 && linkedCorners.every(function (corner) { return corner.length === 2 && corner.every(Number.isFinite); })) {
    showShapeControls(true);
    linkedCorners.forEach(addShapeCorner);
    map.fitBounds(L.latLngBounds(linkedCorners));
    if (params.has('zoom') && Number.isFinite(Number(params.get('zoom')))) map.setZoom(Number(params.get('zoom')));
    finishShape();
  }
}
if (['lat', 'long', 'distance_km'].every(function (name) { return params.has(name) && params.get(name).trim() !== ''; })) {
  var latitude = Number(params.get('lat'));
  var longitude = Number(params.get('long'));
  var radius = Number(params.get('distance_km'));
  var zoom = params.has('zoom') ? Number(params.get('zoom')) : undefined;
  if (Number.isFinite(latitude) && Math.abs(latitude) <= 90 && Number.isFinite(longitude) && Math.abs(longitude) <= 180 && Number.isFinite(radius) && radius >= 3 && radius <= 100) {
    range.value = radius;
    document.getElementById('rangelabel').textContent = range.value;
    selectedPoint = [latitude, longitude];
    drawcircles(latitude, longitude, Number.isFinite(zoom) ? zoom : undefined);
    requestData(latitude, longitude);
    showAreasAroundCircle(latitude, longitude);
  }
}
</script>
</body>
</html>`;
