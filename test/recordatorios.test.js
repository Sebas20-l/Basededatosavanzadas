import { test } from "node:test";
import assert from "node:assert/strict";
import { avisoPedidoNuevo, recordatoriosDePedido } from "../src/domain/avisos.js";

const hora = hhmm => new Date(`2026-12-01T${hhmm}:00.000Z`);
const claves = avisos => avisos.map(a => a.clave);

test("un pedido sin aceptar por 5 minutos se le recuerda a la cocina", () => {
  const pedido = { _id: "p1", estado: "PENDIENTE", createdAt: hora("12:00"), horaRecogida: hora("12:10"), preparacionMin: 5 };
  assert.deepEqual(claves(recordatoriosDePedido(pedido, hora("12:04"))), []);
  const [aviso] = recordatoriosDePedido(pedido, hora("12:05"));
  assert.equal(aviso.clave, "SIN_ACEPTAR");
  assert.equal(aviso.datos.tipo, "RECORDATORIO_COCINA");
  assert.equal(aviso.datos.pedidoId, "p1");
});

test("cada recordatorio se manda una sola vez", () => {
  const pedido = {
    _id: "p1", estado: "PENDIENTE", createdAt: hora("12:00"), horaRecogida: hora("12:10"),
    preparacionMin: 5, recordatorios: ["SIN_ACEPTAR"]
  };
  assert.deepEqual(recordatoriosDePedido(pedido, hora("12:30")), []);
});

test("programado aceptado: avisa 10 min antes de la hora de empezarlo", () => {
  // Para las 18:00, tarda 4 min: se empieza 17:56, se avisa desde 17:46
  const pedido = {
    _id: "p2", estado: "ACEPTADO", createdAt: hora("15:00"), horaRecogida: hora("18:00"),
    horaSolicitada: hora("18:00"), preparacionMin: 4
  };
  assert.deepEqual(claves(recordatoriosDePedido(pedido, hora("17:45"))), []);
  const [aviso] = recordatoriosDePedido(pedido, hora("17:46"));
  assert.equal(aviso.clave, "PREPARAR");
  assert.match(aviso.cuerpo, /17:56/);
  assert.match(aviso.cuerpo, /18:00/);
});

test("programado que nadie acepto: se recuerda aceptarlo y luego que ya toca", () => {
  const pedido = {
    _id: "p3", estado: "PENDIENTE", createdAt: hora("15:00"), horaRecogida: hora("18:00"),
    horaSolicitada: hora("18:00"), preparacionMin: 4
  };
  assert.deepEqual(claves(recordatoriosDePedido(pedido, hora("15:05"))), ["SIN_ACEPTAR"]);
  const tarde = recordatoriosDePedido({ ...pedido, recordatorios: ["SIN_ACEPTAR"] }, hora("17:50"));
  assert.deepEqual(claves(tarde), ["PREPARAR"]);
  assert.match(tarde[0].cuerpo, /sin aceptar/);
});

test("ya pasada la hora de recogida no se recuerda preparar", () => {
  const pedido = {
    _id: "p4", estado: "ACEPTADO", createdAt: hora("15:00"), horaRecogida: hora("18:00"),
    horaSolicitada: hora("18:00"), preparacionMin: 4
  };
  assert.deepEqual(recordatoriosDePedido(pedido, hora("18:01")), []);
});

test("el aviso de pedido nuevo dice si es programado", () => {
  const base = { id: "p5", items: [{ cantidad: 2 }], total: { monto: 50, moneda: "MXN" } };
  assert.equal(avisoPedidoNuevo(base).titulo, "Pedido nuevo");
  const programado = avisoPedidoNuevo({ ...base, horaRecogida: hora("18:00"), horaSolicitada: hora("18:00") });
  assert.equal(programado.titulo, "Pedido programado para las 18:00");
  assert.match(programado.cuerpo, /Acéptalo/);
});
