# Notificaciones push (Firebase Cloud Messaging)

La app recibe un push cuando:

- **Comprador:** su pedido cambia de estado (aceptado, en preparación, listo, entregado o cancelado). El mismo aviso queda en `misNotificaciones`.
- **Vendedor y dueño:** entra un pedido nuevo a su cafetería.

## Cómo funciona

1. Al iniciar sesión (y cada vez que Firebase le da un token nuevo), la app llama a `registrarDispositivo(token)`.
2. El backend guarda el token en Redis:
   - `dispositivos:<usuarioId>`: set con los tokens de esa cuenta (caduca a los 60 días sin renovarse).
   - `dispositivo:<token>`: a qué cuenta pertenece. Si otra persona inicia sesión en el mismo teléfono, el token se mueve a la cuenta nueva.
3. Cuando hay un aviso, `src/infrastructure/push.js` firma un JWT con la cuenta de servicio (RS256, `node:crypto`), lo cambia por un access token de Google y llama a la API HTTP v1 de FCM. No usa dependencias nuevas.
4. Si FCM responde que un token ya no existe (app desinstalada), se borra de Redis.
5. Antes del `logout`, la app llama a `quitarDispositivo(token)` para que ese teléfono deje de recibir avisos de la cuenta.

El envío es *fire-and-forget*: no frena la respuesta al usuario y, si Google no responde, el pedido sigue igual.

## Configuración

Variable de entorno (en `.env` local y en Render):

```
FIREBASE_SERVICE_ACCOUNT=<JSON de la cuenta de servicio, tal cual o en base64>
```

Se obtiene en Firebase Console → Configuración del proyecto → Cuentas de servicio → *Generar nueva clave privada*. Tiene que ser del **mismo proyecto de Firebase** que el `google-services.json` de la app.

Sin esta variable el push se omite en silencio y la app sigue mostrando los avisos desde `misNotificaciones`.

## Operaciones GraphQL

```graphql
mutation { registrarDispositivo(token: "<token FCM>") }   # sesión
mutation { quitarDispositivo(token: "<token FCM>") }      # sesión
query { misNotificaciones(limite: 20) { pedidoId estado mensaje fecha } }
```
