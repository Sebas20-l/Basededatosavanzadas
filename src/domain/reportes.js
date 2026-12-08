// Reportes calculados en memoria, sin depender de la base de datos.

/**
 * Horas pico de un dia a partir de los pedidos guardados en MongoDB.
 * Da lo mismo que los contadores de ScyllaDB (ventas_por_hora): se usa cuando
 * ScyllaDB no esta conectado.
 *   - pedidos y piezas cuentan en la hora en que se hizo el pedido;
 *   - entregados e ingresos, en la hora en que se marco ENTREGADO.
 * Solo regresa las horas que tuvieron movimiento, de la mas temprana a la mas tarde.
 *
 * @param pedidos   pedidos con createdAt, items[].cantidad, total.monto e historial
 * @param dia       "AAAA-MM-DD" en la zona horaria de la escuela
 * @param aDiaYHora fecha -> { dia, hora } en esa zona horaria
 */
export function horasPicoDesdePedidos(pedidos, dia, aDiaYHora) {
  const porHora = new Map();
  const filaDe = hora => {
    if (!porHora.has(hora)) {
      porHora.set(hora, { hora, pedidos: 0, piezas: 0, entregados: 0, ingresosCentavos: 0 });
    }
    return porHora.get(hora);
  };

  for (const pedido of pedidos ?? []) {
    if (pedido.createdAt) {
      const creado = aDiaYHora(new Date(pedido.createdAt));
      if (creado.dia === dia) {
        const fila = filaDe(creado.hora);
        fila.pedidos += 1;
        fila.piezas += (pedido.items ?? []).reduce((suma, item) => suma + (item.cantidad ?? 0), 0);
      }
    }

    const entrega = (pedido.historial ?? []).find(cambio => cambio.estado === "ENTREGADO");
    if (entrega?.fecha) {
      const entregado = aDiaYHora(new Date(entrega.fecha));
      if (entregado.dia === dia) {
        const fila = filaDe(entregado.hora);
        fila.entregados += 1;
        fila.ingresosCentavos += Math.round((pedido.total?.monto ?? 0) * 100);
      }
    }
  }

  return [...porHora.values()]
    .sort((a, b) => a.hora - b.hora)
    .map(({ ingresosCentavos, ...fila }) => ({ ...fila, ingresos: ingresosCentavos / 100 }));
}
