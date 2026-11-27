/* Colombia municipal map.
   Wording lives in TEXT, colours and fonts in style.css, and all institution content in data/content.json. */
const TEXT = {
  hours: 'Opening hours',
  history: 'History',
  sources: 'Sources',
  checked: 'Checked',
  missing: 'Not added yet',
  localAdmin: 'Local administration',
  code: 'DANE code',
  close: 'Close',
  country: 'Whole country',
  noMatch: 'No municipality found',
  key: (n, total, churches) => `Click a municipality or search by name.<br><i></i>Information added: ${n} of ${total.toLocaleString('en-US')}`
    + (churches ? `<br><b class="dot"></b>Church, location found <b class="dot ring"></b>approximate (${churches})` : ''),
  churches: 'Churches',
  showOnMap: 'Show on map',
  osmEntry: 'OpenStreetMap entry',
  listedAs: (name) => `Listed in OpenStreetMap as “${name}”.`,
  lookedUp: 'The list names only the locality; the municipality was worked out from it.',
  precision: {
    osm: 'Location found in OpenStreetMap.',
    'osm-partial': 'Location found in OpenStreetMap under a similar name.',
    locality: (place) => `Approximate location: centre of ${place}.`,
    town: 'Approximate location: town centre. The church itself is not in OpenStreetMap.',
  },
  seatOnly: 'This municipality is newer than the boundary data, so the map shows its seat as a dot, not its borders.',
  noWebGL: 'This map needs WebGL, which this browser has turned off.',
  loadError: 'The map data could not be loaded. If you opened index.html directly, use "Start map.bat" instead.',
};

const COUNTRY = [[-81.9, -4.4], [-66.7, 13.6]];   // mainland plus San Andrés and Providencia
const MUNICIPAL_LABELS_FROM = 6.6;                // below this zoom, label departments instead
const MAX_LABELS = 110;

const $ = (selector) => document.querySelector(selector);
const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
const plain = (s) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;

const panel = $('#panel');
const places = new Map();   // code -> { code, name, dept, kind, lon, lat, bounds, seatOnly }
const churchesByCode = new Map();   // code -> churches in that municipality
const churchById = new Map();
let content = {};
let map;
let selected = null;
let selectedChurch = null;
let hovered = null;
let ready = false;
let waiting = null;         // a search picked before the shapes finished loading

/* ---------- start ---------- */

async function start() {
  const canvas = document.createElement('canvas');
  if (!canvas.getContext('webgl2') && !canvas.getContext('webgl')) return fail(TEXT.noWebGL);

  let municipios, departamentos, seats;
  try {
    [municipios, departamentos, seats, content] = await Promise.all(
      ['municipios.geojson', 'departamentos.geojson', 'seats_only.json', 'content.json'].map(async (file) => {
        const response = await fetch(`data/${file}`);
        if (!response.ok) throw new Error(file);
        return response.json();
      }));
  } catch {
    return fail(TEXT.loadError);
  }
  const churches = await fetch('data/churches.json').then((r) => (r.ok ? r.json() : [])).catch(() => []);
  for (const church of churches) {
    churchById.set(church.id, church);
    if (!churchesByCode.has(church.code)) churchesByCode.set(church.code, []);
    churchesByCode.get(church.code).push(church);
  }
  for (const list of churchesByCode.values()) list.sort((a, b) => a.name.localeCompare(b.name, 'es'));

  for (const feature of municipios.features) {
    const p = feature.properties;
    p.has = hasContent(p.code) || churchesByCode.has(p.code) ? 1 : 0;
    places.set(p.code, { ...p, lon: p.lx, lat: p.ly, bounds: boundsOf(feature.geometry) });
  }
  for (const s of seats) places.set(s.code, { ...s, seatOnly: true, has: hasContent(s.code) ? 1 : 0 });

  map = new maplibregl.Map({
    container: 'map',
    style: {
      version: 8,
      sources: {},
      layers: [{ id: 'sea', type: 'background', paint: { 'background-color': css('--map-sea') } }],
    },
    bounds: COUNTRY,
    fitBoundsOptions: { padding: 24 },
    minZoom: 3.5,
    maxZoom: 14,
    maxBounds: [[-95, -16], [-52, 24]],
    renderWorldCopies: false,
    dragRotate: false,
    pitchWithRotate: false,
    attributionControl: false,
  });
  map.touchZoomRotate.disableRotation();
  map.keyboard.disableRotation();
  map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'top-right');
  map.addControl(new CountryButton(), 'top-right');
  map.addControl(new maplibregl.AttributionControl({
    compact: true,
    customAttribution: 'Boundaries: <a href="https://www.geoboundaries.org/" target="_blank" rel="noopener">DANE via geoBoundaries</a> (CC BY 4.0)'
      + (churches.length ? ' · Churches: © <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> contributors' : ''),
  }));

  map.on('load', () => {
    addLayers(municipios, departamentos, seats);
    addChurches(churches);
    prepareLabels(municipios, departamentos);
    wireMap();
    const whenDrawn = () => {   // labels and the key appear together with the shapes
      if (!map.isSourceLoaded('mun')) return;
      map.off('sourcedata', whenDrawn);
      ready = true;
      map.resize();   // the page may have changed size while the data loaded
      if (!waiting && !selected) map.fitBounds(COUNTRY, { padding: 24, duration: 0 });
      placeLabels();
      $('#status').hidden = true;
      const count = [...places.values()].filter((p) => p.has).length;
      $('#key').innerHTML = TEXT.key(count, places.size, churchById.size);
      $('#key').hidden = !panel.hidden;
      if (waiting) select(waiting);
    };
    map.on('sourcedata', whenDrawn);
  });

  wireSearch();
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !panel.hidden) deselect();
  });
}

function fail(message) {
  $('#status').textContent = message;
  $('#status').hidden = false;
}

function hasContent(code) {
  return Boolean(content[code] && content[code].institutions && content[code].institutions.length);
}

function boundsOf(geometry) {
  let west = 180, south = 90, east = -180, north = -90;
  const walk = (node) => {
    if (typeof node[0] === 'number') {
      if (node[0] < west) west = node[0];
      if (node[0] > east) east = node[0];
      if (node[1] < south) south = node[1];
      if (node[1] > north) north = node[1];
    } else node.forEach(walk);
  };
  walk(geometry.coordinates);
  return [[west, south], [east, north]];
}

/* ---------- map layers ---------- */

function addLayers(municipios, departamentos, seats) {
  map.addSource('mun', { type: 'geojson', data: municipios, promoteId: 'code', maxzoom: 12, tolerance: 0.2 });
  map.addSource('dept', { type: 'geojson', data: departamentos, maxzoom: 12, tolerance: 0.2 });
  map.addSource('seats', {
    type: 'geojson',
    promoteId: 'code',
    data: {
      type: 'FeatureCollection',
      features: seats.map((s) => ({
        type: 'Feature',
        properties: { code: s.code },
        geometry: { type: 'Point', coordinates: [s.lon, s.lat] },
      })),
    },
  });

  map.addLayer({
    id: 'mun-fill',
    type: 'fill',
    source: 'mun',
    paint: {
      'fill-color': ['case',
        ['boolean', ['feature-state', 'selected'], false], css('--map-selected'),
        ['boolean', ['feature-state', 'hover'], false], css('--map-hover'),
        ['==', ['get', 'has'], 1], css('--map-info'),
        css('--map-land')],
    },
  });
  map.addLayer({
    id: 'mun-line',
    type: 'line',
    source: 'mun',
    minzoom: 4.5,
    paint: {
      'line-color': css('--map-line'),
      'line-width': ['interpolate', ['linear'], ['zoom'], 4.5, 0.2, 7, 0.6, 11, 1.2],
    },
  });
  map.addLayer({
    id: 'dept-line',
    type: 'line',
    source: 'dept',
    paint: {
      'line-color': css('--map-dept'),
      'line-width': ['interpolate', ['linear'], ['zoom'], 4, 0.6, 8, 1.2, 12, 2],
    },
  });
  map.addLayer({
    id: 'mun-selected',
    type: 'line',
    source: 'mun',
    filter: ['==', ['get', 'code'], ''],
    paint: { 'line-color': css('--red'), 'line-width': 2.5 },
  });
  map.addLayer({
    id: 'seat-dot',
    type: 'circle',
    source: 'seats',
    paint: {
      'circle-radius': ['interpolate', ['linear'], ['zoom'], 5, 2.5, 10, 6],
      'circle-color': ['case', ['boolean', ['feature-state', 'selected'], false], css('--red'), css('--map-land')],
      'circle-stroke-color': css('--map-dept'),
      'circle-stroke-width': 1.25,
    },
  });
}

function addChurches(churches) {
  map.addSource('churches', {
    type: 'geojson',
    promoteId: 'id',
    data: {
      type: 'FeatureCollection',
      features: churches.map((c) => ({
        type: 'Feature',
        properties: { id: c.id, code: c.code, found: c.precision.startsWith('osm') ? 1 : 0 },
        geometry: { type: 'Point', coordinates: [c.lon, c.lat] },
      })),
    },
  });
  const chosen = ['boolean', ['feature-state', 'selected'], false];
  const found = ['==', ['get', 'found'], 1];
  map.addLayer({
    id: 'church-dot',
    type: 'circle',
    source: 'churches',
    paint: {
      'circle-radius': ['interpolate', ['linear'], ['zoom'], 4, 2.5, 8, 4, 12, 6, 15, 8],
      'circle-color': ['case', chosen, css('--red-dark'), found, css('--red'), css('--map-land')],
      'circle-stroke-color': ['case', chosen, css('--text'), found, css('--map-land'), css('--red')],
      'circle-stroke-width': ['case', chosen, 2, found, 1, 1.5],
    },
  });
}

function wireMap() {
  const tip = $('#tip');
  const interactive = ['church-dot', 'seat-dot', 'mun-fill'].filter((id) => map.getLayer(id));

  map.on('mousemove', (event) => {
    const hit = map.queryRenderedFeatures(event.point, { layers: interactive })[0];
    const church = hit && hit.layer.id === 'church-dot' ? churchById.get(hit.properties.id) : null;
    const code = hit && !church ? hit.properties.code : null;
    if (code !== hovered) setHover(code);
    map.getCanvas().style.cursor = hit ? 'pointer' : '';
    if (!hit) { tip.hidden = true; return; }
    const place = places.get(church ? church.code : code);
    tip.innerHTML = church
      ? `${esc(church.name)}<span>${esc(church.locality ? `${church.locality}, ${place.name}` : place.name)}</span>`
      : `${esc(place.name)}<span>${esc(place.dept)}</span>`;
    tip.hidden = false;
    const stage = map.getContainer();
    const flip = event.point.x > stage.clientWidth - 200;
    tip.style.transform = `translate(${event.point.x + (flip ? -12 : 14)}px, ${event.point.y + 14}px)${flip ? ' translateX(-100%)' : ''}`;
  });
  map.getCanvas().addEventListener('mouseleave', () => { setHover(null); tip.hidden = true; });

  map.on('click', (event) => {
    const hit = map.queryRenderedFeatures(event.point, { layers: interactive })[0];
    if (!hit) deselect();
    else if (hit.layer.id === 'church-dot') select(hit.properties.code, hit.properties.id);
    else select(hit.properties.code);
  });

  map.on('move', positionLabels);
  map.on('moveend', placeLabels);
  window.addEventListener('resize', () => requestAnimationFrame(placeLabels));
}

function setHover(code) {
  if (hovered && !places.get(hovered).seatOnly) map.setFeatureState({ source: 'mun', id: hovered }, { hover: false });
  hovered = code;
  if (code && !places.get(code).seatOnly) map.setFeatureState({ source: 'mun', id: code }, { hover: true });
}

function setSelected(code) {
  const paint = (id, value) => {
    const source = places.get(id).seatOnly ? 'seats' : 'mun';
    map.setFeatureState({ source, id }, { selected: value });
  };
  if (selected) paint(selected, false);
  selected = code;
  if (code) paint(code, true);
  map.setFilter('mun-selected', ['==', ['get', 'code'], code || '']);
}

function setSelectedChurch(id) {
  if (!map.getSource('churches')) return;
  if (selectedChurch) map.setFeatureState({ source: 'churches', id: selectedChurch }, { selected: false });
  selectedChurch = id;
  if (id) map.setFeatureState({ source: 'churches', id }, { selected: true });
}

/* ---------- selecting a municipality or church ---------- */

function select(code, churchId = null) {
  const place = places.get(code);
  if (!place) return;
  setSelected(code);
  setSelectedChurch(churchId);
  renderPanel(place, churchId);
  panel.hidden = false;
  panel.scrollTop = 0;
  $('#key').hidden = true;
  if (churchId) {
    panel.querySelector(`[data-church="${churchId}"]`)?.scrollIntoView({ block: 'nearest' });
    showChurch(churchId);
  } else {
    focusOn(place);
  }
}

function showChurch(id) {
  const church = churchById.get(id);
  setSelectedChurch(id);
  map.easeTo({
    center: [church.lon, church.lat],
    zoom: Math.max(map.getZoom(), church.precision.startsWith('osm') ? 14 : 12),
    padding: viewPadding(),
    duration: calm ? 0 : 800,
  });
}

function deselect() {
  if (!selected && panel.hidden) return;
  setSelectedChurch(null);
  setSelected(null);
  panel.hidden = true;
  $('#key').hidden = false;
  $('#q').value = '';
  placeLabels();
}

function isPhone() {
  return matchMedia('(max-width: 640px)').matches;
}

function viewPadding() {
  if (panel.hidden) return 24;
  if (isPhone()) return { top: 24, left: 24, right: 24, bottom: panel.offsetHeight + 16 };
  return { top: 32, right: 64, bottom: 32, left: panel.offsetWidth + 48 };
}

function focusOn(place) {
  const duration = calm ? 0 : 800;
  if (place.seatOnly) {
    map.easeTo({ center: [place.lon, place.lat], zoom: 10, padding: viewPadding(), duration });
  } else {
    map.fitBounds(place.bounds, { padding: viewPadding(), maxZoom: 11, duration });
  }
}

function renderPanel(place, churchId = null) {
  const entry = content[place.code];
  const institutions = hasContent(place.code) ? entry.institutions : [{ name: TEXT.localAdmin }];
  const churches = churchesByCode.get(place.code) || [];
  const kicker = [place.dept !== place.name ? place.dept : '', place.kind !== 'Municipality' ? place.kind : '']
    .filter(Boolean).join(' · ');

  panel.innerHTML = `
    <button class="close" type="button" aria-label="${esc(TEXT.close)}">&times;</button>
    ${kicker ? `<p class="kicker">${esc(kicker)}</p>` : ''}
    <h2 tabindex="-1">${esc(place.name)}</h2>
    <p class="code">${esc(TEXT.code)} ${esc(place.code)}</p>
    ${place.seatOnly ? `<p class="note">${esc(TEXT.seatOnly)}</p>` : ''}
    ${institutions.map((item) => institutionBox(item, !churchId)).join('')}
    ${churches.length ? `<h3 class="section">${esc(TEXT.churches)} (${churches.length})</h3>
      ${churches.map((c) => churchBox(c, c.id === churchId)).join('')}` : ''}`;
  panel.querySelector('.close').addEventListener('click', deselect);
  panel.querySelectorAll('[data-show]').forEach((button) =>
    button.addEventListener('click', () => showChurch(button.dataset.show)));
}

function churchBox(church, open) {
  const said = TEXT.precision[church.precision];
  const precision = typeof said === 'function' ? said(church.locality) : said;
  const osmName = church.osm_name && plain(church.osm_name) !== plain(church.name) ? TEXT.listedAs(church.osm_name) : '';
  const osmLink = /^(node|way|relation)\/\d+$/.test(church.osm)
    ? ` · <a href="https://www.openstreetmap.org/${church.osm}" target="_blank" rel="noopener">${esc(TEXT.osmEntry)}</a>` : '';
  return `
    <details class="box church" data-church="${esc(church.id)}"${open ? ' open' : ''}>
      <summary><span>${esc(church.name)}${church.locality ? `<small>${esc(church.locality)}</small>` : ''}</span></summary>
      <div class="body">
        <p class="small">${esc(precision)}${osmName ? ` ${esc(osmName)}` : ''}${church.muni_looked_up ? ` ${esc(TEXT.lookedUp)}` : ''}</p>
        <h3>${esc(TEXT.hours)}</h3>
        <p class="missing">${esc(TEXT.missing)}</p>
        <p class="actions"><button type="button" class="link" data-show="${esc(church.id)}">${esc(TEXT.showOnMap)}</button>${osmLink}</p>
      </div>
    </details>`;
}

function institutionBox(item, open = true) {
  const hours = item.hours;
  const missing = `<p class="missing">${esc(TEXT.missing)}</p>`;
  const sources = (item.sources || []).filter((s) => /^https?:\/\//.test(s.url));
  return `
    <details class="box"${open ? ' open' : ''}>
      <summary>${esc(item.name)}</summary>
      <div class="body">
        <h3>${esc(TEXT.hours)}</h3>
        ${hours ? `
          ${hours.place ? `<p class="place">${esc(hours.place)}</p>` : ''}
          ${hours.lines.map((line) => `<p>${esc(line)}</p>`).join('')}` : missing}
        <h3>${esc(TEXT.history)}</h3>
        ${item.history ? `<ul>${item.history.map((point) => `<li>${esc(point)}</li>`).join('')}</ul>` : missing}
        ${sources.length ? `
          <p class="sources">${esc(TEXT.sources)}:
            ${sources.map((s) => `<a href="${esc(s.url)}" target="_blank" rel="noopener">${esc(s.label)}</a>`).join(' · ')}
            ${item.checked ? `<br>${esc(TEXT.checked)} ${esc(item.checked)}` : ''}</p>` : ''}
      </div>
    </details>`;
}

/* ---------- labels: drawn in HTML so they can use the site's own fonts ---------- */

let munLabels = [];
let deptLabels = [];
const liveLabels = new Map();   // key -> { label, element }

function prepareLabels(municipios, departamentos) {
  const area = ({ bounds: [[w, s], [e, n]] }) => (e - w) * (n - s);
  munLabels = municipios.features
    .map(({ properties: p }) => {
      const place = places.get(p.code);
      const rank = (p.has ? 2 : 0) + (p.code.endsWith('001') ? 1 : 0);   // x001 is the department capital
      return { key: p.code, text: p.name, lon: p.lx, lat: p.ly, rank, size: area(place), has: p.has };
    })
    .sort((a, b) => b.rank - a.rank || b.size - a.size);

  deptLabels = departamentos.features.map(({ properties: p }) => ({
    key: `d${p.dept_code}`, text: p.dept.split(',')[0], lon: p.lx, lat: p.ly, dept: true,
  }));
}

function placeLabels() {
  const stage = map.getContainer();
  const width = stage.clientWidth;
  const height = stage.clientHeight;
  const pool = map.getZoom() < MUNICIPAL_LABELS_FROM ? deptLabels : munLabels;
  const first = selected ? pool.filter((l) => l.key === selected) : [];
  const boxes = [];
  const chosen = [];

  for (const label of [...first, ...pool]) {
    if (chosen.length >= MAX_LABELS) break;
    if (chosen.includes(label)) continue;
    const point = map.project([label.lon, label.lat]);
    if (point.x < -40 || point.y < -10 || point.x > width + 40 || point.y > height + 10) continue;
    const half = label.text.length * 3.4 + 4;
    const box = [point.x - half, point.y - 10, point.x + half, point.y + 10];
    if (boxes.some((b) => box[0] < b[2] && box[2] > b[0] && box[1] < b[3] && box[3] > b[1])) continue;
    boxes.push(box);
    chosen.push(label);
  }

  const keep = new Set(chosen.map((l) => l.key));
  for (const [key, live] of liveLabels) {
    if (!keep.has(key)) { live.element.remove(); liveLabels.delete(key); }
  }
  for (const label of chosen) {
    if (liveLabels.has(label.key)) continue;
    const element = document.createElement('span');
    element.className = `label${label.dept ? ' dept' : ''}${label.has ? ' has' : ''}`;
    element.textContent = label.text;
    $('#labels').append(element);
    liveLabels.set(label.key, { label, element });
  }
  positionLabels();
}

function positionLabels() {
  for (const { label, element } of liveLabels.values()) {
    const { x, y } = map.project([label.lon, label.lat]);
    element.style.transform = `translate(${x}px, ${y}px) translate(-50%, -50%)`;
  }
}

/* ---------- zoom back out ---------- */

class CountryButton {
  onAdd() {
    const box = document.createElement('div');
    box.className = 'maplibregl-ctrl maplibregl-ctrl-group';
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'ctrl-country';
    button.title = TEXT.country;
    button.setAttribute('aria-label', TEXT.country);
    button.textContent = 'All';
    button.addEventListener('click', () => {
      deselect();
      map.fitBounds(COUNTRY, { padding: 24, duration: calm ? 0 : 800 });
    });
    box.append(button);
    return box;
  }
  onRemove() {}
}

/* ---------- search ---------- */

function wireSearch() {
  const input = $('#q');
  const list = $('#results');
  let matches = [];
  let active = -1;

  const close = () => {
    list.hidden = true;
    input.setAttribute('aria-expanded', 'false');
    input.removeAttribute('aria-activedescendant');
    active = -1;
  };

  const highlight = (index) => {
    active = index;
    [...list.children].forEach((item, i) => item.setAttribute('aria-selected', String(i === index)));
    if (index >= 0) {
      input.setAttribute('aria-activedescendant', `r${index}`);
      list.children[index].scrollIntoView({ block: 'nearest' });
    }
  };

  const choose = (place) => {
    input.value = place.name;
    close();
    if (!ready) { waiting = place.code; return; }
    select(place.code);
    panel.querySelector('h2').focus({ preventScroll: true });
  };

  const find = (text) => {
    const query = plain(text.trim());
    if (!query) return [];
    const score = (place) => {
      const name = plain(place.name);
      if (` ${name} `.includes(` ${query} `)) return 0;   // "cali" finds Santiago de Cali first
      if (name.startsWith(query)) return 1;
      if (name.includes(` ${query}`)) return 2;
      if (name.includes(query)) return 3;
      return plain(place.dept).startsWith(query) ? 4 : 9;
    };
    return [...places.values()]
      .map((place) => [score(place), place])
      .filter(([s]) => s < 9)
      .sort((a, b) => a[0] - b[0] || a[1].name.localeCompare(b[1].name, 'es'))
      .slice(0, 8)
      .map(([, place]) => place);
  };

  input.addEventListener('input', () => {
    matches = find(input.value);
    active = -1;
    if (!input.value.trim()) return close();
    list.innerHTML = matches.length
      ? matches.map((p, i) => `<li id="r${i}" role="option" aria-selected="false">${esc(p.name)}<span>${esc(p.dept)}</span></li>`).join('')
      : `<li class="none">${esc(TEXT.noMatch)}</li>`;
    list.hidden = false;
    input.setAttribute('aria-expanded', 'true');
  });

  input.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') { event.stopPropagation(); return close(); }
    if (list.hidden || !matches.length) return;
    if (event.key === 'ArrowDown') { event.preventDefault(); highlight((active + 1) % matches.length); }
    if (event.key === 'ArrowUp') { event.preventDefault(); highlight((active - 1 + matches.length) % matches.length); }
    if (event.key === 'Enter') { event.preventDefault(); choose(matches[Math.max(active, 0)]); }
  });

  list.addEventListener('mousedown', (event) => {
    const item = event.target.closest('li[role="option"]');
    if (!item) return;
    event.preventDefault();
    choose(matches[[...list.children].indexOf(item)]);
  });

  input.addEventListener('blur', close);
}

start();
