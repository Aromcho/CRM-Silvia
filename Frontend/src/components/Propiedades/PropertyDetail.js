'use client';
import React from 'react';
import Icons from '../Icons/Icons';
import EditableField from '../UI/EditableField';
import RichTextField from '../UI/RichTextField';
import PhotoManager from './PhotoManager';
import VideoManager from './VideoManager';
import MlStats from './MlStats';
import ZpStats from './ZpStats';
import PropertyMap from './PropertyMap';
import DuplicatePropertyModal from './DuplicatePropertyModal';
import { PropertyHealthStrip, PropertyLeads, PropertyDocuments } from './PropertyExtras';
import {
  updateProperty, updatePropertyStatus, syncPropertyMercadoLibre, checkPropertyMercadoLibre,
  getMercadoLibreListingTypes, upgradeMercadoLibreListingType, getMercadoLibreAvailableUpgrades,
  syncPropertyZonaProp, upgradeZonaPropPlan,
} from '@/services/api';
import { photoSrc, formatPrice, STATUS_LABELS, propertyWebUrl, LOCATION_SUGGESTIONS, BARRIO_SUGGESTIONS } from '@/lib/data';
import './Propiedades.css';
import './PropertyDetail.css';

const e = React.createElement;
const { useState, useEffect, useMemo, useCallback } = React;

const PAGE_TABS = [
  { key: 'detalles', label: 'Detalles' },
  { key: 'fotos', label: 'Fotos' },
  { key: 'videos', label: 'Videos' },
  { key: 'mapa', label: 'Mapa' },
  { key: 'difusion', label: 'Difusión' },
  { key: 'consultas', label: 'Consultas' },
  { key: 'documentos', label: 'Documentos' },
  { key: 'estadisticas', label: 'Estadísticas' },
];

const PROPERTY_TYPES = ['Casa', 'Departamento', 'PH', 'Terreno', 'Local', 'Oficina', 'Complejo'];
// Tokko trae los complejos como "Hotel" (y variantes); en el CRM se muestran como "Complejo".
const COMPLEJO_ALIASES = ['hotel', 'hoteles', 'apart hotel', 'emprendimiento'];
const displayTypeName = (name) => (COMPLEJO_ALIASES.includes(String(name || '').toLowerCase().trim()) ? 'Complejo' : (name || ''));

const ML_STATUS_LABELS = {
  active: 'Activo', paused: 'Pausado', closed: 'Cerrado', not_published: 'No publicado',
  not_yet_active: 'Pendiente de activación', under_review: 'En revisión de MercadoLibre',
  payment_required: 'Pendiente de pago', inactive: 'Inactivo',
};
// sub_status que ML informa cuando el aviso existe pero no está visible
const ML_SUB_STATUS_LABELS = {
  pack_quota_pending: 'Tu plan de MercadoLibre no tiene cupo libre para inmuebles. Pausá o finalizá otro aviso, o ampliá el plan en MercadoLibre: cuando haya lugar se activa solo.',
  waiting_for_patch: 'MercadoLibre pide corregir algo del aviso antes de activarlo.',
  held: 'MercadoLibre retuvo el aviso para revisión.',
  moderation: 'MercadoLibre está moderando el aviso (fotos o datos).',
};
const ML_OPERATION_LABELS = { venta: 'Venta', alquiler: 'Alquiler', alquiler_temporal: 'Alquiler temporal' };

// Traduce los errores de validación crudos que devuelve la API de MercadoLibre (JSON con códigos
// tipo "item.category_id.invalid") a frases en español que entienda alguien que no maneja la API.
const ML_ATTRIBUTE_LABELS = {
  TOTAL_AREA: 'la superficie total', COVERED_AREA: 'la superficie cubierta',
  BEDROOMS: 'los dormitorios', FULL_BATHROOMS: 'los baños', PARKING_LOTS: 'las cocheras',
  MAINTENANCE_FEE: 'las expensas', OPERATION: 'el tipo de operación', PROPERTY_TYPE: 'el tipo de propiedad',
  ROOMS: 'los ambientes', IS_SUITABLE_FOR_PETS: 'si admite mascotas',
  LAND_ACCESS: 'el acceso al terreno (Pavimentado / Tierra / Ripio, en la sección "Superficies y medidas")',
};
const ML_FIELD_LABELS = {
  category_id: 'la categoría de la propiedad', location: 'la ubicación (localidad)', price: 'el precio',
  pictures: 'las fotos', title: 'el título del aviso', currency_id: 'la moneda', attributes: 'los datos de la propiedad',
  listing_type_id: 'el tipo de publicación', available_quantity: 'la cantidad disponible', condition: 'la condición',
};
const ML_ERROR_CODE_MESSAGES = {
  'item.category_id.invalid': 'La categoría elegida para esta propiedad no es válida para publicar en MercadoLibre.',
  'item.location.invalid': 'Falta o está mal cargada la localidad de la propiedad.',
  'item.price.invalid': 'El precio cargado no es válido para MercadoLibre.',
  'item.pictures.length': 'Necesita al menos una foto para poder publicarse.',
  'item.pictures.invalid': 'Alguna de las fotos no pudo subirse a MercadoLibre.',
};

// "item.price.invalid" es el único caso donde el mensaje crudo de ML trae un dato concreto y útil
// (el precio mínimo exigido por la categoría, ej. "requires a minimum of price 10000") — antes se
// tapaba con el texto genérico de ML_ERROR_CODE_MESSAGES y esa cifra nunca llegaba a la pantalla.
function translateMinPriceError(cause) {
  const match = /minimum of price ([\d.,]+)/i.exec(cause.message || '');
  if (!match) return null;
  const min = Number(match[1].replace(/[.,]/g, ''));
  const formatted = Number.isFinite(min) ? min.toLocaleString('es-AR') : match[1];
  return `El precio cargado es menor al mínimo que exige MercadoLibre para esta categoría (mínimo: ${formatted}).`;
}

function translateMlCause(cause) {
  if (cause.code === 'item.price.invalid') return translateMinPriceError(cause) || ML_ERROR_CODE_MESSAGES[cause.code];
  if (ML_ERROR_CODE_MESSAGES[cause.code]) return ML_ERROR_CODE_MESSAGES[cause.code];
  // "The attributes [LAND_ACCESS] are required for category..." (item.attributes.missing_required):
  // el/los código/s van en el texto del mensaje, no en `references`.
  const missingMatch = /attributes \[([A-Z_, ]+)\]/.exec(cause.message || '');
  if (missingMatch) {
    const codes = missingMatch[1].split(',').map((c) => c.trim()).filter(Boolean);
    const labels = codes.map((c) => ML_ATTRIBUTE_LABELS[c] || c);
    return `Falta cargar ${labels.join(', ')}.`;
  }
  const ref = (cause.references || [])[0] || cause.code || '';
  const attrMatch = ref.match(/attributes\.([A-Z_]+)/);
  if (attrMatch && ML_ATTRIBUTE_LABELS[attrMatch[1]]) return `Falta cargar ${ML_ATTRIBUTE_LABELS[attrMatch[1]]}.`;
  const field = ref.replace(/^item\./, '').split('.')[0];
  if (ML_FIELD_LABELS[field]) return `Hay un problema con ${ML_FIELD_LABELS[field]} de la propiedad.`;
  return cause.message ? `MercadoLibre reportó: ${cause.message}` : 'Hay un dato que MercadoLibre no acepta y hay que revisar.';
}

function translateMlError(rawError) {
  if (!rawError) return [];
  try {
    const parsed = JSON.parse(rawError);
    if (Array.isArray(parsed.cause) && parsed.cause.length) {
      return [...new Set(parsed.cause.map(translateMlCause))];
    }
    return [parsed.message || rawError];
  } catch {
    return [rawError];
  }
}

// Junta, en lenguaje natural, lo que falta para publicar y las mejoras que sugiere MercadoLibre —
// se muestra siempre debajo del hint bar, sin importar en qué tab esté parado el usuario.
function MlPublishGuidance({ property }) {
  const listings = property.difusion?.mercadolibre?.listings || [];
  const blockers = [];
  const improvements = [];
  for (const l of listings) {
    const opLabel = ML_OPERATION_LABELS[l.operation_type] || l.operation_type;
    if (l.last_error) {
      for (const reason of translateMlError(l.last_error)) blockers.push({ opLabel, reason });
    } else if (l.status === 'active' && l.health_actions?.length) {
      for (const action of l.health_actions) improvements.push({ opLabel, action });
    }
  }
  if (!blockers.length && !improvements.length) return null;

  return e('div', { className: 'ml-guidance-bar' },
    blockers.length > 0 && e('div', { className: 'ml-guidance-block ml-guidance-error' },
      e('div', { className: 'ml-guidance-title' }, e(Icons.AlertTriangle, { width: 13, height: 13 }), 'Para publicarse en MercadoLibre necesita:'),
      e('ul', null, blockers.map((b, i) => e('li', { key: i }, listings.length > 1 ? `${b.opLabel}: ${b.reason}` : b.reason))),
    ),
    improvements.length > 0 && e('div', { className: 'ml-guidance-block ml-guidance-tip' },
      e('div', { className: 'ml-guidance-title' }, e(Icons.Star, { width: 13, height: 13 }), 'MercadoLibre sugiere mejorar:'),
      e('ul', null, improvements.map((im, i) => e('li', { key: i }, listings.length > 1 ? `${im.opLabel}: ${im.action.title}` : im.action.title))),
    ),
  );
}

function Row({ label, icon, children }) {
  return e('div', { className: 'prop-info-item' },
    e('div', { className: 'prop-info-label' }, icon && e(icon, { width: 12, height: 12 }), label),
    e('div', { className: 'prop-info-value' }, children),
  );
}

function Section({ title, children }) {
  return e('div', { className: 'detail-section' },
    e('h3', null, title),
    e('div', { className: 'prop-info-grid' }, children),
  );
}

function GroupedSection({ title, groups }) {
  return e('div', { className: 'detail-section' },
    e('h3', null, title),
    groups.filter((g) => g.rows.some(Boolean)).map((g, i) =>
      e('div', { key: g.label || i, className: 'detail-subgroup' },
        g.label && e('h4', null, g.label),
        e('div', { className: 'prop-info-grid' }, g.rows),
      ),
    ),
  );
}

function normalizeTagText(v) {
  return String(v || '').normalize('NFD').replace(/[̀-ͯ]/g, '').trim().toLowerCase();
}

const SERVICIOS_OPTIONS = [
  'Agua Corriente', 'Agua Potable', 'Alumbrado público', 'Biodigestores',
  'Cable', 'Cloaca', 'Electricidad', 'Energía trifásica',
  'Garagistas', 'Gas Envasado', 'Gas Natural', 'Instalación eléctrica subterránea',
  'Internet', 'Losa radiante general', 'Pavimento', 'Pozo negro',
  'Red de desagües pluviales', 'Teléfono', 'Televisión satelital', 'Wifi',
];

const AMBIENTES_OPTIONS = [
  'Altillo', 'Balcón', 'Balcón terraza', 'Baño de servicio',
  'Baulera', 'Biblioteca', 'Cocina', 'Cocina Americana',
  'Comedor diario', 'Departamento de Invitados', 'Escritorio', 'Galería',
  'Galpón', 'Jardín', 'Lavadero', 'Living comedor',
  'Oficina', 'Patio', 'Sala de juegos', 'Sala de reuniones',
  'Sótano', 'Terraza', 'Toilette', 'Vestidor',
];

const KNOWN_TAG_NAMES = new Set([...SERVICIOS_OPTIONS, ...AMBIENTES_OPTIONS].map(normalizeTagText));

// Checklist editable de "Servicios, ambientes y adicionales". A propósito NO lee/escribe
// `tags`/`custom_tags` (esos los pisa syncWithTokko.js cada 2 min) — usa `manual_tags`,
// un campo propio del CRM. La primera vez que se abre (manual_tags todavía no existe) arranca
// mostrando lo que ya vino sincronizado de Tokko como punto de partida, pero apenas se toca un
// checkbox pasa a guardarse en `manual_tags` y ese campo queda como única fuente de verdad.
function ServicesAmenitiesEditor({ property, saveField }) {
  const [search, setSearch] = useState('');
  const [expandedGroups, setExpandedGroups] = useState({});
  const [saving, setSaving] = useState(false);
  const [extra, setExtra] = useState('');

  const seeded = useMemo(() => {
    if (property.manual_tags) return property.manual_tags;
    return [...(property.tags || []), ...(property.custom_tags || [])].map((t) => t.name).filter(Boolean);
  }, [property.manual_tags, property.tags, property.custom_tags]);

  const checkedSet = useMemo(() => new Set(seeded.map(normalizeTagText)), [seeded]);

  const adicionalesOptions = useMemo(() => {
    const fromTokko = [...(property.tags || []), ...(property.custom_tags || [])]
      .filter((t) => t.name && !KNOWN_TAG_NAMES.has(normalizeTagText(t.name)))
      .map((t) => t.name);
    const fromManual = seeded.filter((n) => !KNOWN_TAG_NAMES.has(normalizeTagText(n)));
    return [...new Set([...fromTokko, ...fromManual])].filter(Boolean).sort((a, b) => a.localeCompare(b, 'es'));
  }, [property.tags, property.custom_tags, seeded]);

  async function toggle(name) {
    const key = normalizeTagText(name);
    const next = checkedSet.has(key) ? seeded.filter((n) => normalizeTagText(n) !== key) : [...seeded, name];
    setSaving(true);
    try { await saveField('manual_tags', next); }
    finally { setSaving(false); }
  }

  async function addExtra() {
    const name = extra.trim();
    if (!name || checkedSet.has(normalizeTagText(name))) { setExtra(''); return; }
    setExtra('');
    setSaving(true);
    try { await saveField('manual_tags', [...seeded, name]); }
    finally { setSaving(false); }
  }

  const q = normalizeTagText(search);
  const groups = [
    { key: 'Servicios', options: SERVICIOS_OPTIONS },
    { key: 'Ambientes', options: AMBIENTES_OPTIONS },
    { key: 'Adicionales', options: adicionalesOptions },
  ];

  return e('div', { className: 'services-editor' },
    e('div', { className: 'services-editor-search' },
      e(Icons.Search, { width: 15, height: 15 }),
      e('input', {
        placeholder: 'Buscar servicios, ambientes o adicionales', value: search,
        onChange: (ev) => setSearch(ev.target.value),
      }),
    ),
    groups.map(({ key, options }) => {
      const filtered = q ? options.filter((o) => normalizeTagText(o).includes(q)) : options;
      if (q && filtered.length === 0) return null;
      const showToggle = !q && filtered.length > 8;
      const expanded = !!q || !!expandedGroups[key] || !showToggle;
      const visible = expanded ? filtered : filtered.slice(0, 8);

      return e('div', { key, className: 'services-editor-group' },
        e('h4', null, key),
        options.length === 0
          ? e('div', { className: 'detail-empty-note' }, 'Sin adicionales cargados todavía.')
          : e('div', { className: 'services-editor-grid' },
              visible.map((name) => e('label', {
                key: name,
                className: `services-editor-item${checkedSet.has(normalizeTagText(name)) ? ' checked' : ''}`,
              },
                e('input', {
                  type: 'checkbox', checked: checkedSet.has(normalizeTagText(name)),
                  disabled: saving, onChange: () => toggle(name),
                }),
                e('span', null, name),
              )),
            ),
        key === 'Adicionales' && e('div', { className: 'services-editor-add' },
          e('input', {
            placeholder: 'Agregar otro adicional…', value: extra,
            onChange: (ev) => setExtra(ev.target.value),
            onKeyDown: (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); addExtra(); } },
          }),
          e('button', { type: 'button', className: 'btn ghost xs', onClick: addExtra }, e(Icons.Plus, { width: 12, height: 12 }), 'Agregar'),
        ),
        showToggle && e('button', {
          type: 'button', className: 'services-editor-toggle',
          onClick: () => setExpandedGroups((c) => ({ ...c, [key]: !expanded })),
        }, expanded ? 'Ver menos' : 'Ver más'),
      );
    }),
  );
}

const OP_CANONICAL = [
  { key: 'venta', label: 'Venta', match: (s) => /venta|sale/i.test(s || '') && !/temp/i.test(s || '') },
  { key: 'alquiler', label: 'Alquiler', match: (s) => /alquiler|rent/i.test(s || '') && !/temp/i.test(s || '') },
  { key: 'temporario', label: 'Alquiler temporario', match: (s) => /temp/i.test(s || '') },
];

// Mismos 3 valores que usan las integraciones con MercadoLibre/ZonaProp y OP_CANONICAL de arriba
// para reconocer el tipo de operación. Antes "Tipo de operación" era texto libre: una tilde,
// mayúscula o palabra distinta a estas rompía el matcheo y la operación dejaba de sincronizar
// sin ningún aviso. Con un desplegable fijo eso ya no puede pasar.
const OPERATION_TYPE_OPTIONS = ['Venta', 'Alquiler', 'Alquiler temporario'];

function OperationTabs({ operations, saveField }) {
  const tabs = OP_CANONICAL.map((c) => ({ ...c, opIndex: operations.findIndex((o) => c.match(o.operation_type)) }));
  const firstEnabled = tabs.find((t) => t.opIndex >= 0) || tabs[0];
  const [activeKey, setActiveKey] = useState(firstEnabled.key);
  const activeTab = tabs.find((t) => t.key === activeKey) || tabs[0];
  const op = activeTab.opIndex >= 0 ? operations[activeTab.opIndex] : null;
  // Antes esta fila solo se mostraba si ya había un precio cargado (`price &&`) — si la operación
  // todavía no tenía ninguno (lo normal recién entrada en tasación), no había forma de cargar el
  // primero desde acá. Con un valor por defecto la fila siempre se muestra y se puede completar.
  const price = op?.prices?.[0] || { price: '', currency: 'USD' };
  const hasPrice = !!price.price;
  // Interruptor "Mostrar precio en la web" (no aplica a temporario, que siempre va como
  // "Consultar precio"). Sin valor guardado vale el criterio de siempre de la web: venta muestra
  // el precio y alquiler no.
  const canTogglePrice = activeTab.key !== 'temporario';
  const showPrice = typeof op?.show_price === 'boolean' ? op.show_price : activeTab.key === 'venta';

  return e(React.Fragment, null,
    e('div', { className: 'op-tabs' },
      tabs.map((t) => e('button', {
        key: t.key,
        type: 'button',
        className: `op-tab${t.key === activeKey ? ' active' : ''}${t.opIndex < 0 ? ' disabled' : ''}`,
        onClick: () => setActiveKey(t.key),
      }, e('span', { className: 'op-tab-badge' }, e('span', { className: 'op-tab-dot' }), t.label))),
    ),
    op
      ? e('div', { className: 'prop-info-grid' },
          e(Row, { label: 'Tipo de operación' },
            e('select', {
              className: 'op-type-select',
              value: op.operation_type,
              onChange: (ev) => saveField(`operations.${activeTab.opIndex}.operation_type`, ev.target.value),
            }, OPERATION_TYPE_OPTIONS.map((o) => e('option', { key: o, value: o }, o))),
          ),
          e(Row, { label: 'Precio' },
            e('div', { className: 'price-currency-field' },
              e('select', {
                className: 'price-currency-select',
                value: price.currency || 'USD',
                onChange: (ev) => saveField(`operations.${activeTab.opIndex}.prices.0.currency`, ev.target.value),
              }, e('option', { value: 'USD' }, 'USD'), e('option', { value: 'ARS' }, 'ARS')),
              e(EditableField, { type: 'number', value: price.price, onSave: (v) => saveField(`operations.${activeTab.opIndex}.prices.0.price`, v) }),
              canTogglePrice && e('label', { className: 'price-web-toggle', title: 'Mostrar el precio en la web (apagado: "Consultar precio")' },
                e('button', {
                  type: 'button', className: `price-web-switch${showPrice ? ' on' : ''}`, role: 'switch', 'aria-checked': showPrice,
                  onClick: () => saveField(`operations.${activeTab.opIndex}.show_price`, !showPrice),
                }, e('span', { className: 'price-web-switch-knob' })),
                e('span', null, showPrice ? 'Precio visible en la web' : 'Web: "Consultar precio"'),
              ),
            ),
            !hasPrice && e('span', { className: 'price-missing-hint' }, 'Sin precio no se publica'),
          ),
        )
      : e('div', { className: 'op-disabled-note' }, 'Operación no habilitada para esta propiedad.'),
  );
}

function AttributesTable({ attrs }) {
  if (!attrs || !attrs.length) return e('div', { className: 'detail-empty-note' }, 'Sin atributos personalizados.');
  return e('div', { className: 'detail-attrs-table' },
    e('div', { className: 'detail-attrs-row detail-attrs-head' }, e('span', null, 'Nombre'), e('span', null, 'Valor')),
    attrs.map((a, i) => e('div', { key: i, className: 'detail-attrs-row' },
      e('span', null, a.name),
      e('span', null, `${a.value ?? '—'}${a.is_measure ? ' m²' : ''}${a.is_expenditure ? ' (expensa)' : ''}`),
    )),
  );
}


function CopyableFact({ icon, value, label }) {
  const [copied, setCopied] = useState(false);

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(String(value));
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch (err) {
      console.error(err);
    }
  }

  return e('button', {
    type: 'button',
    className: `detail-aside-fact detail-aside-fact-copy${copied ? ' copied' : ''}`,
    onClick: handleCopy,
    title: 'Copiar ID',
  },
    e(copied ? Icons.Check : icon, { width: 13, height: 13 }),
    e('span', null, copied ? 'Copiado' : label),
    !copied && e(Icons.Copy, { width: 12, height: 12, className: 'detail-aside-fact-copy-icon' }),
  );
}

let mlListingTypesCache = null;

function qualityTone(pct) {
  if (pct == null) return 'unknown';
  if (pct >= 80) return 'good';
  if (pct >= 50) return 'warn';
  return 'bad';
}

function MlListingRow({ listing: l, listingTypes, upgrades, onUpgrade }) {
  const [showRecs, setShowRecs] = useState(false);
  const [upgrading, setUpgrading] = useState(false);
  const tone = qualityTone(l.health_percentage);
  const actions = l.health_actions || [];

  async function handleTierChange(ev) {
    const nextTier = ev.target.value;
    if (!nextTier || nextTier === l.listing_type_id) return;
    const next = (upgrades || []).find((u) => u.id === nextTier);
    const nextLabel = next?.name || listingTypes.find((t) => t.id === nextTier)?.name || nextTier;
    const msg = next?.remaining != null
      ? `Vas a usar 1 de tus ${next.remaining} destaques "${nextLabel}" en este aviso. ¿Confirmás?`
      : `Cambiar a "${nextLabel}" puede tener un costo adicional en MercadoLibre. ¿Confirmás?`;
    if (!confirm(msg)) {
      ev.target.value = l.listing_type_id || '';
      return;
    }
    setUpgrading(true);
    try {
      await onUpgrade(l.operation_type, nextTier);
    } finally {
      setUpgrading(false);
    }
  }

  return e('div', { className: 'ml-listing-row' },
    e('div', { className: 'ml-listing-row-head' },
      e('div', { className: `difusion-card-status${l.status === 'active' ? ' on' : ''}` },
        e('span', { className: 'difusion-status-dot' }),
        `${ML_OPERATION_LABELS[l.operation_type] || l.operation_type}: ${ML_STATUS_LABELS[l.status] || l.status}`,
      ),
      l.url && e('a', { href: l.url, target: '_blank', rel: 'noopener noreferrer', className: 'btn ghost xs' },
        e(Icons.ExternalLink, { width: 12, height: 12 }), 'Ver aviso'),
    ),

    // Opciones: el nivel actual + los upgrades que ML admite para este aviso, con cuántos destaques
    // quedan de cada uno (sin cupo → deshabilitado). `upgrades` null = todavía cargando.
    l.item_id && e('div', { className: 'ml-tier-row' },
      e(Icons.Star, { width: 13, height: 13 }),
      e('select', {
        className: 'ml-tier-select', value: l.listing_type_id || '', disabled: upgrading || !upgrades?.length, onChange: handleTierChange,
      },
        e('option', { value: l.listing_type_id || '' },
          `${listingTypes.find((t) => t.id === l.listing_type_id)?.name || l.listing_type_id || 'Nivel actual'} (actual)`),
        (upgrades || []).filter((u) => u.id !== l.listing_type_id).map((u) => e('option', {
          key: u.id, value: u.id, disabled: !u.remaining,
        }, `${u.name} (${u.remaining ? `quedan ${u.remaining}` : 'sin cupo'})`)),
      ),
      upgrades && !upgrades.length && e('span', { className: 'ml-tier-hint' }, 'Sin destaques disponibles'),
    ),

    l.health_percentage != null && e('div', { className: 'ml-quality' },
      e('div', { className: 'ml-quality-head' },
        e('span', null, 'Calidad de la publicación'),
        e('span', { className: `ml-quality-pct tone-${tone}` }, `${l.health_percentage}%`),
      ),
      e('div', { className: 'ml-quality-bar' },
        e('div', { className: `ml-quality-fill tone-${tone}`, style: { width: `${l.health_percentage}%` } }),
      ),
      actions.length > 0 && e('button', {
        type: 'button', className: 'btn ghost xs ml-recs-toggle', onClick: () => setShowRecs((v) => !v),
      }, e(Icons.AlertTriangle, { width: 12, height: 12 }), `${showRecs ? 'Ocultar' : 'Ver'} qué falta (${actions.length})`),
      showRecs && e('div', { className: 'ml-goals' },
        e('div', { className: 'ml-goals-title' }, `${actions.length} ${actions.length === 1 ? 'objetivo por lograr' : 'objetivos por lograr'}`),
        actions.map((a, i) => e('div', { key: a.id || i, className: 'ml-goal-card' },
          e('div', { className: 'ml-goal-text' },
            e('div', { className: 'ml-goal-title' }, a.title),
            a.description && e('div', { className: 'ml-goal-desc' }, a.description),
          ),
          a.cta && e('span', { className: 'ml-goal-cta' }, a.cta),
        )),
      ),
    ),

    l.status !== 'active' && ML_SUB_STATUS_LABELS[l.sub_status] && e('div', { className: 'ml-listing-warn' }, ML_SUB_STATUS_LABELS[l.sub_status]),
    l.last_error && e('div', { className: 'ml-listing-error' }, translateMlError(l.last_error).join(' ')),
    l.updated_at && e('div', { className: 'difusion-card-updated' },
      `Actualizado ${new Date(l.updated_at).toLocaleDateString('es-AR')}`),
  );
}

// Chequeo previo contra MercadoLibre (sin publicar): muestra si el aviso pasaría y, por cada dato que
// ML exija y falte, un campo para completarlo acá mismo. Se guarda en property.ml_attributes, así que
// sirve también para obligatorios nuevos que ML agregue y que el CRM no tenga como campo propio.
function MlRequirementInput({ attr, onSave }) {
  const [value, setValue] = useState(attr.current ?? '');
  const [saving, setSaving] = useState(false);
  async function save() {
    if (String(value).trim() === '') return;
    setSaving(true);
    try { await onSave(attr.id, value); } finally { setSaving(false); }
  }
  const input = attr.values.length
    ? e('select', { className: 'ml-tier-select', value, onChange: (ev) => setValue(ev.target.value) },
        e('option', { value: '' }, 'Elegí una opción…'),
        attr.values.map((v) => e('option', { key: v.id, value: v.id }, v.name)))
    : e('input', {
        className: 'ml-req-input', value, placeholder: attr.unit ? `Ej: 120 (${attr.unit})` : 'Valor',
        inputMode: /number/.test(attr.value_type) ? 'decimal' : 'text',
        onChange: (ev) => setValue(ev.target.value), onKeyDown: (ev) => { if (ev.key === 'Enter') save(); },
      });
  return e('div', { className: 'ml-req-row' },
    e('label', { className: 'ml-req-label' }, attr.name),
    e('div', { className: 'ml-req-control' },
      input,
      e('button', { type: 'button', className: 'btn xs', onClick: save, disabled: saving || String(value).trim() === '' },
        saving ? 'Guardando…' : 'Guardar'),
    ),
  );
}

function MlRequirements({ property, refreshKey, onChanged }) {
  const [check, setCheck] = useState(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState('');

  async function run() {
    setLoading(true);
    setFailed('');
    try { setCheck(await checkPropertyMercadoLibre(property.id)); } catch (err) { setFailed(err.message || 'No se pudo chequear.'); } finally { setLoading(false); }
  }
  useEffect(() => { run(); }, [property.id, refreshKey]);

  async function saveAttr(attrId, value) {
    await updateProperty(property.id, { [`ml_attributes.${attrId}`]: value });
    await run();
    onChanged?.();
  }

  if (loading && !check) return e('div', { className: 'ml-req ml-req-loading' }, 'Chequeando con MercadoLibre…');
  if (failed) return e('div', { className: 'ml-req ml-req-bad' }, `No se pudo chequear con MercadoLibre: ${failed}`);
  if (!check) return null;
  if (check.ok) return e('div', { className: 'ml-req ml-req-ok' }, e(Icons.Check, { width: 13, height: 13 }), 'MercadoLibre acepta el aviso: está lista para publicar.');

  const multi = check.operations.length > 1;
  return e('div', { className: 'ml-req ml-req-bad' },
    e('div', { className: 'ml-guidance-title' }, e(Icons.AlertTriangle, { width: 13, height: 13 }), 'Antes de publicar en MercadoLibre:'),
    check.notes.map((n, i) => e('p', { key: `n${i}`, className: 'ml-req-note' }, n)),
    check.operations.filter((o) => !o.ok).map((o) => e('div', { key: o.operation_type, className: 'ml-req-op' },
      multi && e('div', { className: 'ml-req-op-title' }, ML_OPERATION_LABELS[o.operation_type] || o.operation_type),
      o.missing.length > 0 && e('p', { className: 'ml-req-note' }, 'MercadoLibre exige estos datos. Completalos acá:'),
      o.missing.map((a) => e(MlRequirementInput, { key: a.id, attr: a, onSave: saveAttr })),
      o.errors.flatMap(translateMlError).map((msg, i) => e('p', { key: `e${i}`, className: 'ml-req-note' }, `• ${msg}`)),
    )),
    e('button', { type: 'button', className: 'btn ghost xs', onClick: run, disabled: loading },
      e(Icons.RefreshCw, { width: 12, height: 12 }), loading ? 'Chequeando…' : 'Volver a chequear'),
  );
}

function MercadoLibreCard({ property, onSynced }) {
  const [syncing, setSyncing] = useState(false);
  const [error, setError] = useState('');
  const [checkKey, setCheckKey] = useState(0);
  const [listingTypes, setListingTypes] = useState(mlListingTypesCache || []);
  const [upgrades, setUpgrades] = useState(null);
  const data = property.difusion?.mercadolibre;
  const listings = data?.listings || [];

  useEffect(() => {
    if (mlListingTypesCache) return;
    getMercadoLibreListingTypes()
      .then((types) => { mlListingTypesCache = types || []; setListingTypes(mlListingTypesCache); })
      .catch(() => {});
  }, []);

  const loadUpgrades = useCallback(() => {
    getMercadoLibreAvailableUpgrades(property.id).then((u) => setUpgrades(u || {})).catch(() => setUpgrades({}));
  }, [property.id]);

  useEffect(() => { loadUpgrades(); }, [loadUpgrades]);

  async function handleSync() {
    setSyncing(true);
    setError('');
    try {
      const result = await syncPropertyMercadoLibre(property.id);
      onSynced(result.listings || []);
    } catch (err) {
      setError(err.message || 'No se pudo sincronizar con MercadoLibre.');
    } finally {
      setSyncing(false);
      setCheckKey((k) => k + 1);
    }
  }

  async function handleUpgrade(operationType, listingTypeId) {
    try {
      const result = await upgradeMercadoLibreListingType(property.id, { operation_type: operationType, listing_type_id: listingTypeId });
      onSynced(result.listings || []);
      setError('');
    } catch (err) {
      setError(err.message || 'No se pudo cambiar el nivel de publicación.');
    } finally {
      loadUpgrades();
    }
  }

  const thumb = photoSrc(property.photos?.[0]);

  return e('div', { className: 'difusion-card', style: { '--difusion-accent': '#ffe600' } },
    e('div', { className: 'difusion-card-head' },
      e('div', { className: 'difusion-card-title-group' },
        thumb && e('img', { src: thumb, alt: '', className: 'difusion-card-thumb' }),
        e('div', { className: 'difusion-card-title' }, 'MercadoLibre'),
      ),
      e('button', {
        type: 'button', className: 'btn ghost xs', onClick: handleSync, disabled: syncing,
      }, e(Icons.RefreshCw, { width: 12, height: 12 }), syncing ? 'Sincronizando…' : 'Sincronizar ahora'),
    ),
    listings.length === 0
      ? e('div', { className: 'difusion-card-status' }, e('span', { className: 'difusion-status-dot' }), 'Todavía no se publicó')
      : listings.map((l) => e(MlListingRow, { key: l.operation_type, listing: l, listingTypes, upgrades: upgrades ? (upgrades[l.operation_type] || []) : null, onUpgrade: handleUpgrade })),
    error && e('div', { className: 'ml-listing-error' }, error),
    e(MlRequirements, { property, refreshKey: `${checkKey}-${property.updatedAt || ''}` }),
  );
}

const ZP_PLAN_LABELS_DETAIL = { SIMPLE: 'Simple', DESTACADO: 'Destacado', HOME: 'Home' };
const ZP_PLAN_OPTIONS = ['SIMPLE', 'DESTACADO', 'HOME'];

function ZonaPropCard({ property, onSynced }) {
  const [syncing, setSyncing] = useState(false);
  const [upgrading, setUpgrading] = useState(false);
  const [error, setError] = useState('');
  const [showWarnings, setShowWarnings] = useState(false);
  const data = property.difusion?.zonaprop || {};
  const warnings = data.warnings || [];

  async function handleSync() {
    setSyncing(true);
    setError('');
    try {
      const result = await syncPropertyZonaProp(property.id);
      onSynced(result.zonaprop || {});
    } catch (err) {
      setError(err.message || 'No se pudo sincronizar con ZonaProp.');
    } finally {
      setSyncing(false);
    }
  }

  async function handlePlanChange(ev) {
    const nextPlan = ev.target.value;
    if (!nextPlan || nextPlan === data.tipoDePublicacion) return;
    if (!confirm(`Cambiar a "${ZP_PLAN_LABELS_DETAIL[nextPlan]}" consume un crédito de ese plan en ZonaProp (si no hay disponible, va a fallar). ¿Confirmás?`)) return;
    setUpgrading(true);
    setError('');
    try {
      const zonaprop = await upgradeZonaPropPlan(property.id, nextPlan);
      onSynced(zonaprop || {});
      if (zonaprop?.last_error) setError(zonaprop.last_error);
    } catch (err) {
      setError(err.message || 'No se pudo cambiar el plan de ZonaProp.');
    } finally {
      setUpgrading(false);
    }
  }

  const thumb = photoSrc(property.photos?.[0]);

  return e('div', { className: 'difusion-card', style: { '--difusion-accent': '#8bc53f' } },
    e('div', { className: 'difusion-card-head' },
      e('div', { className: 'difusion-card-title-group' },
        thumb && e('img', { src: thumb, alt: '', className: 'difusion-card-thumb' }),
        e('div', { className: 'difusion-card-title' }, 'ZonaProp'),
      ),
      e('button', {
        type: 'button', className: 'btn ghost xs', onClick: handleSync, disabled: syncing,
      }, e(Icons.RefreshCw, { width: 12, height: 12 }), syncing ? 'Sincronizando…' : 'Sincronizar ahora'),
    ),
    !data.codigoAviso
      ? e('div', { className: 'difusion-card-status' }, e('span', { className: 'difusion-status-dot' }), 'Todavía no se publicó')
      : e('div', { className: 'ml-listing-row' },
          e('div', { className: 'ml-listing-row-head' },
            e('div', { className: `difusion-card-status${data.published ? ' on' : ''}` },
              e('span', { className: 'difusion-status-dot' }),
              `${data.published ? 'Publicado' : 'Sin publicar'}${data.tipoDePublicacion ? ` — ${ZP_PLAN_LABELS_DETAIL[data.tipoDePublicacion] || data.tipoDePublicacion}` : ''}`,
            ),
            data.url && e('a', { href: data.url, target: '_blank', rel: 'noopener noreferrer', className: 'btn ghost xs' },
              e(Icons.ExternalLink, { width: 12, height: 12 }), 'Ver aviso'),
          ),
          e('div', { className: 'ml-tier-row' },
            e(Icons.Star, { width: 13, height: 13 }),
            e('select', {
              className: 'ml-tier-select', value: data.tipoDePublicacion || 'SIMPLE', disabled: upgrading, onChange: handlePlanChange,
            }, ZP_PLAN_OPTIONS.map((p) => e('option', { key: p, value: p }, ZP_PLAN_LABELS_DETAIL[p]))),
          ),
          warnings.length > 0 && e('button', {
            type: 'button', className: 'btn ghost xs ml-recs-toggle', onClick: () => setShowWarnings((v) => !v),
          }, e(Icons.AlertTriangle, { width: 12, height: 12 }), `${showWarnings ? 'Ocultar' : 'Ver'} avisos (${warnings.length})`),
          showWarnings && e('div', { className: 'ml-goals' },
            warnings.map((w, i) => e('div', { key: i, className: 'ml-goal-card' },
              e('div', { className: 'ml-goal-text' },
                e('div', { className: 'ml-goal-title' }, w.code),
                w.message && e('div', { className: 'ml-goal-desc' }, w.message),
              ),
            )),
          ),
          data.last_error && e('div', { className: 'ml-listing-error' }, data.last_error),
          data.updated_at && e('div', { className: 'difusion-card-updated' },
            `Actualizado ${new Date(data.updated_at).toLocaleDateString('es-AR')}`),
        ),
    error && e('div', { className: 'ml-listing-error' }, error),
  );
}

export default function PropertyDetail({ property: initialProperty, onBack, onClose, canClose }) {
  const [property, setProperty] = useState(initialProperty);
  const [activeTab, setActiveTab] = useState('detalles');
  const [changingStatus, setChangingStatus] = useState(false);
  const [showDuplicateModal, setShowDuplicateModal] = useState(false);

  useEffect(() => { setProperty(initialProperty); }, [initialProperty]);
  useEffect(() => {
    if (typeof document !== 'undefined') {
      document.title = property.publication_title || property.address || 'Propiedad — CRM';
    }
  }, [property.publication_title, property.address]);

  async function saveField(path, value) {
    const updated = await updateProperty(property.id, { [path]: value });
    setProperty(updated);
    return updated;
  }

  async function handleStatusChange(newStatus) {
    if (newStatus === property.status) return;
    setChangingStatus(true);
    try {
      const updated = await updatePropertyStatus(property.id, newStatus);
      setProperty(updated);
    } catch (err) {
      alert(err.message || 'No se pudo cambiar el estado.');
    } finally {
      setChangingStatus(false);
    }
  }

  async function saveLocation(lat, lng) {
    const updated = await updateProperty(property.id, { geo_lat: lat, geo_long: lng });
    setProperty(updated);
  }

  function onMercadoLibreSynced(listings) {
    setProperty((prev) => ({
      ...prev,
      difusion: {
        ...prev.difusion,
        mercadolibre: { ...prev.difusion?.mercadolibre, listings },
      },
    }));
  }

  function onZonapropSynced(zonaprop) {
    setProperty((prev) => ({
      ...prev,
      difusion: {
        ...prev.difusion,
        zonaprop: { ...prev.difusion?.zonaprop, ...zonaprop },
      },
    }));
  }

  const photos = property.photos || [];
  const videos = property.videos || [];
  const priceLabel = formatPrice(property.operations);
  // La portada elegida (is_front_cover), la misma que muestra la web
  const cover = photoSrc(photos.find((p) => p.is_front_cover && !p.is_blueprint) || photos[0]);
  const owners = (property.internal_data?.property_owners || []).filter((o) => o?.name || o?.cellphone || o?.phone);

  function goTab(key) {
    setActiveTab(key);
    if (typeof document !== 'undefined') {
      document.querySelector('.detail-tabs')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }

  return e('div', { className: 'property-detail' },
    e('div', { className: 'detail-header' },
      e('button', { className: 'btn ghost sm detail-back', onClick: onBack },
        e(Icons.ChevronLeft, { width: 14, height: 14 }), 'Propiedades'),
      e('div', { className: 'detail-crumb-sep' }, '/'),
      e('h1', null, e(EditableField, {
        value: property.publication_title,
        placeholder: property.address || 'Propiedad',
        onSave: (v) => saveField('publication_title', v),
      })),
      e('div', { className: 'detail-header-actions' },
        e('button', {
          className: 'btn ghost sm', onClick: () => setShowDuplicateModal(true),
          title: 'Crear una copia de esta propiedad con otro ID para publicarla con otra operación (ej. alquiler temporario)',
        }, e(Icons.Copy, { width: 13, height: 13 }), 'Duplicar'),
        e('a', {
          href: propertyWebUrl(property), target: '_blank', rel: 'noopener noreferrer', className: 'btn ghost sm',
        }, e(Icons.ExternalLink, { width: 13, height: 13 }), 'Ver en la web'),
        canClose && e('button', { className: 'btn ghost sm', onClick: onClose, title: 'Cerrar pestaña' },
          e(Icons.Close, { width: 14, height: 14 }), 'Cerrar'),
      ),
    ),

    e(PropertyHealthStrip, { property, onGoTab: goTab }),

    e('div', { className: 'detail-pinned' },
      e('div', { className: 'detail-section detail-section-split' },
        e('aside', { className: 'detail-section-aside' },
          e('div', { className: 'detail-aside-card' },
            cover
              ? e('div', { className: 'detail-aside-cover' }, e('img', { src: cover, alt: 'Portada' }))
              : e('div', { className: 'detail-aside-cover empty' }, e(Icons.Building, { width: 28, height: 28 })),
            e('div', { className: 'detail-aside-body' },
              priceLabel && e('div', { className: 'detail-aside-price' }, priceLabel),

              e('div', { className: 'detail-aside-facts' },
                e(CopyableFact, { icon: Icons.Hash, value: property.id, label: `ID ${property.id}` }),
                property.reference_code && e('div', { className: 'detail-aside-fact' }, e(Icons.Tag, { width: 13, height: 13 }), property.reference_code),
                property.location?.name && e('div', { className: 'detail-aside-fact' }, e(Icons.MapPin, { width: 13, height: 13 }), property.location.name),
                photos.length > 0 && e('div', { className: 'detail-aside-fact' }, e(Icons.Image, { width: 13, height: 13 }), `${photos.length} foto${photos.length === 1 ? '' : 's'}`),
                owners.map((o, i) => {
                  const phone = String(o.cellphone || o.phone || '').replace(/\D/g, '');
                  return e('div', { key: `owner-${i}`, className: 'detail-aside-fact detail-owner', title: 'Dueño' },
                    e(Icons.Users, { width: 13, height: 13 }),
                    e('span', null, `Dueño: ${o.name || 'sin nombre'}`),
                    phone && e('a', { href: `https://wa.me/${phone.startsWith('54') ? phone : `549${phone.replace(/^0/, '')}`}`, target: '_blank', rel: 'noopener noreferrer' }, o.cellphone || o.phone),
                  );
                }),
              ),
            ),
          ),
        ),
        e('div', { className: 'detail-section-main' },
          e('h3', null, 'Dirección'),
          e('div', { className: 'detail-summary-table' },
            e('div', { className: 'detail-summary-row' },
              e('div', { className: 'prop-info-label' }, e(Icons.MapPin, { width: 12, height: 12 }), 'Dirección'),
              e(EditableField, { value: property.address, onSave: (v) => saveField('address', v) }),
            ),
            e('div', { className: 'detail-summary-row' },
              e('div', { className: 'prop-info-label' }, e(Icons.Tag, { width: 12, height: 12 }), 'Referencia | Tipo'),
              e('div', { className: 'ref-type-field' },
                e('span', null, property.reference_code || '—'),
                e('span', null, ' | '),
                e('select', {
                  value: displayTypeName(property.type?.name),
                  onChange: (ev) => saveField('type.name', ev.target.value),
                },
                  e('option', { value: '' }, 'Sin especificar'),
                  PROPERTY_TYPES.map((t) => e('option', { key: t, value: t }, t)),
                  // Un tipo de Tokko que no está en la lista se muestra tal cual, en vez de "Sin especificar".
                  !PROPERTY_TYPES.includes(displayTypeName(property.type?.name)) && property.type?.name
                    && e('option', { key: property.type.name, value: property.type.name }, property.type.name),
                ),
              ),
            ),
            e('div', { className: 'detail-summary-row' },
              e('div', { className: 'prop-info-label' }, e(Icons.Edit, { width: 12, height: 12 }), 'Título de publicación'),
              e(EditableField, { value: property.publication_title, onSave: (v) => saveField('publication_title', v) }),
            ),
            e('div', { className: 'detail-summary-row' },
              e('div', { className: 'prop-info-label' }, e(Icons.Globe, { width: 12, height: 12 }), 'Ubicación'),
              e(EditableField, { value: property.location?.full_location, onSave: (v) => saveField('location.full_location', v), suggestions: LOCATION_SUGGESTIONS }),
            ),
            e('div', { className: 'detail-summary-row' },
              e('div', { className: 'prop-info-label' }, e(Icons.MapPin, { width: 12, height: 12 }), 'Barrio / zona'),
              e(EditableField, { value: property.location?.name, onSave: (v) => saveField('location.name', v), suggestions: BARRIO_SUGGESTIONS }),
            ),
          ),
          e('select', {
            className: `detail-status-bar detail-status-select badge-${property.status}`,
            value: property.status,
            disabled: changingStatus,
            onChange: (ev) => handleStatusChange(ev.target.value),
          }, Object.entries(STATUS_LABELS).map(([key, label]) => e('option', { key, value: key }, label))),
        ),
      ),
    ),

    e('div', { className: 'detail-tabs' },
      PAGE_TABS.map((t) => e('button', {
        key: t.key, type: 'button',
        className: `detail-tab${activeTab === t.key ? ' active' : ''}`,
        onClick: () => setActiveTab(t.key),
      }, t.label,
        t.key === 'fotos' && photos.length > 0 && e('span', { className: 'detail-tab-count' }, photos.length),
        t.key === 'videos' && videos.length > 0 && e('span', { className: 'detail-tab-count' }, videos.length),
      )),
    ),

    e('div', { className: 'detail-hint-bar' },
      e(Icons.Edit, { width: 12, height: 12 }),
      'Hacé click en cualquier dato para editarlo. Los cambios se guardan solos.',
    ),

    e(MlPublishGuidance, { property }),

    e('div', { className: 'detail-layout' },
      activeTab === 'fotos'
        ? e('div', { className: 'detail-main' }, e(PhotoManager, { property, onPropertyChange: setProperty }))
        : activeTab === 'videos'
        ? e('div', { className: 'detail-main' }, e(VideoManager, { property, onPropertyChange: setProperty }))
        : activeTab === 'mapa'
        ? e('div', { className: 'detail-main' },
            e('div', { className: 'detail-section' },
              e('h3', null, 'Ubicación en el mapa'),
              e(PropertyMap, { property, onLocationChange: saveLocation }),
            ),
          )
        : activeTab === 'difusion'
        ? e('div', { className: 'detail-main' },
            e('div', { className: 'detail-section' },
              e('h3', null, 'Difusión en portales'),
              e('p', { className: 'detail-section-sub' }, 'Se publica sola en MercadoLibre y ZonaProp cuando la propiedad está disponible. Acá ves el estado real de cada aviso, el plan y los errores, y podés reintentar o subir de plan.'),
              e('div', { className: 'difusion-grid' },
                e(MercadoLibreCard, { key: 'mercadolibre', property, onSynced: onMercadoLibreSynced }),
                e(ZonaPropCard, { key: 'zonaprop', property, onSynced: onZonapropSynced }),
              ),
            ),
          )
        : activeTab === 'consultas'
        ? e('div', { className: 'detail-main' },
            e('div', { className: 'detail-section' },
              e('h3', null, 'Consultas por esta propiedad'),
              e(PropertyLeads, { property }),
            ),
          )
        : activeTab === 'documentos'
        ? e('div', { className: 'detail-main' },
            e('div', { className: 'detail-section' },
              e('h3', null, 'Documentos'),
              e(PropertyDocuments, { property }),
            ),
          )
        : activeTab === 'estadisticas'
        ? e('div', { className: 'detail-main' },
            e('div', { className: 'detail-section' },
              e('h3', null, 'Estadísticas de MercadoLibre'),
              e('p', { className: 'detail-section-sub' }, 'Visitas, contactos e interesados que generó esta propiedad en MercadoLibre.'),
              e(MlStats, { property }),
            ),
            e('div', { className: 'detail-section' },
              e('h3', null, 'Estadísticas de ZonaProp'),
              e('p', { className: 'detail-section-sub' }, 'Leads que generó esta propiedad en ZonaProp.'),
              e(ZpStats, { property }),
            ),
          )
        : e('div', { className: 'detail-main' },

        e('div', { className: 'detail-section' },
          e('h3', null, 'Tasación'),
          e(OperationTabs, { operations: property.operations || [], saveField }),
          e('div', { className: 'prop-info-grid' },
            e(Row, { label: 'Crédito', icon: Icons.Check }, e(EditableField, { value: property.credit_eligible, onSave: (v) => saveField('credit_eligible', v), placeholder: 'No especificado' })),
            e(Row, { label: 'Expensas', icon: Icons.DollarSign }, e(EditableField, { type: 'number', value: property.expenses, onSave: (v) => saveField('expenses', v) })),
          ),
        ),

        e(GroupedSection, {
          title: 'Información general',
          groups: [
            {
              label: 'Características generales',
              rows: [
                e(Row, { key: 'amb', label: 'Ambientes', icon: Icons.Layers }, e(EditableField, { type: 'number', value: property.room_amount, onSave: (v) => saveField('room_amount', v) })),
                e(Row, { key: 'age', label: 'Antigüedad', icon: Icons.Calendar }, e(EditableField, { type: 'number', value: property.age, onSave: (v) => saveField('age', v) })),
                e(Row, { key: 'bath', label: 'Baños', icon: Icons.Bath }, e(EditableField, { type: 'number', value: property.bathroom_amount, onSave: (v) => saveField('bathroom_amount', v) })),
                e(Row, { key: 'cond', label: 'Condición', icon: Icons.Check }, e(EditableField, { value: property.property_condition, onSave: (v) => saveField('property_condition', v) })),
                e(Row, { key: 'room', label: 'Dormitorios', icon: Icons.Bed }, e(EditableField, { type: 'number', value: property.suite_amount, onSave: (v) => saveField('suite_amount', v) })),
                e(Row, { key: 'orient', label: 'Orientación', icon: Icons.Compass }, e(EditableField, { value: property.orientation, onSave: (v) => saveField('orientation', v) })),
                e(Row, { key: 'floors', label: 'Plantas', icon: Icons.Home2 }, e(EditableField, { type: 'number', value: property.floors_amount, onSave: (v) => saveField('floors_amount', v) })),
                e(Row, { key: 'sit', label: 'Situación', icon: Icons.Tag }, e(EditableField, { value: property.situation, onSave: (v) => saveField('situation', v) })),
                e(Row, { key: 'suites', label: 'Suites', icon: Icons.Bed }, e(EditableField, { type: 'number', value: property.total_suites, onSave: (v) => saveField('total_suites', v) })),
                e(Row, { key: 'suitescl', label: 'Suites con placares', icon: Icons.Bed }, e(EditableField, { type: 'number', value: property.suites_with_closets, onSave: (v) => saveField('suites_with_closets', v) })),
                e(Row, { key: 'toilet', label: 'Toilettes', icon: Icons.Bath }, e(EditableField, { type: 'number', value: property.toilet_amount, onSave: (v) => saveField('toilet_amount', v) })),
                e(Row, { key: 'zon', label: 'Zonificación', icon: Icons.MapPin }, e(EditableField, { value: property.zonification, onSave: (v) => saveField('zonification', v) })),
                e(Row, { key: 'distmar', label: 'Distancia al mar', icon: Icons.Droplet }, e(EditableField, { value: property.distanciaMar, onSave: (v) => saveField('distanciaMar', v), placeholder: 'Ej: 500m — click para agregar' })),
                e(Row, { key: 'mascotas', label: 'Apto mascotas', icon: Icons.Paw },
                  e('label', { className: `services-editor-item${property.aptoMascotas ? ' checked' : ''}` },
                    e('input', {
                      type: 'checkbox', checked: !!property.aptoMascotas,
                      onChange: () => saveField('aptoMascotas', !property.aptoMascotas),
                    }),
                    e('span', null, property.aptoMascotas ? 'Sí' : 'No'),
                  ),
                ),
                e(Row, { key: 'aptocredito', label: 'Apto crédito', icon: Icons.Check },
                  e('label', { className: `services-editor-item${property.aptoCredito ? ' checked' : ''}` },
                    e('input', {
                      type: 'checkbox', checked: !!property.aptoCredito,
                      onChange: () => saveField('aptoCredito', !property.aptoCredito),
                    }),
                    e('span', null, property.aptoCredito ? 'Sí' : 'No'),
                  ),
                ),
                e(Row, { key: 'aptofinanciacion', label: 'Apto financiación', icon: Icons.DollarSign },
                  e('label', { className: `services-editor-item${property.aptoFinanciacion ? ' checked' : ''}` },
                    e('input', {
                      type: 'checkbox', checked: !!property.aptoFinanciacion,
                      onChange: () => saveField('aptoFinanciacion', !property.aptoFinanciacion),
                    }),
                    e('span', null, property.aptoFinanciacion ? 'Sí' : 'No'),
                  ),
                ),
              ],
            },
            {
              label: 'Cocheras',
              rows: [
                e(Row, { key: 'park', label: 'Cocheras', icon: Icons.Car }, e(EditableField, { type: 'number', value: property.parking_lot_amount, onSave: (v) => saveField('parking_lot_amount', v) })),
                e(Row, { key: 'parkc', label: 'Cocheras cubiertas', icon: Icons.Car }, e(EditableField, { type: 'number', value: property.covered_parking_lot, onSave: (v) => saveField('covered_parking_lot', v) })),
                e(Row, { key: 'parku', label: 'Cocheras descubiertas', icon: Icons.Car }, e(EditableField, { type: 'number', value: property.uncovered_parking_lot, onSave: (v) => saveField('uncovered_parking_lot', v) })),
              ],
            },
            {
              label: 'Salas comunes',
              rows: [
                e(Row, { key: 'common', label: 'Salas comunes', icon: Icons.Home2 }, e(EditableField, { type: 'number', value: property.common_area, onSave: (v) => saveField('common_area', v) })),
                e(Row, { key: 'living', label: 'Livings', icon: Icons.Home2 }, e(EditableField, { type: 'number', value: property.living_amount, onSave: (v) => saveField('living_amount', v) })),
                e(Row, { key: 'tv', label: 'Salas de TV', icon: Icons.Video }, e(EditableField, { type: 'number', value: property.tv_rooms, onSave: (v) => saveField('tv_rooms', v) })),
                e(Row, { key: 'dining', label: 'Comedores', icon: Icons.Home2 }, e(EditableField, { type: 'number', value: property.dining_room, onSave: (v) => saveField('dining_room', v) })),
              ],
            },
          ],
        }),

        e(Section, { title: 'Superficies y medidas' },
          e(Row, { label: 'Terreno', icon: Icons.Maximize }, e(EditableField, { value: property.surface, onSave: (v) => saveField('surface', v) })),
          e(Row, { label: 'Descubierta', icon: Icons.Maximize }, e(EditableField, { value: property.unroofed_surface, onSave: (v) => saveField('unroofed_surface', v) })),
          e(Row, { label: 'Superficie cubierta', icon: Icons.Maximize }, e(EditableField, { value: property.roofed_surface, onSave: (v) => saveField('roofed_surface', v) })),
          e(Row, { label: 'Superficie semicubierta', icon: Icons.Maximize }, e(EditableField, { value: property.semiroofed_surface, onSave: (v) => saveField('semiroofed_surface', v) })),
          e(Row, { label: 'Total construido', icon: Icons.Maximize }, e(EditableField, { value: property.total_surface, onSave: (v) => saveField('total_surface', v) })),
          e(Row, { label: 'Fondo', icon: Icons.Maximize }, e(EditableField, { value: property.depth_measure, onSave: (v) => saveField('depth_measure', v) })),
          e(Row, { label: 'Frente', icon: Icons.Maximize }, e(EditableField, { value: property.front_measure, onSave: (v) => saveField('front_measure', v) })),
          e(Row, { label: 'Acceso al terreno', icon: Icons.Maximize },
            e(EditableField, {
              value: property.land_access, onSave: (v) => saveField('land_access', v),
              placeholder: 'Pavimentado / Tierra / Ripio — requerido por MercadoLibre para Terrenos',
            })),
        ),

        e('div', { className: 'detail-section' },
          e('h3', null, 'Servicios, ambientes y adicionales'),
          e(ServicesAmenitiesEditor, { property, saveField }),
        ),

        e('div', { className: 'detail-section' },
          e('h3', null, 'Descripción'),
          e(RichTextField, { value: property.description, onSave: (v) => saveField('description', v), placeholder: 'Sin descripción — click para agregar' }),
        ),

        e('div', { className: 'detail-section' },
          e('h3', null, 'Atributos personalizados'),
          e(AttributesTable, { attrs: property.extra_attributes }),
        ),

        e('div', { className: 'detail-section' },
          e('h3', null, 'Información interna'),
          e('div', { className: 'detail-subgroup' },
            e('h4', null, 'Contacto / productor'),
            e('div', { className: 'prop-info-grid' },
              e(Row, { label: 'Nombre', icon: Icons.User }, e(EditableField, { value: property.producer?.name, onSave: (v) => saveField('producer.name', v) })),
              e(Row, { label: 'Teléfono', icon: Icons.Phone }, e(EditableField, { value: property.producer?.phone, onSave: (v) => saveField('producer.phone', v) })),
              e(Row, { label: 'Email', icon: Icons.Mail }, e(EditableField, { value: property.producer?.email, onSave: (v) => saveField('producer.email', v) })),
            ),
          ),
          e('div', { className: 'detail-subgroup' },
            e('h4', null, 'Datos internos'),
            e('div', { className: 'prop-info-grid' },
              e(Row, { label: 'Comisión', icon: Icons.DollarSign }, e(EditableField, { value: property.internal_data?.commission, onSave: (v) => saveField('internal_data.commission', v) })),
              e(Row, { label: 'Comisión productor', icon: Icons.DollarSign }, e(EditableField, { value: property.internal_data?.producer_comision, onSave: (v) => saveField('internal_data.producer_comision', v) })),
              e(Row, { label: 'Ubicación de llave', icon: Icons.Settings }, e(EditableField, { value: property.internal_data?.key_location, onSave: (v) => saveField('internal_data.key_location', v) })),
              e(Row, { label: 'Estado legal', icon: Icons.Check }, e(EditableField, { value: property.internal_data?.legally_checked_text, onSave: (v) => saveField('internal_data.legally_checked_text', v) })),
            ),
          ),
          e('div', { className: 'detail-subgroup' },
            e('h4', null, 'Comentarios internos'),
            e(EditableField, { value: property.internal_data?.internal_comments, onSave: (v) => saveField('internal_data.internal_comments', v), multiline: true, placeholder: 'Sin comentarios — click para agregar' }),
          ),
          e('div', { className: 'detail-subgroup' },
            e('h4', null, 'Requisitos de la transacción'),
            e(EditableField, { value: property.internal_data?.transaction_requirements, onSave: (v) => saveField('internal_data.transaction_requirements', v), multiline: true, placeholder: 'Sin requisitos — click para agregar' }),
          ),
          e('div', { className: 'detail-subgroup' },
            e('h4', null, 'Notas del equipo'),
            e(EditableField, { value: property.notes, onSave: (v) => saveField('notes', v), multiline: true, placeholder: 'Sin notas — click para agregar' }),
          ),
        ),
      ),
    ),

    showDuplicateModal && e(DuplicatePropertyModal, { property, onClose: () => setShowDuplicateModal(false) }),
  );
}
