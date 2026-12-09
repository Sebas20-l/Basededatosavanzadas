// Textos de las notificaciones push (sin dependencias, para poder probarlos).

/** Titulo del push que recibe el comprador cuando su pedido cambia de estado. */
export function tituloDeEstado(estado) {
  switch (estado) {
    case "ACEPTADO": return "Pedido aceptado";
    case "EN_PREPARACION": return "Preparando tu pedido";
    case "LISTO": return "¡Tu pedido está listo!";
    case "ENTREGADO": return "Pedido entregado";
    case "CANCELADO": return "Pedido cancelado";
    case "NO_RECOGIDO": return "Pedido no recogido";
    default: return "Tu pedido cambió";
  }
}

/** Push para el vendedor y el dueño cuando entra un pedido a su cafeteria. */
export function avisoPedidoNuevo(pedido) {
  const piezas = pedido.items.reduce((suma, item) => suma + item.cantidad, 0);
  const { monto, moneda } = pedido.total;
  return {
    titulo: "Pedido nuevo",
    cuerpo: `${piezas} ${piezas === 1 ? "pieza" : "piezas"} por $${monto.toFixed(2)} ${moneda}.`,
    datos: { tipo: "PEDIDO_NUEVO", pedidoId: String(pedido._id ?? pedido.id), estado: pedido.estado }
  };
}

/** Maximo de caracteres del motivo de un cambio de estado (cancelar, no recogido). */
export const MOTIVO_ESTADO_MAX = 200;

/**
 * Motivo opcional de un cambio de estado: sin espacios de mas; null si viene vacio.
 * Lanza si es demasiado largo.
 */
export function limpiarMotivoEstado(motivo) {
  if (motivo === undefined || motivo === null) return null;
  const limpio = String(motivo).trim().replace(/\s+/g, " ");
  if (!limpio) return null;
  if (limpio.length > MOTIVO_ESTADO_MAX) {
    throw new Error(`El motivo no puede pasar de ${MOTIVO_ESTADO_MAX} caracteres.`);
  }
  return limpio;
}

/** Agrega el motivo al mensaje del push: "Tu pedido fue cancelado. Motivo: sin existencias." */
export function conMotivo(mensaje, motivo) {
  if (!motivo) return mensaje;
  const punto = /[.!?]$/.test(motivo) ? "" : ".";
  return `${mensaje} Motivo: ${motivo}${punto}`;
}
