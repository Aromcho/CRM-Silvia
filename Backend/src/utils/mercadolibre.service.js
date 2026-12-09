import axios from 'axios';
import MlToken from '../models/MlToken.model.js';
import Property from '../models/Property.model.js';
import Activity from '../models/Activity.model.js';
import { localImageContentSize } from './photoVersions.js';

// Documentación: https://developers.mercadolibre.com.ar/
const ML_API = 'https://api.mercadolibre.com';
const SITE_ID = 'MLA';

function redirectUri() {
  const base = (process.env.BACKEND_PUBLIC_URL || '').replace(/\/$/, '');
  return `${base}/api/mercadolibre/oauth/callback`;
}

export function buildAuthUrl(state) {
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: process.env.ML_CLIENT_ID,
    redirect_uri: redirectUri(),
    state,
  });
  return `https://auth.mercadolibre.com.ar/authorization?${params.toString()}`;
}

async function saveToken(data) {
  const expires_at = new Date(Date.now() + (data.expires_in - 60) * 1000);
  return MlToken.findOneAndUpdate(
    {},
    {
      access_token: data.access_token,
      refresh_token: data.refresh_token,
      ml_user_id: data.user_id,
      expires_at,
    },
    { upsert: true, new: true }
  );
}

export async function exchangeCodeForToken(code) {
  const { data } = await axios.post(
    `${ML_API}/oauth/token`,
    new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: process.env.ML_CLIENT_ID,
      client_secret: process.env.ML_CLIENT_SECRET,
      code,
      redirect_uri: redirectUri(),
    }),
    { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }
  );
  await saveToken(data);
  return data;
}

async function refreshAccessToken(token) {
  const { data } = await axios.post(
    `${ML_API}/oauth/token`,
    new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: process.env.ML_CLIENT_ID,
      client_secret: process.env.ML_CLIENT_SECRET,
      refresh_token: token.refresh_token,
    }),
    { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }
  );
  // ML rota el refresh_token en cada uso: hay que persistir el nuevo, el viejo deja de servir
  await saveToken(data);
  return data;
}

export async function isConnected() {
  const token = await MlToken.findOne({}).lean();
  return !!token;
}

export async function getValidAccessToken() {
  const token = await MlToken.findOne({});
  if (!token) throw new Error('MercadoLibre no está conectado. Autorizá la cuenta en GET /api/mercadolibre/oauth/connect');
  if (token.expires_at > new Date(Date.now() + 30_000)) return token.access_token;
  try {
    const refreshed = await refreshAccessToken(token);
    return refreshed.access_token;
  } catch (err) {
    // Si el refresh_token fue revocado no hay forma de recuperarse sola: hay que avisar para que alguien reconecte la cuenta
    await Activity.create({
      type: 'ml_token_error',
      description: `No se pudo renovar el token de MercadoLibre (${err.response?.data?.message || err.message}). Reconectá la cuenta en /api/mercadolibre/oauth/connect.`,
      entityType: 'system',
    }).catch((activityErr) => console.error('No se pudo registrar la actividad de error de token ML', activityErr.message));
    throw new Error('El token de MercadoLibre expiró y no se pudo renovar. Hay que reconectar la cuenta.');
  }
}

export async function mlRequest(method, path, opts = {}) {
  const access_token = await getValidAccessToken();
  return axios({
    method,
    url: `${ML_API}${path}`,
    headers: { Authorization: `Bearer ${access_token}` },
    ...opts,
  });
}

export async function fetchNotificationResource(resource) {
  const access_token = await getValidAccessToken();
  const { data } = await axios.get(`${ML_API}${resource}`, { headers: { Authorization: `Bearer ${access_token}` } });
  return data;
}

// El detalle de un lead tipo "question" no trae el texto de la pregunta — hay que consultarlo aparte
// contra la API de preguntas usando el external_id del lead como question_id (confirmado en la doc de Leads).
export async function getQuestionText(questionId) {
  const { data } = await mlRequest('get', `/questions/${questionId}?api_version=4`);
  return data.text || '';
}

// --- Descubrimiento dinámico de categoría/atributos ---
// No hardcodeamos IDs de categoría/atributos: se resuelven contra la API real
// y se cachean en memoria, para no depender de que la doc que conozco esté actualizada.

let categoryTreeCache = null;
let categoryTreeCachedAt = 0;
const CATEGORY_TREE_TTL = 24 * 60 * 60 * 1000;

async function getRealEstateCategories() {
  const now = Date.now();
  if (categoryTreeCache && now - categoryTreeCachedAt < CATEGORY_TREE_TTL) return categoryTreeCache;
  const { data: siteCategories } = await mlRequest('get', `/sites/${SITE_ID}/categories`);
  const inmuebles = siteCategories.find((c) => /inmueble/i.test(c.name));
  if (!inmuebles) throw new Error('No se encontró la categoría "Inmuebles" en el árbol de categorías de MercadoLibre');
  const { data: detail } = await mlRequest('get', `/categories/${inmuebles.id}`);
  categoryTreeCache = detail.children_categories || [];
  categoryTreeCachedAt = now;
  return categoryTreeCache;
}

const TYPE_KEYWORDS = {
  departamento: ['departamento'],
  casa: ['casa'],
  ph: ['ph'],
  terreno: ['terreno', 'lote'],
  oficina: ['oficina'],
  local: ['local comercial', 'local'],
  cochera: ['cochera', 'garage', 'garaje'],
  galpon: ['galpón', 'galpon', 'depósito', 'deposito', 'nave'],
  quinta: ['quinta', 'campo'],
};

const categoryDetailRawCache = new Map();

async function getCategoryDetail(categoryId) {
  if (categoryDetailRawCache.has(categoryId)) return categoryDetailRawCache.get(categoryId);
  const { data } = await mlRequest('get', `/categories/${categoryId}`);
  categoryDetailRawCache.set(categoryId, data);
  return data;
}

// El árbol de Inmuebles tiene profundidad variable: "Casas" (MLA1466) baja directo a Alquiler
// (hoja) o Venta -> Emprendimientos/Propiedades Individuales (dos niveles más). ML rechaza el
// POST si la categoría no es hoja ("Is not allowed to post... leaf category"), así que hay que
// bajar recursivamente hasta children_categories vacío (confirmado pegándole a la API real).
async function drillToLeafCategory(categoryId, operationType) {
  const detail = await getCategoryDetail(categoryId);
  const children = detail.children_categories || [];
  if (children.length === 0) return categoryId;
  // Match exacto: evita que "alquiler" matchee "Alquiler Temporario" (son ramas hermanas distintas
  // en el árbol de ML) y viceversa.
  let opName = 'alquiler';
  if (operationType === 'venta') opName = 'venta';
  else if (operationType === 'alquiler_temporal') opName = 'alquiler temporario';
  const next =
    children.find((c) => c.name.toLowerCase() === opName) ||
    children.find((c) => c.name.toLowerCase().includes('individual')) || // Emprendimientos vs Propiedades Individuales: nuestras propiedades son individuales
    children[0];
  return drillToLeafCategory(next.id, operationType);
}

export async function resolveCategoryId(property, operationType) {
  const categories = await getRealEstateCategories();
  const typeName = (property.type?.name || '').toLowerCase();
  let topId = null;
  for (const keywords of Object.values(TYPE_KEYWORDS)) {
    if (keywords.some((kw) => typeName.includes(kw))) {
      const match = categories.find((c) => keywords.some((kw) => c.name.toLowerCase().includes(kw)));
      if (match) { topId = match.id; break; }
    }
  }
  if (!topId) {
    const direct = typeName && categories.find((c) => c.name.toLowerCase().includes(typeName));
    if (direct) topId = direct.id;
  }
  // Tipos como "Hotel"/"Complejo"/"Apart Hotel"/"Emprendimiento" no tienen categoría propia en
  // el árbol de Inmuebles de ML (confirmado contra la API real: Casas, Departamentos, PH, Terrenos
  // y Lotes, Oficinas, Locales, Cocheras, Depósitos y Galpones, Quintas, Campos, Consultorios,
  // Fondo de Comercio, Parcelas/Nichos/Bóvedas, Tiempo Compartido, Camas Náuticas, Otros Inmuebles).
  // "Otros Inmuebles" es el cajón de sastre oficial de ML para todo lo que no encaja arriba.
  if (!topId) {
    const fallback = categories.find((c) => /otros/i.test(c.name));
    if (fallback) topId = fallback.id;
  }
  if (!topId) throw new Error(`No se pudo mapear el tipo de propiedad "${property.type?.name}" a una categoría de MercadoLibre`);
  return drillToLeafCategory(topId, operationType);
}

let listingTypesCache = null;
let listingTypesCachedAt = 0;

// Niveles de destaque disponibles (Plata/Oro/Oro Premium para inmuebles y vehículos) — se piden
// dinámicamente en vez de hardcodear nombres, porque varían por sitio/categoría.
export async function getListingTypes() {
  const now = Date.now();
  if (listingTypesCache && now - listingTypesCachedAt < CATEGORY_TREE_TTL) return listingTypesCache;
  const { data } = await mlRequest('get', `/sites/${SITE_ID}/listing_types`);
  listingTypesCache = data;
  listingTypesCachedAt = now;
  return data;
}

// Cupos contratados en ML: viven en dos tipos de pack distintos y hay que pedir los dos —
// `publications` (cupos para publicar, nivel Plata) y `upgrades` (destaques Oro/Oro Premium para
// subir de nivel un aviso ya publicado). Sin el parámetro, ML solo devuelve `publications`
// (por eso antes no aparecían los destaques). Solo cuentan los packs activos.
export async function getQuotas() {
  const token = await MlToken.findOne({}).lean();
  if (!token?.ml_user_id) throw new Error('MercadoLibre no está conectado.');
  const contents = ['publications', 'upgrades'];
  const results = await Promise.all(contents.map((c) =>
    mlRequest('get', `/users/${token.ml_user_id}/classifieds_promotion_packs`, { params: { package_content: c, status: 'active' } })
      .then(({ data }) => data)));
  const quotas = [];
  results.forEach((packs, i) => {
    for (const pack of (packs || []).filter((p) => p.status === 'active')) {
      for (const d of pack.listing_details || []) {
        quotas.push({
          tipo: contents[i] === 'upgrades' ? 'destaques' : 'publicaciones',
          listing_type_id: d.listing_type_id,
          total: d.available_listings,
          usados: d.used_listings,
          libres: d.remaining_listings,
          vence: pack.date_expires,
          se_renueva: pack.package_type === 'rotary',
          pack: pack.description,
        });
      }
    }
  });
  return quotas;
}

const attributesCache = new Map();

async function getCategoryAttributes(categoryId) {
  if (attributesCache.has(categoryId)) return attributesCache.get(categoryId);
  const { data } = await mlRequest('get', `/categories/${categoryId}/attributes`);
  attributesCache.set(categoryId, data);
  return data;
}

const DEFAULT_MAX_PICTURES = 10; // fallback solo si la categoría no informa el campo (no debería pasar)

async function getCategoryMaxPictures(categoryId) {
  const detail = await getCategoryDetail(categoryId);
  return detail.settings?.max_pictures_per_item || DEFAULT_MAX_PICTURES;
}

function findAttr(attributes, id) {
  return attributes.find((a) => a.id === id);
}

// Para atributos de tipo lista (ej. OPERATION), matchea por nombre visible en vez de
// asumir un value_id fijo, porque esos IDs varían y no los puedo confirmar sin acceso a la doc.
function matchListValue(attr, textCandidates) {
  const options = attr?.values || attr?.possible_values || [];
  for (const candidate of textCandidates) {
    const found = options.find((v) => v.name?.toLowerCase() === candidate.toLowerCase());
    if (found) return found.id;
  }
  return null;
}

// Venta y Alquiler "estándar" se publican siempre como aviso normal en ML. Alquiler temporal tiene
// su propio circuito en el CRM (sección Alquileres temporarios) con tarifario por quincena, y ML
// exige un precio único por aviso — no hay forma automática de elegir "la" quincena representativa,
// así que un temporal con tarifario (más de un precio cargado) sigue sin publicarse. Cuando el
// temporal tiene un solo precio cargado (ej. cabañas cargadas a mano sin tarifario Tokko) sí se
// puede publicar tal cual, con ese precio.
function getPublishableOperations(property) {
  const byType = new Map();
  for (const op of property.operations || []) {
    if (!op.prices?.length) continue;
    let type = null;
    if (/venta/i.test(op.operation_type)) type = 'venta';
    else if (/temporal/i.test(op.operation_type)) {
      if (op.prices.length === 1) type = 'alquiler_temporal';
    } else if (/alquiler/i.test(op.operation_type)) type = 'alquiler';
    if (!type || byType.has(type)) continue;
    byType.set(type, op);
  }
  return [...byType.entries()].map(([type, operation]) => ({ type, operation }));
}

// El selector de moneda en el CRM muestra "USD" por defecto para un precio que todavía no tiene
// nada guardado, pero si se edita solo el precio (sin tocar el selector) el campo currency nunca
// se llega a grabar — queda undefined en el documento. Antes cualquier valor que no fuera
// literalmente 'USD' cala como 'ARS' (correcto para lo que viene de Tokko en otra moneda, mal para
// lo que nunca se llegó a cargar): un precio cargado a mano en dólares por primera vez terminaba
// publicado como si fuera en pesos. `undefined`/vacío ahora se interpreta como USD, igual que ya
// lo muestra el propio selector.
function resolveCurrency(currency) {
  return (!currency || currency === 'USD') ? 'USD' : 'ARS';
}

function stripHtml(html) {
  return String(html || '').replace(/<[^>]+>/g, '').trim();
}

function extractMlError(err) {
  const mlError = err.response?.data;
  return mlError ? JSON.stringify(mlError) : err.message;
}

// Un item cerrado (vencido/finalizado por ML o a mano desde ML) o borrado ya no acepta más
// PUT: cualquier intento de tocar precio/estado devuelve siempre el mismo error para siempre.
// Hay que detectarlo y tratarlo como "no publicado" para que el próximo sync cree un item nuevo
// en vez de reintentar contra uno muerto (causa real de los casos 6759127/6754975/8040480).
function isDeadItemError(err) {
  const data = err.response?.data;
  if (!data) return false;
  if (data.error === 'not_found' || err.response?.status === 404) return true;
  const causes = data.cause || [];
  return causes.some((c) => c.code === 'item.price.not_modifiable' || /status:closed/i.test(data.message || ''));
}

// Property.location.state viene de Tokko como URL de su propio catálogo (ej. "/api/v1/state/150/"),
// no es un nombre usable por ML. La Classified Locations API de ML no tiene búsqueda por texto:
// hay que bajar country -> states -> cities y matchear por nombre (confirmado pegándole a la API real,
// ej. "Mar Azul" vive dentro del estado "Bs.As. Costa Atlántica"). Se indexa una sola vez y se cachea.
let mlLocationIndexCache = null;
let mlLocationIndexCachedAt = 0;

function normalizeLocationName(str) {
  return String(str || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
}

// Localidades de Tokko sin entrada propia en el cat\u00e1logo de ciudades de ML: se resuelven contra
// la ciudad del cat\u00e1logo m\u00e1s cercana, solo a fines de la publicaci\u00f3n en MercadoLibre.
const ML_LOCATION_ALIASES = {
  'las gaviotas': 'mar azul',
  // Barrio de Villa Gesell (lotes de Av. Circunvalación): si ML no lo tiene como ciudad, va como Villa Gesell
  'colonia marina': 'villa gesell',
};

async function getMlLocationIndex() {
  const now = Date.now();
  if (mlLocationIndexCache && now - mlLocationIndexCachedAt < CATEGORY_TREE_TTL) return mlLocationIndexCache;
  const { data: country } = await mlRequest('get', '/classified_locations/countries/AR');
  const index = new Map();
  for (const state of country.states || []) {
    const { data: stateDetail } = await mlRequest('get', `/classified_locations/states/${state.id}`);
    for (const city of stateDetail.cities || []) {
      const key = normalizeLocationName(city.name);
      if (!index.has(key)) {
        index.set(key, { state: { id: state.id, name: state.name }, city: { id: city.id, name: city.name } });
      }
    }
  }
  mlLocationIndexCache = index;
  mlLocationIndexCachedAt = now;
  return index;
}

async function resolveMlLocation(property) {
  // Si falta «Barrio / zona» se usa el último tramo de «Ubicación» ("Argentina | Costa Atlantica |
  // Mar De Las Pampas"): pasaba con fichas cargadas a mano (951082285) que no se publicaban.
  const name = property.location?.name
    || String(property.location?.full_location || '').split('|').map((s) => s.trim()).filter(Boolean).pop();
  if (!name) return undefined;
  const index = await getMlLocationIndex();
  const normalized = normalizeLocationName(name);
  const match = index.get(normalized) || index.get(ML_LOCATION_ALIASES[normalized]);
  // Si no matchea ninguna ciudad del catálogo de ML, mejor no mandar location incompleta
  // (ML la rechaza igual) que mandar algo adivinado — el error de /items/validate va a ser más claro así.
  if (!match) return undefined;
  return {
    latitude: property.geo_lat,
    longitude: property.geo_long,
    address_line: property.address,
    country: { id: 'AR' },
    state: { id: match.state.id },
    city: { id: match.city.id },
  };
}

const REQUIRED_ATTR_HINTS = {
  GUESTS: 'Capacidad (huéspedes) en Alquileres temporarios',
  TOTAL_AREA: 'Superficie total',
  COVERED_AREA: 'Superficie cubierta',
  ROOMS: 'Ambientes',
  BEDROOMS: 'Dormitorios',
  FULL_BATHROOMS: 'Baños',
  PARKING_LOTS: 'Cocheras',
  LAND_ACCESS: 'Acceso al terreno',
  OPERATION: 'Operación',
  PROPERTY_TYPE: 'Tipo de propiedad',
};

function firstPositive(...values) {
  for (const v of values) {
    const n = parseFloat(v);
    if (n > 0) return n;
  }
  return null;
}

// "8", "6 personas", "4 a 6" → capacidad máxima (el mayor número que aparezca)
function parseCapacity(capacity) {
  const nums = String(capacity || '').match(/\d+/g);
  return nums ? Math.max(...nums.map(Number)) : null;
}

// Valores cargados a mano en la tarjeta de MercadoLibre (property.ml_attributes). Pisan lo que
// haya calculado el mapeo automático: si alguien lo cargó a mano es porque el automático no sirve.
function applyManualAttributes(attrPayload, attributes, manual) {
  for (const [id, raw] of Object.entries(manual || {})) {
    if (raw == null || String(raw).trim() === '') continue;
    const attr = findAttr(attributes, id);
    if (!attr) continue;
    let entry = null;
    const options = attr.values || [];
    if (options.length) {
      const opt = options.find((v) => v.id === String(raw) || v.name?.toLowerCase() === String(raw).trim().toLowerCase());
      if (opt) entry = { id, value_id: opt.id };
    } else if (attr.value_type === 'number_unit' && /^[\d.,\s]+$/.test(String(raw))) {
      const unit = attr.default_unit || attr.allowed_units?.[0]?.id || '';
      entry = { id, value_name: `${String(raw).trim().replace(',', '.')} ${unit}`.trim() };
    } else {
      entry = { id, value_name: String(raw).trim() };
    }
    if (!entry) continue;
    const idx = attrPayload.findIndex((a) => a.id === id);
    if (idx >= 0) attrPayload.splice(idx, 1);
    attrPayload.push(entry);
  }
}

function findMissingRequired(attrPayload, attributes) {
  const sent = new Set(attrPayload.map((a) => a.id));
  return attributes.filter((a) => a.tags?.required && !sent.has(a.id));
}

// Lo que necesita la UI para mostrar un campo editable por cada atributo que falta
function describeAttr(attr, property) {
  return {
    id: attr.id,
    name: REQUIRED_ATTR_HINTS[attr.id] || attr.name || attr.id,
    value_type: attr.value_type,
    values: (attr.values || []).map((v) => ({ id: v.id, name: v.name })),
    unit: attr.default_unit || attr.allowed_units?.[0]?.id || null,
    current: property.ml_attributes?.[attr.id] ?? null,
  };
}

export async function mapPropertyToMlItem(property, operationType, operation) {
  const categoryId = await resolveCategoryId(property, operationType);
  const attributes = await getCategoryAttributes(categoryId);
  const maxPictures = await getCategoryMaxPictures(categoryId);
  const price = operation.prices[0];

  const attrPayload = [];
  const opAttr = findAttr(attributes, 'OPERATION');
  if (opAttr) {
    let opCandidates = ['Alquiler', 'Alquiler temporal'];
    if (operationType === 'venta') opCandidates = ['Venta'];
    else if (operationType === 'alquiler_temporal') opCandidates = ['Alquiler temporal', 'Alquiler'];
    const valueId = matchListValue(opAttr, opCandidates);
    if (valueId) attrPayload.push({ id: 'OPERATION', value_id: valueId });
  }
  const propertyTypeAttr = findAttr(attributes, 'PROPERTY_TYPE');
  if (propertyTypeAttr && property.type?.name) {
    const valueId = matchListValue(propertyTypeAttr, [property.type.name]);
    if (valueId) attrPayload.push({ id: 'PROPERTY_TYPE', value_id: valueId });
  }
  if (findAttr(attributes, 'ROOMS') && property.room_amount) {
    attrPayload.push({ id: 'ROOMS', value_name: String(property.room_amount) });
  }
  // Igual que PARKING_LOTS/FULL_BATHROOMS: 0 es válido (ej. monoambientes) y hay que mandarlo,
  // si no ML lo rechaza con item.attributes.missing_required en vez de aceptar "sin dormitorios".
  if (findAttr(attributes, 'BEDROOMS') && property.suite_amount != null) {
    attrPayload.push({ id: 'BEDROOMS', value_name: String(property.suite_amount) });
  }
  // Obligatorio en la categoría "Alquiler Temporario" (confirmado por error real de ML: item.attributes
  // .missing_required → GUESTS). La sección Alquileres temporarios guarda la capacidad en
  // temporaryRental.capacity (texto libre: "8", "6 personas", "4 a 6"), no en guests_amount, que
  // solo viene de Tokko y casi siempre está en 0 — por eso hay que mirar los dos.
  const guests = property.guests_amount || parseCapacity(property.temporaryRental?.capacity);
  if (findAttr(attributes, 'GUESTS') && guests) {
    attrPayload.push({ id: 'GUESTS', value_name: String(guests) });
  }
  // Igual que PARKING_LOTS: 0 es un valor válido (ej. Terrenos) y hay que mandarlo igual, si no
  // ML lo rechaza con item.attributes.missing_required en vez de aceptar la ausencia de baños.
  if (findAttr(attributes, 'FULL_BATHROOMS') && property.bathroom_amount != null) {
    attrPayload.push({ id: 'FULL_BATHROOMS', value_name: String(property.bathroom_amount) });
  }
  // Obligatorio en Inmuebles (confirmado contra /categories/{id}/attributes de ML): cantidad de cocheras.
  // A diferencia de los demás campos numéricos, 0 es un valor válido y hay que mandarlo igual.
  if (findAttr(attributes, 'PARKING_LOTS') && property.parking_lot_amount != null) {
    attrPayload.push({ id: 'PARKING_LOTS', value_name: String(property.parking_lot_amount) });
  }
  // Obligatorio en todas las categorías de Inmuebles. total_surface llega como "0.00" en la mayoría
  // de las propiedades (el dato real está en `surface`, superficie del lote), y "0.00" es un string
  // truthy: antes se mandaba "0 m²". Se usa el primer valor positivo disponible.
  // Si solo están cargadas cubierta/semicubierta/descubierta (ej. 936398821), la total es su suma.
  const summedArea = ['roofed_surface', 'semiroofed_surface', 'unroofed_surface']
    .reduce((acc, k) => acc + (parseFloat(property[k]) > 0 ? parseFloat(property[k]) : 0), 0);
  const totalArea = firstPositive(property.total_surface, property.surface, summedArea, property.roofed_surface);
  if (findAttr(attributes, 'TOTAL_AREA') && (totalArea || property.total_surface)) {
    attrPayload.push({ id: 'TOTAL_AREA', value_name: `${totalArea || parseFloat(property.total_surface)} m²` });
  }
  const coveredArea = firstPositive(property.roofed_surface, property.total_surface);
  if (findAttr(attributes, 'COVERED_AREA') && (coveredArea || property.roofed_surface)) {
    attrPayload.push({ id: 'COVERED_AREA', value_name: `${coveredArea || parseFloat(property.roofed_surface)} m²` });
  }
  // Obligatorio en Inmuebles según la doc de ML (confirmado vía WebSearch): expensas mensuales
  if (findAttr(attributes, 'MAINTENANCE_FEE') && property.expenses) {
    attrPayload.push({ id: 'MAINTENANCE_FEE', value_name: String(property.expenses) });
  }
  // Obligatorio para categoría Terrenos (confirmado por error real de ML: item.attributes.missing_required
  // → LAND_ACCESS). Tokko no manda este dato — se carga a mano en la ficha (campo "Acceso al terreno").
  const landAccessAttr = findAttr(attributes, 'LAND_ACCESS');
  if (landAccessAttr && property.land_access) {
    const valueId = matchListValue(landAccessAttr, [property.land_access]);
    if (valueId) attrPayload.push({ id: 'LAND_ACCESS', value_id: valueId });
  }
  // TODO: IS_SUITABLE_FOR_PETS también es obligatorio para Inmuebles y no hay campo equivalente
  // en Property.model.js (temporaryRental.mascotas es de otro circuito). Si el POST/validate lo pide,
  // hay que agregar el campo al modelo o decidir un valor por defecto (no asumirlo a ciegas).

  applyManualAttributes(attrPayload, attributes, property.ml_attributes);

  // Antes cada obligatorio nuevo se descubría recién cuando ML rechazaba una publicación real. Se
  // chequea contra /categories/{id}/attributes (tags.required) antes de mandar nada, y se informa
  // qué falta cargar en vez del error crudo de ML. Todo lo que falte se puede completar desde la
  // tarjeta de MercadoLibre (ver checkMlRequirements), sin tocar código.
  const missing = findMissingRequired(attrPayload, attributes);
  if (missing.length) {
    const fields = missing.map((a) => REQUIRED_ATTR_HINTS[a.id] || a.name || a.id);
    const missingErr = new Error(`Falta cargar para publicar en MercadoLibre: ${fields.join(', ')}. Completalo en Difusión → MercadoLibre.`);
    missingErr.missingAttrs = missing;
    throw missingErr;
  }

  const pictures = await dropSmallPictures(buildPictures(property, Infinity), maxPictures);
  // ML solo admite un video por item (video_id = ID de YouTube, no la URL completa), a nivel raíz
  // del payload y no dentro de attributes. Es lo que alimenta el goal "video" de /items/{id}/health.
  // Solo YouTube: los reels de Instagram y los MP4 subidos no tienen video_id de YouTube
  const videoId = (property.videos || []).find((v) => v?.video_id && (!v.provider || v.provider === 'youtube'))?.video_id;

  const location = await resolveMlLocation(property);
  if (!location) {
    throw new Error(`No se pudo resolver la ubicación "${property.location?.name || property.location?.full_location || 'sin cargar'}" contra el catálogo de ubicaciones de MercadoLibre`);
  }

  return {
    title: (property.publication_title || property.address || 'Propiedad').slice(0, 60),
    category_id: categoryId,
    price: price.price,
    currency_id: resolveCurrency(price.currency),
    buying_mode: 'classified', // confirmado por doc de ML para clasificados (inmuebles/vehículos)
    // TODO: "silver" es un ejemplo encontrado por WebSearch, no confirmado específicamente para
    // Inmuebles Argentina. /items/validate (usado en publishListing) va a decir si hay que cambiarlo.
    listing_type_id: 'silver',
    condition: 'not_specified',
    available_quantity: 1,
    official_store_id: null, // obligatorio en null si la cuenta no es Tienda Oficial (confirmado por doc)
    pictures,
    ...(videoId ? { video_id: videoId } : {}),
    attributes: attrPayload,
    location,
  };
}

async function publishListing(propertyDoc, operationType, operation) {
  const item = await mapPropertyToMlItem(propertyDoc, operationType, operation);
  // Chequea el payload completo contra ML sin crear el aviso real — evita publicar (y potencialmente
  // pagar) un item mal armado mientras todavía estamos afinando el mapeo de atributos/categoría.
  await mlRequest('post', '/items/validate', { data: item });
  const { data } = await mlRequest('post', '/items', { data: item });
  const description = stripHtml(propertyDoc.description || propertyDoc.rich_description);
  if (description) {
    try {
      await mlRequest('post', `/items/${data.id}/description`, { data: { plain_text: description } });
    } catch (descErr) {
      console.error('No se pudo setear la descripción en ML', descErr.response?.data || descErr.message);
    }
  }
  return {
    operation_type: operationType,
    item_id: data.id,
    category_id: item.category_id,
    url: data.permalink,
    status: data.status || 'active',
    sub_status: (data.sub_status && data.sub_status[0]) || null,
    listing_type_id: item.listing_type_id,
  };
}

async function updateListingPrice(itemId, operation) {
  const price = operation.prices[0];
  await mlRequest('put', `/items/${itemId}`, {
    data: { price: price.price, currency_id: resolveCurrency(price.currency) },
  });
}

async function setListingStatus(itemId, status) {
  await mlRequest('put', `/items/${itemId}`, { data: { status } });
}

// Reenvía TODO lo editable de un aviso ya publicado: título, precio, fotos, atributos (ambientes,
// baños, superficie, expensas, etc.) y ubicación — no solo precio/fotos como antes. Se arma con el
// mismo mapeo que usa la publicación inicial (mapPropertyToMlItem) para que cualquier campo que se
// edite en el CRM, sea cual sea, quede reflejado en ML en el próximo sync. Deja afuera a propósito
// category_id/listing_type_id/buying_mode/condition: no son "contenido editable" de la ficha sino
// metadata de la publicación, y ML no permite cambiar de categoría con un PUT simple.
async function updateListingFull(itemId, mlItem) {
  await mlRequest('put', `/items/${itemId}`, {
    data: {
      title: mlItem.title,
      price: mlItem.price,
      currency_id: mlItem.currency_id,
      pictures: mlItem.pictures,
      video_id: mlItem.video_id || null, // null = sacarlo si se borró el video en el CRM
      attributes: mlItem.attributes,
      location: mlItem.location,
    },
  });
}

// La descripción vive en un endpoint separado del resto del item (así lo pide la API de ML) y,
// a diferencia de las demás, antes solo se mandaba una vez, al publicar. PUT actualiza la que ya
// existe (el POST usado en publishListing es exclusivo para setearla la primera vez).
async function updateListingDescription(itemId, description) {
  if (!description) return;
  await mlRequest('put', `/items/${itemId}/description`, { data: { plain_text: description } });
}

// Verdad de estado: lo único confiable es lo que devuelve ML en este momento. ML puede pausar/poner
// en revisión un item por su cuenta (ej. moderación de fotos) sin que ninguna llamada nuestra haya
// fallado, así que nunca hay que asumir 'active' localmente — siempre hay que leerlo de acá.
async function fetchListingStatus(itemId) {
  const { data } = await mlRequest('get', `/items/${itemId}?attributes=id,status,sub_status`);
  return { status: data.status, sub_status: (data.sub_status && data.sub_status[0]) || null };
}

function buildPictures(property, maxPictures) {
  const base = (process.env.BACKEND_PUBLIC_URL || '').replace(/\/$/, '');
  return (property.photos || [])
    .filter((p) => p.local_image)
    .sort((a, b) => (a.order || 0) - (b.order || 0))
    .slice(0, maxPictures)
    .map((p) => ({ source: p.local_image.startsWith('http') ? p.local_image : `${base}${p.local_image}` }));
}

// ML cambia el estado de un aviso por su cuenta (moderación, cupo, vencimiento) sin avisarnos: un
// aviso que quedó «en revisión» seguía así en el CRM y en «Hoy» hasta el próximo sync de esa ficha.
// Se releen cada 30 minutos los que no están activos, pausados ni cerrados.
const SETTLED_STATUSES = ['active', 'paused', 'closed'];

export async function refreshPendingListingStatuses() {
  const props = await Property.find(
    { 'difusion.mercadolibre.listings': { $elemMatch: { item_id: { $nin: [null, ''] }, status: { $nin: SETTLED_STATUSES } } } },
    { id: 1, 'difusion.mercadolibre.listings': 1 },
  ).lean();
  let changed = 0;
  for (const p of props) {
    for (const l of p.difusion?.mercadolibre?.listings || []) {
      if (!l.item_id || SETTLED_STATUSES.includes(l.status)) continue;
      try {
        const real = await fetchListingStatus(l.item_id);
        if (real.status !== l.status || real.sub_status !== l.sub_status) {
          await Property.updateOne(
            { id: p.id, 'difusion.mercadolibre.listings.item_id': l.item_id },
            {
              $set: {
                'difusion.mercadolibre.listings.$.status': real.status,
                'difusion.mercadolibre.listings.$.sub_status': real.sub_status,
                'difusion.mercadolibre.listings.$.updated_at': new Date(),
                ...(real.status === 'active' ? { 'difusion.mercadolibre.published': true } : {}),
              },
            },
          );
          changed += 1;
        }
      } catch (err) {
        console.error(`[ml] no se pudo leer el estado de ${l.item_id}`, err.response?.status || err.message);
      }
      await new Promise((r) => setTimeout(r, 300));
    }
  }
  if (changed) console.log(`[ml] estado actualizado en ${changed} avisos`);
  return changed;
}

// ML retiene el aviso (under_review / waiting_for_patch) cuando una foto «no cumple el tamaño
// mínimo, posición y proporción»: las sancionadas (revisado el 2/12/2026 con /moderations/infractions)
// eran fotos de Tokko de 555x416 con franjas a los costados; ML les recorta las franjas y quedan de
// 343 a 472 px de lado mayor. Se miden igual (sin bordes) y las de menos de 500 px no se mandan a
// ML; si no queda ninguna, se mandan todas igual.
const ML_MIN_PICTURE_SIDE = 500;

async function dropSmallPictures(pictures, maxPictures) {
  const sizes = await Promise.all(pictures.map((p) => localImageContentSize(p.source)));
  const ok = pictures.filter((p, i) => !sizes[i] || Math.max(sizes[i].width, sizes[i].height) >= ML_MIN_PICTURE_SIDE);
  return (ok.length ? ok : pictures).slice(0, maxPictures);
}

// Niveles a los que se puede subir cada aviso de la propiedad, con cuántos destaques quedan de cada
// uno (`remaining`) — lo que ofrece el selector de nivel. Es por item: ML solo lista los upgrades
// que ese aviso admite y que la cuenta tiene contratados. Devuelve { [operation_type]: [{id, name, remaining}] }.
export async function getAvailableUpgrades(propertyId) {
  const property = await Property.findOne({ id: propertyId }, { difusion: 1 }).lean();
  const listings = (property?.difusion?.mercadolibre?.listings || []).filter((l) => l.item_id && l.status === 'active');
  const entries = await Promise.all(listings.map(async (l) => {
    try {
      const { data } = await mlRequest('get', `/items/${l.item_id}/available_upgrades`);
      return [l.operation_type, data || []];
    } catch (err) {
      return [l.operation_type, []];
    }
  }));
  return Object.fromEntries(entries);
}

// Sube/baja el nivel de destaque de un aviso ya publicado (Plata/Oro/Oro Premium). Tiene costo real
// en ML (consume cupo o tiene cargo adicional), por eso es una acción explícita del usuario, no automática.
export async function upgradeListingType(propertyId, operationType, listingTypeId) {
  const property = await Property.findOne({ id: propertyId }).lean();
  const listing = property?.difusion?.mercadolibre?.listings?.find((l) => l.operation_type === operationType);
  if (!listing?.item_id) throw new Error('Esa operación todavía no tiene un aviso publicado en MercadoLibre');
  // PUT con listing_type_id confirmado en prod 2026-10-05 (descuenta el destaque del pack de "upgrades").
  // Si ML lo rechaza, propagar su motivo: antes solo llegaba "Request failed with status code 400".
  try {
    try {
      await mlRequest('put', `/items/${listing.item_id}`, { data: { listing_type_id: listingTypeId } });
    } catch (putErr) {
      // En avisos ya activos ML responde "listing_type_id is not modifiable" al PUT (visto 2026-10-07):
      // para esos el cambio de nivel va por el endpoint propio de upgrades, que también descuenta del pack.
      if (!/not modifiable/i.test(JSON.stringify(putErr.response?.data || ''))) throw putErr;
      await mlRequest('post', `/items/${listing.item_id}/listing_type`, { data: { id: listingTypeId } });
    }
  } catch (err) {
    const data = err.response?.data;
    const causes = (Array.isArray(data?.cause) ? data.cause : []).map((c) => c?.message || c).filter(Boolean);
    throw new Error([data?.message, ...causes].filter(Boolean).join(' — ') || err.message);
  }
  await Property.updateOne(
    { id: propertyId, 'difusion.mercadolibre.listings.operation_type': operationType },
    {
      $set: {
        'difusion.mercadolibre.listings.$.listing_type_id': listingTypeId,
        'difusion.mercadolibre.listings.$.updated_at': new Date(),
      },
    }
  );
  const updated = await Property.findOne({ id: propertyId }, { difusion: 1 }).lean();
  return updated.difusion?.mercadolibre?.listings || [];
}

// Copys del widget "Calidad de tu publicación" de ML (título + bajada + texto del botón), confirmados
// contra la doc real de "Calidad de las Publicaciones - Inmuebles" que pegó el usuario para picture/
// technical_specification/video; upgrade_listing y publish siguen el mismo formato de a 3 líneas.
const HEALTH_GOAL_LABELS = {
  picture: (goal) => ({
    title: `Agregá ${goal.data?.min ? `al menos ${goal.data.min} fotos` : 'más fotos'} a tu publicación.`,
    description: 'Las fotos son lo primero que ven los compradores para decidirse.',
    cta: 'Agregar fotos',
  }),
  technical_specification: () => ({
    title: 'Completá las especificaciones técnicas de tu publicación.',
    description: 'Ayudá a tus compradores a tomar una decisión informada.',
    cta: 'Completar especificaciones',
  }),
  video: () => ({
    title: 'Agregá un video para mostrar tu publicación en acción.',
    description: 'Mostrá tu publicación en acción.',
    cta: 'Agregar video',
  }),
  upgrade_listing: () => ({
    title: 'Mejorá el nivel de destaque de tu publicación.',
    description: 'Las publicaciones más destacadas reciben más visitas.',
    cta: 'Mejorar publicación',
  }),
  publish: () => ({
    title: 'Publicá tu aviso.',
    description: 'Tu aviso todavía no está publicado.',
    cta: 'Publicar',
  }),
};

// GET /items/{id}/health → { item_id, health (0-1), level, goals: [{id, name, apply, progress, progress_max, data?}] }
// Confirmado 2026-07-21 contra la doc real "Calidad de las Publicaciones - Inmuebles" que pegó el usuario.
export async function refreshListingHealth(itemId) {
  let data;
  try {
    ({ data } = await mlRequest('get', `/items/${itemId}/health`));
  } catch (err) {
    // Pasa si el item es de un desarrollo (domain_id con "DEVELOPMENT") o no está activo/tiene penalización:
    // no es un error real del sync, simplemente no aplica calidad a este item.
    if (/health is not supported/i.test(err.response?.data?.message || '')) {
      return { health_percentage: null, health_actions: [], health_checked_at: new Date() };
    }
    throw new Error(`No se pudo obtener la calidad de la publicación: ${extractMlError(err)}`);
  }
  const health_percentage = data.health == null ? null : Math.round(data.health * 100);
  const pendingGoals = (data.goals || []).filter((g) => g.apply && g.progress < g.progress_max);
  const health_actions = pendingGoals.map((g) => {
    const label = HEALTH_GOAL_LABELS[g.id]?.(g);
    return { id: g.id, title: label?.title || g.name || g.id, description: label?.description || '', cta: label?.cta || '' };
  });
  return { health_percentage, health_actions, health_checked_at: new Date() };
}

async function saveListingsState(propertyId, listings) {
  const published = listings.some((l) => l.status === 'active');
  const primary = listings.find((l) => l.status === 'active') || listings[0];
  const withError = listings.find((l) => l.last_error);
  await Property.updateOne(
    { id: propertyId },
    {
      $set: {
        'difusion.mercadolibre.listings': listings,
        'difusion.mercadolibre.published': published,
        'difusion.mercadolibre.url': primary?.url || '',
        'difusion.mercadolibre.updated_at': new Date(),
        'difusion.mercadolibre.last_error': withError?.last_error || null,
      },
    }
  );
}

// Orquestador principal: crea/actualiza un item de ML por cada operación vigente (venta y/o alquiler
// pueden convivir en la misma propiedad), pausa las que dejaron de aplicar, y cierra todo si se dio de baja.
export async function syncProperty(propertyDoc) {
  const existingListings = (propertyDoc.difusion?.mercadolibre?.listings || []).map((l) =>
    l.toObject ? l.toObject() : { ...l }
  );
  const listingsByType = new Map(existingListings.map((l) => [l.operation_type, l]));

  // Nota: `deleted_at` viene de Tokko y NO indica que la propiedad fue dada de baja (lo trae
  // prácticamente cualquier propiedad, incluidas las disponibles). Las bajas reales ya se manejan
  // solas: si Tokko deja de devolver la propiedad, syncWithTokko la borra de nuestra base, y
  // syncToMercadoLibre ya responde 404 antes de llegar acá. Por eso no hace falta chequearlo aquí.

  const targetOps = propertyDoc.status === 'disponible' ? getPublishableOperations(propertyDoc) : [];
  const targetTypes = new Set(targetOps.map((o) => o.type));

  for (const { type, operation } of targetOps) {
    const existing = listingsByType.get(type);
    try {
      if (existing?.item_id) {
        // Se reenvía el aviso completo en cada sync (título, precio, fotos, atributos y ubicación),
        // no solo precio como antes — cualquier campo que se edite en el CRM tiene que llegar a ML,
        // no una lista fija elegida a mano. Si por lo que sea no se puede re-armar el payload entero
        // (ej. la ubicación dejó de resolver contra el catálogo de ML), no perdemos al menos el precio,
        // que es el dato más crítico de desactualizar.
        try {
          const mlItem = await mapPropertyToMlItem(propertyDoc, type, operation);
          await updateListingFull(existing.item_id, mlItem);
        } catch (fullErr) {
          console.error(`No se pudo reenviar el aviso completo del item ${existing.item_id}, actualizando solo precio`, fullErr.response?.data || fullErr.message);
          await updateListingPrice(existing.item_id, operation);
        }
        // La descripción va en un endpoint aparte de ML: se reenvía siempre, ya no solo al publicar.
        try {
          await updateListingDescription(existing.item_id, stripHtml(propertyDoc.description || propertyDoc.rich_description));
        } catch (descErr) {
          console.error(`No se pudo actualizar la descripción del item ${existing.item_id}`, descErr.response?.data || descErr.message);
        }
        // Reintentar reactivar solo si el último estado que conocíamos no era 'active' — si ML lo
        // pausó por moderación (ej. fotos), esta llamada puede fallar o no alcanzar por sí sola:
        // no cortamos el sync por eso, el GET de abajo va a reflejar el estado real de todos modos.
        if (existing.status !== 'active') {
          try { await setListingStatus(existing.item_id, 'active'); } catch (statusErr) { /* ver comentario arriba */ }
        }
        // Nunca asumimos el estado: se lee de vuelta de ML después de nuestros cambios, así el CRM
        // no puede quedar diciendo "activo" mientras ML lo tiene pausado/en revisión.
        const real = await fetchListingStatus(existing.item_id);
        existing.status = real.status;
        existing.sub_status = real.sub_status;
        existing.last_error = null;
        existing.updated_at = new Date();
      } else {
        const published = await publishListing(propertyDoc, type, operation);
        listingsByType.set(type, { ...published, last_error: null, updated_at: new Date() });
      }
    } catch (err) {
      if (existing?.item_id && isDeadItemError(err)) {
        // El item viejo ya no sirve (cerrado/borrado en ML): republicar como uno nuevo en la misma
        // corrida, no dejar el item_id muerto para que el próximo sync repita el mismo error para siempre.
        try {
          const published = await publishListing(propertyDoc, type, operation);
          listingsByType.set(type, { ...published, last_error: null, updated_at: new Date() });
          continue;
        } catch (republishErr) {
          const listing = { operation_type: type, status: 'not_published' };
          listing.last_error = extractMlError(republishErr);
          listing.updated_at = new Date();
          listingsByType.set(type, listing);
          continue;
        }
      }
      const listing = listingsByType.get(type) || { operation_type: type, status: 'not_published' };
      listing.last_error = extractMlError(err);
      listing.updated_at = new Date();
      listingsByType.set(type, listing);
    }
  }

  // Propiedad no disponible (vendida/reservada/no_disponible), u operación que ya no está vigente: pausar, no cerrar.
  // El estado guardado puede estar viejo (ej. quedó 'not_yet_active' y ML lo activó minutos después),
  // así que se lee el real de ML antes de decidir — si no, un aviso activo se salteaba y seguía
  // recibiendo consultas (pasó con 996352810, 2026-10-31).
  for (const [type, listing] of listingsByType) {
    if (!targetTypes.has(type) && listing.item_id && !['paused', 'closed'].includes(listing.status)) {
      try {
        const real = await fetchListingStatus(listing.item_id);
        listing.status = real.status;
        listing.sub_status = real.sub_status;
        if (real.status === 'active') {
          await setListingStatus(listing.item_id, 'paused');
          listing.status = 'paused';
        }
        listing.last_error = null;
      } catch (err) {
        listing.last_error = extractMlError(err);
      }
      listing.updated_at = new Date();
    }
  }

  // Calidad/recomendaciones: solo para listings activos, y sin frenar el sync si falla (no es crítico)
  for (const [, listing] of listingsByType) {
    if (listing.item_id && listing.status === 'active') {
      try {
        Object.assign(listing, await refreshListingHealth(listing.item_id));
      } catch (err) {
        console.error(`No se pudo actualizar la calidad del item ${listing.item_id}`, err.message);
      }
    }
  }

  const finalListings = [...listingsByType.values()];
  await saveListingsState(propertyDoc.id, finalListings);
  // Solo falla el sync por errores de esta corrida (targetTypes): un listing que no se tocó
  // porque la operación ya no aplica (ej. propiedad vendida) puede arrastrar un last_error viejo
  // de mucho antes, y no hay que reportarlo como si el sync de ahora hubiera fallado.
  const withError = finalListings.find((l) => l.last_error && targetTypes.has(l.operation_type));
  if (withError) throw new Error(withError.last_error);
  return { listings: finalListings };
}

// Chequeo previo, sin publicar nada: arma el aviso de cada operación y lo pasa por /items/validate
// de ML. Devuelve qué atributos faltan (con sus opciones, para que la UI muestre un campo por cada
// uno) y cualquier otro rechazo de ML, así el problema se ve y se resuelve desde el CRM antes de
// tocar "Sincronizar", aunque ML agregue obligatorios nuevos que el mapeo no conoce.
export async function checkMlRequirements(property) {
  const notes = [];
  const ops = property.status === 'disponible' ? getPublishableOperations(property) : [];
  if (property.status !== 'disponible') {
    notes.push('La propiedad no está "Disponible", así que no se publica en MercadoLibre.');
  } else if (!ops.length) {
    const temporalMultiPrice = (property.operations || []).some((op) => /temporal/i.test(op.operation_type) && op.prices?.length > 1);
    notes.push(temporalMultiPrice
      ? 'Alquiler temporal con varios precios (tarifario): MercadoLibre acepta un solo precio por aviso. Dejá un único precio en la operación para publicarlo.'
      : 'No tiene ninguna operación con precio cargado (Venta, Alquiler o Alquiler temporal).');
  }

  const operations = [];
  for (const { type, operation } of ops) {
    const entry = { operation_type: type, ok: false, missing: [], errors: [] };
    let attributes = [];
    try {
      const categoryId = await resolveCategoryId(property, type);
      attributes = await getCategoryAttributes(categoryId);
      const item = await mapPropertyToMlItem(property, type, operation);
      await mlRequest('post', '/items/validate', { data: item });
      entry.ok = true;
    } catch (err) {
      const data = err.response?.data;
      if (err.missingAttrs) {
        // Lo detectó nuestro propio chequeo de obligatorios, antes de llegar a ML
        for (const a of err.missingAttrs) entry.missing.push(describeAttr(a, property));
      } else if (Array.isArray(data?.cause) && data.cause.length) {
        for (const cause of data.cause) {
          const m = /attributes \[([A-Z0-9_, ]+)\]/.exec(cause.message || '');
          const ids = m ? m[1].split(',').map((x) => x.trim()).filter(Boolean) : [];
          const known = ids.map((id) => findAttr(attributes, id)).filter(Boolean);
          if (known.length) {
            for (const a of known) if (!entry.missing.some((x) => x.id === a.id)) entry.missing.push(describeAttr(a, property));
          } else {
            entry.errors.push(JSON.stringify({ cause: [cause] }));
          }
        }
      } else {
        entry.errors.push(data ? JSON.stringify(data) : err.message);
      }
    }
    operations.push(entry);
  }
  return { ok: ops.length > 0 && operations.every((o) => o.ok), notes, operations };
}

// Sync masivo con throttling para no pegarle a la API de ML sin pausa (rate limits).
// Corre secuencial y de a una propiedad; se corta apenas el token deja de servir, porque
// seguir insistiendo por cada propiedad restante no tiene sentido si hay que reconectar la cuenta.
export async function syncAllProperties({ delayMs = 1200 } = {}) {
  // `deleted_at` no indica baja real (viene de Tokko en casi cualquier propiedad, ver nota en syncProperty):
  // no hay que filtrar por él acá.
  // Solo los ids al arrancar: cada propiedad se relee justo antes de sincronizarla, así lo que se
  // edite mientras corre el sync masivo no se pisa con una foto vieja (mismo criterio que ZonaProp).
  const ids = await Property.distinct('id');
  const results = { total: ids.length, ok: 0, failed: 0, errors: [] };
  for (const id of ids) {
    const property = await Property.findOne({ id }).lean();
    if (!property) continue;
    try {
      await syncProperty(property);
      results.ok += 1;
    } catch (err) {
      results.failed += 1;
      results.errors.push({ id, error: err.message });
      if (/no está conectado|reconectar/i.test(err.message)) break;
    }
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  return results;
}

// --- Descubrir publicaciones ya existentes (ej. las que subió Tokko directamente) y vincularlas ---
// sin crear nada nuevo en ML, para no terminar con avisos duplicados de la misma propiedad.

function chunkArray(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

function normalizeText(str) {
  return String(str || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]/g, '');
}

async function fetchMlUserId() {
  const token = await MlToken.findOne({}).lean();
  if (!token?.ml_user_id) throw new Error('MercadoLibre no está conectado');
  return token.ml_user_id;
}

// Trae TODOS los items (cualquier categoría) que ya tiene publicados la cuenta conectada, con
// los datos mínimos para poder matchearlos contra las propiedades del CRM.
export async function discoverMlItems() {
  const userId = await fetchMlUserId();
  const itemIds = [];
  let offset = 0;
  const limit = 50;
  for (;;) {
    const { data } = await mlRequest('get', `/users/${userId}/items/search?limit=${limit}&offset=${offset}`);
    itemIds.push(...(data.results || []));
    offset += limit;
    if (!data.paging || offset >= data.paging.total) break;
  }

  const items = [];
  for (const group of chunkArray(itemIds, 20)) {
    const { data } = await mlRequest(
      'get',
      `/items?ids=${group.join(',')}&attributes=id,title,permalink,seller_custom_field,category_id,status,attributes`
    );
    for (const entry of data) {
      const body = entry.body || entry;
      const opAttr = (body.attributes || []).find((a) => a.id === 'OPERATION');
      items.push({
        item_id: body.id,
        title: body.title,
        permalink: body.permalink,
        seller_custom_field: body.seller_custom_field || null,
        category_id: body.category_id,
        status: body.status,
        operation_value: opAttr?.value_name || null,
      });
    }
  }
  return items;
}

// Matchea cada item de ML contra una propiedad del CRM. Prioridad: seller_custom_field (si Tokko
// guardó ahí su propio ID/referencia) > coincidencia de título. Todo lo demás queda "sin matchear"
// para revisión manual — nunca se auto-vincula nada acá, eso lo confirma el usuario aparte.
export async function matchDiscoveredItems() {
  const items = await discoverMlItems();
  const properties = await Property.find(
    {},
    { id: 1, reference_code: 1, publication_title: 1, address: 1, 'difusion.mercadolibre': 1 }
  ).lean();

  const byTokkoId = new Map(properties.map((p) => [String(p.id), p]));
  const byRefCode = new Map(properties.filter((p) => p.reference_code).map((p) => [normalizeText(p.reference_code), p]));

  const matches = [];
  const unmatchedMlItems = [];
  for (const item of items) {
    let property = null;
    let matchedBy = null;

    if (item.seller_custom_field) {
      property = byTokkoId.get(String(item.seller_custom_field)) || byRefCode.get(normalizeText(item.seller_custom_field));
      if (property) matchedBy = 'seller_custom_field';
    }
    if (!property) {
      const normTitle = normalizeText(item.title);
      property = properties.find((p) => {
        const normProp = normalizeText(p.publication_title) || normalizeText(p.address);
        if (!normProp || !normTitle) return false;
        const shorter = normProp.length < normTitle.length ? normProp : normTitle;
        const longer = normProp.length < normTitle.length ? normTitle : normProp;
        return shorter.length >= 8 && longer.includes(shorter.slice(0, Math.min(shorter.length, 40)));
      });
      if (property) matchedBy = 'title';
    }

    if (property) {
      const alreadyLinked = (property.difusion?.mercadolibre?.listings || []).some(
        (l) => l.item_id === String(item.item_id)
      );
      matches.push({
        item_id: item.item_id,
        title: item.title,
        permalink: item.permalink,
        status: item.status,
        operation_value: item.operation_value,
        propertyId: property.id,
        propertyTitle: property.publication_title || property.address,
        matchedBy,
        alreadyLinked,
      });
    } else {
      unmatchedMlItems.push(item);
    }
  }

  // Una misma propiedad puede tener varios avisos viejos cerrados/vencidos con el mismo título en
  // ML (se van acumulando con el tiempo). Si para una propiedad hay al menos un aviso "active",
  // los cerrados son ruido histórico: no tiene sentido ofrecerlos para vincular y llevan a
  // vincular por error el vencido en lugar del vigente (pasó con IDs reales, ver PR/incidente).
  const hasActiveByProperty = new Map();
  for (const m of matches) {
    if (m.status === 'active') hasActiveByProperty.set(m.propertyId, true);
  }
  const filteredMatches = matches.filter(
    (m) => m.status === 'active' || !hasActiveByProperty.get(m.propertyId)
  );

  return { matches: filteredMatches, unmatchedMlItems };
}

// Escribe el vínculo confirmado por el usuario — NO publica ni modifica nada en ML, solo guarda
// el item_id existente en difusion.mercadolibre.listings para que syncProperty() haga PUT en vez de POST.
export async function linkExistingListing(propertyId, itemId, operationValue) {
  const operationType = /alquiler/i.test(operationValue || '') ? 'alquiler' : 'venta';
  const { data: item } = await mlRequest('get', `/items/${itemId}`);
  await Property.updateOne(
    { id: propertyId, 'difusion.mercadolibre.listings.operation_type': { $ne: operationType } },
    {
      $push: {
        'difusion.mercadolibre.listings': {
          operation_type: operationType,
          item_id: String(itemId),
          category_id: item.category_id,
          url: item.permalink,
          status: item.status === 'active' ? 'active' : 'paused',
          listing_type_id: item.listing_type_id,
          updated_at: new Date(),
        },
      },
    }
  );
  await Property.updateOne(
    { id: propertyId },
    {
      $set: {
        'difusion.mercadolibre.published': true,
        'difusion.mercadolibre.url': item.permalink,
        'difusion.mercadolibre.updated_at': new Date(),
      },
    }
  );
}
