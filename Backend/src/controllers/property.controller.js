import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import sanitizeHtml from 'sanitize-html';
import Property from '../models/Property.model.js';
import PropertyManager from '../manager/property.manager.js';
import Activity from '../models/Activity.model.js';
import { importRentalExcelFile, RENTAL_XLSX_PATH } from '../utils/rentalExcelImporter.js';
import { nextManualPropertyId } from '../models/Counter.model.js';
import * as ml from '../utils/mercadolibre.service.js';
import * as zp from '../utils/zonaprop.service.js';
import { summarize } from '../utils/propertyHealth.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const UPLOADS_DIR = path.join(__dirname, '..', '..', 'uploads', 'properties');

// Re-sincroniza con MercadoLibre en cada edición desde el CRM, para no depender de que alguien
// se acuerde de tocar "Sincronizar ahora". Solo para propiedades YA publicadas (tienen item_id) —
// si nunca se publicó a mano, una edición cualquiera no debe crear una publicación nueva sola.
// syncProperty() manda el aviso completo (título, precio, fotos, atributos, ubicación y
// descripción) en cada llamada, no solo los campos que cambiaron — así cualquier edición en el
// CRM, sea cual sea el campo, llega entera a ML.
async function triggerMlSync(property) {
  const listings = property.difusion?.mercadolibre?.listings || [];
  if (!listings.some((l) => l.item_id)) return;
  if (!(await ml.isConnected())) return;
  await ml.syncProperty(property);
}

// Mismo criterio que triggerMlSync, para ZonaProp: solo re-sincroniza avisos que ya están
// vinculados (tienen codigoAviso) — el alta inicial sigue siendo una acción manual (hay que elegir
// plan). zp.syncProperty() también manda el aviso completo en cada llamada (ver mapPropertyToZpAviso),
// así que cualquier campo editado en el CRM (no solo precio/descripción) llega a ZonaProp también.
async function triggerZpSync(property) {
  if (!property.difusion?.zonaprop?.codigoAviso) return;
  await zp.syncProperty(property);
}

// Dispara la resincronización hacia los dos portales en paralelo tras guardar un cambio.
// Cada uno se loguea con su propio catch: si uno falla no debe tapar ni frenar al otro.
// Campos que no viajan a los portales: editarlos no dispara sync (C5)
// (las tarifas de temporada sí cuentan: de ahí sale el precio publicado del temporario)
const PORTAL_IGNORED = /^(lastEdited|temporaryRental\.(bookings|alarmCode|ownerPhone|unitLabel)|internal_data|notes|is_starred|reference_code|difusion)/;
function touchesPortals(path) {
  return !PORTAL_IGNORED.test(path);
}

export function triggerPortalsSync(property) {
  triggerMlSync(property).catch((err) => console.error(`No se pudo re-sincronizar la propiedad ${property.id} con MercadoLibre`, err.message));
  triggerZpSync(property).catch((err) => console.error(`No se pudo re-sincronizar la propiedad ${property.id} con ZonaProp`, err.message));
}

// El tarifario de "Alquileres temporarios" (temporaryRental.seasonalRates, por quincena/mes) vive
// separado de operations[].prices, que es el único campo que leen las integraciones con
// MercadoLibre y ZonaProp — cargar tarifas ahí nunca alcanzaba para poder sincronizar. Como ML
// además no publica un alquiler temporario con más de un precio cargado (necesita uno solo), la
// solución elegida es tomar automáticamente UNA tarifa del tarifario como precio único a publicar.
// Prioridad: enero (temporada alta) > febrero > marzo > diciembre > invierno — la primera que
// esté cargada. "invierno" es el único mes con tarifa plana (rate.price) en vez de por quincena.
const TEMP_RENTAL_RATE_PRIORITY = ['enero', 'febrero', 'marzo', 'diciembre', 'invierno'];

// Valores de relleno que se cargan para "guardar el lugar" en el tarifario (1, 11, 111, 1111…):
// no son una tarifa y no se publican (C6). Sin tarifa real, la web muestra «Consultar precio».
export function isPlaceholderRate(amount) {
  const n = Number(amount);
  return !Number.isFinite(n) || n < 10 || /^1+$/.test(String(Math.round(n)));
}

function deriveTemporaryRentalPrice(temporaryRental) {
  const rates = temporaryRental?.seasonalRates || {};
  for (const month of TEMP_RENTAL_RATE_PRIORITY) {
    const rate = rates[month];
    if (!rate) continue;
    const amount = month === 'invierno' ? rate.price : rate.quincena;
    if (amount != null && amount !== '' && !isPlaceholderRate(amount)) {
      return { currency: rate.currency || 'USD', price: Number(amount) };
    }
  }
  return null;
}

// Si la propiedad tiene una operación de Alquiler temporario sin precio propio, la completa sola
// con la tarifa de mayor prioridad del tarifario (ver arriba). Si ya tiene un precio cargado —a
// mano, desde la ficha— nunca se lo pisa: el tarifario solo llena el hueco, no manda por encima
// de una decisión explícita.
async function syncTemporaryRentalPrice(property) {
  const opIndex = (property.operations || []).findIndex((o) => /temp/i.test(o.operation_type || ''));
  if (opIndex < 0) return property;
  if (property.operations[opIndex].prices?.length) return property;

  const derived = deriveTemporaryRentalPrice(property.temporaryRental);
  if (!derived) return property;

  const updated = await Property.findOneAndUpdate(
    { id: property.id },
    { $set: { [`operations.${opIndex}.prices`]: [derived] } },
    { new: true }
  );
  return updated || property;
}

const normalizeText = (v = '') => String(v).normalize('NFD').replace(/[̀-ͯ]/g, '').trim().toLowerCase();
const escapeRegex = (v = '') => String(v).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// La descripción se edita como texto enriquecido en el CRM y se inyecta como HTML crudo en la
// web pública (dangerouslySetInnerHTML), así que se sanitiza acá antes de guardar — solo se
// permiten las etiquetas que puede producir el editor (Tiptap StarterKit), sin atributos ni estilos.
const sanitizeDescription = (html) => sanitizeHtml(html, {
  allowedTags: ['p', 'br', 'strong', 'em', 'ul', 'ol', 'li'],
  allowedAttributes: {},
});

// Etiquetas en español para el diff de "Actividad reciente" — mismos labels que usa PropertyDetail.js
// en sus <Row label="...">, para que el feed diga lo mismo que el usuario ve al editar.
const ACTIVITY_FIELD_LABELS = {
  address: 'Dirección', publication_title: 'Título de publicación', description: 'Descripción',
  'location.name': 'Barrio / zona', 'location.full_location': 'Ubicación',
  credit_eligible: 'Crédito', expenses: 'Expensas',
  room_amount: 'Ambientes', age: 'Antigüedad', bathroom_amount: 'Baños', property_condition: 'Condición',
  suite_amount: 'Dormitorios', orientation: 'Orientación', floors_amount: 'Plantas', situation: 'Situación',
  total_suites: 'Suites', suites_with_closets: 'Suites con placares', toilet_amount: 'Toilettes',
  zonification: 'Zonificación', distanciaMar: 'Distancia al mar', aptoMascotas: 'Admite mascotas',
  aptoCredito: 'Apto crédito', aptoFinanciacion: 'Apto financiación',
  parking_lot_amount: 'Cocheras', covered_parking_lot: 'Cocheras cubiertas', uncovered_parking_lot: 'Cocheras descubiertas',
  common_area: 'Salas comunes', living_amount: 'Livings', tv_rooms: 'Salas de TV', dining_room: 'Comedores',
  surface: 'Terreno', unroofed_surface: 'Superficie descubierta', roofed_surface: 'Superficie cubierta',
  semiroofed_surface: 'Superficie semicubierta', total_surface: 'Total construido',
  depth_measure: 'Fondo', front_measure: 'Frente', land_access: 'Acceso al terreno',
  'producer.name': 'Nombre del productor', 'producer.phone': 'Teléfono del productor', 'producer.email': 'Email del productor',
  'internal_data.commission': 'Comisión', 'internal_data.producer_comision': 'Comisión productor',
  'internal_data.key_location': 'Ubicación de llave', 'internal_data.legally_checked_text': 'Estado legal',
  'internal_data.internal_comments': 'Comentarios internos', 'internal_data.transaction_requirements': 'Requisitos de la transacción',
  notes: 'Notas del equipo', manual_tags: 'Etiquetas', reference_code: 'Código de referencia', 'type.name': 'Tipo de propiedad',
  real_address: 'Dirección real', status: 'Estado',
};

function activityFieldLabel(path) {
  if (ACTIVITY_FIELD_LABELS[path]) return ACTIVITY_FIELD_LABELS[path];
  if (/^operations\.\d+\.prices\.0\.price$/.test(path)) return 'Precio';
  if (/^operations\.\d+\.prices\.0\.currency$/.test(path)) return 'Moneda';
  if (/^operations\.\d+\.operation_type$/.test(path)) return 'Tipo de operación';
  if (/^operations\.\d+\.show_price$/.test(path)) return 'Mostrar precio en la web';
  return path;
}

function getByPath(obj, path) {
  return path.split('.').reduce((acc, key) => (acc == null ? undefined : acc[key]), obj);
}

function formatValueForActivity(v) {
  if (v === undefined || v === null || v === '') return '(vacío)';
  if (typeof v === 'boolean') return v ? 'Sí' : 'No';
  if (Array.isArray(v)) return v.length ? v.join(', ') : '(vacío)';
  return String(v);
}

// Compara `updates` (paths tipo "location.name" o "operations.0.prices.0.price") contra el doc viejo
// para poder mostrar "cambió X de A a B" en el feed en vez de solo "editó la propiedad".
function buildPropertyChanges(oldDoc, updates) {
  const changes = [];
  for (const path of Object.keys(updates)) {
    if (path === 'lastEditedBy' || path === 'lastEditedAt') continue;
    const from = getByPath(oldDoc, path);
    const to = updates[path];
    if (JSON.stringify(from ?? null) === JSON.stringify(to ?? null)) continue;
    changes.push({ path, label: activityFieldLabel(path), from: formatValueForActivity(from), to: formatValueForActivity(to) });
  }
  return changes;
}

export function propertyActivitySnapshot(property) {
  const photo = property.photos?.[0];
  const image = photo ? (photo.local_image || photo.image_url || photo.thumb_url || '') : '';
  return { address: property.address || '', image };
}

const splitValues = (value) => {
  if (value === undefined || value === null) return [];
  return (Array.isArray(value) ? value : [value]).flatMap((i) => String(i).split(',')).map((i) => i.trim()).filter(Boolean);
};

const OPERATION_ALIASES = {
  venta: ['Venta', 'Sale'], comprar: ['Venta', 'Sale'],
  alquiler: ['Alquiler', 'Rent'],
  'alquiler temporal': ['Alquiler temporal', 'Alquiler Temporario', 'Temporary Rent'],
};
const PROPERTY_TYPE_ALIASES = {
  casa: ['Casa', 'Casas', 'House'],
  departamento: ['Departamento', 'Departamentos', 'Apartment', 'Flat'],
  ph: ['PH'],
  terreno: ['Terreno', 'Terrenos', 'Lote', 'Lotes', 'Campo'],
  lote: ['Terreno', 'Terrenos', 'Lote', 'Lotes', 'Campo'],
  local: ['Local', 'Locales', 'Local Comercial'],
  oficina: ['Oficina', 'Oficinas'],
  hotel: ['Complejo', 'Hotel', 'Hoteles', 'Apart Hotel', 'Emprendimiento'],
  complejo: ['Complejo', 'Hotel', 'Hoteles', 'Apart Hotel', 'Emprendimiento'],
};

function buildRegexList(values, aliases) {
  const patterns = new Set();
  values.map(normalizeText).forEach((value) => {
    if (!value) return;
    const match = Object.entries(aliases).find(([k, vals]) => normalizeText(k) === value || vals.some((v) => normalizeText(v) === value));
    (match ? match[1] : [value]).forEach((v) => v && patterns.add(new RegExp(escapeRegex(v), 'i')));
  });
  return Array.from(patterns);
}

const TAB_FILTERS = {
  venta: { 'operations.operation_type': { $regex: /venta|sale/i } },
  alquiler: { operations: { $elemMatch: { operation_type: { $regex: /^(?!.*tempor)(?=.*(alquiler|rent)).*/i } } } },
  temporario: { 'operations.operation_type': { $regex: /tempor/i } },
};
const MISSING_FILTERS = {
  video: { $or: [{ videos: { $exists: false } }, { videos: { $size: 0 } }] },
  ml: { 'difusion.mercadolibre.published': { $ne: true }, status: { $in: ['disponible', 'reservada'] } },
  zp: { 'difusion.zonaprop.published': { $ne: true }, status: { $in: ['disponible', 'reservada'] } },
  map: { $or: [{ geo_lat: { $in: [null, 0] } }, { geo_long: { $in: [null, 0] } }] },
};

// Totales reales de las pestañas de Propiedades (antes el inicio decía 265 y la lista 214
// porque la lista escondía los temporarios).
export async function getPropertyTabCounts(req, res, next) {
  try {
    const [all, venta, alquiler, temporario, sinVideo, sinMl, sinZp] = await Promise.all([
      Property.countDocuments({}),
      Property.countDocuments(TAB_FILTERS.venta),
      Property.countDocuments(TAB_FILTERS.alquiler),
      Property.countDocuments(TAB_FILTERS.temporario),
      Property.countDocuments({ ...MISSING_FILTERS.video, status: { $in: ['disponible', 'reservada'] } }),
      Property.countDocuments(MISSING_FILTERS.ml),
      Property.countDocuments(MISSING_FILTERS.zp),
    ]);
    res.json({ all, venta, alquiler, temporario, missing: { video: sinVideo, ml: sinMl, zp: sinZp } });
  } catch (error) {
    next(error);
  }
}

export async function getProperties(req, res, next) {
  try {
    const {
      operation_type, excludeOperationType, property_type, minRooms, maxRooms, minPrice, maxPrice,
      barrio, searchQuery, minGarages, maxGarages, status, capacityGroup,
      limit = 20, offset = 0, order = 'DESC', is_starred, tab, missing, summary,
    } = req.query;

    const and = [];

    // Pestañas de Propiedades (C3): Venta / Alquiler (anual) / Temporario, sin esconder las que
    // tienen dos operaciones (venta + temporario aparecen en las dos pestañas).
    if (tab && TAB_FILTERS[tab]) and.push(TAB_FILTERS[tab]);
    splitValues(missing).forEach((m) => { if (MISSING_FILTERS[m]) and.push(MISSING_FILTERS[m]); });

    const ops = splitValues(operation_type);
    if (ops.length) {
      const rx = buildRegexList(ops, OPERATION_ALIASES);
      if (rx.length) and.push({ 'operations.operation_type': { $in: rx } });
    }

    const excludeOps = splitValues(excludeOperationType);
    if (excludeOps.length) {
      const rx = buildRegexList(excludeOps, OPERATION_ALIASES);
      if (rx.length) and.push({ 'operations.operation_type': { $not: { $in: rx } } });
    }

    const types = splitValues(property_type).filter((v) => v !== '-1' && normalizeText(v) !== 'all');
    if (types.length) {
      const rx = buildRegexList(types, PROPERTY_TYPE_ALIASES);
      if (rx.length) and.push({ 'type.name': { $in: rx } });
    }

    if (minRooms || maxRooms) {
      const f = {};
      if (minRooms) f.$gte = parseInt(minRooms, 10);
      if (maxRooms) f.$lte = parseInt(maxRooms, 10);
      and.push({ suite_amount: f });
    }

    if (minPrice || maxPrice) {
      const f = {};
      if (minPrice) f.$gte = parseInt(minPrice, 10);
      if (maxPrice) f.$lte = parseInt(maxPrice, 10);
      and.push({ 'operations.prices.price': f });
    }

    if (barrio) and.push({ 'location.name': { $regex: escapeRegex(barrio), $options: 'i' } });

    if (status && status !== 'all') {
      const statuses = splitValues(status);
      if (statuses.length) and.push({ status: { $in: statuses } });
    }

    if (searchQuery) {
      const q = searchQuery.trim();
      const fields = ['address', 'location.full_location', 'location.name', 'publication_title', 'real_address', 'description', 'producer.name', 'type.name', 'reference_code'];
      const searchOr = [{ $or: fields.map((f) => ({ [f]: { $regex: escapeRegex(q), $options: 'i' } })) }];
      const num = parseInt(q, 10);
      if (!isNaN(num)) searchOr.push({ id: num });
      and.push({ $or: searchOr });
    }

    if (minGarages || maxGarages) {
      const f = {};
      if (minGarages) f.$gte = parseInt(minGarages, 10);
      if (maxGarages) f.$lte = parseInt(maxGarages, 10);
      and.push({ parking_lot_amount: f });
    }

    if (is_starred === 'true') and.push({ is_starred_on_web: true });

    if (capacityGroup && capacityGroup !== 'all') {
      const groups = splitValues(capacityGroup);
      // 'none' = alquileres sin grupo cargado (para encontrarlos y completarles la capacidad)
      if (groups.length) and.push({ 'temporaryRental.capacityGroup': { $in: groups.map((g) => (g === 'none' ? null : g)) } });
    }

    const filter = and.length ? { $and: and } : {};
    const sortObj = order === 'price_asc' ? { 'operations.prices.price': 1 } : order === 'price_desc' ? { 'operations.prices.price': -1 } : { created_at: -1 };

    const withSummary = summary === '1' || summary === 'true';
    const baseProjection = 'id address suite_amount room_amount bathroom_amount operations location photos status type roofed_surface surface total_surface parking_lot_amount is_starred_on_web reference_code created_at guests_amount temporaryRental';
    const result = await PropertyManager.paginate({
      filter,
      opts: { sort: sortObj, limit: parseInt(limit, 10), offset: parseInt(offset, 10) },
      projection: withSummary
        ? `${baseProjection} publication_title videos geo_lat geo_long distanciaMar difusion description updatedAt lastEditedAt lastEditedBy`
        : baseProjection,
      lean: true,
      ...(withSummary ? { populate: { path: 'lastEditedBy', select: 'name' } } : {}),
    });

    // Con summary=1 cada fila trae canales (web/ML/ZonaProp) y lo que le falta, sin mandar la
    // descripción completa ni el detalle de difusión.
    const docs = withSummary
      ? result.docs.map((d) => {
          const { description, difusion, ...rest } = d;
          return { ...rest, summary: summarize(d), lastEditedByName: d.lastEditedBy?.name || '' };
        })
      : result.docs;

    res.json({ meta: { limit: parseInt(limit, 10), offset: parseInt(offset, 10), total_count: result.totalDocs }, objects: docs });
  } catch (error) {
    next(error);
  }
}

export async function getPropertyById(req, res, next) {
  try {
    const property = await Property.findOne({ id: parseInt(req.params.id, 10) }).lean();
    if (!property) return res.status(404).json({ message: 'Propiedad no encontrada' });
    res.json(property);
  } catch (error) {
    next(error);
  }
}

// Operación destino que puede elegir el usuario al duplicar — 'Alquiler temporal' es el motivo
// principal de esta función (ej. poner en alquiler de temporada una casa que está en venta).
const DUPLICATE_OPERATION_LABELS = { Venta: 'Venta', Alquiler: 'Alquiler', 'Alquiler temporal': 'Alquiler temporario' };

// Copia los archivos de fotos a una carpeta propia para la propiedad nueva (uploads/properties/<newId>/)
// para que la copia sea independiente: borrar/reordenar fotos ahí no debe tocar al original.
// Las URLs externas (Tokko: image_url/thumb_url/original_url) se copian tal cual, no son archivos locales.
function duplicatePhotos(oldId, newId, photos) {
  const oldDir = path.join(UPLOADS_DIR, String(oldId));
  const newDir = path.join(UPLOADS_DIR, String(newId));
  return (photos || []).map((photo) => {
    const copy = { ...photo };
    delete copy._id;
    for (const key of ['local_image', 'local_original', 'local_thumb']) {
      const url = photo[key];
      if (!url) continue;
      const filename = path.basename(url);
      const srcPath = path.join(oldDir, filename);
      if (!fs.existsSync(srcPath)) continue;
      if (!fs.existsSync(newDir)) fs.mkdirSync(newDir, { recursive: true });
      fs.copyFileSync(srcPath, path.join(newDir, filename));
      copy[key] = url.replace(`/properties/${oldId}/`, `/properties/${newId}/`);
    }
    return copy;
  });
}

export async function duplicateProperty(req, res, next) {
  try {
    const { id } = req.params;
    const { operation_type } = req.body;
    if (!operation_type || !DUPLICATE_OPERATION_LABELS[operation_type]) {
      return res.status(400).json({ message: 'Elegí a qué operación pasa la copia (Venta, Alquiler o Alquiler temporario).' });
    }

    const original = await Property.findOne({ id: parseInt(id, 10) }).lean();
    if (!original) return res.status(404).json({ message: 'Propiedad no encontrada' });

    const newId = await nextManualPropertyId();
    const photos = duplicatePhotos(original.id, newId, original.photos);
    const isTemporaryRental = /temp/i.test(operation_type);

    const { _id, __v, id: _oldId, createdAt, updatedAt, ...rest } = original;

    const duplicated = await Property.create({
      ...rest,
      id: newId,
      is_manual: true,
      status: 'disponible',
      photos,
      operations: [{ operation_type, prices: [] }],
      has_temporary_rent: isTemporaryRental,
      temporaryRental: undefined,
      public_url: '',
      reference_code: '',
      difusion: {
        mercadolibre: { published: false, url: '', listings: [] },
        zonaprop: { published: false, url: '' },
      },
      lastEditedBy: req.user.id,
      lastEditedAt: new Date(),
      photosEditedAt: photos.length ? new Date() : undefined,
    });

    const operationLabel = DUPLICATE_OPERATION_LABELS[operation_type];
    await Activity.create({
      type: 'property_duplicated',
      description: `${req.user.name} duplicó "${original.publication_title || original.address}" como ${operationLabel} (nueva propiedad #${newId})`,
      userId: req.user.id, userName: req.user.name, userEmail: req.user.email,
      entityId: String(newId), entityType: 'property',
      meta: { propertyId: newId, sourcePropertyId: original.id, operationType: operation_type, ...propertyActivitySnapshot(duplicated) },
    });

    res.status(201).json(duplicated);
  } catch (error) {
    next(error);
  }
}

export async function createProperty(req, res, next) {
  try {
    const { address, publication_title, type_name, operation_type, currency, price, full_location, location_name, room_amount, bathroom_amount, total_surface } = req.body;
    if (!address) return res.status(400).json({ message: 'La dirección es obligatoria' });
    if (!type_name) return res.status(400).json({ message: 'El tipo de propiedad es obligatorio' });
    if (!operation_type) return res.status(400).json({ message: 'La operación es obligatoria' });

    // La Agenda («Crear en el CRM») la crea directamente en tasación, así nunca aparece en la web ni un instante
    const initialStatus = ['disponible', 'en_tasacion'].includes(req.body.status) ? req.body.status : 'disponible';
    const property = await Property.create({
      id: await nextManualPropertyId(),
      is_manual: true,
      status: initialStatus,
      created_at: new Date(),
      address,
      publication_title: publication_title || '',
      type: type_name ? { name: type_name } : undefined,
      location: (location_name || full_location)
        ? { ...(location_name && { name: location_name }), ...(full_location && { full_location: full_location.trim() }) }
        : undefined,
      operations: operation_type ? [{ operation_type, prices: price ? [{ currency: currency || 'USD', price: Number(price) }] : [] }] : [],
      room_amount: room_amount ? Number(room_amount) : undefined,
      bathroom_amount: bathroom_amount ? Number(bathroom_amount) : undefined,
      total_surface: total_surface || undefined,
      lastEditedBy: req.user.id,
      lastEditedAt: new Date(),
    });

    await Activity.create({
      type: 'property_created',
      description: `${req.user.name} agregó manualmente la propiedad "${property.publication_title || property.address}"`,
      userId: req.user.id, userName: req.user.name, userEmail: req.user.email,
      entityId: String(property.id), entityType: 'property',
      meta: { propertyId: property.id, ...propertyActivitySnapshot(property) },
    });

    res.status(201).json(property);
  } catch (error) {
    next(error);
  }
}

export async function updateProperty(req, res, next) {
  try {
    const { id } = req.params;
    const updates = req.body;

    delete updates.id;
    delete updates._id;

    if (typeof updates.description === 'string') {
      updates.description = sanitizeDescription(updates.description);
    }

    updates.lastEditedBy = req.user.id;
    updates.lastEditedAt = new Date();

    const oldDoc = await Property.findOne({ id: parseInt(id, 10) }).lean();
    if (!oldDoc) return res.status(404).json({ message: 'Propiedad no encontrada' });
    const changes = buildPropertyChanges(oldDoc, updates);

    let property = await Property.findOneAndUpdate({ id: parseInt(id, 10) }, { $set: updates }, { new: true });
    if (!property) return res.status(404).json({ message: 'Propiedad no encontrada' });
    property = await syncTemporaryRentalPrice(property);

    const label = property.address || property.publication_title || `#${property.id}`;
    const description = changes.length === 1
      ? `${req.user.name} cambió "${changes[0].label}" de "${changes[0].from}" a "${changes[0].to}" en "${label}"`
      : changes.length > 1
        ? `${req.user.name} actualizó ${changes.length} campos en "${label}": ${changes.map((c) => c.label).join(', ')}`
        : `${req.user.name} editó la propiedad "${label}"`;

    await Activity.create({
      type: 'property_updated',
      description,
      userId: req.user.id,
      userName: req.user.name,
      userEmail: req.user.email,
      entityId: String(property.id),
      entityType: 'property',
      meta: { propertyId: property.id, ...propertyActivitySnapshot(property), changes },
    });

    res.json(property);
    // C5: solo se resincroniza con MercadoLibre y ZonaProp cuando cambia algo que el portal muestra.
    // Antes cualquier edición (una reserva, una nota interna, el dueño) disparaba el sync completo.
    if (Object.keys(updates).some(touchesPortals)) triggerPortalsSync(property);
  } catch (error) {
    next(error);
  }
}

export async function updatePropertyStatus(req, res, next) {
  try {
    const { id } = req.params;
    const { status } = req.body;
    const allowed = ['disponible', 'reservada', 'vendida', 'alquilado', 'en_tasacion', 'no_disponible'];
    if (!allowed.includes(status)) return res.status(400).json({ message: 'Estado inválido' });

    const property = await Property.findOneAndUpdate({ id: parseInt(id, 10) }, { $set: { status, lastEditedBy: req.user.id, lastEditedAt: new Date() } }, { new: true });
    if (!property) return res.status(404).json({ message: 'Propiedad no encontrada' });

    await Activity.create({
      type: 'property_status_changed',
      description: `${req.user.name} cambió el estado de "${property.publication_title || property.address}" a "${status}"`,
      userId: req.user.id, userName: req.user.name, userEmail: req.user.email,
      entityId: String(property.id), entityType: 'property',
      meta: { propertyId: property.id, ...propertyActivitySnapshot(property), newStatus: status },
    });

    res.json(property);
    triggerPortalsSync(property);
  } catch (error) {
    next(error);
  }
}

export async function updatePropertyDifusion(req, res, next) {
  try {
    const { id } = req.params;
    const { platform, published, url } = req.body;
    if (!['mercadolibre', 'zonaprop'].includes(platform)) return res.status(400).json({ message: 'Plataforma inválida' });

    const update = {
      [`difusion.${platform}.published`]: !!published,
      [`difusion.${platform}.url`]: url || '',
      [`difusion.${platform}.updated_at`]: new Date(),
      lastEditedBy: req.user.id,
      lastEditedAt: new Date(),
    };

    const property = await Property.findOneAndUpdate({ id: parseInt(id, 10) }, { $set: update }, { new: true });
    if (!property) return res.status(404).json({ message: 'Propiedad no encontrada' });

    const platformLabel = platform === 'mercadolibre' ? 'MercadoLibre' : 'ZonaProp';
    await Activity.create({
      type: 'property_updated',
      description: `${req.user.name} actualizó la difusión en ${platformLabel} de "${property.publication_title || property.address}"`,
      userId: req.user.id, userName: req.user.name, userEmail: req.user.email,
      entityId: String(property.id), entityType: 'property',
      meta: { propertyId: property.id, ...propertyActivitySnapshot(property), platform, published: !!published },
    });

    res.json(property);
  } catch (error) {
    next(error);
  }
}

export async function importRentals(req, res, next) {
  try {
    if (!fs.existsSync(RENTAL_XLSX_PATH)) {
      return res.status(400).json({ message: `No se encontró el Excel de alquileres en ${RENTAL_XLSX_PATH}. Subilo a esa ruta en el servidor antes de importar.` });
    }

    const summary = await importRentalExcelFile(RENTAL_XLSX_PATH);

    await Activity.create({
      type: 'rentals_imported',
      description: `${req.user.name} importó alquileres temporarios desde Excel (${summary.updated} propiedades actualizadas)`,
      userId: req.user.id, userName: req.user.name, userEmail: req.user.email,
      entityType: 'system',
      meta: summary,
    });

    res.json(summary);
  } catch (error) {
    next(error);
  }
}

export async function getPropertyStats(req, res, next) {
  try {
    const [total, byStatus, byType] = await Promise.all([
      Property.countDocuments(),
      Property.aggregate([{ $group: { _id: '$status', count: { $sum: 1 } } }]),
      Property.aggregate([{ $group: { _id: '$type.name', count: { $sum: 1 } } }, { $sort: { count: -1 } }, { $limit: 10 }]),
    ]);
    res.json({ total, byStatus, byType });
  } catch (error) {
    next(error);
  }
}

// Mapa de lotes (sección del CRM): propiedades disponibles o reservadas con ubicación, con lo justo
// para elegirlas en el mapa e imprimir la hoja (ref, superficie, medidas, precio, distancia al mar).
const MAP_LOT_STATUSES = ['disponible', 'reservada'];

function firstPositive(...values) {
  for (const value of values) {
    const n = parseFloat(String(value ?? '').replace(',', '.'));
    if (Number.isFinite(n) && n > 0) return n;
  }
  return null;
}

// «500m», «500 mts», «1.000 m» -> 500 / 1000. Texto libre sin metros («5 cuadras») -> null.
function seaMeters(raw) {
  const text = String(raw ?? '').trim().toLowerCase();
  const match = text.match(/^(\d{1,3}(?:\.\d{3})+|\d+(?:[.,]\d+)?)\s*(m|mts?|metros?)?\.?$/);
  if (!match) return null;
  const n = Number(match[1].includes('.') && /\.\d{3}$/.test(match[1]) ? match[1].replace(/\./g, '') : match[1].replace(',', '.'));
  return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
}

export async function getMapLots(req, res, next) {
  try {
    const docs = await Property.find(
      { status: { $in: MAP_LOT_STATUSES }, geo_lat: { $nin: [null, 0] }, geo_long: { $nin: [null, 0] } },
      {
        id: 1, reference_code: 1, publication_title: 1, address: 1, real_address: 1, type: 1, location: 1,
        geo_lat: 1, geo_long: 1, total_surface: 1, surface: 1, front_measure: 1, depth_measure: 1,
        operations: 1, status: 1, distanciaMar: 1, photos: 1,
      },
    ).lean();

    const lots = docs
      .filter((p) => Number.isFinite(Number(p.geo_lat)) && Number.isFinite(Number(p.geo_long)))
      .map((p) => {
        const ops = Array.isArray(p.operations) ? p.operations : [];
        const sale = ops.find((op) => /venta/i.test(op?.operation_type || '')) || ops[0] || null;
        const price = sale?.prices?.find((pr) => Number(pr?.price) > 0) || null;
        const photos = (Array.isArray(p.photos) ? p.photos : []).filter((ph) => ph && !ph.is_blueprint);
        const cover = photos.find((ph) => ph.is_front_cover) || photos[0] || null;
        return {
          id: p.id,
          ref: p.reference_code || String(p.id),
          title: p.publication_title || '',
          address: p.real_address || p.address || '',
          type: p.type?.name || '',
          place: p.location?.name || '',
          lat: Number(p.geo_lat),
          lng: Number(p.geo_long),
          surface: firstPositive(p.total_surface, p.surface),
          front: firstPositive(p.front_measure),
          depth: firstPositive(p.depth_measure),
          operation: sale?.operation_type || '',
          price: price ? Number(price.price) : null,
          currency: price ? (price.currency || 'USD') : null,
          showPrice: typeof sale?.show_price === 'boolean' ? sale.show_price : null,
          status: p.status,
          sea: p.distanciaMar || '',
          seaMeters: seaMeters(p.distanciaMar),
          photo: cover ? (cover.local_image || cover.image_url || '') : '',
        };
      });

    res.json(lots);
  } catch (error) {
    next(error);
  }
}

export async function getPropertyLocations(req, res, next) {
  try {
    const props = await Property.find({ geo_lat: { $ne: null }, geo_long: { $ne: null } }, { id: 1, address: 1, geo_lat: 1, geo_long: 1, publication_title: 1, type: 1, photos: 1 }).lean();
    res.json(props.map((p) => ({
      id: p.id,
      name: p.publication_title || 'Sin título',
      address: p.address || '',
      type: p.type?.name || '',
      photo: p.photos?.[0]?.local_image || p.photos?.[0]?.image_url || '',
      loc: { lat: p.geo_lat, lon: p.geo_long },
    })));
  } catch (error) {
    next(error);
  }
}
