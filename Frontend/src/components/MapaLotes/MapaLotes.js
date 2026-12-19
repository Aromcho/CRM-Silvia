'use client';
import React from 'react';
import Icons from '../Icons/Icons';
import { getMapLots } from '@/services/api';
import './MapaLotes.css';

// Mapa de lotes (pedido de Ceci, 19/12): elegir en el mapa los lotes que se le quieren mostrar a una
// persona y imprimir una hoja A4 apaisada con el mapa, un globito por lote (superficie y valor) y la
// tabla. El fondo del mapa es de OpenFreeMap: gratis y sin tope mensual (el mapa viejo de la web
// usaba CARTO y se cortaba a mitad de mes). MapLibre se baja de jsDelivr con su huella SRI.

const e = React.createElement;
const { useState, useEffect, useMemo, useRef, useCallback } = React;

const MAPLIBRE_JS = 'https://cdn.jsdelivr.net/npm/maplibre-gl@5.24.2/dist/maplibre-gl.js';
const MAPLIBRE_CSS = 'https://cdn.jsdelivr.net/npm/maplibre-gl@5.24.2/dist/maplibre-gl.css';
const MAPLIBRE_JS_SRI = 'sha384-X6kbdejl82fAIaiA17OIV7LfhWyT6rQvwuUjE6h1+vcrMM+DMjVkzy6lgHDrNksF';
const MAPLIBRE_CSS_SRI = 'sha384-uTttxo/aOKbdE5RlD/SPzSDoDmNvGlUYPjONi2MN/b7c9HPSvW07OIuyP7uL6jxK';
const MAP_STYLE = 'https://tiles.openfreemap.org/styles/positron';
const ZONE_CENTER = [-57.0, -37.3];
const API_BASE = process.env.NEXT_PUBLIC_API_URL?.replace('/api', '') || 'http://localhost:7003';
const SUCURSALES = ['Mar Azul', 'Mar de las Pampas'];
const WEBSITE_DISPLAY = 'www.silviafernandezpropiedades.com.ar';
const PHONE_DISPLAY = '+54 9 2255 50-9408';
const SEA_OPTIONS = [300, 600, 1000];
const STORAGE_KEY = 'crm-mapa-lotes-v1';

// Hoja impresa: A4 apaisada con 12 mm de margen = 273 mm de ancho (1032 px a 96 ppp)
const SHEET_W = 1032;
const MAP_H = 430;
const CARD_W = 158;
const CARD_H = 40;

let maplibreLoading = null;
function loadMaplibre() {
  if (!document.querySelector('link[data-maplibre]')) {
    const link = document.createElement('link');
    link.rel = 'stylesheet'; link.href = MAPLIBRE_CSS; link.integrity = MAPLIBRE_CSS_SRI;
    link.crossOrigin = 'anonymous'; link.dataset.maplibre = '1';
    document.head.appendChild(link);
  }
  if (window.maplibregl) return Promise.resolve(window.maplibregl);
  if (!maplibreLoading) {
    maplibreLoading = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = MAPLIBRE_JS; script.integrity = MAPLIBRE_JS_SRI; script.crossOrigin = 'anonymous'; script.async = true;
      script.onload = () => (window.maplibregl ? resolve(window.maplibregl) : reject(new Error('No se pudo cargar el mapa')));
      script.onerror = () => { maplibreLoading = null; script.remove(); reject(new Error('No se pudo cargar el mapa')); };
      document.head.appendChild(script);
    });
  }
  return maplibreLoading;
}

const norm = (v) => String(v ?? '').toLowerCase().normalize('NFD').replace(/\p{Diacritic}/gu, '').trim();
const isLot = (lot) => /terreno|lote/.test(norm(lot.type));
const tidyPlace = (raw) => String(raw || '').replace(/\s+/g, ' ').trim()
  .split(' ').map((w, i) => {
    const l = w.toLocaleLowerCase('es');
    if (i > 0 && ['de', 'del', 'la', 'las', 'los', 'el', 'y'].includes(l)) return l;
    return l.charAt(0).toLocaleUpperCase('es') + l.slice(1);
  }).join(' ');

const fmtNum = (n) => new Intl.NumberFormat('es-AR', { maximumFractionDigits: 2 }).format(n);
const fmtSurface = (lot) => (lot.surface ? `${fmtNum(lot.surface)} m²` : '');
const fmtMeasures = (lot) => (lot.front && lot.depth ? `${fmtNum(lot.front)} × ${fmtNum(lot.depth)}` : '');
function fmtPrice(lot) {
  if (!lot.price) return 'Consultar';
  const code = !lot.currency || lot.currency === 'USD' || /d[oó]lar/i.test(lot.currency) ? 'US$' : '$';
  return `${code} ${new Intl.NumberFormat('es-AR').format(lot.price)}`;
}
const fmtSea = (lot) => (lot.seaMeters ? `${fmtNum(lot.seaMeters)} m` : lot.sea || '');
const photoUrl = (lot) => (!lot.photo ? '' : lot.photo.startsWith('http') ? lot.photo : `${API_BASE}${lot.photo}`);
const lotName = (lot) => (lot.ref ? `Ref. ${lot.ref}` : `#${lot.id}`);

function todayLabel() {
  return new Date().toLocaleDateString('es-AR', { day: '2-digit', month: '2-digit', year: 'numeric' });
}
function dayKey() {
  const d = new Date();
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

// La selección queda guardada en este navegador durante el día (como el Mostrador): imprimir,
// recargar o ir a otra sección no la borra. Al día siguiente, o con otro usuario, arranca vacía.
function readSaved(userId) {
  try {
    const data = JSON.parse(window.localStorage.getItem(STORAGE_KEY) || 'null');
    if (!data || data.day !== dayKey() || data.user !== userId) return null;
    return data;
  } catch { return null; }
}
function writeSaved(userId, data) {
  try { window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...data, day: dayKey(), user: userId })); } catch { /* sin almacenamiento */ }
}

// Ubica cada globito alrededor de su punto sin pisar a los otros globitos ni a los otros puntos.
// Prueba posiciones cada vez más lejos (con línea guía); si ninguna entra, ese lote queda solo con
// su número en el mapa y sus datos en la tabla.
function layoutLabels(points, width, height) {
  const pins = points.map((p) => ({ x: p.x - 9, y: p.y - 9, w: 18, h: 18 }));
  const placed = [];
  const overlap = (a, b, m = 4) => a.x < b.x + b.w + m && b.x < a.x + a.w + m && a.y < b.y + b.h + m && b.y < a.y + a.h + m;
  const order = points.map((p, i) => i).sort((a, b) => points[a].y - points[b].y);
  const out = new Array(points.length).fill(null);
  order.forEach((i) => {
    const { x, y } = points[i];
    let found = null;
    for (let ring = 0; ring < 4 && !found; ring += 1) {
      const d = 14 + ring * 34;
      const k = d * 0.72;
      const candidates = [
        { x: x - CARD_W / 2, y: y - CARD_H - d },
        { x: x + k, y: y - CARD_H - k },
        { x: x - CARD_W - k, y: y - CARD_H - k },
        { x: x + d, y: y - CARD_H / 2 },
        { x: x - CARD_W - d, y: y - CARD_H / 2 },
        { x: x - CARD_W / 2, y: y + d },
        { x: x + k, y: y + k },
        { x: x - CARD_W - k, y: y + k },
      ];
      for (const c of candidates) {
        const rect = { x: c.x, y: c.y, w: CARD_W, h: CARD_H };
        if (rect.x < 4 || rect.y < 4 || rect.x + rect.w > width - 4 || rect.y + rect.h > height - 4) continue;
        if (placed.some((r) => overlap(rect, r))) continue;
        if (pins.some((pin, j) => j !== i && overlap(rect, pin, 2))) continue;
        found = { rect, guide: ring > 0 };
        break;
      }
    }
    if (found) placed.push(found.rect);
    out[i] = found;
  });
  return out;
}

// Punto del borde del globito más cercano al lote (para la línea guía)
function guideEnd(rect, p) {
  return {
    x: Math.max(rect.x, Math.min(p.x, rect.x + rect.w)),
    y: Math.max(rect.y, Math.min(p.y, rect.y + rect.h)),
  };
}

export default function MapaLotes({ session }) {
  const userId = session?.id || 'anon';
  const [state, setState] = useState({ loading: true, error: '', lots: [] });
  const [onlyLots, setOnlyLots] = useState(true);
  const [place, setPlace] = useState('');
  const [seaMax, setSeaMax] = useState('');
  const [priceMin, setPriceMin] = useState('');
  const [priceMax, setPriceMax] = useState('');
  const [surfMin, setSurfMin] = useState('');
  const [surfMax, setSurfMax] = useState('');
  const [withReserved, setWithReserved] = useState(true);
  const [search, setSearch] = useState('');
  const [selected, setSelected] = useState([]); // ids en el orden en que se eligieron (= número)
  const [cliente, setCliente] = useState('');
  const [sucursal, setSucursal] = useState(SUCURSALES[0]);
  const [showPrices, setShowPrices] = useState(true);
  const [hideOthers, setHideOthers] = useState(false);
  const [view, setView] = useState('mapa');
  const [mapError, setMapError] = useState(false);
  const [mapTick, setMapTick] = useState(0);
  const restored = useRef(false);

  const mapEl = useRef(null);
  const mapRef = useRef(null);
  const markersRef = useRef([]);
  const fitted = useRef(false);

  useEffect(() => {
    let cancelled = false;
    getMapLots()
      .then((data) => { if (!cancelled) setState({ loading: false, error: '', lots: Array.isArray(data) ? data : [] }); })
      .catch((err) => { if (!cancelled) setState({ loading: false, error: err.message || 'No se pudieron cargar los lotes', lots: [] }); });
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    const saved = readSaved(userId);
    if (saved) {
      setSelected(Array.isArray(saved.selected) ? saved.selected : []);
      setCliente(saved.cliente || '');
      if (SUCURSALES.includes(saved.sucursal)) setSucursal(saved.sucursal);
    }
    restored.current = true;
  }, [userId]);

  useEffect(() => {
    if (restored.current) writeSaved(userId, { selected, cliente, sucursal });
  }, [userId, selected, cliente, sucursal]);

  const byId = useMemo(() => new Map(state.lots.map((l) => [l.id, l])), [state.lots]);

  const pool = useMemo(
    () => state.lots.filter((l) => (!onlyLots || isLot(l)) && (withReserved || l.status !== 'reservada')),
    [state.lots, onlyLots, withReserved],
  );

  const places = useMemo(() => {
    const m = new Map();
    pool.forEach((l) => { const p = tidyPlace(l.place); if (p) m.set(p, (m.get(p) || 0) + 1); });
    return [...m.entries()].sort((a, b) => b[1] - a[1]);
  }, [pool]);

  const filtered = useMemo(() => {
    const q = norm(search).replace(/^#/, '');
    const num = (v) => (v === '' ? null : Number(String(v).replace(/\./g, '').replace(',', '.')));
    const pMin = num(priceMin); const pMax = num(priceMax); const sMin = num(surfMin); const sMax = num(surfMax);
    return pool.filter((l) => {
      if (place && tidyPlace(l.place) !== place) return false;
      if (seaMax && !(l.seaMeters && l.seaMeters <= Number(seaMax))) return false;
      if (pMin != null && !(l.price >= pMin)) return false;
      if (pMax != null && !(l.price && l.price <= pMax)) return false;
      if (sMin != null && !(l.surface >= sMin)) return false;
      if (sMax != null && !(l.surface && l.surface <= sMax)) return false;
      if (q && !norm(`${l.ref} ${l.id} ${l.address} ${l.title} ${l.place}`).includes(q)) return false;
      return true;
    });
  }, [pool, place, seaMax, priceMin, priceMax, surfMin, surfMax, search]);

  const chosen = useMemo(() => selected.map((id) => byId.get(id)).filter(Boolean), [selected, byId]);
  const numberOf = useMemo(() => new Map(chosen.map((l, i) => [l.id, i + 1])), [chosen]);

  const toggle = useCallback((id) => {
    setSelected((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  }, []);
  const toggleRef = useRef(toggle);
  toggleRef.current = toggle;

  const selectAllFiltered = () => setSelected((prev) => [...prev, ...filtered.map((l) => l.id).filter((id) => !prev.includes(id))]);
  const clearSelection = () => setSelected([]);

  // ── Mapa en pantalla ──
  useEffect(() => {
    if (view !== 'mapa') return undefined;
    let map = null;
    let cancelled = false;
    loadMaplibre().then((maplibregl) => {
      if (cancelled || !mapEl.current) return;
      map = new maplibregl.Map({
        container: mapEl.current, style: MAP_STYLE, center: ZONE_CENTER, zoom: 12,
        attributionControl: { compact: true }, dragRotate: false, pitchWithRotate: false,
      });
      map.touchZoomRotate.disableRotation();
      map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'top-right');
      map.on('error', (ev) => { if (ev?.error && !ev.sourceId && !map.isStyleLoaded()) setMapError(true); });
      mapRef.current = map;
      fitted.current = false;
      map.on('load', () => map.fire('ml:ready'));
      setMapTick((t) => t + 1);
    }).catch(() => { if (!cancelled) setMapError(true); });
    return () => {
      cancelled = true;
      markersRef.current.forEach((m) => m.remove());
      markersRef.current = [];
      if (map) map.remove();
      mapRef.current = null;
    };
  }, [view]);

  // Puntos: los elegidos con su número (y su globito si hay lugar); el resto, puntos chicos
  useEffect(() => {
    const map = mapRef.current;
    if (!map || view !== 'mapa' || !window.maplibregl) return;
    markersRef.current.forEach((m) => m.remove());
    const visible = hideOthers ? filtered.filter((l) => numberOf.has(l.id)) : filtered;
    const extra = chosen.filter((l) => !visible.some((v) => v.id === l.id));
    markersRef.current = [...visible, ...extra].map((lot) => {
      const n = numberOf.get(lot.id);
      const el = document.createElement('button');
      el.type = 'button';
      el.className = `ml-pin${n ? ' is-on' : ''}${lot.status === 'reservada' ? ' is-reserved' : ''}`;
      el.title = `${lotName(lot)} · ${[fmtSurface(lot), showPrices ? fmtPrice(lot) : ''].filter(Boolean).join(' · ')}`;
      if (n) {
        el.textContent = String(n);
        const card = document.createElement('span');
        card.className = 'ml-pin-card';
        const top = document.createElement('b');
        top.textContent = lotName(lot);
        const bottom = document.createElement('span');
        bottom.textContent = [fmtSurface(lot), showPrices ? fmtPrice(lot) : ''].filter(Boolean).join(' · ');
        card.append(top, bottom);
        el.appendChild(card);
      }
      el.addEventListener('click', (ev) => { ev.stopPropagation(); toggleRef.current(lot.id); });
      return new window.maplibregl.Marker({ element: el, anchor: 'center' }).setLngLat([lot.lng, lot.lat]).addTo(map);
    });
    if (!fitted.current && filtered.length) {
      fitted.current = true;
      const lngs = filtered.map((l) => l.lng); const lats = filtered.map((l) => l.lat);
      map.fitBounds([[Math.min(...lngs), Math.min(...lats)], [Math.max(...lngs), Math.max(...lats)]], { padding: 50, maxZoom: 15, duration: 0 });
    }
  }, [filtered, chosen, numberOf, hideOthers, showPrices, view, mapTick]);

  const fitChosen = () => {
    const map = mapRef.current;
    if (!map || !chosen.length) return;
    const lngs = chosen.map((l) => l.lng); const lats = chosen.map((l) => l.lat);
    map.fitBounds([[Math.min(...lngs), Math.min(...lats)], [Math.max(...lngs), Math.max(...lats)]], { padding: 90, maxZoom: 16.5 });
  };

  const field = (label, value, set, placeholder) => e('label', { className: 'ml-num' },
    e('span', null, label),
    e('input', { inputMode: 'numeric', value, placeholder, onChange: (ev) => set(ev.target.value.replace(/[^\d.,]/g, '')) }),
  );

  return e('div', { className: 'mapalotes' },
    e('div', { className: 'ml-sticky no-print' },
      e('div', { className: 'ml-toolbar' },
        e('div', { className: 'ml-toolbar-left' },
          e('h1', null, 'Mapa de lotes'),
          e('span', { className: 'prop-count-pill' }, `${chosen.length} elegidos`),
          chosen.length > 0 && e('button', { type: 'button', className: 'btn ghost xs', onClick: clearSelection }, 'Limpiar'),
        ),
        e('div', { className: 'ml-toolbar-right' },
          e('div', { className: 'ml-seg', role: 'tablist', 'aria-label': 'Vista' },
            e('button', { type: 'button', role: 'tab', 'aria-selected': view === 'mapa', className: view === 'mapa' ? 'active' : '', onClick: () => setView('mapa') },
              e(Icons.MapPin, { width: 13, height: 13 }), 'Elegir en el mapa'),
            e('button', { type: 'button', role: 'tab', 'aria-selected': view === 'imprimir', className: view === 'imprimir' ? 'active' : '', onClick: () => setView('imprimir'), disabled: chosen.length === 0 },
              e(Icons.Printer, { width: 13, height: 13 }), 'Vista de impresión'),
          ),
          view === 'imprimir' && e('button', { type: 'button', className: 'btn primary sm', onClick: () => window.print(), disabled: chosen.length === 0 },
            e(Icons.Printer, { width: 13, height: 13 }), 'Imprimir'),
        ),
      ),

      view === 'mapa' && e('div', { className: 'ml-filters' },
        e('div', { className: 'ml-filter-row' },
          e('select', { className: 'filter-select', value: onlyLots ? 'lotes' : 'todos', onChange: (ev) => setOnlyLots(ev.target.value === 'lotes') },
            e('option', { value: 'lotes' }, 'Solo lotes y terrenos'),
            e('option', { value: 'todos' }, 'Todos los tipos')),
          e('select', { className: 'filter-select', value: place, onChange: (ev) => setPlace(ev.target.value) },
            e('option', { value: '' }, 'Todas las localidades'),
            places.map(([p, n]) => e('option', { key: p, value: p }, `${p} (${n})`))),
          e('select', { className: 'filter-select', value: seaMax, onChange: (ev) => setSeaMax(ev.target.value), title: 'Según la distancia al mar cargada en cada ficha' },
            e('option', { value: '' }, 'Cualquier distancia al mar'),
            SEA_OPTIONS.map((m) => e('option', { key: m, value: m }, `Hasta ${fmtNum(m)} m del mar`))),
          e('label', { className: 'ml-check' },
            e('input', { type: 'checkbox', checked: withReserved, onChange: (ev) => setWithReserved(ev.target.checked) }), 'Incluir reservados'),
        ),
        e('div', { className: 'ml-filter-row' },
          field('Precio desde', priceMin, setPriceMin, 'US$'),
          field('hasta', priceMax, setPriceMax, 'US$'),
          field('Superficie desde', surfMin, setSurfMin, 'm²'),
          field('hasta', surfMax, setSurfMax, 'm²'),
          e('div', { className: 'search toolbar-search ml-search' },
            e(Icons.Search, { width: 15, height: 15 }),
            e('input', { placeholder: 'Ref, dirección…', value: search, onChange: (ev) => setSearch(ev.target.value) })),
        ),
      ),
    ),

    view === 'mapa'
      ? e('div', { className: 'ml-body no-print' },
          e('aside', { className: 'ml-list' },
            e('div', { className: 'ml-list-head' },
              e('span', null, state.loading ? 'Cargando…' : `${filtered.length} ${filtered.length === 1 ? 'lote' : 'lotes'} con estos filtros`),
              filtered.length > 0 && e('button', { type: 'button', className: 'btn ghost xs', onClick: selectAllFiltered }, 'Elegir todos'),
            ),
            state.error && e('p', { className: 'ml-empty' }, state.error),
            !state.loading && !state.error && filtered.length === 0 && e('p', { className: 'ml-empty' }, 'No hay lotes con esos filtros.'),
            e('div', { className: 'ml-rows' },
              filtered.map((lot) => {
                const n = numberOf.get(lot.id);
                return e('label', { key: lot.id, className: `ml-row${n ? ' is-on' : ''}` },
                  e('input', { type: 'checkbox', checked: Boolean(n), onChange: () => toggle(lot.id) }),
                  e('span', { className: 'ml-row-num' }, n || ''),
                  e('span', { className: 'ml-row-info' },
                    e('span', { className: 'ml-row-title' }, lotName(lot), lot.status === 'reservada' && e('em', null, 'Reservado')),
                    e('span', { className: 'ml-row-meta' }, [tidyPlace(lot.place), lot.address].filter(Boolean).join(' · ')),
                    e('span', { className: 'ml-row-facts' },
                      [fmtSurface(lot), fmtMeasures(lot), fmtPrice(lot), fmtSea(lot) && `${fmtSea(lot)} del mar`].filter(Boolean).join(' · ')),
                  ),
                );
              }),
            ),
          ),
          e('div', { className: 'ml-map-wrap' },
            e('div', { ref: mapEl, className: 'ml-map' }),
            mapError && e('div', { className: 'ml-map-msg' }, 'No se pudo cargar el mapa. Probá de nuevo en un rato.'),
            e('div', { className: 'ml-map-tools' },
              e('label', { className: 'ml-check' }, e('input', { type: 'checkbox', checked: hideOthers, onChange: (ev) => setHideOthers(ev.target.checked) }), 'Ocultar los no elegidos'),
              chosen.length > 0 && e('button', { type: 'button', className: 'btn ghost xs', onClick: fitChosen }, 'Encuadrar elegidos'),
            ),
          ),
        )
      : e(React.Fragment, null,
          e('div', { className: 'ml-print-options no-print' },
            e('input', { className: 'ml-client', value: cliente, onChange: (ev) => setCliente(ev.target.value), placeholder: 'Cliente (opcional, sale en el título)', 'aria-label': 'Nombre del cliente' }),
            e('select', { className: 'filter-select', value: sucursal, onChange: (ev) => setSucursal(ev.target.value) },
              SUCURSALES.map((s) => e('option', { key: s, value: s }, `Sucursal ${s}`))),
            e('label', { className: 'ml-check' }, e('input', { type: 'checkbox', checked: showPrices, onChange: (ev) => setShowPrices(ev.target.checked) }), 'Mostrar valores'),
          ),
          e(PrintSheet, { lots: chosen, cliente, sucursal, showPrices }),
        ),
  );
}

// Hoja A4 apaisada: el mapa se dibuja aparte, se pasa a imagen (así se imprime nítido y no en
// blanco) y los globitos van encima, ubicados para no pisarse.
function PrintSheet({ lots, cliente, sucursal, showPrices }) {
  const boxRef = useRef(null);
  const [shot, setShot] = useState({ status: 'loading', img: '', points: [], layout: [] });
  const key = lots.map((l) => l.id).join(',');

  useEffect(() => {
    if (!lots.length) return undefined;
    let map = null;
    let cancelled = false;
    let timer = null;
    setShot({ status: 'loading', img: '', points: [], layout: [] });
    loadMaplibre().then((maplibregl) => {
      if (cancelled || !boxRef.current) return;
      const holder = document.createElement('div');
      holder.style.cssText = `position:absolute;left:0;top:0;width:${SHEET_W}px;height:${MAP_H}px;`;
      boxRef.current.appendChild(holder);
      const lngs = lots.map((l) => l.lng); const lats = lots.map((l) => l.lat);
      map = new maplibregl.Map({
        container: holder, style: MAP_STYLE, interactive: false, attributionControl: false,
        canvasContextAttributes: { preserveDrawingBuffer: true },
        pixelRatio: Math.max(2, window.devicePixelRatio || 1), fadeDuration: 0,
        center: [lngs[0], lats[0]], zoom: 15,
      });
      const finish = () => {
        if (cancelled) return;
        let img = '';
        try { img = map.getCanvas().toDataURL('image/png'); } catch { img = ''; }
        const points = lots.map((l) => {
          const p = map.project([l.lng, l.lat]);
          return { x: p.x, y: p.y };
        });
        const layout = layoutLabels(points, SHEET_W, MAP_H);
        setShot({ status: img ? 'ok' : 'error', img, points, layout });
        map.remove();
        map = null;
        holder.remove();
      };
      map.once('load', () => {
        if (lots.length > 1) {
          map.fitBounds([[Math.min(...lngs), Math.min(...lats)], [Math.max(...lngs), Math.max(...lats)]], {
            padding: { top: 80, bottom: 70, left: 190, right: 190 }, maxZoom: 16.5, duration: 0,
          });
        } else {
          map.jumpTo({ center: [lngs[0], lats[0]], zoom: 16 });
        }
        map.once('idle', finish);
        timer = window.setTimeout(() => { if (map) finish(); }, 15000);
      });
      map.on('error', (ev) => { if (ev?.error && !ev.sourceId && !map?.isStyleLoaded()) { setShot((s) => ({ ...s, status: 'error' })); } });
    }).catch(() => { if (!cancelled) setShot((s) => ({ ...s, status: 'error' })); });
    return () => {
      cancelled = true;
      if (timer) window.clearTimeout(timer);
      if (map) map.remove();
    };
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps

  const title = cliente.trim() ? `Lotes seleccionados para ${cliente.trim()}` : 'Lotes seleccionados';

  return e('div', { className: 'ml-sheet' },
    e('div', { className: 'ml-sheet-top' }),
    e('header', { className: 'ml-sheet-head' },
      e('img', { src: '/logo.webp', alt: 'Silvia Fernández Propiedades', className: 'ml-sheet-logo' }),
      e('div', null,
        e('div', { className: 'ml-sheet-title' }, title),
        e('div', { className: 'ml-sheet-meta' }, `Sucursal ${sucursal} · ${todayLabel()} · ${lots.length} ${lots.length === 1 ? 'lote' : 'lotes'}`),
      ),
    ),

    e('div', { className: 'ml-sheet-map', ref: boxRef, style: { width: SHEET_W, height: MAP_H } },
      shot.img && e('img', { className: 'ml-sheet-img', src: shot.img, alt: 'Mapa con los lotes elegidos' }),
      shot.status === 'loading' && e('div', { className: 'ml-map-msg' }, 'Armando el mapa para imprimir…'),
      shot.status === 'error' && e('div', { className: 'ml-map-msg' }, 'No se pudo armar el mapa. Probá de nuevo en un rato; la tabla igual se imprime.'),
      shot.img && e('svg', { className: 'ml-sheet-guides', width: SHEET_W, height: MAP_H, viewBox: `0 0 ${SHEET_W} ${MAP_H}` },
        shot.layout.map((pos, i) => {
          if (!pos || !pos.guide) return null;
          const p = shot.points[i];
          const end = guideEnd(pos.rect, p);
          return e('line', { key: i, x1: p.x, y1: p.y, x2: end.x, y2: end.y });
        }),
      ),
      shot.img && shot.points.map((p, i) => e('span', {
        key: `pin-${i}`, className: `ml-sheet-pin${lots[i].status === 'reservada' ? ' is-reserved' : ''}`, style: { left: p.x, top: p.y },
      }, i + 1)),
      shot.img && shot.layout.map((pos, i) => pos && e('div', {
        key: `card-${i}`, className: 'ml-sheet-card', style: { left: pos.rect.x, top: pos.rect.y, width: CARD_W, height: CARD_H },
      },
        e('b', null, `${i + 1} · ${lotName(lots[i])}`),
        e('span', null, [fmtSurface(lots[i]), showPrices ? fmtPrice(lots[i]) : ''].filter(Boolean).join(' · ') || '—'),
      )),
      e('span', { className: 'ml-sheet-attrib' }, '© OpenStreetMap · OpenMapTiles · OpenFreeMap'),
    ),

    e('table', { className: 'ml-sheet-table' },
      e('thead', null, e('tr', null,
        ['N°', 'Lote', 'Localidad', 'Ubicación', 'Superficie', 'Medidas', showPrices ? 'Valor' : null, 'Al mar']
          .filter(Boolean).map((h) => e('th', { key: h }, h)))),
      e('tbody', null, lots.map((lot, i) => e('tr', { key: lot.id },
        e('td', { className: 'ml-td-num' }, i + 1),
        e('td', null, lotName(lot), lot.status === 'reservada' ? ' (reservado)' : ''),
        e('td', null, tidyPlace(lot.place)),
        e('td', null, lot.address),
        e('td', null, fmtSurface(lot)),
        e('td', null, fmtMeasures(lot)),
        showPrices ? e('td', { className: 'ml-td-price' }, fmtPrice(lot)) : null,
        e('td', null, fmtSea(lot)),
      ))),
    ),

    e('footer', { className: 'ml-sheet-foot' },
      e('span', null, e(Icons.Phone, { width: 12, height: 12 }), PHONE_DISPLAY),
      e('span', null, e(Icons.Globe, { width: 12, height: 12 }), WEBSITE_DISPLAY),
      e('span', { className: 'ml-sheet-note' }, 'Valores sujetos a modificación.'),
    ),
  );
}
