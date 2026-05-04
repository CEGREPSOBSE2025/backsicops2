require("dotenv").config();
const express    = require("express");
const cors       = require("cors");
const bodyParser = require("body-parser");
const fs         = require("fs");
const path       = require("path");

const logger       = require("./middleware/logger");
const errorHandler = require("./middleware/errorHandler");
const { initCron } = require("./utils/cron");

/* ── Rutas ── */
const authRoutes        = require("./routes/auth");
const obrasUpdateRoutes = require("./routes/obrasUpdate"); // PG — va ANTES que obrasRoutes
const obrasRoutes       = require("./routes/obras");
const obrasNewRoutes    = require("./routes/obrasNew");
const controlRoutes     = require("./routes/control");
const reportesRoutes    = require("./routes/reportes");
const pgRoutes          = require("./routes/pg");
const dashboardRoutes   = require("./routes/dashboard");
const geoRoutes         = require("./routes/geo");
const geojsonRoutes     = require("./routes/geojson");
const sistemaRoutes     = require("./routes/sistema");
const kpisRoutes        = require("./routes/kpis");

const app  = express();
const PORT = process.env.PORT || 3001;
const frontendBuildPath = path.resolve(__dirname, "..", "build");
const frontendIndexPath = path.join(frontendBuildPath, "index.html");
const hasFrontendBuild  = fs.existsSync(frontendIndexPath);

function getAllowedOrigins() {
  const rawOrigins = process.env.CORS_ORIGIN || process.env.FRONTEND_URL || "*";
  if (rawOrigins.trim() === "*") return "*";
  return rawOrigins
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);
}

const allowedOrigins = getAllowedOrigins();

app.use(cors({
  origin: (origin, callback) => {
    if (!origin || allowedOrigins === "*") return callback(null, true);
    if (allowedOrigins.includes(origin)) return callback(null, true);
    return callback(new Error("CORS_ORIGIN_BLOCKED"));
  },
  methods:        ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization"],
}));

/* ── Body parsing ── */
app.use(bodyParser.json({ limit: "10kb" }));
app.use(bodyParser.urlencoded({ extended: true }));

/* ── Logger de peticiones ── */
app.use(logger.requestLogger);

/* ── Health check ── */
app.get("/health", (_req, res) => {
  res.json({
    success: true,
    service: "SICOPS API",
    version: "1.0.0",
    env:     process.env.NODE_ENV,
    uptime:  Math.floor(process.uptime()),
  });
});

/* ── Rutas API ── */
app.use("/api/auth",      authRoutes);
app.use("/api",           obrasNewRoutes);       // obras centralizadas JSON
app.use("/api/obras",     obrasUpdateRoutes);    // PG: PUT /update, GET ?tabla, editar/confirmar
app.use("/api/obras",     obrasRoutes);          // JSON fallback (historico, /:id, etc.)
app.use("/api/control",   controlRoutes);
app.use("/api/sistema",   sistemaRoutes);
app.use("/api/reportes",  reportesRoutes);
app.use("/api/pg",        pgRoutes);
app.use("/api/dashboard", dashboardRoutes);
app.use("/api/geo",       geoRoutes);
app.use("/api/geojson",   geojsonRoutes);
app.use("/api/kpis",      kpisRoutes);

if (hasFrontendBuild) {
  app.use(express.static(frontendBuildPath));

  app.get("*", (req, res, next) => {
    if (req.path.startsWith("/api/")) {
      return next();
    }
    return res.sendFile(frontendIndexPath);
  });
}

/* ── 404 ── */
app.use((_req, res) => {
  res.status(404).json({
    success: false,
    message: "Endpoint no encontrado",
    code:    "NOT_FOUND",
  });
});

/* ── Error handler global ── */
app.use(errorHandler);

/* ── Iniciar servidor ── */
if (require.main === module) {
  app.listen(PORT, async () => {
    const log = require("./middleware/logger");
    log.info("server", `SICOPS API corriendo en http://localhost:${PORT}`);
    log.info("server", `Entorno: ${process.env.NODE_ENV}`);
    initCron();

    const { testConnection, inicializarDB } = require("./config/pg");
    const ok = await testConnection();
    if (ok) await inicializarDB();
  });
}

module.exports = app; // para tests
