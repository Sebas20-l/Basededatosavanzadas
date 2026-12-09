import { test } from "node:test";
import assert from "node:assert/strict";
import { aceptacionDeTerminos, VERSION_TERMINOS } from "../src/domain/legal.js";

test("sin aceptar los terminos no se puede crear la cuenta", () => {
  assert.throws(() => aceptacionDeTerminos(undefined), /aceptar los Terminos/);
  assert.throws(() => aceptacionDeTerminos(false), /aceptar los Terminos/);
  // Solo vale un true de verdad, no un texto
  assert.throws(() => aceptacionDeTerminos("true"), /aceptar los Terminos/);
});

test("al aceptarlos se guarda cuando y que version", () => {
  const ahora = new Date("2026-12-09T18:00:00.000Z");
  assert.deepEqual(aceptacionDeTerminos(true, ahora), { terminosAceptadosEn: ahora, versionTerminos: VERSION_TERMINOS });
});
