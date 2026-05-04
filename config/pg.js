/**
 * config/pg.js
 * Pool de conexiones PostgreSQL / PostGIS para sig_sobse.
 *
 * Expone:
 *   pool             → pool de conexiones listo para usar
 *   testConnection() → valida la conexión al iniciar el servidor
 *   inicializarDB()  → crea tabla auditoria y función snapshot si no existen
 *   query(sql, params) → helper para consultas directas
 */

const { Pool } = require("pg");
const logger   = require("../middleware/logger");

const SCHEMA = process.env.DB_SCHEMA || "sig_sobse";

/* ── Configuración del pool ── Render usa DATABASE_URL; local usa variables individuales ── */
const poolConfig = process.env.DATABASE_URL
  ? {
      connectionString: process.env.DATABASE_URL,
      ssl: { rejectUnauthorized: false },
      max:                     parseInt(process.env.DB_POOL_MAX   || "10", 10),
      idleTimeoutMillis:       30_000,
      connectionTimeoutMillis: parseInt(process.env.DB_TIMEOUT_MS || "8000", 10),
      options: `-c search_path=${SCHEMA},public`,
    }
  : {
      host:     process.env.DB_HOST     || "localhost",
      port:     parseInt(process.env.DB_PORT || "5432", 10),
      database: process.env.DB_NAME     || "sig_sobse",
      user:     process.env.DB_USER     || "postgres",
      password: process.env.DB_PASSWORD || "",
      ssl:      process.env.DB_SSL === "true" ? { rejectUnauthorized: false } : false,
      max:                     parseInt(process.env.DB_POOL_MAX   || "10", 10),
      idleTimeoutMillis:       30_000,
      connectionTimeoutMillis: parseInt(process.env.DB_TIMEOUT_MS || "8000", 10),
      options: `-c search_path=${SCHEMA},public`,
    };

const pool = new Pool(poolConfig);

/* ── Errores inesperados del pool (cliente ya liberado) ── */
pool.on("error", (err) => {
  logger.error("pg-pool", `Error inesperado en cliente idle: ${err.message}`);
});

/* ── Helper query ── */
async function query(sql, params = []) {
  const client = await pool.connect();
  try {
    return await client.query(sql, params);
  } finally {
    client.release();
  }
}

/**
 * Verifica la conexión al iniciar el servidor.
 * @returns {Promise<boolean>}
 */
async function testConnection() {
  try {
    const res = await query(`
      SELECT
        NOW()              AS ahora,
        current_database() AS base_datos,
        current_schema()   AS esquema,
        version()          AS version_pg
    `);
    const { ahora, base_datos, esquema, version_pg } = res.rows[0];
    const pgVersion = version_pg.split(" ").slice(0, 2).join(" ");
    logger.info("pg", `✓ Conectado — ${base_datos}/${esquema} — ${pgVersion} — ${ahora}`);
    return true;
  } catch (err) {
    const target = process.env.DATABASE_URL
      ? "DATABASE_URL"
      : `${process.env.DB_HOST}:${process.env.DB_PORT}`;
    logger.error("pg", `✗ No se pudo conectar a PostgreSQL (${target}): ${err.message}`);
    return false;
  }
}

/**
 * Devuelve todas las tablas del schema sig_sobse.
 * @returns {Promise<string[]>}
 */
async function listarTablas() {
  const res = await query(`
    SELECT table_name
    FROM information_schema.tables
    WHERE table_schema = $1
      AND table_type   = 'BASE TABLE'
      AND table_name NOT IN ('spatial_ref_sys', 'geometry_columns', 'geography_columns')
    ORDER BY table_name
  `, [SCHEMA]);
  return res.rows.map((r) => r.table_name);
}

/**
 * Devuelve columnas de una tabla con su tipo de dato.
 * @param {string} tabla
 * @returns {Promise<{ column_name: string, data_type: string }[]>}
 */
async function columnasDe(tabla) {
  const res = await query(`
    SELECT column_name, data_type, udt_name
    FROM information_schema.columns
    WHERE table_schema = $1
      AND table_name   = $2
    ORDER BY ordinal_position
  `, [SCHEMA, tabla]);
  return res.rows;
}

/**
 * Crea la tabla auditoria y la función generar_snapshot_semanal si no existen.
 * Se ejecuta al arrancar el servidor.
 */
async function inicializarDB() {
  try {
    await query(`
      CREATE TABLE IF NOT EXISTS ${SCHEMA}.auditoria (
        id                  SERIAL PRIMARY KEY,
        timestamp           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        usuario             TEXT,
        tabla               TEXT,
        obra_id             INTEGER,
        porcentaje_anterior NUMERIC(6,2),
        porcentaje_nuevo    NUMERIC(6,2),
        delta               NUMERIC(6,2),
        motivo              TEXT,
        ip                  TEXT
      )
    `);

    await query(`
      CREATE TABLE IF NOT EXISTS ${SCHEMA}.snapshots_semanales (
        id                SERIAL PRIMARY KEY,
        semana            TEXT NOT NULL,
        tabla             TEXT NOT NULL,
        obra_id           INTEGER,
        nombre_sitio      TEXT,
        avance_real       NUMERIC(6,2),
        estatus           TEXT,
        direccion_general TEXT,
        programa          TEXT,
        captured_at       TIMESTAMPTZ DEFAULT NOW()
      )
    `);

    await query(`
      CREATE OR REPLACE FUNCTION ${SCHEMA}.generar_snapshot_semanal()
      RETURNS void
      LANGUAGE plpgsql
      AS $func$
      DECLARE
        v_semana TEXT;
        v_tabla  TEXT;
        v_sql    TEXT;
      BEGIN
        v_semana := TO_CHAR(NOW(), 'IYYY-"W"IW');

        FOR v_tabla IN
          SELECT table_name
          FROM information_schema.tables
          WHERE table_schema = '${SCHEMA}'
            AND table_type   = 'BASE TABLE'
            AND table_name NOT IN ('auditoria','snapshots_semanales','spatial_ref_sys',
                                   'geometry_columns','geography_columns')
        LOOP
          BEGIN
            v_sql := FORMAT(
              'INSERT INTO ${SCHEMA}.snapshots_semanales
                 (semana, tabla, obra_id, nombre_sitio, avance_real, estatus, direccion_general, programa)
               SELECT %L, %L, id,
                      "NOMBRE DEL SITIO INTERVENIDO",
                      "AVANCE REAL",
                      "ESTATUS",
                      "DIRECCION GENERAL",
                      "PROGRAMA"
               FROM ${SCHEMA}.%I
               WHERE NOT EXISTS (
                 SELECT 1 FROM ${SCHEMA}.snapshots_semanales s
                 WHERE s.semana = %L AND s.tabla = %L AND s.obra_id = id
               )',
              v_semana, v_tabla, v_tabla, v_semana, v_tabla
            );
            EXECUTE v_sql;
          EXCEPTION WHEN OTHERS THEN
            NULL;
          END;
        END LOOP;
      END;
      $func$
    `);

    logger.info("pg", "Base de datos inicializada: auditoria, snapshots_semanales, generar_snapshot_semanal ✓");
  } catch (err) {
    logger.error("pg", `Error en inicializarDB: ${err.message}`);
  }
}

module.exports = { pool, query, testConnection, inicializarDB, listarTablas, columnasDe, SCHEMA };
