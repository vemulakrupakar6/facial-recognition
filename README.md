# Face Recognition Attendance — local research demo

Folders: `backend/`, `web/`, `python-fastapi/`, and `mobile/` (placeholder).

## Scope / limitations
- Demonstrates enrollment, `buffalo_l` recognition, both 1:1 and 1:N login, second-factor PIN, and check-in/out.
- This is **not production-grade**: no vetted liveness or presentation-attack defense, no calibrated model thresholds, no employee-eligibility verification, no formal biometric evaluation, no account recovery or key rotation.
- Do **not** deploy with real employees, official payroll or consequential access decisions. Use consenting research participants only. Public InsightFace pretrained weights require separate commercial licensing.
- The sample similarity thresholds in backend/.env.example are experimental heuristics, not validated accuracy claims.
- Browser camera requires localhost or HTTPS.

## Phase 1 — PostgreSQL and backend
1. Install Node.js supported by the chosen Vite release and PostgreSQL 18. Use PostgreSQL `psql` or pgAdmin to create an application role and a database named `face_attendance` owned by that role.
2. If needed, copy `backend/.env.example` to `backend/.env`. Set `DATABASE_URL` to connect as the application role, or set `DB_NAME`, `DB_USER`, and `DB_PASSWORD` with optional `DB_HOST` and `DB_PORT`. If all three required `DB_*` settings are set, they take precedence over `DATABASE_URL`. Generate the application secrets and use the same `AI_TOKEN` in Python.
3. From `backend`, run `npm install` and `npm run db:setup` to apply `sql/schema.sql` to the configured database.
4. From `backend`, run `npm run dev`.

## Phase 3 — Python AI service
1. From `python-fastapi`, run `py -3.10 -m venv .venv` if you have Python 3.10, or `py -3.11 -m venv .venv` if you have Python 3.11. Use `py -0p` to list the versions registered with the Windows launcher.
2. Install the dependencies with `.\.venv\Scripts\python.exe -m pip install -r requirements.txt`.
3. Start the service from `python-fastapi` with `.\run.ps1`. The launcher reads `AI_TOKEN` from `backend/.env` after the backend npm dependencies are installed. If you set `$env:AI_TOKEN` in PowerShell, the launcher uses that value. Use the same value for Express and FastAPI, and restart them after changing it.

   If PowerShell blocks `run.ps1`, run these commands directly from `python-fastapi`.

   ```powershell
   $env:AI_TOKEN = node -p "require('../backend/node_modules/dotenv').parse(require('node:fs').readFileSync('../backend/.env')).AI_TOKEN ?? ''"
   .\.venv\Scripts\python.exe -m uvicorn app.main:api --host 127.0.0.1 --port 8000
   ```

4. First real face request will download the pretrained `buffalo_l` package if necessary. Requires an internet connection and acceptance of applicable license terms.

## Phase 3 — React web
1. In `web`, `npm install`.
2. Copy `web/.env.example` to `web/.env` (optional: default URL already present).
3. Run `npm run dev`, then open http://localhost:5173.

## Phase mapping
1. Project folders + PostgreSQL (schema.sql).
2. Express routes, validation, employee schema (backend/src/server.ts).
3. React welcome + registration + webcam enrollment + buffalo_l (web, python-fastapi).
4. 1:N direct identification + 1:1 ID verification (both services and login page).
5. PIN authentication + attendance dashboard (backend, web).
6. Check-in, checkout, attendance history (backend, web).

## Quick flow
Welcome → Enroll → enter name/mobile/email and consent → capture 3 images → set 6+ digit PIN → Login → direct face scan (or ID+face) → PIN → Dashboard → Check In/Out and history.

## Known design limitations for further engineering
- One enrollment session has a 30-minute expiry; images should be captured promptly.
- Duplicate email/mobile returns a conflict. There is no self-service account recovery in this version.
- Each new login fetches and decrypts the active gallery from PostgreSQL. This is fine for a small experimental gallery but not an optimized production architecture.
- Images are held in process memory for recognition and are not intentionally stored, but no full security or logging review has been conducted.
- Check-in is separate from login; anyone who can log in during the demo can press Check In. Worksite/device authorization must be added before operational deployment.
- Session cookies are Secure only when NODE_ENV=production; serve HTTPS in that setting. Protect against CSRF and implement revocable sessions for production.
- The date calculation is fixed to Asia/Kolkata. Add configurable shifts and timezone rules for production.
- Add test suites, liveness/PAD, real quality calibration, enrollment protection, consent withdrawal, model licensing, key management, privacy review, and administrative audit mechanisms before any real-world rollout.
