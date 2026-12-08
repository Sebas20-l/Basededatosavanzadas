# Guía de la demostración en vivo — Tercer Parcial

Los 6 escenarios de la revisión en mesa, en orden: qué hacer antes, el query o comando, y qué debe mostrarse.

---

## Terminales

Abrir **3 terminales** (pestañas de Windows Terminal) en la carpeta del proyecto. En **cada una**, primero:

```powershell
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
```

| Terminal | Para qué | Se usa en |
|---|---|---|
| 🟦 **T1 — Logs** | Ver en vivo lo que pasa en la API y el worker. **No se toca** durante la demo | Pruebas 2, 4, 6 (solo mirar) |
| 🟩 **T2 — Comandos** | `docker compose`, `docker stop`, `docker start` | Preparación, pruebas 4 y 6 |
| 🟨 **T3 — cqlsh** | Consola de ScyllaDB abierta desde el inicio | Prueba 5 |

**Acomodo:** navegador a la izquierda y 🟦 T1 a la derecha (pantalla dividida), para que el profesor vea ambos. 🟩 T2 y 🟨 T3 como pestañas (`Ctrl+Tab`). Letra grande con `Ctrl` + `+`.

---

## Preparación

**1. 🟩 T2 — Levantar los contenedores** (API, worker, ScyllaDB y RabbitMQ):

```powershell
docker compose --profile scylla-local --profile rabbitmq-local up -d --build
docker compose ps
```

✅ Deben aparecer 4: `bda-api`, `bda-worker`, `bda-scylla (healthy)` y `rabbitmq`.

**2. 🟩 T2 — Cargar datos demo y grafo RBAC:**

```powershell
docker compose exec api npm run seed
```

**3. 🟦 T1 — Dejar corriendo los logs** (ya no se toca):

```powershell
docker compose logs -f api worker
```

> Si después de un `docker stop` / `docker start` T1 deja de mostrar mensajes nuevos, presionar `Ctrl+C` y volver a correr el mismo comando.

**4. 🟨 T3 — Dejar abierto cqlsh** (aparece el prompt `cqlsh>`):

```powershell
docker exec -it bda-scylla cqlsh
```

**5. Pestañas del navegador:**

| Pestaña | URL |
|---|---|
| Apollo Sandbox | http://localhost:4000 |
| RabbitMQ UI | http://localhost:15672 (`guest` / `guest`) |
| Neo4j | https://console.neo4j.io → instancia → **Query** (o https://browser.neo4j.io) con los datos de Neo4j del `.env` |

**Usuarios demo** (contraseña `demo123`): `demo@ulsa.mx` (CLIENTE) y `jefe@ulsa.mx` (JEFE).

**Poner el token en Sandbox:** pestaña **Headers** → Key `Authorization`, Value `Bearer <token>`. La palomita ☑ lo activa; sin palomita = sin sesión.

---

## 1. Auditoría del grafo en Neo4j Browser

> Neo4j está en Aura (nube), por eso se usa su consola en lugar de `localhost:7474`; es el mismo Neo4j Browser.

En la consola de Neo4j, ejecutar:

```cypher
SHOW CONSTRAINTS;
```

✅ Las 4 restricciones de unicidad: `unique_user_id`, `unique_role_name`, `unique_route_path`, `unique_menu_id`.

```cypher
MATCH p = (:Role)-[:INHERITS*]->(:Role) RETURN p;
```

✅ El grafo de herencia: `ADMIN_PLATAFORMA → JEFE → VENDEDOR → CLIENTE → INVITADO` y `ADMIN_PLATAFORMA → ADMIN_ESCUELA → CLIENTE`.

```cypher
MATCH p = (:User)-[:HAS_ROLE]->(:Role)-[:CAN_VIEW_MENU]->(:MenuNode)-[:NAVIGATES_TO]->(:Route) RETURN p LIMIT 50;
```

✅ El grafo navegable completo: usuario → rol → menú → ruta. Se pueden arrastrar y expandir los nodos.

---

## 2. Permisos: 403 Forbidden vs. éxito

**2.1** Sin header, login como **cliente**:

```graphql
mutation { login(correo: "demo@ulsa.mx", password: "demo123") { token } }
```

Poner su token en Headers.

**2.2** Ejecutar la mutación sensible:

```graphql
mutation {
  registrarProducto(
    cafeteriaId: "6aea8ca17734aea65a924bf8"
    nombre: "Prueba RBAC Cliente"
    categoria: "Bebidas"
    precio: { monto: 25, moneda: "MXN" }
    inventario: { stock: 10, puntoReorden: 2, cantidadReposicion: 10 }
  ) { id nombre }
}
```

✅ **403** y `"code": "FORBIDDEN"`, con `"data": null` (no se escribió en MongoDB). En 🟦 T1: `[PERMISO] PRODUCTO_GESTIONAR ... -> NO (Neo4j)`.

**2.3** Quitar el header y hacer login como **jefe**:

```graphql
mutation { login(correo: "jefe@ulsa.mx", password: "demo123") { token } }
```

Reemplazar el token en Headers.

**2.4** La misma mutación (cambiando el nombre):

```graphql
mutation {
  registrarProducto(
    cafeteriaId: "6aea8ca17734aea65a924bf8"
    nombre: "Prueba RBAC Jefe"
    categoria: "Bebidas"
    precio: { monto: 25, moneda: "MXN" }
    inventario: { stock: 10, puntoReorden: 2, cantidadReposicion: 10 }
  ) { id nombre }
}
```

✅ **200** y devuelve el producto creado. JEFE no tiene el permiso directo: lo **hereda** de VENDEDOR (`[:INHERITS*0..]`).

---

## 3. Menú dinámico

Ejecutar el mismo query con cada usuario:

```graphql
query {
  miMenu { id title path children { id title path } }
  puedoAcceder(path: "/reportes/ventas")
}
```

| Con qué token | ✅ Debe mostrar |
|---|---|
| Sin header (INVITADO) | Menú mínimo, `puedoAcceder: false` |
| `demo@ulsa.mx` (CLIENTE) | Sin *Cocina* ni *Mi negocio*, `puedoAcceder: false` |
| `jefe@ulsa.mx` (JEFE) | Con *Mi negocio* y *Más vendidos*, `puedoAcceder: true` |

Cada rol recibe solo los nodos de menú que su rol (y los que hereda) puede ver.

---

## 4. Inspección de tránsito en RabbitMQ UI

**4.1** En RabbitMQ → **Queues and Streams**: la cola `eventos-seguridad` (etiqueta **D** = durable).

**4.2** 🟩 T2 — Apagar el worker para que los mensajes se queden en la cola:

```powershell
docker stop bda-worker
```

**4.3** En Sandbox, **sin header**, provocar eventos:

```graphql
mutation { login(correo: "demo@ulsa.mx", password: "incorrecta") { token } }
```

```graphql
mutation { login(correo: "demo@ulsa.mx", password: "demo123") { token } }
```

✅ En RabbitMQ: **Ready: 2**.

**4.4** Clic en `eventos-seguridad` → sección **Get messages**:
- **Ack Mode:** `Nack message requeue true` ⚠️ (con "Automatic ack" se borran)
- **Messages:** `2` → **Get Message(s)**

✅ El payload trae `tipo_evento`, `email`, `motivo` y `metadata.jti`. **No** trae contraseña, hash ni JWT (CWE-532).

**4.5** 🟩 T2 — Prender el worker:

```powershell
docker start bda-worker
```

✅ Ready baja a 0. En 🟦 T1: `[AUDIT EVENT] ... -> ScyllaDB OK`.

---

## 5. Verificación de persistencia en ScyllaDB

🟨 T3 — En el prompt `cqlsh>`:

```sql
SELECT * FROM auditoria.logs_eventos;
```

✅ Aparecen los logins de la prueba 4.

**Por qué el orden parece mezclado:** cada `(fecha_dia, tipo_evento)` es una partición; un `SELECT *` recorre las particiones por su hash, pero **dentro de cada una** los eventos van del más reciente al más antiguo (`CLUSTERING ORDER BY timestamp DESC`). Para verlo en una sola partición, 🟨 T3 (ajustar la fecha):

```sql
SELECT timestamp, email, motivo FROM auditoria.logs_eventos WHERE fecha_dia = '2026-11-18' AND tipo_evento = 'LOGIN_SUCCESS';
```

> Si T3 no está abierta, desde 🟩 T2: `docker exec -it bda-scylla cqlsh -e "SELECT * FROM auditoria.logs_eventos;"`

✅ En RabbitMQ: `eventos-seguridad` con **Ready 0 / Unacked 0** (todos recibieron `ack`).

---

## 6. Simulacro de resiliencia Fail-Safe

**6.1** 🟩 T2 — Apagar RabbitMQ:

```powershell
docker stop rabbitmq
```

✅ En 🟦 T1: `⚠️ [RabbitMQ] Conexion cerrada. Modo degradado; reintento en 10 s.` La API no se cae.

**6.2** En Sandbox, **sin header**:

```graphql
mutation { login(correo: "demo@ulsa.mx", password: "demo123") { token } }
```

Poner el token en Headers y ejecutar:

```graphql
query { me { nombre correo } }
```

```graphql
query { cafeterias { id nombre } }
```

✅ Las tres responden **200**. Solo se pierde la auditoría mientras RabbitMQ está apagado.

**6.3** 🟩 T2 — Prenderlo de nuevo:

```powershell
docker start rabbitmq
```

✅ En ~15 s 🟦 T1 muestra `🐇 RabbitMQ Conectado` y `📥 Worker escuchando...`: se reconectan solos.
