import { test } from "node:test";
import assert from "node:assert/strict";
import { calcularTiempoEstimado } from "../src/domain/entities.js";
import { planificarRecogida } from "../src/domain/cocina.js";

const agua = cantidad => ({ tiempoPreparacionMin: 1, cantidad, sinPreparacion: true });
const torta = cantidad => ({ tiempoPreparacionMin: 8, cantidad, sinPreparacion: false });

test("50 aguas salen de inmediato y no esperan la fila", () => {
  assert.deepEqual(calcularTiempoEstimado([agua(50)], 30, 2), { preparacionMin: 0, esperaMin: 0, totalMin: 0 });
});

test("las aguas no suman minutos a un pedido con comida", () => {
  // 2 tortas: 8 min + 1 por la segunda; las 50 aguas no cuentan
  assert.deepEqual(calcularTiempoEstimado([torta(2), agua(50)], 0, 2), { preparacionMin: 9, esperaMin: 0, totalMin: 9 });
});

test("un pedido con comida sigue esperando la fila", () => {
  assert.deepEqual(calcularTiempoEstimado([torta(1), agua(3)], 10, 2), { preparacionMin: 8, esperaMin: 5, totalMin: 13 });
});

test("los productos sin la marca se calculan como antes", () => {
  const r = calcularTiempoEstimado([{ tiempoPreparacionMin: 5, cantidad: 3 }], 0, 2);
  assert.equal(r.totalMin, 7);
});

test("un pedido sin nada que cocinar no aparta cocina ni espera la agenda", () => {
  const ahora = new Date("2026-12-08T18:00:00.000Z");
  const ocupados = [{ inicio: ahora.getTime(), fin: ahora.getTime() + 40 * 60 * 1000 }];
  const r = planificarRecogida({ ahora, preparacionMin: 0, ocupados, capacidad: 1 });
  assert.equal(r.horaRecogida.toISOString(), ahora.toISOString());
  assert.equal(r.disponible, true);
});
