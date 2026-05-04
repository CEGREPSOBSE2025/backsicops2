/**
 * controllers/obrasUpdateCtrl.js
 * Backend PostgreSQL para SICOPS — actualización de avance en tiempo real.
 *
 * Endpoints:
 *   PUT  /api/obras/update          → actualizarObra    (sistema externo)
 *   GET  /api/obras?tabla=xxx       → listarObrasTabla
 *   POST /api/obras/:id/editar      → iniciarEdicionPg  (paso 0 — genera cambio_id)
 *   POST /api/obras/:id/confirmar/step1 → confirmarStep1Pg
 *   POST /api/obras/:id/confirmar/step2 → confirmarStep2Pg
 */

const { randomUUID } = require("crypto");
const { query, listarTablas, columnasDe, SCHEMA } = require("../config/pg");
const logger = require("../middleware/logger");

/* ── Utilidades de identifiers seguros ── */
function qid(identifier) {
  return `"${String(identifier).replace(/"/g, '""')}"`;
}

function calcularEstatus(avance) {
  const n = Number(avance);
  if (n === 0)   return "SIN INICIAR";
  if (n < 100)   return "EN PROCESO";
  return "TERMINADO";
}

function getIp(req) {
  const raw = req.headers["x-forwarded-for"] || req.socket?.remoteAddress || "unknown";
  return Array.isArray(raw) ? raw[0] : String(raw).split(",")[0].trim();
}

/* ── Cache de tablas válidas (5 min TTL) ── */
let _tablasCache = null;
let _tablasCacheTs = 0;
const TABLAS_TTL = 5 * 60 * 1000;

async function obtenerTablasValidas() {
  if (_tablasCache && Date.now() - _tablasCacheTs < TABLAS_TTL) return _tablasCache;
  const tablas = await listarTablas();
  _tablasCache = new Set(tablas);
  _tablasCacheTs = Date.now();
  return _tablasCache;
}

/* ── Store en memoria para el flujo de 3 pasos (TTL 10 min) ── */
const cambiosPendientes = new Map();
const TTL_PENDIENTE = 10 * 60 * 1000;

function limpiarCambiosExpirados() {
  const ahora = Date.now();
  for (const [id, c] of cambiosPendientes.entries()) {
    if (ahora - c.creado > TTL_PENDIENTE) cambiosPendientes.delete(id);
  }
}

/* ─────────────────────────────────────────────────────────────
   PUT /api/obras/update
   Actualización directa desde sistema externo.
   Body: { tabla, id, nombre, avance, usuario, motivo }
───────────────────────────────────────────────────────────── */
async function actualizarObra(req, res) {
  const { tabla, id, nombre, avance, usuario, motivo } = req.body;
  const ip = getIp(req);

  /* ── 1. Validar campos obligatorios ── */
  if (!tabla || id === undefined || id === null || !nombre) {
    return res.status(400).json({
      success: false,
      message: "tabla, id y nombre son requeridos.",
      code: "MISSING_FIELDS",
    });
  }

  const avanceNum = Number(avance);
  if (Number.isNaN(avanceNum) || avanceNum < 0 || avanceNum > 100) {
    return res.status(400).json({
      success: false,
      message: "avance debe ser un número entre 0 y 100.",
      code: "INVALID_AVANCE",
    });
  }

  try {
    /* ── 2. Validar tabla contra lista blanca de pg_tables ── */
    const tablasValidas = await obtenerTablasValidas();
    if (!tablasValidas.has(tabla)) {
      return res.status(400).json({
        success: false,
        message: `La tabla "${tabla}" no existe en el esquema ${SCHEMA}.`,
        code: "TABLA_INVALIDA",
      });
    }

    /* ── 3. Buscar obra con doble validación: id + nombre ── */
    const findRes = await query(
      `SELECT id, "AVANCE REAL" AS avance_actual
       FROM ${qid(SCHEMA)}.${qid(tabla)}
       WHERE id = $1
         AND "NOMBRE DEL SITIO INTERVENIDO" = $2`,
      [id, nombre]
    );

    if (findRes.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: "Obra no encontrada o los datos (id + nombre) no coinciden.",
        code: "NOT_FOUND",
      });
    }

    /* ── 4. Obtener avance actual ── */
    const avanceActual = Number(findRes.rows[0].avance_actual) || 0;

    /* ── 5. Validar que el avance no disminuya ni sea igual ── */
    if (avanceNum < avanceActual) {
      return res.status(400).json({
        success: false,
        message: `No se puede reducir el avance. Actual: ${avanceActual}%, Nuevo: ${avanceNum}%.`,
        code: "AVANCE_REDUCCION",
        avance_actual: avanceActual,
      });
    }
    if (avanceNum === avanceActual) {
      return res.status(400).json({
        success: false,
        message: `El avance ya está en ${avanceActual}%. No hay cambios que guardar.`,
        code: "AVANCE_IGUAL",
      });
    }

    /* ── 6. Calcular estatus ── */
    const estatusNuevo = calcularEstatus(avanceNum);
    const delta = +(avanceNum - avanceActual).toFixed(2);
    const usuarioAudit = usuario || req.user?.email || "sistema";

    /* ── 7. Ejecutar UPDATE ── */
    await query(
      `UPDATE ${qid(SCHEMA)}.${qid(tabla)}
       SET
         "AVANCE REAL"          = $1,
         "ESTATUS"              = $2,
         "FECHA ACTUALIZACION"  = NOW(),
         "USUARIO ACTUALIZACION"= $3
       WHERE id = $4`,
      [avanceNum, estatusNuevo, usuarioAudit, id]
    );

    /* ── 8. Insertar auditoría ── */
    await query(
      `INSERT INTO ${qid(SCHEMA)}.auditoria
         (usuario, tabla, obra_id, porcentaje_anterior, porcentaje_nuevo, delta, motivo, ip)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [usuarioAudit, tabla, id, avanceActual, avanceNum, delta, motivo || null, ip]
    );

    logger.info(
      "obras-update",
      `id=${id} [${tabla}] ${avanceActual}%→${avanceNum}% (${estatusNuevo}) por ${usuarioAudit}`
    );

    /* ── 9. Respuesta ── */
    return res.json({
      success: true,
      porcentaje_anterior: avanceActual,
      porcentaje_nuevo: avanceNum,
      delta,
      estatus_nuevo: estatusNuevo,
    });
  } catch (err) {
    logger.error("obras-update", `Error: ${err.message}`);
    return res.status(500).json({
      success: false,
      message: "Error interno al actualizar la obra.",
      detail: err.message,
    });
  }
}

/* ─────────────────────────────────────────────────────────────
   GET /api/obras?tabla=xxx
   Devuelve todos los registros de la tabla indicada.
   Excluye columnas de geometría.
───────────────────────────────────────────────────────────── */
async function listarObrasTabla(req, res, next) {
  const { tabla } = req.query;

  /* Sin ?tabla, pasar al siguiente handler (JSON) */
  if (!tabla) return next();

  try {
    const tablasValidas = await obtenerTablasValidas();
    if (!tablasValidas.has(tabla)) {
      return res.status(400).json({
        success: false,
        message: `La tabla "${tabla}" no existe en el esquema ${SCHEMA}.`,
        code: "TABLA_INVALIDA",
      });
    }

    /* Construir SELECT con columnas no-geométricas */
    const columnas = await columnasDe(tabla);
    const GEOM_TYPES = new Set(["geometry", "geography", "raster"]);
    const colsSelect = columnas
      .filter((c) => !GEOM_TYPES.has(c.udt_name) && !GEOM_TYPES.has(c.data_type))
      .map((c) => qid(c.column_name))
      .join(", ");

    const result = await query(
      `SELECT ${colsSelect} FROM ${qid(SCHEMA)}.${qid(tabla)} ORDER BY id`
    );

    logger.info("obras-list", `${tabla}: ${result.rows.length} registros`);

    return res.json({
      success: true,
      tabla,
      total: result.rows.length,
      data: result.rows,
    });
  } catch (err) {
    logger.error("obras-list", `Error tabla ${tabla}: ${err.message}`);
    return res.status(500).json({
      success: false,
      message: "Error al consultar la tabla.",
      detail: err.message,
    });
  }
}

/* ─────────────────────────────────────────────────────────────
   POST /api/obras/:id/editar   (paso 0)
   Body: { tabla, porcentaje_nuevo, motivo }
   Responde con cambio_id (UUID) válido 10 min.
───────────────────────────────────────────────────────────── */
async function iniciarEdicionPg(req, res) {
  limpiarCambiosExpirados();

  const id = parseInt(req.params.id, 10);
  const { tabla, porcentaje_nuevo, motivo } = req.body;
  const usuario = req.user?.email || req.user?.username || "anon";

  if (!tabla || isNaN(id)) {
    return res.status(400).json({
      success: false,
      message: "tabla y un id numérico son requeridos.",
      code: "MISSING_FIELDS",
    });
  }

  const nuevo = Number(porcentaje_nuevo);
  if (Number.isNaN(nuevo) || nuevo < 0 || nuevo > 100) {
    return res.status(400).json({
      success: false,
      message: "porcentaje_nuevo debe estar entre 0 y 100.",
      code: "INVALID_AVANCE",
    });
  }

  try {
    /* Validar tabla */
    const tablasValidas = await obtenerTablasValidas();
    if (!tablasValidas.has(tabla)) {
      return res.status(400).json({
        success: false,
        message: `La tabla "${tabla}" no existe en el esquema ${SCHEMA}.`,
        code: "TABLA_INVALIDA",
      });
    }

    /* Buscar obra */
    const findRes = await query(
      `SELECT id, "AVANCE REAL" AS avance_actual, "NOMBRE DEL SITIO INTERVENIDO" AS nombre
       FROM ${qid(SCHEMA)}.${qid(tabla)}
       WHERE id = $1`,
      [id]
    );

    if (findRes.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: "Obra no encontrada.",
        code: "NOT_FOUND",
      });
    }

    const anterior = Number(findRes.rows[0].avance_actual) || 0;
    const nombreObra = findRes.rows[0].nombre || "";
    const delta = +(nuevo - anterior).toFixed(2);

    /* Validar delta */
    if (nuevo < anterior) {
      return res.status(400).json({
        success: false,
        message: `No se puede reducir el avance. Actual: ${anterior}%, Nuevo: ${nuevo}%.`,
        code: "AVANCE_REDUCCION",
        delta,
      });
    }
    if (nuevo === anterior) {
      return res.status(400).json({
        success: false,
        message: `El avance ya está en ${anterior}%. No hay cambios.`,
        code: "AVANCE_IGUAL",
        delta,
      });
    }

    /* Guardar cambio pendiente */
    const cambioId = randomUUID();
    cambiosPendientes.set(cambioId, {
      cambioId,
      obraId: id,
      tabla,
      nombreObra,
      anterior,
      nuevo,
      delta,
      motivo: motivo || "",
      usuario,
      creado: Date.now(),
      paso: 1,
    });

    logger.info("obras-editar", `Pendiente id=${id} [${tabla}] ${anterior}%→${nuevo}% uuid=${cambioId}`);

    return res.json({
      success: true,
      message: "Cambio pendiente de confirmación. TTL: 10 minutos.",
      cambio_id: cambioId,
      anterior,
      nuevo,
      delta,
      obra: { id, nombre: nombreObra, tabla },
    });
  } catch (err) {
    logger.error("obras-editar", `Error: ${err.message}`);
    return res.status(500).json({ success: false, message: "Error interno.", detail: err.message });
  }
}

/* ─────────────────────────────────────────────────────────────
   POST /api/obras/:id/confirmar/step1
   Body: { cambio_id }
   Verifica cambio_id y solicita código verbal.
───────────────────────────────────────────────────────────── */
function confirmarStep1Pg(req, res) {
  const { cambio_id } = req.body;

  if (!cambio_id) {
    return res.status(400).json({
      success: false,
      message: "cambio_id es requerido.",
      code: "MISSING_CAMBIO_ID",
    });
  }

  const cambio = cambiosPendientes.get(cambio_id);
  if (!cambio || Date.now() - cambio.creado > TTL_PENDIENTE) {
    cambiosPendientes.delete(cambio_id);
    return res.status(400).json({
      success: false,
      message: "Cambio no encontrado o expirado (TTL 10 min).",
      code: "CAMBIO_EXPIRADO",
    });
  }

  /* Avanzar a paso 2 */
  cambio.paso = 2;

  return res.json({
    success: true,
    paso: "requiere_verificacion",
    message: 'Para confirmar, envíe el campo codigo_verbal con el valor exacto: "CONFIRMO"',
    cambio_id,
    resumen: {
      obra_id: cambio.obraId,
      tabla:   cambio.tabla,
      nombre:  cambio.nombreObra,
      anterior: cambio.anterior,
      nuevo:    cambio.nuevo,
      delta:    cambio.delta,
    },
    expira_en: Math.max(0, Math.round((TTL_PENDIENTE - (Date.now() - cambio.creado)) / 1000)),
  });
}

/* ─────────────────────────────────────────────────────────────
   POST /api/obras/:id/confirmar/step2
   Body: { cambio_id, codigo_verbal }
   Aplica el cambio en PostgreSQL y registra auditoría.
───────────────────────────────────────────────────────────── */
async function confirmarStep2Pg(req, res) {
  const { cambio_id, codigo_verbal } = req.body;
  const ip = getIp(req);

  if (!cambio_id) {
    return res.status(400).json({
      success: false,
      message: "cambio_id es requerido.",
      code: "MISSING_CAMBIO_ID",
    });
  }

  if (!codigo_verbal || codigo_verbal.trim().toUpperCase() !== "CONFIRMO") {
    return res.status(400).json({
      success: false,
      message: 'El código verbal debe ser exactamente "CONFIRMO".',
      code: "CODIGO_INVALIDO",
    });
  }

  const cambio = cambiosPendientes.get(cambio_id);
  if (!cambio || Date.now() - cambio.creado > TTL_PENDIENTE) {
    cambiosPendientes.delete(cambio_id);
    return res.status(400).json({
      success: false,
      message: "Cambio no encontrado o expirado.",
      code: "CAMBIO_EXPIRADO",
    });
  }

  if (cambio.paso !== 2) {
    return res.status(400).json({
      success: false,
      message: "Debe completar el step1 antes del step2.",
      code: "PASO_INCORRECTO",
    });
  }

  try {
    const estatusNuevo = calcularEstatus(cambio.nuevo);

    /* UPDATE en PostgreSQL */
    const updateRes = await query(
      `UPDATE ${qid(SCHEMA)}.${qid(cambio.tabla)}
       SET
         "AVANCE REAL"          = $1,
         "ESTATUS"              = $2,
         "FECHA ACTUALIZACION"  = NOW(),
         "USUARIO ACTUALIZACION"= $3
       WHERE id = $4
       RETURNING id, "AVANCE REAL" AS avance_nuevo, "ESTATUS" AS estatus`,
      [cambio.nuevo, estatusNuevo, cambio.usuario, cambio.obraId]
    );

    if (updateRes.rows.length === 0) {
      cambiosPendientes.delete(cambio_id);
      return res.status(404).json({
        success: false,
        message: "Obra no encontrada al aplicar el cambio.",
        code: "NOT_FOUND",
      });
    }

    /* Insertar auditoría */
    await query(
      `INSERT INTO ${qid(SCHEMA)}.auditoria
         (usuario, tabla, obra_id, porcentaje_anterior, porcentaje_nuevo, delta, motivo, ip)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [cambio.usuario, cambio.tabla, cambio.obraId,
       cambio.anterior, cambio.nuevo, cambio.delta,
       cambio.motivo || null, ip]
    );

    cambiosPendientes.delete(cambio_id);

    logger.info(
      "obras-confirmar",
      `Confirmado id=${cambio.obraId} [${cambio.tabla}] ${cambio.anterior}%→${cambio.nuevo}% por ${cambio.usuario}`
    );

    return res.json({
      success: true,
      message: "Cambio guardado correctamente.",
      obra: {
        id:       cambio.obraId,
        tabla:    cambio.tabla,
        nombre:   cambio.nombreObra,
        anterior: cambio.anterior,
        nuevo:    cambio.nuevo,
        delta:    cambio.delta,
        estatus:  estatusNuevo,
      },
    });
  } catch (err) {
    logger.error("obras-confirmar", `Error: ${err.message}`);
    return res.status(500).json({ success: false, message: "Error interno.", detail: err.message });
  }
}

module.exports = {
  actualizarObra,
  listarObrasTabla,
  iniciarEdicionPg,
  confirmarStep1Pg,
  confirmarStep2Pg,
};
