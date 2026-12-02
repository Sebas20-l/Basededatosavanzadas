// Textos de las notificaciones push (sin dependencias, para poder probarlos).

/** Titulo del push que recibe el comprador cuando su pedido cambia de estado. */
export function tituloDeEstado(estado) {
  switch (estado) {
    case "ACEPTADO": return "Pedido aceptado";
    case "EN_PREPARACION": return "Preparando tu pedido";
    case "LISTO": return "¡Tu pedido está listo!";
    case "ENTREGADO": return "Pedido entregado";
    case "CANCELADO": return "Pedido cancelado";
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
