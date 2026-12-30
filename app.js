import OpeningHours from 'https://cdn.jsdelivr.net/npm/opening_hours@3.17.0/+esm';

const KLCC = { lat: 3.1579, lon: 101.7116 };
const SERVERS = ['https://overpass-api.de/api/interpreter', 'https://overpass.private.coffee/api/interpreter'];
const PAGE = 60;
const SOON_MS = 45 * 60e3;
const COLORS = { open: '#0b7a4b', soon: '#b45309', closed: '#a3342c', unknown: '#7d888f' };

// Chaque catégorie : tag OpenStreetMap -> valeurs. Pour en ajouter une, il suffit d'une ligne.
const CATS = {
  manger: { label: 'Manger', tags: { amenity: ['restaurant', 'fast_food', 'food_court'] } },
  cafe: { label: 'Cafés', tags: { amenity: ['cafe'] } },
  sortir: { label: 'Bars et clubs', tags: { amenity: ['bar', 'pub', 'nightclub'] } },
  visiter: { label: 'Visiter', tags: { tourism: ['attraction', 'museum', 'gallery', 'viewpoint', 'zoo', 'aquarium', 'theme_park'], amenity: ['theatre', 'arts_centre'] } },
  loisirs: { label: 'Loisirs', tags: { amenity: ['cinema'], leisure: ['bowling_alley', 'amusement_arcade', 'escape_game', 'sports_centre', 'water_park'] } },
  nature: { label: 'Parcs', tags: { leisure: ['park', 'garden'] } },
  shopping: { label: 'Shopping', tags: { shop: ['mall', 'department_store'], amenity: ['marketplace'] } },
};

const $ = id => document.getElementById(id);
const state = { center: KLCC, label: 'KLCC', isUser: false, places: [], cat: null, shown: PAGE, request: 0 };
const cache = new Map();

const map = L.map('map', { preferCanvas: true }).setView([KLCC.lat, KLCC.lon], 15);
L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
  maxZoom: 19, attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
}).addTo(map);
const markers = L.layerGroup().addTo(map);
const area = L.layerGroup().addTo(map);

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function categoryOf(tags) {
  return Object.keys(CATS).find(id => Object.entries(CATS[id].tags).some(([k, values]) => values.includes(tags[k])));
}

function buildQuery({ lat, lon }, radius) {
  const values = {};
  for (const { tags } of Object.values(CATS))
    for (const [k, v] of Object.entries(tags)) (values[k] ??= []).push(...v);
  const parts = Object.entries(values).map(([k, v]) => `nwr(around:${radius},${lat},${lon})[name][${k}~"^(${v.join('|')})$"];`);
  return `[out:json][timeout:25];(${parts.join('')});out center tags;`;
}

async function fetchPlaces(center, radius) {
  // Position arrondie à ~100 m : suffisant pour chercher, plus discret, et réutilisable en cache.
  const rounded = { lat: center.lat.toFixed(3), lon: center.lon.toFixed(3) };
  const key = `${rounded.lat},${rounded.lon},${radius}`;
  if (cache.has(key)) return cache.get(key);
  for (const url of SERVERS) {
    try {
      const res = await fetch(url, { method: 'POST', body: new URLSearchParams({ data: buildQuery(rounded, radius) }), signal: AbortSignal.timeout(30000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (data.remark) throw new Error(data.remark);
      const places = data.elements.map(toPlace).filter(Boolean);
      cache.set(key, places);
      return places;
    } catch (error) { console.warn(url, error); }
  }
  throw new Error('Aucun serveur disponible');
}

// La bibliothèque n'a pas les jours fériés malaisiens : on retire ces règles (PH) et on le signale.
function withoutHolidays(text) {
  return text.replace(/,\s*PH\b/g, '').replace(/\bPH\s*,\s*/g, '').replace(/(^|;)\s*PH\b[^;]*/g, '').replace(/^\s*;\s*/, '');
}

function toPlace(e) {
  const lat = e.lat ?? e.center?.lat, lon = e.lon ?? e.center?.lon;
  const cat = categoryOf(e.tags);
  if (lat == null || !cat) return null;
  let hours = null, holidayNote = false;
  if (e.tags.opening_hours) {
    const malaysia = lat > 0.8 && lat < 7.5 && lon > 99.5 && lon < 119.5;
    try {
      const raw = e.tags.opening_hours, text = malaysia ? withoutHolidays(raw) : raw;
      holidayNote = text !== raw;
      hours = new OpeningHours(text, { lat, lon, address: malaysia ? { country_code: 'my', state: 'Kuala Lumpur' } : {} });
    } catch { /* horaires mal saisis : traités comme inconnus */ }
  }
  const site = e.tags.website || e.tags['contact:website'];
  return { name: e.tags.name, lat, lon, cat, hours, holidayNote, site: /^https?:\/\//i.test(site) ? site : null };
}

function clock(date) {
  return date.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
}
function at(date, now) {
  const near = date.toDateString() === now.toDateString() || date - now < 12 * 36e5;
  return near ? `à ${clock(date)}` : `${date.toLocaleDateString('fr-FR', { weekday: 'long' })} à ${clock(date)}`;
}

// Heure du téléphone/ordinateur : juste quand on cherche là où on se trouve.
function statusOf(place, now) {
  try {
    if (!place.hours || place.hours.getUnknown(now)) return { key: 'unknown', text: 'Horaires inconnus' };
    const next = place.hours.getNextChange(now);
    if (!place.hours.getState(now)) return { key: 'closed', text: next ? `Fermé, ouvre ${at(next, now)}` : 'Fermé' };
    if (!next || next - now > 7 * 864e5) return { key: 'open', text: 'Ouvert en continu' };
    if (next - now <= SOON_MS) return { key: 'soon', text: `Ferme bientôt, ${at(next, now)}` };
    return { key: 'open', text: `Ouvert, ferme ${at(next, now)}` };
  } catch { return { key: 'unknown', text: 'Horaires inconnus' }; }
}

function meters(a, b) { return map.distance([a.lat, a.lon], [b.lat, b.lon]); }
function distanceText(m) {
  return m < 1000 ? `${Math.round(m / 10) * 10} m` : `${(m / 1000).toFixed(1).replace('.', ',')} km`;
}

function details(place) {
  const box = el('div');
  const meta = el('div', 'meta', `${CATS[place.cat].label}, à ${distanceText(place.distance)}`);
  const links = el('div');
  const add = (text, href) => { const a = el('a', '', text); a.href = href; a.target = '_blank'; a.rel = 'noopener noreferrer'; links.append(a); };
  add('Itinéraire', `https://www.google.com/maps/dir/?api=1&destination=${place.lat},${place.lon}`);
  if (place.site) add('Site web', place.site);
  box.append(el('div', `state ${place.status.key}`, place.status.text), meta);
  if (place.holidayNote && place.status.key !== 'unknown') box.append(el('div', 'meta', 'Horaires différents possibles les jours fériés'));
  box.append(links);
  return box;
}

function render() {
  const now = new Date();
  const mode = $('mode').value;
  const all = state.places.map(p => ({ ...p, status: statusOf(p, now), distance: meters(state.center, p) }))
    .filter(p => !state.cat || p.cat === state.cat).sort((a, b) => a.distance - b.distance);
  const isOpen = p => p.status.key === 'open' || p.status.key === 'soon';
  const visible = all.filter(p => mode === 'all' || isOpen(p) || (mode === 'maybe' && p.status.key === 'unknown'));
  const openCount = all.filter(isOpen).length, unknownCount = all.filter(p => p.status.key === 'unknown').length;

  $('title').textContent = state.isUser ? 'Ouvert autour de moi' : `Ouvert autour de ${state.label}`;
  $('status').textContent = `À ${clock(now)} : ${openCount} ouverts, ${unknownCount} sans horaires connus`;

  markers.clearLayers();
  $('list').replaceChildren();
  visible.forEach((place, i) => {
    const marker = L.circleMarker([place.lat, place.lon], { radius: 7, color: '#fff', weight: 2, fillColor: COLORS[place.status.key], fillOpacity: 1 })
      .bindPopup(() => { const box = details(place); box.prepend(el('strong', '', place.name)); return box; }).addTo(markers);
    if (i >= state.shown) return;
    const item = el('li'), name = el('button', 'name', place.name);
    name.type = 'button';
    name.onclick = () => { map.setView([place.lat, place.lon], Math.max(map.getZoom(), 17)); marker.openPopup(); };
    item.append(name, details(place));
    $('list').append(item);
  });
  if (!visible.length) $('list').append(el('li', 'meta', unknownCount && mode === 'open'
    ? 'Aucun lieu confirmé ouvert ici. Essaie « Ouverts + horaires inconnus ».' : 'Aucun lieu trouvé. Élargis le rayon ou change de catégorie.'));
  $('more').hidden = visible.length <= state.shown;
}

async function search(center, label, isUser = false) {
  const request = ++state.request, radius = Number($('radius').value);
  Object.assign(state, { center, label, isUser, places: [], shown: PAGE });
  $('here').hidden = true;
  $('more').hidden = true;
  $('title').textContent = isUser ? 'Ouvert autour de moi' : `Ouvert autour de ${label}`;
  $('status').textContent = 'Recherche des lieux…';
  $('list').replaceChildren();
  markers.clearLayers();
  area.clearLayers();
  const circle = L.circle([center.lat, center.lon], { radius, color: '#17231f', weight: 1.5, fillOpacity: .04, interactive: false }).addTo(area);
  L.circleMarker([center.lat, center.lon], { radius: 8, color: '#fff', weight: 3, fillColor: '#2684ff', fillOpacity: 1, interactive: false }).addTo(area);
  map.fitBounds(circle.getBounds(), { animate: false });
  try {
    const places = await fetchPlaces(center, radius);
    if (request !== state.request) return;
    state.places = places;
    render();
  } catch {
    if (request !== state.request) return;
    $('status').textContent = 'Les données OpenStreetMap ne répondent pas.';
    const retry = el('button', '', 'Réessayer');
    retry.type = 'button';
    retry.onclick = () => search(center, label, isUser);
    $('list').replaceChildren(retry);
  }
}

for (const [id, label] of [[null, 'Tout'], ...Object.entries(CATS).map(([id, c]) => [id, c.label])]) {
  const chip = el('button', '', label);
  chip.type = 'button';
  chip.setAttribute('aria-pressed', id === null);
  chip.onclick = () => {
    state.cat = id; state.shown = PAGE;
    for (const other of $('cats').children) other.setAttribute('aria-pressed', other === chip);
    if (state.places.length) render();
  };
  $('cats').append(chip);
}
$('mode').onchange = () => { state.shown = PAGE; if (state.places.length) render(); };
$('radius').onchange = () => search(state.center, state.label, state.isUser);
$('more').onclick = () => { state.shown += PAGE; render(); };
$('here').onclick = () => { const c = map.getCenter(); search({ lat: c.lat, lon: c.lng }, 'ce point'); };
map.on('dragend', () => { $('here').hidden = false; });
$('locate').onclick = () => {
  const button = $('locate');
  button.disabled = true;
  button.textContent = 'Localisation…';
  const done = () => { button.disabled = false; button.textContent = 'Ma position'; };
  navigator.geolocation.getCurrentPosition(
    ({ coords }) => { done(); search({ lat: coords.latitude, lon: coords.longitude }, 'moi', true); },
    () => { done(); $('status').textContent = 'Position indisponible. Autorise la localisation, ou déplace la carte puis cherche dans la zone.'; },
    { enableHighAccuracy: true, timeout: 10000, maximumAge: 60000 });
};
// Rafraîchit les statuts, sauf si une fiche est ouverte sur la carte.
setInterval(() => { if (state.places.length && !document.querySelector('.leaflet-popup')) render(); }, 60000);

search(KLCC, 'KLCC');
