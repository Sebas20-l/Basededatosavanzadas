import { test } from "node:test";
import assert from "node:assert/strict";
import { horasPicoDesdePedidos } from "../src/domain/reportes.js";

// Para la prueba la "zona horaria" es UTC
const enUtc = fecha => ({ dia: fecha.toISOString().slice(0, 10), hora: fecha.getUTCHours() });

const pedido = (creado, items, monto, entregado = null) => ({
  createdAt: new Date(creado),
  items: items.map(cantidad => ({ cantidad })),
  total: { monto },
  historial: entregado ? [{ estado: "PENDIENTE", fecha: new Date(creado) }, { estado: "ENTREGADO", fecha: new Date(entregado) }] : []
});

test("cuenta pedidos y piezas en la hora en que se hicieron", () => {
  const r = horasPicoDesdePedidos([
    pedido("2026-12-08T09:10:00Z", [2, 1], 50),
    pedido("2026-12-08T09:45:00Z", [1], 20),
    pedido("2026-12-08T13:00:00Z", [3], 60)
  ], "2026-12-08", enUtc);
  assert.deepEqual(r, [
    { hora: 9, pedidos: 2, piezas: 4, entregados: 0, ingresos: 0 },
    { hora: 13, pedidos: 1, piezas: 3, entregados: 0, ingresos: 0 }
  ]);
});

test("las ventas cuentan en la hora en que se entrego el pedido", () => {
  const r = horasPicoDesdePedidos([
    pedido("2026-12-08T09:50:00Z", [1], 35.5, "2026-12-08T10:05:00Z")
  ], "2026-12-08", enUtc);
  assert.deepEqual(r, [
    { hora: 9, pedidos: 1, piezas: 1, entregados: 0, ingresos: 0 },
    { hora: 10, pedidos: 0, piezas: 0, entregados: 1, ingresos: 35.5 }
  ]);
});

test("ignora lo que paso en otro dia", () => {
  const r = horasPicoDesdePedidos([
    pedido("2026-12-07T23:50:00Z", [1], 30, "2026-12-08T00:10:00Z"),
    pedido("2026-12-09T08:00:00Z", [1], 30)
  ], "2026-12-08", enUtc);
  assert.deepEqual(r, [{ hora: 0, pedidos: 0, piezas: 0, entregados: 1, ingresos: 30 }]);
});

test("sin pedidos regresa una lista vacia", () => {
  assert.deepEqual(horasPicoDesdePedidos([], "2026-12-08", enUtc), []);
  assert.deepEqual(horasPicoDesdePedidos(undefined, "2026-12-08", enUtc), []);
});
