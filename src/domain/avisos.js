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

const horaIso = fecha => new Date(fecha).toISOString().slice(11, 16);

/**
 * Push para el vendedor y el dueño cuando entra un pedido a su cafeteria.
 * Si el alumno eligio la hora (pedido programado) se le dice desde el titulo.
 */
export function avisoPedidoNuevo(pedido, formatoHora = horaIso) {
  const piezas = pedido.items.reduce((suma, item) => suma + item.cantidad, 0);
  const { monto, moneda } = pedido.total;
  const programado = Boolean(pedido.horaSolicitada) && pedido.horaRecogida;
  return {
    titulo: programado ? `Pedido programado para las ${formatoHora(pedido.horaRecogida)}` : "Pedido nuevo",
    cuerpo: `${piezas} ${piezas === 1 ? "pieza" : "piezas"} por $${monto.toFixed(2)} ${moneda}.` +
      (programado ? " Acéptalo o recházalo para que el alumno sepa." : ""),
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

// ---- Recordatorios a la cocina (por si se le olvida un pedido) ----

/** Minutos que un pedido puede esperar sin respuesta antes de recordarlo. */
export const ESPERA_ACEPTAR_MIN = 5;
/** Minutos antes de la hora de empezar un pedido programado en que se avisa. */
export const ANTICIPACION_PREPARAR_MIN = 10;

/**
 * Recordatorios que le tocan a un pedido en este momento y que aun no se mandaron.
 *   pedido: { _id, estado, createdAt, horaRecogida, horaSolicitada, preparacionMin, recordatorios }
 * Regresa [{ clave, titulo, cuerpo, datos }]. Claves:
 *   SIN_ACEPTAR: lleva ESPERA_ACEPTAR_MIN minutos PENDIENTE.
 *   PREPARAR:    es programado y ya casi es hora de empezarlo.
 */
export function recordatoriosDePedido(pedido, ahora = new Date(), formatoHora = horaIso) {
  const enviados = new Set(pedido.recordatorios ?? []);
  const programado = Boolean(pedido.horaSolicitada) && pedido.horaRecogida;
  const t0 = ahora.getTime();
  const avisos = [];
  const datos = clave => ({ tipo: "RECORDATORIO_COCINA", pedidoId: String(pedido._id ?? pedido.id), estado: pedido.estado, recordatorio: clave });

  if (
    pedido.estado === "PENDIENTE" && !enviados.has("SIN_ACEPTAR") &&
    t0 - new Date(pedido.createdAt).getTime() >= ESPERA_ACEPTAR_MIN * 60 * 1000
  ) {
    avisos.push({
      clave: "SIN_ACEPTAR",
      titulo: "Pedido sin aceptar",
      cuerpo: programado
        ? `Tienes un pedido programado para las ${formatoHora(pedido.horaRecogida)} sin aceptar. Acéptalo o recházalo.`
        : `Un pedido lleva ${ESPERA_ACEPTAR_MIN} min esperando. Acéptalo o recházalo para que el alumno sepa.`,
      datos: datos("SIN_ACEPTAR")
    });
  }

  const minutos = pedido.preparacionMin ?? 5;
  if (programado && minutos > 0 && ["PENDIENTE", "ACEPTADO"].includes(pedido.estado) && !enviados.has("PREPARAR")) {
    const fin = new Date(pedido.horaRecogida).getTime();
    const inicio = fin - minutos * 60 * 1000;
    if (t0 >= inicio - ANTICIPACION_PREPARAR_MIN * 60 * 1000 && t0 < fin) {
      const recoge = formatoHora(pedido.horaRecogida);
      const empieza = formatoHora(new Date(inicio));
      avisos.push({
        clave: "PREPARAR",
        titulo: pedido.estado === "PENDIENTE" ? "Pedido programado sin aceptar" : "Ya casi toca preparar",
        cuerpo: pedido.estado === "PENDIENTE"
          ? `El pedido de las ${recoge} sigue sin aceptar y hay que empezarlo a las ${empieza}.`
          : `Empieza a las ${empieza} el pedido programado de las ${recoge}.`,
        datos: datos("PREPARAR")
      });
    }
  }
  return avisos;
}
