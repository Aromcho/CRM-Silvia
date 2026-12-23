import IgMediaMap from '../models/IgMediaMap.model.js';

// Única vez: vincula el carrusel de alquiler (post DfvqP3OnFNH) a la propiedad 7030568 con mensaje de alquiler.
const MEDIA_ID = '18032177843920225';
const MESSAGE = [
  'Hola, ¿cómo estás?',
  '',
  'Si tenemos disponibilidad, escribinos por WhatsApp así te damos toda la información del precio:',
  '',
  'Valentin: +54 9 225562-2841',
  'Paul: +54 9 225460-2453',
  'Fabiana: +54 9 2255626092',
  '',
  'Acá te dejo la ficha de la casa: {link}',
  '',
  'También te dejo el catálogo de todas las opciones:',
  'https://www.silviafernandezpropiedades.com.ar/alquiler-temporario 🌊🌅🌴',
].join('\n');

export async function oneoffIg7030568() {
  const existing = await IgMediaMap.findOne({ media_id: MEDIA_ID }).lean();
  if (existing?.property_id || existing?.custom_message) {
    console.log('[oneoff-ig-7030568] ya estaba vinculado, no se toca');
    return;
  }
  await IgMediaMap.findOneAndUpdate(
    { media_id: MEDIA_ID },
    { $set: {
      property_id: 7030568,
      custom_message: MESSAGE,
      permalink: 'https://www.instagram.com/p/DfvqP3OnFNH/',
      caption: 'A 200 metros del mar, con deck entre los pinos y parrilla para las noches de verano 🌊🌲',
      media_product_type: 'FEED',
    } },
    { upsert: true },
  );
  console.log('[oneoff-ig-7030568] post vinculado a 7030568 con mensaje de alquiler');
}
