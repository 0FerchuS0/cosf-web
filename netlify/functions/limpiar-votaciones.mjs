// Limpieza diaria de la votación de armazones:
// - a los 30 días se borran las fotos y los votos de cada votación (la ficha queda, sin fotos);
// - a los 60 días se borra todo lo que queda de la votación;
// - borradores abandonados a los 2 días y restos sin ficha;
// - códigos vencidos hace más de 30 días, registros de compras de más de 60 días.
import { getStore } from "@netlify/blobs";

const DIA = 24 * 60 * 60 * 1000;

export default async () => {
  // Las funciones programadas solo corren en producción.
  const store = getStore("votaciones", { consistency: "strong" });
  const ahora = Date.now();
  const grupos = new Map();
  for await (const pagina of store.list({ prefix: "v/", paginate: true })) {
    for (const { key } of pagina.blobs) {
      const id = key.split("/")[1];
      if (!grupos.has(id)) grupos.set(id, []);
      grupos.get(id).push(key);
    }
  }
  let borradas = 0, sinFotos = 0;
  for (const [id, claves] of grupos) {
    const meta = claves.includes(`v/${id}/meta`) ? await store.get(`v/${id}/meta`, { type: "json" }) : null;
    const edad = meta ? ahora - meta.creada : Infinity;
    if (!meta || edad > 60 * DIA || (!meta.publicada && edad > 2 * DIA)) {
      claves.sort((a, b) => (a.endsWith("/meta") ? 1 : b.endsWith("/meta") ? -1 : 0));
      for (const key of claves) await store.delete(key);
      borradas++;
    } else if (edad > 30 * DIA && !meta.fotosBorradas) {
      for (const key of claves) {
        if (key.startsWith(`v/${id}/foto/`) || key.startsWith(`v/${id}/voto/`)) await store.delete(key);
      }
      meta.fotosBorradas = true;
      await store.setJSON(`v/${id}/meta`, meta);
      sinFotos++;
    }
  }
  for await (const pagina of store.list({ prefix: "cupon/", paginate: true })) {
    for (const { key } of pagina.blobs) {
      const c = await store.get(key, { type: "json" });
      if (!c || ahora - c.vence > 30 * DIA) await store.delete(key);
    }
  }
  for (const prefijo of ["canjes/", "premio/"]) {
    for await (const pagina of store.list({ prefix: prefijo, paginate: true })) {
      for (const { key } of pagina.blobs) {
        const id = key.split("/")[1];
        // Se borra cuando la votación ya no existe.
        if (!grupos.has(id)) await store.delete(key);
      }
    }
  }
  for await (const pagina of store.list({ prefix: "limite/", paginate: true })) {
    for (const { key } of pagina.blobs) {
      if (ahora - Date.parse(key.slice(7)) > 2 * DIA) await store.delete(key);
    }
  }
  console.log(`limpiar-votaciones: ${borradas} borradas, ${sinFotos} sin fotos`);
};

export const config = {
  schedule: "0 7 * * *", // 04:00 en Paraguay
};
