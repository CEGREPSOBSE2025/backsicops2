# Deploy Backend en Render (SICOPS)

## 1) Sube este backend a un repo GitHub

Render despliega desde GitHub/GitLab/Bitbucket.

## 2) Crear servicio Web en Render

1. En Render: `New` -> `Blueprint`.
2. Conecta tu repo y selecciona la rama.
3. Render detectará `render.yaml` y creará el servicio `sicops-backend`.

También puedes crear `Web Service` manual y usar:
- Build Command: `npm install`
- Start Command: `npm start`
- Health Check Path: `/health`

## 3) Variables de entorno en Render

Usa como base `.env.example` y carga estas variables:

- `NODE_ENV=production`
- `JWT_SECRET=<secreto-largo>`
- `JWT_EXPIRES_IN=8h`
- `CORS_ORIGIN=https://tu-front.onrender.com`
- `DATABASE_URL=<connection-string-postgres>`
- `DB_SCHEMA=sig_sobse`
- `DB_POOL_MAX=10`
- `DB_TIMEOUT_MS=8000`
- `HORA_CIERRE=12`
- `HORA_APERTURA=0`

## 4) Verifica backend

Cuando termine el deploy:

- `https://TU-BACKEND.onrender.com/health`

Debe responder con `success: true`.

## 5) Conectar frontend

En tu frontend define la URL base del API, por ejemplo:

- `VITE_API_URL=https://TU-BACKEND.onrender.com/api`

Si usas React sin Vite, usa el env correspondiente (`REACT_APP_API_URL`).

## 6) CORS

Este backend ya acepta orígenes por `CORS_ORIGIN`.

- Un dominio: `https://tu-front.onrender.com`
- Varios dominios: `https://tu-front.onrender.com,https://tudominio.com`
