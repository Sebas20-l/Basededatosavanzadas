import { test } from "node:test";
import assert from "node:assert/strict";
import { esCategoriaExtras, idsUnicos, minutosAntesDe, tiempoAlAceptar } from "../src/domain/cocina.js";

test("reconoce la categoria Extras sin importar acentos ni mayusculas", () => {
  assert.equal(esCategoriaExtras("Extras"), true);
  assert.equal(esCategoriaExtras("  EXTRAS "), true);
  assert.equal(esCategoriaExtras("Extra"), false);
  assert.equal(esCategoriaExtras(undefined), false);
});

test("los ids de extras se limpian sin repetirse", () => {
  assert.deepEqual(idsUnicos(["a", " b ", "a", "", null, "c"]), ["a", "b", "c"]);
  assert.deepEqual(idsUnicos(undefined), []);
});

test("suma solo los minutos de los pedidos que van antes", () => {
  const orden = ["p1", "p2", "p3"];
  const minutos = { p1: "10", p2: "7", p3: "4" };
  assert.equal(minutosAntesDe(orden, minutos, "p1"), 0);
  assert.equal(minutosAntesDe(orden, minutos, "p3"), 17);
  assert.equal(minutosAntesDe(orden, minutos, "otro"), null);
});

const ahora = new Date("2026-12-01T18:00:00.000Z");

test("al aceptar, el tiempo cuenta desde ese momento y suma la fila", () => {
  // Un pedido de 10 min antes y el mio tarda 6: listo en 16 min
  const r = tiempoAlAceptar({ ahora, minutosAntes: 10, preparacionMin: 6 });
  assert.equal(r.esperaMin, 10);
  assert.equal(r.tiempoEstimadoMin, 16);
  assert.equal(r.horaRecogida.toISOString(), "2026-12-01T18:16:00.000Z");
});

test("si la cocina prepara varios a la vez, la espera se reparte", () => {
  const r = tiempoAlAceptar({ ahora, minutosAntes: 10, preparacionMin: 6, capacidadParalela: 2 });
  assert.equal(r.esperaMin, 5);
  assert.equal(r.tiempoEstimadoMin, 11);
});

test("se respeta una hora pedida mas tarde por el comprador", () => {
  const horaSolicitada = new Date("2026-12-01T19:00:00.000Z");
  const r = tiempoAlAceptar({ ahora, minutosAntes: 0, preparacionMin: 5, horaSolicitada });
  assert.equal(r.horaRecogida.toISOString(), horaSolicitada.toISOString());
  assert.equal(r.tiempoEstimadoMin, 60);
});

test("una hora pedida que ya no alcanza se recorre a la mas pronta", () => {
  const horaSolicitada = new Date("2026-12-01T18:05:00.000Z");
  const r = tiempoAlAceptar({ ahora, minutosAntes: 20, preparacionMin: 5, horaSolicitada });
  assert.equal(r.tiempoEstimadoMin, 25);
});
