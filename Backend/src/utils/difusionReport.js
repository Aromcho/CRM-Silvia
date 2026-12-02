import Property from '../models/Property.model.js';

// Al arrancar deja en el log el detalle de cada aviso con error (los mismos que cuenta «Hoy» en
// «N avisos no se publicaron»), con el mensaje completo de MercadoLibre o ZonaProp, para poder
// revisarlos sin entrar ficha por ficha.
export async function logDifusionIssues() {
  const props = await Property.find(
    { status: { $in: ['disponible', 'reservada'] } },
    { id: 1, address: 1, publication_title: 1, status: 1, difusion: 1, 'operations.operation_type': 1, 'operations.prices': 1 },
  ).lean();
  const rows = [];
  for (const p of props) {
    const name = String(p.publication_title || p.address || '').replace(/<[^>]+>/g, '').slice(0, 50);
    const ml = p.difusion?.mercadolibre;
    const listings = Array.isArray(ml?.listings) ? ml.listings : [];
    for (const l of listings) {
      const msg = l.last_error || (l.status === 'under_review' ? (l.sub_status || 'En revisión de MercadoLibre') : '');
      if (msg) rows.push(`${p.id} (${p.status}) «${name}» · ML ${l.operation_type || ''} · item ${l.item_id || '-'} · status ${l.status || '-'}/${[].concat(l.sub_status || []).join(',') || '-'} · ${msg}`);
    }
    if (!listings.length && ml?.last_error) rows.push(`${p.id} (${p.status}) «${name}» · ML sin listings · ${ml.last_error}`);
    const zp = p.difusion?.zonaprop;
    if (zp) {
      const err = (zp.errors || []).map((x) => `${x.code || ''} ${x.message || ''}`.trim()).join(' | ') || zp.last_error || (zp.estado === 'ERROR' ? 'estado ERROR' : '');
      if (err) rows.push(`${p.id} (${p.status}) «${name}» · ZP ${zp.codigoAviso || '-'} · published ${zp.published} · estado ${zp.estado || '-'} · ${err}`);
    }
  }
  console.log(`[difusión] ${rows.length} avisos con error`);
  rows.forEach((r) => console.log(`[difusión] ${r}`));
  return rows.length;
}
