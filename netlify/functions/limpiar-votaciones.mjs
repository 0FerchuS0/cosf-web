// Borra cada día las votaciones de más de 30 días, los borradores abandonados
// y cualquier resto (fotos o votos) de una votación que ya no tiene ficha.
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
  let borradas = 0;
  for (const [id, claves] of grupos) {
    const meta = claves.includes(`v/${id}/meta`) ? await store.get(`v/${id}/meta`, { type: "json" }) : null;
    const vieja = meta && ahora - meta.creada > 30 * DIA;
    const abandonada = meta && !meta.publicada && ahora - meta.creada > 2 * DIA;
    if (!meta || vieja || abandonada) {
      // La ficha va última, así una votación a medio borrar se termina de borrar mañana.
      claves.sort((a, b) => (a.endsWith("/meta") ? 1 : b.endsWith("/meta") ? -1 : 0));
      for (const key of claves) await store.delete(key);
      borradas++;
    }
  }
  // Cupones vencidos hace más de 30 días.
  for await (const pagina of store.list({ prefix: "cupon/", paginate: true })) {
    for (const { key } of pagina.blobs) {
      const c = await store.get(key, { type: "json" });
      if (!c || ahora - c.vence > 30 * DIA) await store.delete(key);
    }
  }
  // Registro de compras por votación: se borra a los 60 días.
  for await (const pagina of store.list({ prefix: "canjes/", paginate: true })) {
    for (const { key } of pagina.blobs) {
      const t = Number(await store.get(key));
      if (!t || ahora - t > 60 * DIA) await store.delete(key);
    }
  }
  // Contadores diarios de más de 2 días.
  for await (const pagina of store.list({ prefix: "limite/", paginate: true })) {
    for (const { key } of pagina.blobs) {
      if (ahora - Date.parse(key.slice(7)) > 2 * DIA) await store.delete(key);
    }
  }
  console.log(`limpiar-votaciones: ${borradas} borradas`);
};

export const config = {
  schedule: "0 7 * * *", // 04:00 en Paraguay
};
