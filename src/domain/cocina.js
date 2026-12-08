// Reglas de la cocina y del menu que no dependen de la base de datos.

// "Extras" sin importar acentos ni mayusculas
const normalizar = texto =>
  String(texto ?? "").normalize("NFD").replace(/\p{Mn}+/gu, "").trim().toLowerCase();

export function esCategoriaExtras(categoria) {
  return normalizar(categoria) === "extras";
}

// Ids de extras sin repetidos ni vacios, en el orden en que llegaron
export function idsUnicos(ids) {
  const vistos = new Set();
  return (ids ?? [])
    .map(id => String(id ?? "").trim())
    .filter(id => id && !vistos.has(id) && vistos.add(id));
}

/**
 * Minutos de cocina de los pedidos que van ANTES de este en la fila.
 * @param ordenIds  pedidos de la fila, del primero al ultimo (como ZRANGE)
 * @param minutos   pedidoId -> minutos de preparacion
 * @returns null si el pedido ya no esta en la fila
 */
export function minutosAntesDe(ordenIds, minutos, pedidoId) {
  const posicion = ordenIds.indexOf(String(pedidoId));
  if (posicion < 0) return null;
  return ordenIds
    .slice(0, posicion)
    .reduce((suma, id) => suma + (parseInt(minutos[id]) || 0), 0);
}

/**
 * Al ACEPTAR un pedido empieza a contar su tiempo: espera lo que la cocina
 * tiene por delante (repartido entre los pedidos que prepara a la vez) y luego
 * su propia preparacion. Si el comprador pidio una hora mas tarde, se respeta.
 */
export function tiempoAlAceptar({ ahora, minutosAntes, preparacionMin, capacidadParalela = 1, horaSolicitada = null }) {
  // Un pedido sin nada que cocinar (preparacion 0) no espera la fila
  const espera = preparacionMin > 0
    ? Math.ceil(Math.max(0, minutosAntes) / Math.max(1, capacidadParalela))
    : 0;
  const total = espera + Math.max(0, preparacionMin);
  let horaRecogida = new Date(ahora.getTime() + total * 60 * 1000);
  if (horaSolicitada && horaSolicitada > horaRecogida) {
    horaRecogida = new Date(horaSolicitada);
  }
  return {
    esperaMin: espera,
    tiempoEstimadoMin: Math.round((horaRecogida - ahora) / 60000),
    horaRecogida
  };
}
