'use client';
import React from 'react';
import QRCode from 'qrcode';
import Icons from '../Icons/Icons';
import { getProperties, getPropertyById, getAgents, updateProperty } from '@/services/api';
import './Mostrador.css';

const e = React.createElement;
const { useState, useCallback, useRef, useEffect } = React;

// Dos hojas a partir de la misma lista: la del cliente (se la lleva) y la copia interna (queda en la
// oficina, con los datos que hay que tener a mano al mostrar: llave, alarma, dueño, notas).
const COPIES = [
  { key: 'cliente', label: 'Hoja del cliente' },
  { key: 'interna', label: 'Copia interna' },
];

const API_BASE = process.env.NEXT_PUBLIC_API_URL?.replace('/api', '') || 'http://localhost:7003';
const SUCURSALES = ['Mar Azul', 'Mar de las Pampas'];
const LIMIT = 8;

const WEBSITE_URL = 'https://www.silviafernandezpropiedades.com.ar';
const WEBSITE_DISPLAY = 'www.silviafernandezpropiedades.com.ar';
const PHONE_DISPLAY = '+54 9 2255 50-9408';

function photoSrc(photo) {
  if (!photo) return null;
  if (photo.local_image) return photo.local_image.startsWith('http') ? photo.local_image : `${API_BASE}${photo.local_image}`;
  if (photo.image_url) return photo.image_url;
  if (photo.image) return photo.image;
  return null;
}

// Tokko manda la superficie total en distintos campos según la propiedad (`surface` o
// `total_surface`) y suele dejar el otro en "0" o vacío — probamos en orden y nos quedamos
// con el primer valor > 0.
function firstPositiveSurface(...values) {
  for (const v of values) {
    const n = parseFloat(v);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return null;
}

function formatSurface(n) {
  return `${new Intl.NumberFormat('es-AR').format(n)}m²`;
}

function formatPrice(ops) {
  if (!ops || !ops.length) return null;
  const op = ops[0];
  if (!op.prices || !op.prices.length) return null;
  const p = op.prices[0];
  if (!p.price) return null;
  const formatted = new Intl.NumberFormat('es-AR').format(p.price);
  // Sin currency guardado (precio cargado a mano sin tocar el selector de moneda) se trata como
  // USD, no como pesos — igual que el selector de la ficha lo muestra por defecto.
  return `${(!p.currency || p.currency === 'USD') ? 'USD' : '$'} ${formatted}`;
}

function todayLabel() {
  return new Date().toLocaleDateString('es-AR', { day: '2-digit', month: '2-digit', year: 'numeric' });
}

function ResultRow({ property, onAdd, added }) {
  const src = photoSrc(property.photos?.[0]);
  const totalSurface = firstPositiveSurface(property.surface, property.total_surface);
  const price = formatPrice(property.operations);
  return e('div', { className: 'mostrador-result-row' },
    e('div', { className: 'mostrador-result-thumb' },
      src ? e('img', { src, alt: '', loading: 'lazy' }) : e(Icons.Building, { width: 18, height: 18 }),
    ),
    e('div', { className: 'mostrador-result-info' },
      e('div', { className: 'mostrador-result-address' }, property.address || property.publication_title || 'Sin dirección'),
      e('div', { className: 'mostrador-result-meta' },
        [
          price,
          property.suite_amount > 0 ? `${property.suite_amount} hab.` : null,
          property.bathroom_amount > 0 ? `${property.bathroom_amount} baños` : null,
          totalSurface ? formatSurface(totalSurface) : null,
        ].filter(Boolean).join(' · ') || 'Sin datos de superficie',
      ),
    ),
    e('button', {
      className: `btn ${added ? 'ghost' : 'primary'} xs`,
      onClick: () => onAdd(property),
      disabled: added,
    }, added ? e(Icons.Check, { width: 13, height: 13 }) : e(Icons.Plus, { width: 13, height: 13 }), added ? 'Agregada' : 'Agregar'),
  );
}

function SurfaceBadge({ icon, value, label }) {
  return e('div', { className: 'mostrador-surface-badge' },
    e('div', { className: 'mostrador-surface-badge-icon' }, e(icon, { width: 14, height: 14 })),
    e('div', { className: 'mostrador-surface-badge-value' }, value),
    e('div', { className: 'mostrador-surface-badge-label' }, label),
  );
}

// Datos internos de la ficha que sirven al mostrar. La lista del buscador no los trae (proyección
// corta), por eso se piden con getPropertyById al agregar cada propiedad.
// Tokko dejó «Unknown» como valor por defecto en varios campos internos: no es un dato
const cleanFact = (v) => (v != null && String(v).trim() && !/^(unknown|n\/a|-+)$/i.test(String(v).trim()) ? String(v).trim() : '');

function internalFacts(property, full) {
  const d = full || {};
  const producer = [d.producer?.name, d.producer?.phone].filter(Boolean).join(' · ');
  return [
    ['Ref.', `#${property.id}${d.reference_code ? ` · ${d.reference_code}` : ''}`],
    ['Productor', producer],
    ['Comentarios', d.internal_data?.internal_comments],
  ].filter(([, v]) => cleanFact(v));
}

// Llave, alarma y dueño se cargan desde acá mismo y quedan en la ficha (los mismos campos que
// «Ubicación de llave» de la ficha y «Clave de alarma» / «Teléfono del dueño» de Alquileres temporarios):
// la próxima vez que se agrega la casa al mostrador aparecen solos.
const EDITABLE_FACTS = [
  { label: 'Llave', path: 'internal_data.key_location', get: (d) => d.internal_data?.key_location, placeholder: '¿Dónde está la llave?' },
  { label: 'Alarma', path: 'temporaryRental.alarmCode', get: (d) => d.temporaryRental?.alarmCode, placeholder: 'Clave de la alarma' },
  { label: 'Dueño', path: 'temporaryRental.ownerPhone', get: (d) => d.temporaryRental?.ownerPhone, placeholder: 'Nombre y teléfono del dueño' },
];

function FactField({ fact, full, onSave }) {
  const saved = cleanFact(full ? fact.get(full) : '');
  const [val, setVal] = useState(saved);
  const [state, setState] = useState(null);
  useEffect(() => { setVal(saved); }, [saved]);

  async function commit() {
    const v = val.trim();
    if (!full || v === saved) return;
    setState('saving');
    const ok = await onSave(fact.path, v);
    setState(ok ? 'saved' : 'error');
  }

  return e(React.Fragment, null,
    e('dt', null, fact.label),
    e('dd', { className: 'mostrador-fact' },
      e('input', {
        className: 'mostrador-fact-input no-print', value: val, disabled: !full, placeholder: fact.placeholder,
        onChange: (ev) => { setVal(ev.target.value); setState(null); },
        onBlur: commit,
        onKeyDown: (ev) => { if (ev.key === 'Enter') ev.currentTarget.blur(); if (ev.key === 'Escape') { setVal(saved); setState(null); } },
      }),
      state && e('span', { className: `mostrador-fact-state no-print ${state}` },
        state === 'saving' ? 'Guardando…' : state === 'saved' ? '✓ En la ficha' : 'No se guardó'),
      // En papel: el dato, o una raya para anotarlo a mano
      e('span', { className: 'print-only mostrador-fact-print' }, val.trim() || '____________________'),
    ),
  );
}

// En la hoja del cliente el teléfono del asesor sale solo si es un número completo (con característica)
function clientPhone(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  return digits.length >= 10 ? String(phone).trim() : '';
}

function InternalBlock({ property, full, note, noteState, onNoteChange, onSaveNote, onSaveFact }) {
  const facts = internalFacts(property, full);
  const current = note ?? '';
  const unchanged = current.trim() === String(full?.notes || '').trim();
  const buttonLabel = noteState === 'saving' ? 'Guardando…'
    : unchanged ? (noteState === 'saved' ? 'Guardado en la ficha' : 'Igual que en la ficha')
      : 'Guardar en la ficha';

  return e('div', { className: 'mostrador-internal' },
    !full && e('div', { className: 'mostrador-internal-loading no-print' }, 'Cargando datos internos…'),
    e('dl', { className: 'mostrador-internal-facts' },
      EDITABLE_FACTS.map((f) => e(FactField, { key: f.path, fact: f, full, onSave: (path, value) => onSaveFact(property.id, path, value) })),
      facts.map(([k, v]) => e(React.Fragment, { key: k }, e('dt', null, k), e('dd', null, String(v)))),
    ),
    e('div', { className: 'mostrador-internal-label' }, 'Datos para mostrar'),
    e('textarea', {
      className: 'mostrador-internal-notes no-print', rows: 4, value: current,
      placeholder: 'Pegá o escribí lo que hay que saber al mostrar esta casa…',
      onChange: (ev) => onNoteChange(property.id, ev.target.value),
    }),
    // El textarea no se imprime bien (corta el texto largo): en papel va este bloque con el mismo texto
    e('div', { className: 'mostrador-internal-notes-print print-only' }, current.trim() || '—'),
    e('div', { className: 'mostrador-internal-actions no-print' },
      e('button', {
        type: 'button', className: 'btn ghost xs', onClick: () => onSaveNote(property.id),
        disabled: !full || unchanged || noteState === 'saving',
      }, unchanged && noteState === 'saved' ? e(Icons.Check, { width: 12, height: 12 }) : null, buttonLabel),
      e('span', { className: 'mostrador-internal-hint' }, 'Llave, alarma, dueño y estas notas se guardan en la ficha y la próxima vez aparecen solos.'),
    ),
    noteState === 'error' && e('div', { className: 'mostrador-internal-error no-print' }, 'No se pudo guardar. Probá de nuevo.'),
    e('div', { className: 'mostrador-print-lines short' },
      e('div', { className: 'mostrador-print-line' }),
      e('div', { className: 'mostrador-print-line' }),
    ),
  );
}

function PrintRow({ property, qrSrc, onRemove, copy, full, note, noteState, onNoteChange, onSaveNote, onSaveFact }) {
  const src = photoSrc(property.photos?.[0]);
  const totalSurface = firstPositiveSurface(property.surface, property.total_surface);
  const coveredSurface = firstPositiveSurface(property.roofed_surface);
  const price = formatPrice(property.operations);
  const opType = property.operations?.[0]?.operation_type;

  return e('div', { className: 'mostrador-print-row' },
    e('button', {
      className: 'mostrador-print-remove no-print', onClick: () => onRemove(property.id), title: 'Quitar de la lista',
    }, e(Icons.Close, { width: 12, height: 12 })),

    e('div', { className: 'mostrador-print-surface' },
      totalSurface && e(SurfaceBadge, { icon: Icons.Maximize, value: formatSurface(totalSurface), label: 'Sup. total' }),
      coveredSurface && e(SurfaceBadge, { icon: Icons.Home2, value: formatSurface(coveredSurface), label: 'Sup. cub' }),
      e('div', { className: 'mostrador-print-icons' },
        e('span', null, e(Icons.Bed, { width: 12, height: 12 }), property.suite_amount != null ? property.suite_amount : '—'),
        e('span', { className: 'mostrador-print-icons-sep' }),
        e('span', null, e(Icons.Bath, { width: 12, height: 12 }), property.bathroom_amount != null ? property.bathroom_amount : '—'),
      ),
    ),

    e('div', { className: 'mostrador-print-media' },
      e('div', { className: 'mostrador-print-img' },
        src ? e('img', { src, alt: '' }) : e('div', { className: 'mostrador-print-noimg' }, e(Icons.Building, { width: 28, height: 28 })),
      ),
      price && e('div', { className: 'mostrador-print-price' }, `${opType ? `${opType} · ` : ''}${price}`),
    ),

    e('div', { className: 'mostrador-print-info' },
      e('div', { className: 'mostrador-print-address' }, property.address || property.publication_title || 'Sin dirección'),
      copy === 'interna'
        ? e(InternalBlock, { property, full, note, noteState, onNoteChange, onSaveNote, onSaveFact })
        : e('div', { className: 'mostrador-print-lines' },
            e('div', { className: 'mostrador-print-line' }),
            e('div', { className: 'mostrador-print-line' }),
            e('div', { className: 'mostrador-print-line' }),
          ),
    ),

    e('div', { className: 'mostrador-print-qr' },
      qrSrc
        ? e('img', { src: qrSrc, alt: 'Código QR de la propiedad' })
        : e('div', { className: 'mostrador-print-qr-placeholder' }),
      e('span', { className: 'mostrador-print-qr-label' }, 'Ver ficha'),
    ),
  );
}

export default function Mostrador({ session }) {
  const [sucursal, setSucursal] = useState(SUCURSALES[0]);
  const [search, setSearch] = useState('');
  const [results, setResults] = useState([]);
  const [loading, setLoading] = useState(false);
  const [selected, setSelected] = useState([]);
  const [qrMap, setQrMap] = useState({});
  // Quién atendió (por defecto, quien está logueado), para quién es la lista y qué hoja se ve/imprime
  const [agents, setAgents] = useState([]);
  const [agentId, setAgentId] = useState(session?.id || '');
  const [cliente, setCliente] = useState('');
  const [copy, setCopy] = useState('cliente');
  // Copia interna: ficha completa de cada propiedad, borrador de notas y estado del guardado
  const [fullMap, setFullMap] = useState({});
  const [notes, setNotes] = useState({});
  const [noteStates, setNoteStates] = useState({});
  const searchRef = useRef(null);

  useEffect(() => { getAgents().then((a) => setAgents(a || [])).catch(() => {}); }, []);
  useEffect(() => { if (!agentId && session?.id) setAgentId(session.id); }, [session?.id]);

  const agent = agents.find((a) => String(a._id) === String(agentId)) || null;
  const agentName = agent?.name || (String(agentId) === String(session?.id) ? session?.name : '') || '';
  const agentPhone = clientPhone(agent?.phoneNumber);

  async function loadFull(id) {
    try {
      const full = await getPropertyById(id);
      if (!full) return;
      setFullMap((prev) => ({ ...prev, [id]: full }));
      setNotes((prev) => (prev[id] !== undefined ? prev : { ...prev, [id]: full.notes || '' }));
    } catch (err) {
      console.error(err);
    }
  }

  function changeNote(id, value) {
    setNotes((prev) => ({ ...prev, [id]: value }));
    setNoteStates((prev) => ({ ...prev, [id]: undefined }));
  }

  async function saveNote(id) {
    const value = (notes[id] || '').trim();
    setNoteStates((prev) => ({ ...prev, [id]: 'saving' }));
    try {
      const updated = await updateProperty(id, { notes: value });
      setFullMap((prev) => ({ ...prev, [id]: { ...(prev[id] || {}), notes: updated?.notes ?? value } }));
      setNotes((prev) => ({ ...prev, [id]: updated?.notes ?? value }));
      setNoteStates((prev) => ({ ...prev, [id]: 'saved' }));
    } catch (err) {
      console.error(err);
      setNoteStates((prev) => ({ ...prev, [id]: 'error' }));
    }
  }

  // Llave / alarma / dueño cargados desde la copia interna: se guardan en la ficha de la propiedad
  async function saveFact(id, path, value) {
    try {
      const updated = await updateProperty(id, { [path]: value });
      setFullMap((prev) => ({ ...prev, [id]: { ...(prev[id] || {}), ...(updated && typeof updated === 'object' ? updated : {}) } }));
      return true;
    } catch (err) {
      console.error(err);
      return false;
    }
  }

  function printCopy() {
    window.print();
  }

  const runSearch = useCallback(async () => {
    if (!search.trim()) { setResults([]); return; }
    setLoading(true);
    try {
      const data = await getProperties({ limit: LIMIT, offset: 0, order: 'DESC', searchQuery: search });
      setResults(data?.objects || []);
    } catch (err) {
      console.error(err);
    } finally {
      setLoading(false);
    }
  }, [search]);

  function handleSearchKeyDown(ev) {
    if (ev.key === 'Enter') runSearch();
  }

  async function addProperty(property) {
    setSelected((prev) => (prev.some((p) => p.id === property.id) ? prev : [...prev, property]));
    if (!fullMap[property.id]) loadFull(property.id);
    if (qrMap[property.id]) return;
    try {
      const dataUrl = await QRCode.toDataURL(`${WEBSITE_URL}/propiedad/${property.id}`, {
        margin: 1, width: 160, color: { dark: '#16241d', light: '#ffffff' },
      });
      setQrMap((prev) => ({ ...prev, [property.id]: dataUrl }));
    } catch (err) {
      console.error(err);
    }
  }

  function removeProperty(id) {
    setSelected((prev) => prev.filter((p) => p.id !== id));
  }

  return e('div', { className: 'mostrador' },

    e('div', { className: 'mostrador-toolbar no-print' },
      e('div', { className: 'mostrador-toolbar-left' },
        e('h1', null, 'Mostrador de propiedades'),
        e('span', { className: 'prop-count-pill' }, `${selected.length} seleccionadas`),
      ),
      e('div', { className: 'mostrador-toolbar-right' },
        e('select', {
          className: 'filter-select', value: sucursal, onChange: (ev) => setSucursal(ev.target.value),
          title: 'Sucursal (aparece en el encabezado de la hoja impresa)',
        }, SUCURSALES.map((s) => e('option', { key: s, value: s }, s))),
        e('select', {
          className: 'filter-select', value: agentId, onChange: (ev) => setAgentId(ev.target.value),
          title: 'Quién atendió (sale en las dos hojas)',
        },
          e('option', { value: '' }, 'Atendió: sin elegir'),
          agents.map((a) => e('option', { key: a._id, value: a._id }, `Atendió: ${a.name}`)),
        ),
        e('button', {
          className: 'btn primary sm', onClick: printCopy, disabled: selected.length === 0,
        }, e(Icons.Printer, { width: 13, height: 13 }), copy === 'interna' ? 'Imprimir copia interna' : 'Imprimir hoja del cliente'),
      ),
    ),

    e('div', { className: 'mostrador-copy-bar no-print' },
      e('div', { className: 'mostrador-copy-toggle', role: 'tablist', 'aria-label': 'Qué hoja ver e imprimir' },
        COPIES.map((c) => e('button', {
          key: c.key, type: 'button', role: 'tab', 'aria-selected': copy === c.key,
          className: copy === c.key ? 'active' : '', onClick: () => setCopy(c.key),
        }, c.label)),
      ),
      e('input', {
        className: 'mostrador-client-input', value: cliente, onChange: (ev) => setCliente(ev.target.value),
        placeholder: 'Cliente (opcional, sale en la copia interna)', 'aria-label': 'Nombre del cliente',
      }),
      e('span', { className: 'mostrador-copy-hint' },
        copy === 'interna'
          ? 'Para la oficina: llave, alarma, dueño y las notas de cada casa. No se entrega al cliente.'
          : 'Se la lleva el cliente: fotos, datos, QR a la ficha, quién lo atendió y la fecha.'),
    ),

    e('div', { className: 'mostrador-search-panel no-print' },
      e('div', { className: 'mostrador-search-row' },
        e('div', { className: 'search toolbar-search mostrador-search' },
          e(Icons.Search, { width: 15, height: 15 }),
          e('input', {
            ref: searchRef, placeholder: 'Buscar por dirección, tipo, ref…', value: search,
            onChange: (ev) => setSearch(ev.target.value), onKeyDown: handleSearchKeyDown,
          }),
          search ? e('button', { className: 'search-clear', onClick: () => { setSearch(''); setResults([]); } }, e(Icons.Close, { width: 13, height: 13 })) : null,
        ),
        e('button', { className: 'btn ghost sm', onClick: runSearch }, e(Icons.Search, { width: 13, height: 13 }), 'Buscar'),
        loading && e('span', { className: 'mostrador-loading' }, 'Buscando…'),
      ),
      results.length > 0 && e('div', { className: 'mostrador-results' },
        results.map((p) => e(ResultRow, {
          key: p.id, property: p, onAdd: addProperty, added: selected.some((s) => s.id === p.id),
        })),
      ),
    ),

    e('div', { className: `mostrador-print-area${copy === 'interna' ? ' is-internal' : ''}` },
      e('div', { className: 'mostrador-print-topbar' }),
      e('div', { className: 'mostrador-print-header' },
        e('img', { className: 'mostrador-print-logo', src: '/logo.webp', alt: 'Silvia Fernández Propiedades' }),
        e('div', { className: 'mostrador-print-header-text' },
          e('div', { className: 'mostrador-print-title' },
            copy === 'interna' ? 'Copia interna · no entregar al cliente' : 'Propiedades seleccionadas'),
          e('div', { className: 'mostrador-print-meta' }, `Sucursal: ${sucursal}   ·   ${todayLabel()}`),
          (agentName || (copy === 'interna' && cliente.trim())) && e('div', { className: 'mostrador-print-agent' },
            agentName && e('span', null,
              e(Icons.User, { width: 12, height: 12 }),
              copy === 'interna' ? `Atendió: ${agentName}` : `Te atendió: ${agentName}`,
              agentPhone && copy !== 'interna' ? ` · ${agentPhone}` : '',
            ),
            copy === 'interna' && cliente.trim() && e('span', null, `Cliente: ${cliente.trim()}`),
          ),
        ),
      ),

      selected.length === 0
        ? e('div', { className: 'mostrador-empty no-print' },
            e(Icons.Building, { width: 40, height: 40 }),
            e('p', null, 'Buscá y agregá propiedades para armar la lista para imprimir'),
          )
        : e('div', { className: 'mostrador-print-list' },
            selected.map((p) => e(PrintRow, {
              key: p.id, property: p, qrSrc: qrMap[p.id], onRemove: removeProperty, copy,
              full: fullMap[p.id], note: notes[p.id], noteState: noteStates[p.id],
              onNoteChange: changeNote, onSaveNote: saveNote, onSaveFact: saveFact,
            })),
          ),

      e('div', { className: 'mostrador-print-footer' },
        e('span', { className: 'mostrador-print-footer-item' }, e(Icons.Phone, { width: 13, height: 13 }), PHONE_DISPLAY),
        e('span', { className: 'mostrador-print-footer-sep' }, '·'),
        e('span', { className: 'mostrador-print-footer-item' }, e(Icons.Globe, { width: 13, height: 13 }), WEBSITE_DISPLAY),
      ),
    ),
  );
}
