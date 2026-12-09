import { test } from "node:test";
import assert from "node:assert/strict";
import {
  esCategoriaExtras,
  idsUnicos,
  planificarRecogida,
  ocupacionMaxima,
  cabeEnAgenda,
  adelantarAgenda
} from "../src/domain/cocina.js";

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

// Huecos de la agenda a partir de horas "HH:MM" de un mismo dia
const hora = hhmm => new Date(`2026-12-01T${hhmm}:00.000Z`);
const hueco = (inicio, fin) => ({ inicio: hora(inicio).getTime(), fin: hora(fin).getTime() });

test("ejemplo del documento: el que pidio primero conserva su hora", () => {
  // A las 15:00 alguien programo para las 18:00 un pedido de 4 min: aparta 17:56-18:00
  const programado = planificarRecogida({
    ahora: hora("15:00"), preparacionMin: 4, horaSolicitada: hora("18:00")
  });
  assert.equal(programado.disponible, true);
  assert.equal(programado.horaRecogida.toISOString(), hora("18:00").toISOString());

  // A las 17:55 llega uno de 3 min: no cabe antes (17:55-17:58 choca), sale despues
  const ocupados = [hueco("17:56", "18:00")];
  const nuevo = planificarRecogida({ ahora: hora("17:55"), preparacionMin: 3, ocupados, capacidad: 1 });
  assert.equal(nuevo.horaRecogida.toISOString(), hora("18:03").toISOString());
});

test("si la cocina hace dos a la vez, los dos caben", () => {
  const ocupados = [hueco("17:56", "18:00")];
  const nuevo = planificarRecogida({ ahora: hora("17:55"), preparacionMin: 3, ocupados, capacidad: 2 });
  assert.equal(nuevo.horaRecogida.toISOString(), hora("17:58").toISOString());
});

test("dos piden para las 18:00: el segundo recibe la hora libre mas cercana", () => {
  // A las 15:00 alguien aparto 17:55-18:00 (5 min); a las 16:00 otro pide lo mismo
  const ocupados = [hueco("17:55", "18:00")];
  const r = planificarRecogida({
    ahora: hora("16:00"), preparacionMin: 5, ocupados, capacidad: 1, horaSolicitada: hora("18:00")
  });
  assert.equal(r.disponible, false);
  assert.equal(r.horaAntes.toISOString(), hora("17:55").toISOString());
  assert.equal(r.horaDespues.toISOString(), hora("18:05").toISOString());
  // Igual de cerca: se sugiere la de antes (no llega tarde a clase)
  assert.equal(r.horaSugerida.toISOString(), hora("17:55").toISOString());
});

test("se sugiere la de despues cuando queda mas cerca", () => {
  // 17:40-18:00 ocupado; uno de 3 min para las 18:00: antes 17:40, despues 18:03
  const ocupados = [hueco("17:40", "18:00")];
  const r = planificarRecogida({
    ahora: hora("16:00"), preparacionMin: 3, ocupados, capacidad: 1, horaSolicitada: hora("18:00")
  });
  assert.equal(r.horaAntes.toISOString(), hora("17:40").toISOString());
  assert.equal(r.horaSugerida.toISOString(), hora("18:03").toISOString());
});

test("si ya no da tiempo de tenerlo antes, solo se ofrece despues", () => {
  const ocupados = [hueco("17:56", "18:00")];
  const r = planificarRecogida({
    ahora: hora("17:55"), preparacionMin: 3, ocupados, capacidad: 1, horaSolicitada: hora("18:00")
  });
  assert.equal(r.horaAntes, null);
  assert.equal(r.horaSugerida.toISOString(), hora("18:03").toISOString());
});

test("se puede programar a una hora libre aunque haya pedidos antes y despues", () => {
  const ocupados = [hueco("17:50", "17:55"), hueco("18:05", "18:10")];
  const r = planificarRecogida({
    ahora: hora("16:00"), preparacionMin: 5, ocupados, capacidad: 1, horaSolicitada: hora("18:00")
  });
  assert.equal(r.disponible, true);
});

test("un pedido para ya salta los huecos ocupados y usa el primero donde cabe", () => {
  // Libre de 17:05 a 17:08 (3 min): uno de 5 min no cabe ahi
  const ocupados = [hueco("17:00", "17:05"), hueco("17:08", "17:12")];
  const r = planificarRecogida({ ahora: hora("17:00"), preparacionMin: 5, ocupados, capacidad: 1 });
  assert.equal(r.horaRecogida.toISOString(), hora("17:17").toISOString());
  const corto = planificarRecogida({ ahora: hora("17:00"), preparacionMin: 3, ocupados, capacidad: 1 });
  assert.equal(corto.horaRecogida.toISOString(), hora("17:08").toISOString());
});

test("con la cocina libre sale en lo que tarda la preparacion", () => {
  const r = planificarRecogida({ ahora: hora("12:00"), preparacionMin: 6 });
  assert.equal(r.horaRecogida.toISOString(), hora("12:06").toISOString());
  assert.equal(r.masTemprana.toISOString(), hora("12:06").toISOString());
});

test("la ocupacion cuenta cuantos pedidos se cocinan al mismo tiempo", () => {
  const ocupados = [hueco("10:00", "10:10"), hueco("10:05", "10:15"), hueco("10:20", "10:30")];
  assert.equal(ocupacionMaxima(ocupados, hora("10:00").getTime(), hora("10:20").getTime()), 2);
  assert.equal(ocupacionMaxima(ocupados, hora("10:15").getTime(), hora("10:20").getTime()), 0);
  assert.equal(cabeEnAgenda(ocupados, hora("10:10").getTime(), hora("10:20").getTime(), 2), true);
});

// ---- Cuando la cocina se libera ----

test("el cocinero termino antes: el pedido 'lo antes posible' se adelanta", () => {
  // B (3 min) quedo para 18:03 detras del programado de las 18:00; el programado
  // ya salio de la cocina a las 17:50, asi que B cabe desde ahora
  const cambios = adelantarAgenda({
    ahora: hora("17:50"),
    capacidad: 1,
    pedidos: [{ id: "B", fin: hora("18:03").getTime(), preparacionMin: 3, movible: true }]
  });
  assert.deepEqual(cambios, [{ id: "B", fin: hora("17:53").getTime() }]);
});

test("los programados no se mueven aunque se libere la cocina", () => {
  const cambios = adelantarAgenda({
    ahora: hora("17:00"),
    capacidad: 1,
    pedidos: [{ id: "A", fin: hora("18:00").getTime(), preparacionMin: 4, movible: false }]
  });
  assert.deepEqual(cambios, []);
});

test("al adelantar se respeta el orden de llegada y los huecos apartados", () => {
  // Programado P 17:10-17:15 fijo. X (llego primero, 5 min) y Y (despues, 5 min) esperan
  const cambios = adelantarAgenda({
    ahora: hora("17:00"),
    capacidad: 1,
    pedidos: [
      { id: "P", fin: hora("17:15").getTime(), preparacionMin: 5, movible: false },
      { id: "X", fin: hora("17:30").getTime(), preparacionMin: 5, movible: true },
      { id: "Y", fin: hora("17:35").getTime(), preparacionMin: 5, movible: true }
    ]
  });
  // X toma 17:00-17:05; Y 17:05-17:10; ninguno pisa el hueco de P
  assert.deepEqual(cambios, [
    { id: "X", fin: hora("17:05").getTime() },
    { id: "Y", fin: hora("17:10").getTime() }
  ]);
});

test("no se mueve por menos de 2 minutos", () => {
  const cambios = adelantarAgenda({
    ahora: hora("17:00"),
    capacidad: 1,
    pedidos: [{ id: "B", fin: hora("17:06").getTime(), preparacionMin: 5, movible: true }]
  });
  assert.deepEqual(cambios, []);
});
