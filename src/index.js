import "dotenv/config";
import { ApolloServer } from "@apollo/server";
import { startStandaloneServer } from "@apollo/server/standalone";
import { readFileSync } from "fs";
import { fileURLToPath } from "url";
import path from "path";
import { conectarBaseDatos } from "./infrastructure/db.js";
import { conectarRedis } from "./infrastructure/redis.js";
import { conectarNeo4j } from "./infrastructure/neo4j.js";
import { conectarScylla } from "./infrastructure/scylla.js";
import { avisarEstadoPush } from "./infrastructure/push.js";
import { avisarEstadoCorreo } from "./infrastructure/correo.js";
import { initRabbitMQ } from "./infrastructure/rabbitmq.js";
import { construirContexto } from "./infrastructure/auth.js";
import { resolvers, revisarRecordatorios } from "./resolvers/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const typeDefs = readFileSync(path.join(__dirname, "schema.graphql"), "utf8");

await conectarBaseDatos();
await conectarRedis();
await conectarNeo4j();
await conectarScylla();
avisarEstadoPush();
avisarEstadoCorreo();
// Auditoria asincrona: si RabbitMQ no esta, la API arranca en modo degradado
await initRabbitMQ();

const server = new ApolloServer({ typeDefs, resolvers });

const port = parseInt(process.env.PORT) || 4000;
const { url } = await startStandaloneServer(server, {
  listen: { port },
  // Middleware de contexto: valida la firma del JWT y que la sesion siga en Redis.
  // Si falla, la peticion se rechaza con 401 antes de llegar a los resolvers.
  context: construirContexto
});

console.log(`Pide y Recoge levantado en: ${url}`);

// Cada minuto: recordatorios a la cocina de pedidos sin aceptar y de pedidos
// programados que ya casi hay que empezar (por si se le olvidan)
const CADA_MS = (parseInt(process.env.RECORDATORIOS_CADA_SEG) || 60) * 1000;
setInterval(() => {
  revisarRecordatorios().catch(error => console.warn(`[RECORDATORIOS] ${error.message}`));
}, CADA_MS);
