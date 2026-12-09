// Terminos y condiciones: quien se registra tiene que aceptarlos, como en
// cualquier app. Se guarda cuando los acepto y que version estaba vigente.

/** Version vigente (la fecha de "Ultima actualizacion" de src/contenido/terminos.md). */
export const VERSION_TERMINOS = "2026-12";

/**
 * Lanza si no se aceptaron los terminos. Si se aceptaron, regresa lo que se
 * guarda en la cuenta: { terminosAceptadosEn, versionTerminos }.
 */
export function aceptacionDeTerminos(aceptaTerminos, ahora = new Date()) {
  if (aceptaTerminos !== true) {
    throw new Error("Para crear tu cuenta tienes que aceptar los Terminos y condiciones y el Aviso de privacidad.");
  }
  return { terminosAceptadosEn: ahora, versionTerminos: VERSION_TERMINOS };
}
