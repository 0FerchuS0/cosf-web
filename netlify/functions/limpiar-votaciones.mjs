// Borra cada día las votaciones de más de 30 días y los borradores abandonados.
import { getStore } from "@netlify/blobs";
import { borrarVotacion } from "./votaciones.mjs";

const DIA = 24 * 60 * 60 * 1000;

export default async () => {
  // Las funciones programadas solo corren en producción.
  const store = getStore("votaciones", { consistency: "strong" });
  const ahora = Date.now();
  let borradas = 0;
  for await (const pagina of store.list({ prefix: "v/", paginate: true })) {
    for (const { key } of pagina.blobs) {
      if (!key.endsWith("/meta")) continue;
      const meta = await store.get(key, { type: "json" });
      if (!meta) continue;
      const vieja = ahora - meta.creada > 30 * DIA;
      const abandonada = !meta.publicada && ahora - meta.creada > 2 * DIA;
      if (vieja || abandonada) {
        await borrarVotacion(store, meta.id);
        borradas++;
      }
    }
  }
  console.log(`limpiar-votaciones: ${borradas} borradas`);
};

export const config = {
  schedule: "0 7 * * *", // 04:00 en Paraguay
};
