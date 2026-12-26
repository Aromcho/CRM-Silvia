import IgConfig from '../models/IgConfig.model.js';
import IgLead from '../models/IgLead.model.js';
import IgMediaMap from '../models/IgMediaMap.model.js';
import Property from '../models/Property.model.js';
import Lead from '../models/Lead.model.js';
import { matchRule } from './instagramMatcher.js';
import { getAccount, sendPrivateReply, replyToComment, metaError, isRetryable } from './instagram.service.js';

// Mismo dominio que usa email.util.js para el link público de la ficha.
const SITE_URL = (process.env.SITE_URL || 'https://www.silviafernandezpropiedades.com.ar').replace(/\/$/, '');
const PRIVATE_REPLY_WINDOW_MS = 7 * 24 * 3600 * 1000;
const BACKOFF_MS = [60e3, 5 * 60e3, 30 * 60e3, 2 * 3600e3, 6 * 3600e3]; // 5 reintentos
const CLAIM_MS = 10 * 60e3; // mientras un envío está en curso, el cron no lo toma

export function propertyUrl(propertyId) {
  return `${SITE_URL}/propiedad/${propertyId}`;
}

// En posts asociados a una propiedad en VENTA se agrega este contacto primero en la lista.
export const DEFAULT_SALE_CONTACT_LINE = 'Silvia: +54 9 225550-9408';

export function addSaleContact(message, line) {
  const text = String(message || '');
  const contact = String(line || '').trim();
  if (!contact || text.includes(contact)) return text;
  // Primera línea con formato "Nombre: +54..." = inicio de la lista de asesores
  const m = text.match(/^[^\n:]{1,40}:\s*\+?\d/m);
  if (!m) return `${text}\n\n${contact}`;
  return `${text.slice(0, m.index)}${contact}\n${text.slice(m.index)}`;
}

// ── Mensaje armado con los datos de la propiedad del post ─────────────────────────────────────
export const DEFAULT_SALE_CONTACTS = [
  'Silvia: +54 9 225550-9408',
  'Fabiana: +54 9 2255 62-6092',
  'Pablo: +54 9 2255 60-9992',
  'Cecilia: +54 9 2216 00-6474',
  'Paul: +54 9 2254 60-2453',
  'Valentin: +54 9 2255 62-2841',
].join('\n');

export const PROPERTY_DM_FIELDS = {
  id: 1, publication_title: 1, address: 1, 'location.name': 1, 'type.name': 1, operations: 1,
  suite_amount: 1, bathroom_amount: 1, surface: 1, total_surface: 1, guests_amount: 1, distanciaMar: 1, distMar: 1,
};

const CONTACT_LINE_RX = /^[^\n:]{1,40}:\s*\+?\d[\d\s-]{6,}$/;

// Líneas "Nombre: +54 9 ..." de un texto (para reutilizar los contactos de cada regla)
function contactLines(text) {
  return String(text || '').split('\n').map((l) => l.trim()).filter((l) => CONTACT_LINE_RX.test(l));
}

// Contactos que solo aparecen en los mensajes de venta
const SALE_ONLY_CONTACT_RX = /^\s*(silvia|pablo)\s*:\s*\+?\d/i;
export function stripSaleOnlyContacts(text) {
  return String(text || '').split('\n').filter((l) => !SALE_ONLY_CONTACT_RX.test(l)).join('\n');
}

// Pedido de Cecilia (26/12/2026): por la temporada y hasta el 31/01/2027 inclusive, Valentín ocupa el lugar
// de Paul en las listas de contactos de los DMs (Paul sigue en la lista, en el lugar que tenía Valentín).
// Se aplica al enviar, sin tocar los textos guardados: el 01/02/2027 vuelve solo al orden de siempre.
const VALENTIN_FIRST_UNTIL = new Date('2027-02-01T00:00:00-03:00').getTime();
const isPhoneLine = (l) => l.replace(/\D/g, '').length >= 8;
const isPaul = (l) => isPhoneLine(l) && /^[^\p{L}\d]*paul\b/iu.test(l);
const isValentin = (l) => isPhoneLine(l) && /^[^\p{L}\d]*valent[ií]n(?!\p{L})/iu.test(l);

export function valentinBeforePaul(text, now = Date.now()) {
  if (now >= VALENTIN_FIRST_UNTIL) return text;
  const lines = String(text || '').split('\n');
  let paul = -1;
  lines.forEach((line, i) => {
    if (isPaul(line)) paul = i;
    else if (isValentin(line)) {
      if (paul >= 0) [lines[paul], lines[i]] = [lines[i], lines[paul]];
      paul = -1;
    } else if (line.trim() && !isPhoneLine(line)) paul = -1; // otro bloque (ej. "Alquiler:"): lista nueva
  });
  return lines.join('\n');
}

// Al arrancar deja en el log el orden de contactos guardado y el que sale en los DMs
export async function logContactOrder() {
  const config = await getConfig();
  const maps = await IgMediaMap.find({ custom_message: { $nin: [null, ''] } }, { custom_message: 1, permalink: 1, property_id: 1 }).lean();
  const names = (text) => String(text || '').split('\n').filter((l) => isPhoneLine(l) && !/https?:/i.test(l))
    .map((l) => l.replace(/[:+\d].*$/, '').trim()).join(', ') || '(sin contactos)';
  const show = (label, text) => console.log(`[instagram] contactos ${label}: ${names(text)} → ${names(valentinBeforePaul(text))}`);
  (config.rules || []).forEach((r) => show(`regla ${r.key}${r.active === false ? ' (apagada)' : ''}`, r.message));
  show('venta', config.saleContacts ?? DEFAULT_SALE_CONTACTS);
  maps.forEach((m) => show(`post ${m.permalink || m.property_id || m._id}`, m.custom_message));
}

const opKind = (p) => {
  const ops = p?.operations || [];
  if (ops.some((o) => /venta|sale/i.test(o.operation_type || ''))) return 'venta';
  if (ops.some((o) => /tempor/i.test(o.operation_type || ''))) return 'temporario';
  if (ops.some((o) => /alquiler|rent/i.test(o.operation_type || ''))) return 'alquiler';
  return null;
};

const fmtNum = (n) => Number(n).toLocaleString('es-AR', { maximumFractionDigits: 0 });
const plural = (n, one, many) => `${n} ${Number(n) === 1 ? one : many}`;

function salePrice(p) {
  const op = (p.operations || []).find((o) => /venta|sale/i.test(o.operation_type || ''));
  const pr = op?.prices?.[0];
  if (!op || op.show_price === false || !pr?.price || pr.price <= 1) return '';
  const cur = !pr.currency || /usd|d[oó]lar/i.test(pr.currency) ? 'USD' : '$';
  return `${cur} ${fmtNum(pr.price)}`;
}

function seaDistance(p) {
  const d = String(p.distanciaMar || p.distMar || '').trim();
  if (!d) return '';
  if (/^\d+([.,]\d+)?$/.test(d)) return `a ${fmtNum(parseFloat(d.replace(',', '.')))} m del mar`;
  return /mar/i.test(d) ? d : `a ${d} del mar`;
}

// Texto del DM para un post vinculado a una propiedad en VENTA (plantilla de la inmobiliaria). Usa {link}.
// En alquiler devuelve null: se manda el mensaje de la regla como siempre (+ link a la ficha).
export function propertyDmMessage(p, config) {
  if (opKind(p) !== 'venta') return null;
  const where = [p.location?.name, p.address].map((s) => String(s || '').trim()).filter(Boolean)
    .filter((s, i, arr) => arr.indexOf(s) === i).join(', ');
  const price = salePrice(p);
  const contacts = contactLines(config?.saleContacts ?? DEFAULT_SALE_CONTACTS);

  const out = ['Hola ¿Como estas?', ''];
  if (where) out.push(`La propiedad se encuentra en ${where}`, '');
  if (price) out.push(`El precio es de ${price}`, '');
  out.push('Aca te dejo la ficha de la propiedad: {link}', '', 'Para mas informacion escribinos por whatsapp.');
  if (contacts.length) out.push('', ...contacts);
  return out.join('\n');
}

// Mensaje que se manda en un post (base para el botón "Editar mensaje")
export function defaultPostMessage(config, property) {
  const rules = config?.rules || [];
  if (property) {
    const msg = propertyDmMessage(property, config);
    if (msg) return msg.replace(/\{link\}/g, propertyUrl(property.id));
    const rentRule = rules.find((r) => r.key === 'alquiler');
    return buildDmText(stripSaleOnlyContacts(rentRule?.message || ''), property.id, config?.propertyLinkTemplate);
  }
  const rule = rules.find((r) => r.key === 'info') || rules.find((r) => r.key !== 'alquiler') || rules[0];
  return rule?.message || '';
}

export async function getConfig() {
  const existing = await IgConfig.findById('global').lean();
  if (existing) return existing;
  return (await IgConfig.create({ _id: 'global' })).toObject();
}

// Texto del DM: mensaje de la regla + link a la ficha si el post está asociado a una propiedad.
// Si el mensaje ya trae {link}, se reemplaza ahí; si no, se agrega propertyLinkTemplate al final.
export function buildDmText(message, propertyId, linkTemplate) {
  let base = String(message || '').trim();
  if (!propertyId) return base.replace(/\{link\}/g, '').trim();
  const url = propertyUrl(propertyId);
  if (base.includes('{link}')) return base.replace(/\{link\}/g, url);
  if (base.includes(url)) return base; // mensaje editado que ya trae el link de la ficha
  // Con ficha de propiedad, se saca la línea con el link a la home: Instagram arma la vista previa
  // con el PRIMER link del mensaje, y así muestra la portada de la propiedad.
  const home = SITE_URL.replace(/^https?:\/\/(www\.)?/, '');
  base = base.split('\n').filter((line) => !new RegExp(`^\\s*https?://(www\\.)?${home.replace(/\./g, '\\.')}/?\\s*$`, 'i').test(line)).join('\n').trim();
  // El texto del link siempre va en un párrafo aparte (si no, se pega al link anterior y lo rompe)
  const tpl = String(linkTemplate || '{link}').trim() || '{link}';
  return `${base}\n\n${tpl.replace(/\{link\}/g, url)}`;
}

// Punto de entrada del webhook (ya validada la firma). Nunca tira: loguea.
export async function handleWebhookPayload(body) {
  if (body?.object !== 'instagram') return;
  for (const entry of body.entry || []) {
    for (const change of entry.changes || []) {
      if (change.field !== 'comments' && change.field !== 'live_comments') continue;
      try {
        await processCommentEvent(entry, change.value || {});
      } catch (err) {
        console.error('[instagram] Error procesando comentario:', err);
      }
    }
    // `messages` se suscribe para poder responder en la ventana de 24 h; por ahora solo se registra.
    for (const m of entry.messaging || []) {
      if (m.message?.is_echo) continue;
      console.log(`[instagram] DM recibido de ${m.sender?.id}: ${String(m.message?.text || '').slice(0, 80)}`);
    }
  }
}

async function createCrmLead({ commentId, username, text, propertyId, permalink }) {
  const externalId = `ig-${commentId}`;
  if (await Lead.exists({ externalId })) return;
  const prop = propertyId ? await Property.findOne({ id: propertyId }, { publication_title: 1, address: 1 }).lean() : null;
  await Lead.create({
    name: username ? `@${username}` : 'Usuario de Instagram',
    message: `Comentó en Instagram: «${String(text || '').slice(0, 400)}»${permalink ? `\n${permalink}` : ''}`,
    propertyId: propertyId || undefined,
    propertyTitle: prop ? (prop.publication_title || prop.address || '') : undefined,
    source: 'instagram',
    externalId,
    attribution: { channel: 'instagram', source: 'instagram', medium: 'comentario' },
  });
}

// Una sola vez al arrancar: los comentarios de Instagram que ya estaban guardados y todavía no
// tienen su consulta en el CRM. Los de más de 7 días entran como «histórico» para no llenar la
// bandeja de pendientes.
export async function backfillInstagramLeads() {
  const igLeads = await IgLead.find({}, { comment_id: 1, ig_username: 1, comment_text: 1, property_id: 1, permalink: 1, comment_created_at: 1, createdAt: 1 }).lean();
  if (!igLeads.length) return 0;
  const existing = new Set((await Lead.find({ externalId: /^ig-/ }, { externalId: 1 }).lean()).map((l) => l.externalId));
  const weekAgo = Date.now() - 7 * 86400000;
  let created = 0;
  for (const ig of igLeads) {
    if (existing.has(`ig-${ig.comment_id}`)) continue;
    const at = ig.comment_created_at || ig.createdAt || new Date();
    try {
      await createCrmLead({ commentId: ig.comment_id, username: ig.ig_username, text: ig.comment_text, propertyId: ig.property_id, permalink: ig.permalink });
      // Driver nativo: Mongoose no deja tocar createdAt (es inmutable) y la fecha real es la del comentario
      await Lead.collection.updateOne({ externalId: `ig-${ig.comment_id}` }, { $set: { createdAt: new Date(at), ...(new Date(at).getTime() < weekAgo ? { status: 'historico' } : {}) } });
      created += 1;
    } catch (err) {
      console.error('[instagram] backfill', ig.comment_id, err.message);
    }
  }
  if (created) console.log(`[instagram] ${created} comentarios pasados a Consultas del CRM`);
  return created;
}

export async function processCommentEvent(entry, value) {
  const commentId = String(value.id || value.comment_id || '');
  if (!commentId) return { action: 'ignored', reason: 'sin comment_id' };
  const from = value.from || {};

  const account = await getAccount();
  const ownIds = [entry.id, account?.ig_user_id, account?.app_scoped_id].filter(Boolean).map(String);
  if (ownIds.includes(String(from.id)) || (account?.username && from.username === account.username)) {
    return { action: 'ignored', reason: 'comentario propio' };
  }

  const config = await getConfig();
  const mediaId = value.media?.id ? String(value.media.id) : undefined;
  const mapping = mediaId ? await IgMediaMap.findOne({ media_id: mediaId }).lean() : null;

  let match = matchRule(value.text, config.rules);
  // Post marcado "responder todos": sin keyword igual se contesta con la regla elegida (alquiler por defecto)
  if (!match && mapping?.reply_all) {
    const ruleKey = mapping.reply_rule || 'alquiler';
    const rule = (config.rules || []).find((r) => r.key === ruleKey && r.active !== false);
    if (rule) match = { rule, keyword: '(todos los comentarios)' };
  }
  if (!match) return { action: 'ignored', reason: 'sin keyword' };
  const propertyId = mapping?.property_id;
  // Prioridad: mensaje editado para este post > mensaje armado con los datos de la propiedad > mensaje de la regla
  let ruleMessage = match.rule.message;
  const prop = propertyId ? await Property.findOne({ id: propertyId }, PROPERTY_DM_FIELDS).lean() : null;
  if (mapping?.custom_message?.trim()) {
    ruleMessage = mapping.custom_message;
  } else if (prop) {
    const saleMsg = propertyDmMessage(prop, config);
    if (saleMsg) ruleMessage = saleMsg;
  }
  // Silvia y Pablo solo van en los DMs de VENTA
  const isSale = prop ? opKind(prop) === 'venta' : match.rule.key !== 'alquiler';
  if (!isSale) ruleMessage = stripSaleOnlyContacts(ruleMessage);
  ruleMessage = valentinBeforePaul(ruleMessage);

  let skipReason = null;
  if (!config.enabled) skipReason = 'Automatización apagada';
  else if (!account) skipReason = 'Instagram no conectado';

  let lead;
  try {
    lead = await IgLead.create({
      comment_id: commentId,
      parent_comment_id: value.parent_id,
      ig_user_id: from.id ? String(from.id) : undefined,
      ig_username: from.username,
      comment_text: value.text,
      keyword: match.keyword,
      rule_key: match.rule.key,
      media_id: mediaId,
      media_product_type: value.media?.media_product_type,
      permalink: mapping?.permalink,
      property_id: propertyId,
      status: skipReason ? 'skipped' : 'pending',
      skip_reason: skipReason,
      dm_text: buildDmText(ruleMessage, propertyId, config.propertyLinkTemplate),
      next_attempt_at: skipReason ? undefined : new Date(Date.now() + CLAIM_MS),
      comment_created_at: entry.time ? new Date(entry.time * (entry.time > 1e12 ? 1 : 1000)) : new Date(),
    });
  } catch (err) {
    if (err.code === 11000) return { action: 'duplicate' };
    throw err;
  }

  // C11: el comentario también entra a Consultas del CRM, como una consulta más de esa persona
  // (se agrupa por @usuario). externalId evita duplicarla si Meta reenvía el webhook.
  createCrmLead({ commentId, username: from.username, text: value.text, propertyId, permalink: mapping?.permalink })
    .catch((err) => console.error('[instagram] No se pudo crear la consulta en el CRM', err.message));

  if (skipReason) return { action: 'skipped', reason: skipReason, leadId: lead._id };
  await attemptSend(lead._id);
  return { action: 'processed', leadId: lead._id };
}

// Intenta mandar el DM (y la respuesta pública opcional). Maneja reintentos con backoff.
export async function attemptSend(leadId) {
  const lead = await IgLead.findById(leadId);
  if (!lead || lead.status !== 'pending') return;

  const createdAt = lead.comment_created_at || lead.createdAt;
  if (Date.now() - new Date(createdAt).getTime() > PRIVATE_REPLY_WINDOW_MS) {
    lead.status = 'failed';
    lead.error = 'Fuera de la ventana de 7 días para private replies';
    lead.next_attempt_at = undefined;
    await lead.save();
    return;
  }

  lead.attempts += 1;
  try {
    const res = await sendPrivateReply(lead.comment_id, lead.dm_text);
    lead.status = 'sent';
    lead.dm_message_id = res?.message_id;
    lead.dm_sent_at = new Date();
    lead.error = null;
    lead.next_attempt_at = undefined;
    await lead.save();
    console.log(`[instagram] DM enviado a @${lead.ig_username} (comentario ${lead.comment_id})`);
  } catch (err) {
    const msg = metaError(err);
    const retry = isRetryable(err) && lead.attempts <= BACKOFF_MS.length;
    lead.error = msg;
    lead.status = retry ? 'pending' : 'failed';
    lead.next_attempt_at = retry ? new Date(Date.now() + BACKOFF_MS[lead.attempts - 1]) : undefined;
    await lead.save();
    console.error(`[instagram] Error enviando DM (comentario ${lead.comment_id}, intento ${lead.attempts}${retry ? ', se reintenta' : ', definitivo'}):`, msg);
    return;
  }

  await maybePublicReply(lead);
}

async function maybePublicReply(lead) {
  const config = await getConfig();
  const variants = (config.publicReplies || []).map((t) => String(t || '').trim()).filter(Boolean);
  if (!config.publicReplyEnabled || !variants.length || lead.public_reply_status === 'sent') return;
  // Rotación atómica entre las variantes
  const updated = await IgConfig.findByIdAndUpdate('global', { $inc: { publicReplyIndex: 1 } }, { new: false }).lean();
  const text = variants[(updated?.publicReplyIndex || 0) % variants.length];
  try {
    const res = await replyToComment(lead.comment_id, text);
    await IgLead.updateOne({ _id: lead._id }, { $set: { public_reply_status: 'sent', public_reply_text: text, public_reply_id: res?.id, public_reply_error: null } });
  } catch (err) {
    const msg = metaError(err);
    await IgLead.updateOne({ _id: lead._id }, { $set: { public_reply_status: 'failed', public_reply_text: text, public_reply_error: msg } });
    console.error(`[instagram] Error en respuesta pública (comentario ${lead.comment_id}):`, msg);
  }
}

// Cron: toma los pendientes cuyo reintento ya venció. El claim atómico evita doble envío.
export async function processRetryQueue() {
  const now = new Date();
  const due = await IgLead.find({ status: 'pending', next_attempt_at: { $lte: now } }, { _id: 1 }).limit(20).lean();
  for (const { _id } of due) {
    const claimed = await IgLead.findOneAndUpdate(
      { _id, status: 'pending', next_attempt_at: { $lte: now } },
      { $set: { next_attempt_at: new Date(Date.now() + CLAIM_MS) } },
    );
    if (claimed) await attemptSend(_id);
  }
}
