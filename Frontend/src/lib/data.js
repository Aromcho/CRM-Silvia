export const STATUS_LABELS = {
  disponible: 'Disponible',
  reservada: 'Reservada',
  vendida: 'Vendida',
  alquilado: 'Alquilado',
  en_tasacion: 'En tasación',
  no_disponible: 'No disponible',
};

export const LEAD_STATUS_LABELS = {
  nuevo: 'Nuevo',
  en_progreso: 'En progreso',
  contactado: 'Contactado',
  reservado: 'Reservado',
  cerrado: 'Cerrado',
  descartado: 'Descartado',
};

export const OPERATION_TYPE_LABELS = {
  Venta: 'Venta',
  Alquiler: 'Alquiler',
  'Alquiler temporal': 'Temporal',
};

// Valores sugeridos para el campo "Ubicación" (location.full_location) al crear o editar una
// propiedad: mismo formato "País | Región | Localidad" que ya traían las propiedades de Tokko.
export const LOCATION_SUGGESTIONS = [
  'Argentina | Costa Atlantica | Mar De Las Pampas',
  'Argentina | Costa Atlantica | Mar Azul',
  'Argentina | Costa Atlantica | Las Gaviotas',
  'Argentina | Costa Atlantica | Villa Gesell',
];

// Valores sugeridos para «Barrio / zona» (location.name): es lo que se ve en las tarjetas del CRM y la
// web y con lo que filtran los buscadores. Colonia Marina es un barrio de Villa Gesell (su «Ubicación»
// va como Villa Gesell); la web la incluye al filtrar por Villa Gesell.
export const BARRIO_SUGGESTIONS = ['Mar Azul', 'Mar de las Pampas', 'Las Gaviotas', 'Villa Gesell', 'Colonia Marina'];

export const API_BASE =process.env.NEXT_PUBLIC_API_URL?.replace('/api', '') || 'http://localhost:7003';
const SITE_URL = process.env.NEXT_PUBLIC_SITE_URL || 'https://www.silviafernandezpropiedades.com.ar';

// property.public_url viene de Tokko y apunta a su acortador propio (ficha.info), no al sitio real —
// la URL pública correcta la arma la propia web (web-silvia-next: /propiedad/[id] usa el id de Tokko).
export function propertyWebUrl(property) {
  return `${SITE_URL}/propiedad/${property.id}`;
}

export function photoSrc(photo) {
  if (!photo) return null;
  if (photo.local_image) return photo.local_image.startsWith('http') ? photo.local_image : `${API_BASE}${photo.local_image}`;
  if (photo.image_url) return photo.image_url;
  if (photo.image) return photo.image;
  return null;
}

export function formatPrice(ops) {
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
