import { Schema, model } from 'mongoose';
import mongoosePaginate from 'mongoose-paginate-v2';

const operationSchema = new Schema({
  operation_id: Number,
  operation_type: { type: String, index: true },
  // Interruptor "Mostrar precio en la web" (no aplica a alquiler temporario). Sin valor = criterio
  // por defecto de la web: venta muestra el precio, alquiler muestra "Consultar precio".
  show_price: Boolean,
  prices: [{
    currency: { type: String, default: 'USD' },
    period: Schema.Types.Mixed, // Tokko envía 0 (venta/alquiler) o texto como "1st fortnight january" (temporario)
    period_number: Number, // quincena numérica, clave para matchear temporarios
    price: { type: Number, index: true },
    is_promotional: Boolean,
  }],
});

// Photos store both original Tokko URLs and local paths served by Express
const photoSchema = new Schema({
  description: String,
  is_blueprint: Boolean,
  is_front_cover: Boolean,
  order: Number,
  original_url: String,
  image_url: String,
  thumb_url: String,
  social_media_url: String,
  local_image: String,
  local_original: String,
  local_thumb: String,
});

const tagSchema = new Schema({ id: Number, name: { type: String, index: true }, type: Number });

// Reserva completa (C6): además de fechas y huésped, guarda lo que antes se tipeaba en cada recibo
// (personas, DNI, total y seña) y el número de recibo, que se asigna una sola vez. Cada reserva se
// guarda por separado (/properties/:id/bookings) y deja registro de quién la creó y la cambió.
const bookingHistorySchema = new Schema({
  at: { type: Date, default: Date.now },
  userId: { type: Schema.Types.ObjectId, ref: 'User' },
  userName: String,
  action: String, // creada | editada | recibo
  changes: [String],
}, { _id: false });

const rentalBookingSchema = new Schema({
  startDate: Date,
  endDate: Date,
  guestName: String,
  guestPhone: String,
  guestDni: String,
  guests: Number,
  currency: String,
  total: Number,
  deposit: Number,
  notes: String,
  status: { type: String, enum: ['reservado', 'bloqueado'], default: 'reservado' },
  // Asesor a cargo: quién tomó/gestionó la reserva (no siempre es quien la cargó en el CRM)
  agentId: { type: Schema.Types.ObjectId, ref: 'User' },
  agentName: String,
  receiptNumber: Number,
  receiptIssuedAt: Date,
  createdById: { type: Schema.Types.ObjectId, ref: 'User' },
  createdByName: String,
  updatedByName: String,
  history: [bookingHistorySchema],
}, { timestamps: true });

const seasonRateSchema = new Schema({
  quincena: Number,
  semana: Number,
  dia: Number,
  currency: { type: String, default: 'USD' },
}, { _id: false });

const diciembreRateSchema = new Schema({
  quincena: Number,
  semana: Number,
  dia: Number,
  currency: { type: String, default: 'ARS' },
}, { _id: false });

const invernoRateSchema = new Schema({
  price: Number,
  currency: { type: String, default: 'ARS' },
}, { _id: false });

const seasonalRatesSchema = new Schema({
  invierno: { type: invernoRateSchema, default: undefined },
  diciembre: { type: diciembreRateSchema, default: undefined },
  enero: { type: seasonRateSchema, default: undefined },
  febrero: { type: seasonRateSchema, default: undefined },
  marzo: { type: seasonRateSchema, default: undefined },
}, { _id: false });

const temporaryRentalSchema = new Schema({
  alarmCode: String,
  ownerPhone: String,
  localidad: String,
  capacity: String,
  capacityGroup: { type: String, enum: ['1-4', '5-7', '8-12'], index: true },
  unitLabel: String,
  distMar: String,
  distCentro: String,
  mascotas: Boolean,
  lavarropas: Boolean,
  artPlaya: Boolean,
  escaleras: Boolean,
  cochera: Boolean,
  seasonalRates: seasonalRatesSchema,
  bookings: [rentalBookingSchema],
}, { _id: false });

// provider: 'youtube' (video_id = ID de YouTube, lo usan ML y ZonaProp), 'instagram' (reel, url =
// permalink) o 'mp4' (subido al CRM, url = archivo servido desde /uploads). Videos en un solo lugar
// para la ficha de la web, la videoteca, el link corto y el QR del mostrador (X7, W3).
const videoSchema = new Schema({
  description: String, id: Number, order: Number, player_url: String,
  provider: String, provider_id: Number, title: String, url: String, video_id: String,
  thumbnail: String,
  ig_media_id: String,
  addedBy: String,
  addedAt: Date,
});

// Dueño/contacto de la propiedad tal como lo entrega Tokko en internal_data.property_owners
const propertyOwnerSchema = new Schema({
  id: Number,
  name: String,
  birthdate: Date,
  cellphone: String,
  document_number: String,
  email: String,
  other_email: String,
  other_phone: String,
  phone: String,
  work_email: String,
  created_at: Date,
  updated_at: Date,
});

const internalDataSchema = new Schema({
  commission: String,
  cotization_users: Array,
  internal_comments: String,
  key_location: String,
  legally_checked: Number,
  legally_checked_text: String,
  maintenance_user: String,
  network_information: String,
  producer_comision: String,
  property_owners: [propertyOwnerSchema],
  transaction_requirements: String,
}, { _id: false });

const extraAttributeSchema = new Schema({
  is_expenditure: Boolean,
  is_measure: Boolean,
  name: String,
  value: String,
}, { _id: false });

const propertySchema = new Schema({
  id: { type: Number, required: true, unique: true, index: true },
  address: { type: String, text: true },
  address_complement: String,
  age: { type: Number, index: true },
  apartment_door: String,
  appartments_per_floor: Number,
  bathroom_amount: { type: Number, index: true },
  block_number: String,
  branch: {
    address: String, alternative_phone: String, alternative_phone_area: String,
    alternative_phone_country_code: String, alternative_phone_extension: String,
    branch_type: String, contact_time: String, created_date: Date,
    display_name: String, email: String, geo_lat: Number, geo_long: Number,
    gm_location_type: String, id: { type: Number, index: true }, is_default: Boolean,
    logo: String, name: { type: String, index: true }, pdf_footer_text: String,
    phone: String, phone_area: String, phone_country_code: String,
    phone_extension: String, use_pdf_footer: Boolean,
  },
  building: String,
  cleaning_tax: String,
  common_area: String,
  covered_parking_lot: Number,
  created_at: Date,
  credit_eligible: { type: String, index: true },
  custom1: String,
  custom_tags: [tagSchema],
  deleted_at: Date,
  depth_measure: String,
  description: { type: String, text: true },
  development: Schema.Types.Mixed,
  development_excel_extra_data: String,
  dining_room: Number,
  disposition: String,
  down_payment: String,
  expenses: Number,
  extra_attributes: [extraAttributeSchema],
  fake_address: String,
  files: Array,
  fire_insurance_cost: String,
  floor: String,
  floors_amount: Number,
  front_measure: String,
  geo_lat: { type: Number, index: true },
  geo_long: { type: Number, index: true },
  gm_location_type: String,
  guests_amount: Number,
  has_temporary_rent: Boolean,
  internal_data: internalDataSchema,
  iptu: Number,
  iptu_type: String,
  is_denounced: Boolean,
  is_starred_on_web: Boolean,
  legally_checked: String,
  livable_area: String,
  living_amount: Number,
  location: {
    divisions: { type: Array, index: true },
    full_location: { type: String, text: true },
    id: Number,
    name: { type: String, index: true },
    parent_division: String,
    short_location: String,
    state: String,
    weight: Number,
    zip_code: String,
  },
  // Atributos que pide MercadoLibre y que el CRM no tiene como campo propio (ej. GUESTS, o cualquier
  // obligatorio nuevo que ML agregue a una categoría). Se completan desde la tarjeta de MercadoLibre
  // en Difusión: { GUESTS: '8', IS_SUITABLE_FOR_PETS: '242085', ... } — value_id para listas, texto
  // para el resto. Tokko no lo pisa (syncWithTokko hace $set solo de sus propios campos).
  ml_attributes: { type: Schema.Types.Mixed, default: undefined },
  land_access: String, // acceso al terreno (ej. "Pavimentado"/"Tierra"/"Ripio") — MercadoLibre lo pide obligatorio para Terrenos (LAND_ACCESS), Tokko no lo maneja
  location_level: Schema.Types.Mixed,
  lot_number: String,
  occupation: Array,
  operations: [operationSchema],
  orientation: String,
  parking_lot_amount: { type: Number, index: true },
  parking_lot_condition: Schema.Types.Mixed,
  parking_lot_type: Schema.Types.Mixed,
  photos: [photoSchema],
  portal_footer: String,
  private_area: String,
  producer: {
    cellphone: String, email: String, id: Number,
    name: { type: String, text: true }, phone: String, picture: String, position: String,
  },
  property_condition: { type: String, text: true },
  public_url: String,
  publication_title: { type: String, text: true },
  quality_level: Schema.Types.Mixed,
  real_address: { type: String, text: true },
  reference_code: String,
  rich_description: String,
  roofed_surface: String,
  room_amount: { type: Number, index: true },
  semiroofed_surface: String,
  seo_description: String,
  seo_keywords: String,
  situation: String,
  status: { type: String, enum: ['disponible', 'reservada', 'vendida', 'alquilado', 'en_tasacion', 'no_disponible'], default: 'disponible', index: true },
  suite_amount: { type: Number, index: true },
  suites_with_closets: Number,
  surface: String,
  surface_measurement: String,
  tags: [tagSchema],
  toilet_amount: Number,
  total_area: String,
  total_suites: Number,
  total_surface: { type: String, index: true },
  transaction_requirements: String,
  tv_rooms: Number,
  type: { code: String, id: Number, name: { type: String, index: true } },
  uncovered_parking_lot: Number,
  unroofed_surface: String,
  videos: [videoSchema],
  web_price: Boolean,
  zonification: String,
  // CRM-specific fields
  is_manual: { type: Boolean, default: false },
  notes: String,
  distanciaMar: String,
  aptoMascotas: Boolean,
  aptoCredito: Boolean,
  aptoFinanciacion: Boolean,
  lastEditedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  lastEditedAt: Date,
  // Seteado por propertyPhoto.controller.js en cualquier borrado/reorden/edición manual de fotos.
  // Una vez presente, syncWithTokko.js deja de reconstruir `photos` para esta propiedad (si no,
  // cada sync pisaba el array editado a mano con el set completo/orden original de Tokko).
  photosEditedAt: Date,
  // Checklist de "Servicios, ambientes y adicionales" editado a mano en el CRM — a propósito
  // NO es `tags`/`custom_tags` (esos los pisa syncWithTokko.js con el spread de Tokko en cada
  // corrida, cada 2 min). Una vez que se toca este checklist, es la única fuente de verdad para esa UI.
  manual_tags: { type: [String], default: undefined },
  temporaryRental: temporaryRentalSchema,
  difusion: {
    mercadolibre: {
      // Agregado calculado a partir de `listings` (hay hasta 2: venta y alquiler pueden convivir en la misma propiedad)
      published: { type: Boolean, default: false },
      url: { type: String, default: '' },
      updated_at: Date,
      last_error: String,
      listings: [{
        operation_type: { type: String, index: true }, // 'venta' | 'alquiler'
        item_id: String,
        category_id: String,
        url: String,
        // Sin enum a propósito: ML usa más valores de los que documentamos (under_review, inactive,
        // payment_required, not_yet_active) y este campo ahora se llena siempre con lo que devuelve
        // la API real (ver syncProperty), no con un valor asumido — un enum angosto rechazaría updates válidos.
        status: { type: String, default: 'active' },
        sub_status: String, // motivo del estado cuando ML lo informa (ej. moderación de fotos)
        last_error: String,
        updated_at: Date,
        listing_type_id: String, // 'silver' | 'gold' | 'gold_premium' (Plata/Oro-Destacado/Oro Premium-Superdestacado)
        health_percentage: Number, // 0-100, calidad de la publicación según ML
        health_actions: [{ id: String, title: String, description: String, cta: String }], // objetivos pendientes, mismo formato que el widget "Calidad de tu publicación" de ML
        health_checked_at: Date,
      }],
    },
    zonaprop: {
      // codigoAviso propio en Navent — para los avisos que ya existían antes de esta integración
      // (sindicados vía Tokko) es el código que YA traían (ej. "PRO8565024"), poblado una sola vez
      // por la reconciliación (ver zonaprop.service.js reconcileExistingListings). Para avisos
      // nuevos se usa String(Property.id). Nunca se pisa una vez seteado.
      codigoAviso: { type: String, index: true },
      idAvisoNavplat: Number,
      published: { type: Boolean, default: false },
      url: { type: String, default: '' },
      estado: String, // PROCESADO | PENDIENTE | ERROR (tal cual lo devuelve /status)
      tipoDePublicacion: String, // SIMPLE | DESTACADO | HOME (+ variantes _COMBO_ZONA_DEMAND)
      calidad_percentage: Number, // 0-100, de AVISO_CALIDAD / GET .../calidad
      errors: [{ code: String, message: String }],
      warnings: [{ code: String, message: String }],
      updated_at: Date,
      last_error: String,
    },
  },
}, { timestamps: true });

propertySchema.plugin(mongoosePaginate);

propertySchema.index({
  address: 'text',
  'location.full_location': 'text',
  'location.name': 'text',
  'type.name': 'text',
  'producer.name': 'text',
  publication_title: 'text',
  real_address: 'text',
  description: 'text',
});

propertySchema.index({
  'operations.operation_type': 1,
  'type.name': 1,
  'operations.prices.price': 1,
  room_amount: 1,
  bathroom_amount: 1,
  status: 1,
});

export default model('Property', propertySchema);
