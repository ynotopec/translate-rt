# translate-rt

Minimal real-time translation stack:

* a Flask frontend served by `app.py`;
* a FastAPI backend in `api-translate-rt/` for transcription, translation, diarization, and TTS proxying;
* idempotent `uv` install/run scripts that use `~/venv/<basename project dir>`.

## Requirements

* Python 3.12 (tested)
* `uv` (installed automatically by `install.sh` when missing)
* `ffmpeg` on `PATH` for audio conversion/provider compatibility
* API tokens configured in `.env`

The project is CPU-safe by default and does not pin CUDA libraries, so the same scripts are compatible with GPU hosts such as H100/DGX Spark when your upstream providers or local extensions use those accelerators.

Translation is bidirectional between the selected primary and destination
languages: speech in the primary language is translated to the destination,
and speech in any other language is translated to the primary.
Speech in an unidentified language also uses the primary. Display and
TTS use the same translation; if it is missing, the original text is displayed.

## Conversation mode

Choose the two languages and start the microphone. The arrows swap the pair.
The browser remembers both languages and the automatic speech preference.
Speaker recognition is enabled by default when configured. The browser ignores
segments flagged as noise by this service. Automatic speech starts off for new
users. Individual messages can be copied or played on demand. The browser requests
mono capture, echo cancellation, noise suppression and automatic gain control,
as in [echo-cancel.html](https://github.com/ynotopec/api-realtime-ai/blob/main/external-test/echo-cancel.html).
Check the browser console for `[translate-rt] microphone` to see the settings
reported by the browser. An undefined value means the setting was not reported.

Playback keeps capture active by default. Microphone activity does not change
the playback volume. Duplex playback decodes the TTS response into an AudioBuffer
and plays it through the same AudioContext used by the microphone analyser.
The analyser output is muted. Only the original microphone track is recorded.
If decoding fails, a media element feeds the same audio context.
Echo cancellation varies by browser, device and volume.
During overlapping speech, a normalized match to the spoken text or an
excerpt of at least 12 characters is marked “Écho possible”. It remains
visible and exportable, with manual translation available. This heuristic
may flag real repetitions or miss an inaccurate transcript.

If you hear feedback, stop recording and enable “Mettre le micro en pause”
in Options. This preference is saved locally. Automatic playback then waits for a quiet
clip with no pending fragment. Manual replay remains immediate. Playback
pauses capture and the 1.5 s continuation window only in this mode.
Waiting for synthesis never pauses capture. Stop closes the microphone immediately. Only pending audio uploads delay a new session.

Options include larger text, hidden originals, a face-to-face view that rotates
messages going to the second language, export and clear. The view retains
300 messages and the in-memory JSON export retains the latest 5,000 across
recording sessions until cleared or reloaded. Export before reaching that limit.
When reading older messages, use the jump button to follow the conversation again.

The browser requests mono audio at the device’s default capture rate and prefers Opus at
32 kbps. Actual settings depend on the browser and device. Segments close
after 700 ms of detected silence (minimum segment 1 s) or 6.5 s from
the onset of the first confirmed speech in the clip. Leading silence does
not count against that speech window. Idle clips rotate after 6.5 s unless
speech is starting. Total capture time per clip is capped at 13 s.
Stop also sends shorter voice-qualified clips. Two uploads can run concurrently.
At eight outstanding segments (including results waiting for earlier ones),
capture stops with a warning and the queue drains in order.

Each accepted transcript appears immediately, even when originals are hidden.
After a forced cut without final punctuation, a trailing comma or similar
punctuation, or certain unfinished expressions in French, English or Spanish,
the browser marks only the last fragment “Suite attendue…”. Complete sentences
go straight to translation. If speech resumes within 1.5 s of the last voice
activity, the browser waits for the next transcript and joins it to that row
before translation and playback. The language must match. A change of speaker ID normally
ends the fragment, except for strong grammatical links such as “si vous” +
“êtes disponible”. A merged row then shows both labels in the UI and export
(“?” for a missing ID). Silence, a language change, noise,
an upload error or the end of recording releases the fragment. Each fragment
can wait for at most one more clip. These local heuristics may miss a split
or join distinct utterances, especially without speaker identification.

The browser translates text separately, one request at a time (six waiting
segments maximum). After a failure or a 12-second browser timeout, automatic
translation pauses for 15 seconds. The next new segment after that interval
tries again. Skipped and failed segments keep their original text. Use
**Traduire** on a message to retry only that text, even during the pause.
Manual retries do not trigger automatic playback. Export captures the current
state, including originals for any unfinished translations.

**Rollout:** update the API first. The browser sends multipart fields
`conversation=true`, `transcribe_only=true` and `diarize=true` by default. Unchecking the speaker
option before recording sends `diarize=false`.
Conversation mode accepts nonempty short clips below the legacy 16,000-byte
threshold. With `transcribe_only=true`, /upload skips translation entirely. Two-letter ASR
language codes take priority over text detection in this mode. Existing clients
omitting the flags retain the original filter, translations and diarization.
A legacy backend may silently ignore short low-bitrate recordings.

For disconnected installations, copy the contents of the official
`@gouvfr/dsfr@1.11.2` distribution's `dist/` directory (including fonts and
artwork) to `static/dsfr/` before building or mount it read-only there.
Flask uses local CSS when `static/dsfr/dsfr.min.css` exists. Otherwise the
pinned CDN stylesheet is used. Interactive controls require no DSFR JavaScript.

## Quick start

```bash
cp .env.example .env
cp api-translate-rt/.env.example api-translate-rt/.env
$EDITOR .env api-translate-rt/.env
./install.sh
source ./run.sh 0.0.0.0 5000
```

Start the API in another shell:

```bash
cd api-translate-rt
./install.sh
source ./run.sh 0.0.0.0 8080
```

`run.sh [IP] [PORT]` is systemd-compatible: execute it directly from an `ExecStart=` command, or source it during interactive development. The virtual environment path is always `~/venv/<basename project dir>` unless you override `VENV_DIR`.

## Environment

Copy `.env.example` to `.env` for the frontend/runtime defaults and `api-translate-rt/.env.example` to `api-translate-rt/.env` for the backend. Only important variables are shown; optional/default variables are commented with `#`.

Most deployments need:

```bash
AUDIO_API_KEY=...
OPENAI_API_KEY=...
OPENAI_API_SCHEME=https
OPENAI_API_HOST=api.openai.com
OPENAI_API_BASE=${OPENAI_API_SCHEME}://${OPENAI_API_HOST}/v1
#OPENAI_API_MODEL=gpt-4o-mini
#TRANSLATE_RT_API_TOKEN=change-me
TRANSLATE_RT_API_SCHEME=https
TRANSLATE_RT_API_HOST=api.example.com
TRANSLATE_RT_API_BASE=${TRANSLATE_RT_API_SCHEME}://${TRANSLATE_RT_API_HOST}
```

Set `TRANSLATE_RT_API_TOKEN` to require `Authorization: Bearer <token>` on backend API routes. Flask uses `TRANSLATE_RT_API_BASE` server-side; browser requests stay on the frontend origin.

## Popular API endpoints

Backend endpoints:

* `GET /healthz`
* `POST /upload` — `multipart/form-data` audio upload for transcription and translation
* `POST /translate-text` — JSON text translation helper
* `POST /tts-proxy` — JSON TTS proxy returning audio bytes

The translation provider is called through the popular OpenAI-compatible Chat Completions API at `${OPENAI_API_BASE}/chat/completions`.

## Systemd examples

Frontend:

```ini
[Service]
WorkingDirectory=/opt/translate-rt
ExecStart=/bin/bash -lc './run.sh 0.0.0.0 5000'
Restart=always
```

Backend:

```ini
[Service]
WorkingDirectory=/opt/translate-rt/api-translate-rt
ExecStart=/bin/bash -lc './run.sh 0.0.0.0 8080'
Restart=always
```

## Security and deployment

The bundled browser now calls `/api/upload`, `/api/translate-text` and `/api/tts-proxy` on **the Flask origin**.
Flask forwards the request and adds `TRANSLATE_RT_API_TOKEN` on the server; this token
is never delivered in HTML or JavaScript. Existing `TRANSLATE_RT_*_URL` overrides
still select the upstream destination, but the Flask host must now reach it.
For translation, set `TRANSLATE_RT_API_BASE` or the explicit endpoint
`TRANSLATE_RT_TRANSLATE_URL` on Flask.
Configure the same strong token in both services. Direct API clients continue to
use `Authorization: Bearer <token>` on the existing routes.

The frontend is public by default (FRONTEND_AUTH_MODE=none), including browser
calls to /api/*. Basic authentication and managed SSO via proxy mode are optional.
Keep the backend credentials server-side and the raw upstream ports private.
The `X-Translate-RT: 1` header and origin checks prevent browser cross-origin
submission; they do not authenticate a user or stop direct HTTP clients.
Do not enable cross-origin access on Flask. Behind a TLS-terminating proxy, set
`FRONTEND_PUBLIC_ORIGIN=https://your-public-host` to the exact external origin
(no path), preserve the Host header and restrict incoming hosts at the proxy.
Never trust arbitrary forwarded headers from the public network.

Defaults, configurable through environment variables:

| Setting | Default | Scope |
| --- | --- | --- |
| `MAX_REQUEST_BYTES` | 12582912 (12 MiB) | Flask and API request body |
| `MAX_AUDIO_BYTES` | 10485760 (10 MiB) | API uploaded audio |
| `MAX_CONCURRENT_REQUESTS` | 32 | API requests per worker |
| `MAX_REQUESTS_PER_MINUTE` | 1200 | API requests per worker, shared across clients |
| `PROXY_READ_TIMEOUT` | 120 seconds | Flask upstream read timeout |

API limits reject excess demand with 413/429, including bodies sent without
Content-Length. Health and documentation routes are exempt. Use the ingress for
shared quotas, per-user limits, connection limits and slow-upload timeouts across
workers/replicas. Text and TTS input are capped at 20,000 characters.

Translation caching has been removed: `MAX_CACHE_SIZE` no longer has an effect.
Repeated phrases now call the provider again. Application logs omit payloads and
provider error bodies. There is no application database or stored recording;
provider retention and infrastructure logs must be assessed separately. The browser
keeps transcript results in memory; downloaded exports remain on the user's device.

### Container (Python 3.12)

```bash
# Create api-translate-rt/.env from its example and set provider credentials.
export TRANSLATE_RT_API_TOKEN="$(python3 -c 'import secrets; print(secrets.token_urlsafe(32))')"
docker compose up --build
```

Set `FRONTEND_PUBLIC_ORIGIN` in the frontend service environment when using a
public HTTPS origin. Compose binds the frontend to localhost only and does not
publish the API. The image runs non-root, supports an arbitrary non-root UID and
uses read-only roots with temporary files in `/tmp`. The image has no embedded
credentials. Set memory/CPU limits in your deployment and use TLS at ingress.
No Kubernetes manifest or claim of production homologation is supplied.

### Verification

```bash
python -m pip install --require-hashes -r requirements.lock -r api-translate-rt/requirements.lock
python -m pip install pytest==9.1.1 httpx==0.28.1
python -m pytest -q api-translate-rt/tests
node --test tests/frontend.test.cjs
```

CI runs the Chromium conversation test on pull requests and pushes to main.
To run it locally, install FFmpeg with libopus and run the following from
the repository root with frontend auth disabled.
The test uses synthetic audio, real MediaRecorder, FFmpeg (libopus), Web Audio playback and mocked network responses.
It blocks external assets. Set `CHROMIUM_PATH` to use an existing executable.

```bash
python -m pip install playwright==1.56.0
python -m playwright install chromium
python tests/check_conversation.py
```

CI runs regression tests, basic Python lint, a dependency audit, Gitleaks and a
container build/Trivy scan. Enable the versioned local secret hook with
`pre-commit install` after installing pre-commit. Dependency lockfiles contain
hashes; refresh them deliberately with `uv pip compile --generate-hashes`.
The install scripts also consume these locks, while requirements.txt remains the
human-maintained constraint input.

The DSFR fixes are not a complete RGAA audit. The information sections in the UI
identify what the operator still needs to complete (editor, hosting, providers,
retention and rights contact); complete them before public use.

## Production hardening (follow-up to the audit)

**Public access is the default:** FRONTEND_AUTH_MODE=none serves the frontend
and its /api/* proxy without a login. No frontend username or password is required.
The shared backend API token stays on the server. Size, concurrency/rate limits,
origin checks and security headers still apply. No new Python dependency is needed.

For an optional password-protected instance, select FRONTEND_AUTH_MODE=basic
and generate a hash interactively inside the installed virtual environment:

```bash
python -c 'import getpass,shlex; from werkzeug.security import generate_password_hash; print("FRONTEND_AUTH_PASSWORD_HASH=" + shlex.quote(generate_password_hash(getpass.getpass("Password: "))))'
```

Only for Basic mode, copy the output into the frontend `.env` (preserve the quotes)
and set FRONTEND_AUTH_USER. Without those credentials, explicitly selected Basic
mode returns 503. The public configuration is:

```dotenv
FRONTEND_AUTH_MODE=none
FRONTEND_PUBLIC_ORIGIN=https://app.example.com
TRANSLATE_RT_API_BASE=https://api-app.example.com
```

Use the same `TRANSLATE_RT_API_TOKEN` in Flask and FastAPI. The browser calls
`app.example.com/api/*`; Flask calls `api-app.example.com` server-side. The
external frontend origin must be set explicitly when TLS is terminated upstream.
Compose now forwards that variable, including authentication settings, into Flask.
A blank origin falls back to the directly observed request origin; forwarded
headers are not trusted automatically. A 403 origin error describes which setting
to check. Restart/recreate services after changing their environment.

If SSO is desired, protect the entire frontend at the reverse proxy, set
`FRONTEND_AUTH_MODE=proxy` and ensure no direct path bypasses SSO. Public mode
intentionally lets visitors use transcription and TTS through Flask while keeping
the backend token out of the browser. Use the supplied Nginx/API limits to bound demand.

`run.sh` now launches Gunicorn and binds `127.0.0.1` by default. Explicit IP/port
arguments still work; use `0.0.0.0` only on an isolated container/private interface.
The Gunicorn worker timeout defaults to 180 seconds in `run.sh`, Docker
and Compose. Set `GUNICORN_TIMEOUT` to override it. Use `GUNICORN_TIMEOUT=120`
to retain the previous container timeout.
`PROXY_READ_TIMEOUT` controls Flask's upstream read timeout separately.

See `deploy/translate-rt.service` for a systemd example. Provision the service
user and virtual environment first; do not depend on auto-installation at boot.

`deploy/nginx.conf` is a standalone example, not an auto-applied configuration.
Adapt both hostnames, the upstream ports and TLS certificate paths; certificates
must cover both names. If your existing Nginx terminates TLS, merge only the relevant
server/location settings. Validate with `nginx -t` before reloading. It provides:

- HTTP to HTTPS **308** (preserves POST methods), HSTS without includeSubDomains;
- per-IP request/connection limits and read/header/body timeouts;
- hidden upstream Server banner and no Nginx version number (`Server: nginx` remains);
- no request bodies, query strings or Authorization headers in access logs.

Do not change the whole domain's HSTS scope or enable preload without checking
other services. When another load balancer precedes Nginx, configure trusted real-IP
sources explicitly before relying on per-IP limits. Do not accept arbitrary
X-Forwarded-For values from public clients. Keep API 8080 private even if its public
subdomain is retained; enable the shared token for direct clients.

Flask now emits security headers on successful and error responses, including a
CSP with a fresh nonce for each HTML response, frame-ancestors none, nosniff,
no-referrer, microphone restricted to self, COOP and CORP. CSP allows only the
pinned DSFR CDN path for scripts/styles/fonts, same-origin fetch and blob audio.
Inline script execution requires a nonce; inline styles remain allowed for the
existing DSFR/dynamic UI. Dynamic responses are no-store. HSTS is emitted for
HTTPS or an explicitly configured HTTPS public origin; the redirect itself belongs
to Nginx. Backend direct documentation is separate from the frontend CSP.

Configure the real disclosure contact and expiration described in SECURITY.md to
publish security.txt; no owner contact is fabricated. The PWA display mode is
unchanged. Language search reuses existing option nodes without parsing HTML.
These controls do not constitute an RGAA audit or a production homologation.
