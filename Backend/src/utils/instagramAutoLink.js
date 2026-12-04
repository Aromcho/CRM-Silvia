import IgMediaMap from '../models/IgMediaMap.model.js';
import Property from '../models/Property.model.js';
import { getMedia, listMedia, metaError } from './instagram.service.js';
import { addInstagramReelToProperty } from '../controllers/propertyVideo.controller.js';

// Auto-vínculo por ID: si la descripción de un post trae el ID de una propiedad del CRM
// ("ID 8608162", "ID: 8608162", "#8608162"), el post queda asociado solo a esa propiedad.
// Nunca pisa una asociación hecha a mano ni toca el mensaje propio del post. Con varios IDs
// válidos se usa el primero (cada post tiene una sola propiedad). "Quitar" en el panel lo apaga
// para ese post (no_auto_link).
const ID_RX = /\bID[:\s#]*?(\d{6,10})\b|#(\d{6,10})\b/gi;

export function captionIds(caption) {
  const ids = [];
  for (const m of String(caption || '').matchAll(ID_RX)) {
    const id = Number(m[1] || m[2]);
    if (!ids.includes(id)) ids.push(id);
  }
  return ids;
}

// Primer ID de la descripción que existe como propiedad en el CRM (o null)
async function captionPropertyId(caption) {
  const ids = captionIds(caption);
  if (!ids.length) return null;
  const found = new Set((await Property.find({ id: { $in: ids } }, { id: 1 }).lean()).map((p) => p.id));
  return ids.find((id) => found.has(id)) ?? null;
}

// `media` = post de la Graph API (id, caption, permalink…); `map` = su IgMediaMap si ya se buscó
// (undefined = se busca acá). Devuelve el ID de la propiedad vinculada, o null si no correspondía.
export async function autoLinkMedia(media, map, { dryRun = false, addReel = true } = {}) {
  const mediaId = media?.id ? String(media.id) : '';
  if (!mediaId || !media.caption) return null;
  const current = map === undefined ? await IgMediaMap.findOne({ media_id: mediaId }).lean() : map;
  if (current?.property_id || current?.no_auto_link) return null;
  const pid = await captionPropertyId(media.caption);
  if (!pid || dryRun) return pid;
  const info = {
    permalink: media.permalink, caption: String(media.caption).slice(0, 500),
    thumbnail_url: media.thumbnail_url || media.media_url, media_product_type: media.media_product_type,
  };
  if (current) {
    // Ya tenía mensaje propio o "responder todos": solo se le completa la propiedad
    const { modifiedCount } = await IgMediaMap.updateOne(
      { _id: current._id, property_id: null, no_auto_link: { $ne: true } },
      { $set: { property_id: pid, auto_linked: true } },
    );
    if (!modifiedCount) return null;
  } else {
    try {
      await IgMediaMap.create({ media_id: mediaId, property_id: pid, auto_linked: true, ...info });
    } catch (err) {
      if (err.code === 11000) return null; // se asoció en paralelo (a mano o por otro camino)
      throw err;
    }
  }
  console.log(`[instagram] Post ${info.permalink || mediaId} vinculado solo a la propiedad ${pid} (ID en la descripción)`);
  // Igual que al asociarlo a mano: si es un reel, se suma a los videos de la propiedad
  if (addReel) addInstagramReelToProperty({ media_id: mediaId, ...info, property_id: pid }).catch((e) => console.error('[videos] reel → propiedad:', e.message));
  return pid;
}

// Webhook: antes de armar el DM, si el post comentado todavía no tiene propiedad se mira su descripción.
const checkedAt = new Map(); // media_id → última revisión sin vínculo (no pedir el post en cada comentario)
const RECHECK_MS = 3600e3;

export async function autoLinkCommentedMedia(body) {
  if (body?.object !== 'instagram') return;
  const ids = new Set();
  for (const entry of body.entry || []) {
    for (const change of entry.changes || []) {
      if ((change.field === 'comments' || change.field === 'live_comments') && change.value?.media?.id) ids.add(String(change.value.media.id));
    }
  }
  for (const mediaId of ids) {
    if (Date.now() - (checkedAt.get(mediaId) || 0) < RECHECK_MS) continue;
    // eslint-disable-next-line no-await-in-loop
    const map = await IgMediaMap.findOne({ media_id: mediaId }).lean();
    if (map?.property_id || map?.no_auto_link) continue;
    try {
      // eslint-disable-next-line no-await-in-loop
      if (!(await autoLinkMedia(await getMedia(mediaId), map))) checkedAt.set(mediaId, Date.now());
    } catch (err) {
      checkedAt.set(mediaId, Date.now());
      console.warn(`[instagram] Auto-vínculo del post ${mediaId}:`, err.response ? metaError(err) : err.message);
    }
  }
}

// Una sola vez: recorre los posts de la cuenta y vincula los que no tienen propiedad y traen el ID en
// la descripción. Solo guarda la propiedad del post. dryRun = no guarda nada, solo loguea qué haría.
export async function backfillAutoLinks({ dryRun = false } = {}) {
  const media = [];
  let after;
  for (let page = 0; page < 40; page += 1) {
    // eslint-disable-next-line no-await-in-loop
    const data = await listMedia({ limit: 50, after });
    media.push(...(data.data || []));
    after = data.paging?.cursors?.after;
    if (!data.paging?.next || !after) break;
  }
  const maps = await IgMediaMap.find({ media_id: { $in: media.map((m) => m.id) } }).lean();
  const byMedia = Object.fromEntries(maps.map((m) => [m.media_id, m]));
  const s = { posts: media.length, conId: 0, yaAsociados: 0, idNoEnCrm: 0, vinculados: [] };
  for (const m of media) {
    if (!captionIds(m.caption).length) continue;
    s.conId += 1;
    const map = byMedia[m.id] || null;
    if (map?.property_id || map?.no_auto_link) { s.yaAsociados += 1; continue; }
    // eslint-disable-next-line no-await-in-loop
    const pid = await autoLinkMedia(m, map, { dryRun, addReel: false });
    if (!pid) { s.idNoEnCrm += 1; continue; }
    const notes = [m.media_product_type === 'REELS' && 'reel', map?.custom_message && 'con mensaje propio', map?.reply_all && 'responder todos'].filter(Boolean);
    s.vinculados.push(`${m.permalink || m.id} → ${pid}${notes.length ? ` (${notes.join(', ')})` : ''}`);
  }
  console.log(`[instagram] Auto-vínculo por ID${dryRun ? ' (PRUEBA, no se guardó nada)' : ''}: ${s.posts} posts, ${s.conId} con ID en la descripción, ${s.yaAsociados} ya tenían propiedad, ${s.idNoEnCrm} con un ID que no está en el CRM, ${s.vinculados.length} ${dryRun ? 'se vincularían' : 'vinculados'}`);
  s.vinculados.forEach((l) => console.log(`[instagram]   ${l}`));
  return s;
}
