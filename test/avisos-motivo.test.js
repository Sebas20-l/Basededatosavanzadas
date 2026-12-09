import { test } from "node:test";
import assert from "node:assert/strict";
import { conMotivo, limpiarMotivoEstado, MOTIVO_ESTADO_MAX, tituloDeEstado } from "../src/domain/avisos.js";

test("el motivo vacio o ausente no se guarda", () => {
  assert.equal(limpiarMotivoEstado(undefined), null);
  assert.equal(limpiarMotivoEstado(null), null);
  assert.equal(limpiarMotivoEstado("   "), null);
});

test("el motivo se guarda sin espacios de mas", () => {
  assert.equal(limpiarMotivoEstado("  Sin   existencias "), "Sin existencias");
});

test("un motivo demasiado largo se rechaza", () => {
  assert.throws(() => limpiarMotivoEstado("x".repeat(MOTIVO_ESTADO_MAX + 1)), /200/);
  assert.doesNotThrow(() => limpiarMotivoEstado("x".repeat(MOTIVO_ESTADO_MAX)));
});

test("el aviso al comprador lleva el motivo", () => {
  assert.equal(conMotivo("Tu pedido fue cancelado.", "Sin existencias"), "Tu pedido fue cancelado. Motivo: Sin existencias.");
  assert.equal(conMotivo("Tu pedido fue cancelado.", "Se acabo el pan!"), "Tu pedido fue cancelado. Motivo: Se acabo el pan!");
  assert.equal(conMotivo("Tu pedido fue cancelado.", null), "Tu pedido fue cancelado.");
});

test("el pedido no recogido tiene su propio titulo de aviso", () => {
  assert.equal(tituloDeEstado("NO_RECOGIDO"), "Pedido no recogido");
});
