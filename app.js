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
const state = { center: KLCC, label: 'KLCC', isUser: false, places: [], cat: null, view: 'places', events: null, eventsUpdated: null, eventsError: false, eventCat: null, shown: PAGE, request: 0 };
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

// --- Événements : events.json est généré par scripts/update_events.py, heures de Malaisie ---
const EVENT_CATS = {
  auto: { label: 'Auto', color: '#6d28a8' },
  musique: { label: 'Musique', color: '#b4235f' },
  'création': { label: 'Création', color: '#0e7490' },
  sport: { label: 'Sport', color: '#9a4a00' },
};
const TZ = 'Asia/Kuala_Lumpur', DAY = 864e5;
const dayKey = date => date.toLocaleDateString('en-CA', { timeZone: TZ });
const startOfDay = key => new Date(`${key}T00:00+08:00`);

function toEvent(e) {
  const allDay = e.start.length === 10;
  const start = allDay ? startOfDay(e.start) : new Date(e.start);
  // Sans heure de fin connue, l'événement reste affiché 6 h après son début.
  const end = allDay ? new Date(+startOfDay(e.end ?? e.start) + DAY - 1) : e.end ? new Date(e.end) : new Date(+start + 6 * 36e5);
  return { ...e, allDay, start, end, endKnown: Boolean(e.end) };
}

async function loadEvents() {
  state.eventsError = false;
  try {
    const res = await fetch('events.json', { cache: 'no-cache' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    state.events = data.events.map(toEvent);
    state.eventsUpdated = new Date(data.updated);
  } catch (error) { console.warn(error); state.eventsError = true; }
  if (state.view === 'events') { renderEvents(); fitEvents(); }
}

function eventDate(e, now) {
  const time = d => d.toLocaleTimeString('fr-FR', { timeZone: TZ, hour: '2-digit', minute: '2-digit' });
  const day = d => d.toLocaleDateString('fr-FR', { timeZone: TZ, weekday: 'short', day: 'numeric', month: 'long', ...(d - now > 300 * DAY && { year: 'numeric' }) });
  const long = e.end - e.start > DAY;
  if (long && e.start <= now) return `Jusqu’au ${day(e.end)}`;
  if (long) return `Du ${day(e.start)} au ${day(e.end)}`;
  const key = dayKey(e.start);
  const label = key === dayKey(now) ? 'Aujourd’hui' : key === dayKey(new Date(+now + DAY)) ? 'Demain' : day(e.start);
  if (e.allDay) return label;
  return `${label}, ${e.endKnown ? `${time(e.start)} à ${time(e.end)}` : `dès ${time(e.start)}`}`;
}

function eventDetails(e, now) {
  const box = el('div'), links = el('div');
  const add = (text, href) => { const a = el('a', '', text); a.href = href; a.target = '_blank'; a.rel = 'noopener noreferrer'; links.append(a); };
  const date = el('div', 'state', (e.start <= now && !e.allDay ? 'En cours. ' : '') + eventDate(e, now));
  date.style.color = EVENT_CATS[e.category].color;
  box.append(date, el('div', 'meta', `${e.type}, ${e.venue}${e.lat == null ? '' : `, à ${distanceText(meters(state.center, e))}${e.approx ? ' environ' : ''}`}`));
  if (e.repeats) box.append(el('div', 'meta', 'D’autres dates sont prévues'));
  if (e.note) box.append(el('div', '', e.note));
  add('Itinéraire', `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(e.venue)}`);
  if (e.post) add('Post de l’organisateur', e.post);
  if (e.signup) add('Inscription', e.signup);
  add('Source', e.source);
  box.append(links);
  return box;
}

function visibleEvents(now) {
  const today = +startOfDay(dayKey(now)), period = $('period').value;
  const limit = period === '' ? Infinity : today + (Number(period) + 1) * DAY;
  // Un événement déjà commencé (exposition…) est classé à la date du jour.
  const order = e => Math.max(e.start, today);
  return (state.events ?? []).filter(e => e.end > now && e.start < limit && (!state.eventCat || e.category === state.eventCat)).sort((a, b) => order(a) - order(b));
}

function renderEvents() {
  const now = new Date(), events = visibleEvents(now);
  $('title').textContent = 'Événements';
  $('more').hidden = true;
  $('list').replaceChildren();
  markers.clearLayers();
  if (!state.events) {
    $('status').textContent = state.eventsError ? 'Impossible de charger les événements.' : 'Chargement des événements…';
    if (state.eventsError) {
      const retry = el('button', '', 'Réessayer');
      retry.type = 'button';
      retry.onclick = loadEvents;
      $('list').append(retry);
    }
    return;
  }
  $('status').textContent = `${events.length} autour de Kuala Lumpur, liste du ${state.eventsUpdated.toLocaleDateString('fr-FR', { timeZone: TZ, day: 'numeric', month: 'long' })}. Vérifie la source avant de te déplacer.`;
  const groups = new Map(); // un seul point par lieu, sinon les courses de Sepang se superposent
  for (const e of events) {
    if (e.lat == null) continue; // lieu introuvable sur la carte : visible dans la liste seulement
    const key = `${e.lat},${e.lon}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(e);
  }
  const markerOf = new Map();
  for (const [key, group] of groups) {
    const marker = L.circleMarker([group[0].lat, group[0].lon], { radius: 9, color: '#fff', weight: 2, fillColor: EVENT_CATS[group[0].category].color, fillOpacity: 1 })
      .bindPopup(() => { const box = el('div'); for (const e of group) box.append(el('strong', '', e.name), eventDetails(e, now)); return box; }, { maxHeight: 220 }).addTo(markers);
    markerOf.set(key, marker);
  }
  for (const e of events.slice(0, state.shown)) {
    const item = el('li'), name = el('button', 'name', e.name);
    name.type = 'button';
    name.onclick = () => { if (e.lat == null) return; map.setView([e.lat, e.lon], 14); markerOf.get(`${e.lat},${e.lon}`).openPopup(); };
    item.append(name, eventDetails(e, now));
    $('list').append(item);
  }
  $('more').hidden = events.length <= state.shown;
  if (events.length) {
    const credit = el('li', 'meta', 'Musique, sport et création : en partie via ');
    const link = el('a', '', 'Malaysia4U');
    link.href = 'https://events.malaysia4u.com'; link.target = '_blank'; link.rel = 'noopener noreferrer';
    credit.append(link);
    $('list').append(credit);
  } else $('list').append(el('li', 'meta', 'Aucun événement recensé. Essaie une autre date ou une autre catégorie.'));
}

function fitEvents() {
  const points = visibleEvents(new Date()).filter(e => e.lat != null).map(e => [e.lat, e.lon]);
  map.fitBounds(L.latLngBounds([[state.center.lat, state.center.lon], ...points]), { padding: [35, 35], maxZoom: 14, animate: false });
}

function drawArea() {
  area.clearLayers();
  const { lat, lon } = state.center;
  if (state.view === 'places') L.circle([lat, lon], { radius: Number($('radius').value), color: '#17231f', weight: 1.5, fillOpacity: .04, interactive: false }).addTo(area);
  L.circleMarker([lat, lon], { radius: 8, color: '#fff', weight: 3, fillColor: '#2684ff', fillOpacity: 1, interactive: false }).addTo(area);
}

function setView(view) {
  if (state.view === view) return;
  state.view = view; state.shown = PAGE;
  const events = view === 'events';
  for (const tab of $('tabs').children) tab.setAttribute('aria-pressed', tab.dataset.view === view);
  $('cats').hidden = $('options').hidden = events;
  $('eventFilters').hidden = !events;
  $('here').hidden = true;
  map.closePopup();
  if (!events) return search(state.center, state.label, state.isUser);
  state.request++; // ignore une recherche de lieux encore en cours
  drawArea();
  renderEvents();
  fitEvents();
  if (!state.events) loadEvents();
}

function render() {
  if (state.view === 'events') return renderEvents();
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
  drawArea();
  map.fitBounds(L.latLng(center.lat, center.lon).toBounds(radius * 2), { animate: false });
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
map.on('dragend', () => { $('here').hidden = state.view === 'events'; });
for (const tab of $('tabs').children) tab.onclick = () => setView(tab.dataset.view);
$('period').onchange = () => { state.shown = PAGE; renderEvents(); fitEvents(); };
for (const [id, label] of [[null, 'Tout'], ...Object.entries(EVENT_CATS).map(([id, c]) => [id, c.label])]) {
  const chip = el('button', '', label);
  chip.type = 'button';
  chip.setAttribute('aria-pressed', id === null);
  chip.onclick = () => {
    state.eventCat = id; state.shown = PAGE;
    for (const other of $('eventCats').children) other.setAttribute('aria-pressed', other === chip);
    renderEvents();
    fitEvents();
  };
  $('eventCats').append(chip);
}
$('locate').onclick = () => {
  const button = $('locate');
  button.disabled = true;
  button.textContent = 'Localisation…';
  const done = () => { button.disabled = false; button.textContent = 'Ma position'; };
  navigator.geolocation.getCurrentPosition(
    ({ coords }) => {
      done();
      const center = { lat: coords.latitude, lon: coords.longitude };
      if (state.view === 'places') return search(center, 'moi', true);
      Object.assign(state, { center, label: 'moi', isUser: true });
      drawArea(); renderEvents(); fitEvents();
    },
    () => { done(); $('status').textContent = 'Position indisponible. Autorise la localisation, ou déplace la carte puis cherche dans la zone.'; },
    { enableHighAccuracy: true, timeout: 10000, maximumAge: 60000 });
};
// Rafraîchit les statuts, sauf si une fiche est ouverte sur la carte.
setInterval(() => { if ((state.view === 'events' || state.places.length) && !document.querySelector('.leaflet-popup')) render(); }, 60000);

search(KLCC, 'KLCC');
