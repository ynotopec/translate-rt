# api-translate-rt

Backend service that powers the translate-rt prototype. It exposes synchronous REST endpoints for chunk-based transcription/translation and a text-to-speech proxy used by the frontend.

## Diagramme d'architecture API

```mermaid
flowchart LR
    subgraph Client[Client web / frontend]
        Uploader((Upload chunk))
        Player((Lecteur audio))
    end

    subgraph Backend[FastAPI]
        direction TB
        UploadEndpoint["POST /upload"]
        TTSEndpoint["POST /tts-proxy"]

        subgraph Services[Services internes]
            direction TB
            WhisperCall[(Appel Whisper)]
            DiarCall[(Appel Diarisation)]
            Translator[(Chat Completions Traduction)]
            TTSCall[(Appel TTS)]
        end
    end

    subgraph Providers[API externes]
        WhisperAPI{{Whisper transcription}}
        DiarAPI{{API de diarisation}}
        OpenAI{{API OpenAI / GPT}}
        TTSAPI{{API TTS}}
    end

    Uploader -->|WebM/Opus| UploadEndpoint
    UploadEndpoint --> WhisperCall
    UploadEndpoint --> DiarCall
    WhisperCall --> WhisperAPI
    DiarCall --> DiarAPI
    WhisperAPI --> WhisperCall
    DiarAPI --> DiarCall
    WhisperCall --> Translator
    Translator --> OpenAI
    OpenAI --> Translator
    Translator --> UploadEndpoint
    UploadEndpoint -->|JSON transcription + traductions| Client

    Player --> TTSEndpoint
    TTSEndpoint --> TTSCall
    TTSCall --> TTSAPI
    TTSAPI --> TTSCall
    TTSCall -->|Flux Opus| TTSEndpoint
    TTSEndpoint --> Player
```

## Environment configuration

Populate the environment variables described below before launching `app.py`. The shared sample configuration lives in [`.env.example`](.env.example); copy it to `api-translate-rt/.env` and customise the values for your deployment.

| Variable | Required | Description |
| --- | --- | --- |
| `AUDIO_API_KEY` | ✅ | Bearer token passed to the Whisper transcription endpoint (`Cfg.WHISPER_URL`). |
| `OPENAI_API_KEY` | ✅ | Token used when requesting translations through `Cfg.OPENAI_API_BASE`. |
| `OPENAI_API_BASE` | ✅ | Base URL of the translation provider (no default). |
| `WHISPER_URL` or `AI_DEV_API_DOMAIN` | ✅ | Transcription endpoint, or the domain used to build the default `https://api-audio2txt.<domain>/v1/audio/transcriptions`. Startup fails when neither is set. |
| `OPENAI_API_MODEL` | ⚙️ | Chat-completions model name used for translations (defaults to `gpt-oss`). |
| `TRANSLATE_RT_API_TOKEN` | ⚙️ | When set, every route except `/healthz` and the docs routes requires `Authorization: Bearer <token>` (enforced by `guards.py`). Share the same token with the Flask frontend. |
| `CONNECT_TIMEOUT` | ⚙️ | Maximum time in seconds to establish an upstream connection (defaults to `5`). |
| `REQUEST_TIMEOUT` | ⚙️ | Maximum time in seconds to wait for a response from general upstream services (defaults to `30`). |
| `OPENAI_REQUEST_TIMEOUT` | ⚙️ | Maximum time in seconds to wait for a translation response (defaults to `60`). Keep this above the provider's typical generation latency. |
| `DIARIZATION_TOKEN` | ⚙️ | Enables diarisation calls to `Cfg.DIAR_URL` when present. |
| `TTS_API_KEY` | ⚙️ | Required for `/tts-proxy` responses. |
| `TTS_API_URL` | ⚙️ | Overrides the default text-to-speech endpoint. |
| `STT_MODEL` | ⚙️ | Model name sent to the transcription endpoint (defaults to `whisper-1`). |
| `CORS_ALLOW_ORIGINS` | ⚙️ | Comma-separated allowed origins (defaults to `*`). Origins starting with `.` expand to a subdomain regex. Unnecessary for the bundled same-origin frontend. |
| `CORS_ALLOW_CREDENTIALS` | ⚙️ | `false` by default; rejected together with `CORS_ALLOW_ORIGINS=*`. |
| `MAX_REQUEST_BYTES` / `MAX_AUDIO_BYTES` | ⚙️ | Request body (12 MiB) and uploaded audio (10 MiB) limits per worker. |
| `MAX_CONCURRENT_REQUESTS` / `MAX_REQUESTS_PER_MINUTE` | ⚙️ | Per-worker concurrency (32) and arrival-rate (1200) guards; enforce shared quotas at the reverse proxy. |
| `IO_POOL_WORKERS` | ⚙️ | Threads of the upstream I/O pool (defaults to `16`). |
| `SERVER_NAME` | ⚙️ | Host interface for the FastAPI server (defaults to `0.0.0.0`). |
| `SERVER_PORT` | ⚙️ | Listening port (defaults to `8080`). |

> ℹ️ Environment variables marked with ⚙️ are optional; omit them to rely on the defaults baked into [`app.py`](app.py). Copy [`.env.example`](.env.example) to `.env` and fill in real values.

### Local launch

From the repository root, the canonical path uses the `uv`-based scripts (same virtual-environment convention as the frontend: `~/venv/<project dir>`):

```bash
cd api-translate-rt
./install.sh          # creates ~/venv/api-translate-rt from requirements.lock
source ./run.sh 127.0.0.1 8080
```

`run.sh` loads `api-translate-rt/.env` when present and launches uvicorn on `SERVER_NAME:SERVER_PORT`. Plain virtualenvs also work:

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install --require-hashes -r requirements.lock
python -m uvicorn app:app --host 127.0.0.1 --port 8080
```

The service will report the chosen host and port on start-up. Adjust `SERVER_NAME`/`SERVER_PORT` to bind to custom interfaces.

## REST endpoints

### `POST /upload`

* **Content type:** `multipart/form-data`
* **Form fields:**
  * `file` – required audio chunk encoded as WebM/Opus.
  * `target_lang` – BCP-47 code for the language shown in the translation panel.
  * `primary_lang` – optional primary language used to build additional translations.
* **Response:** JSON payload containing the detected language, raw transcription, diarisation metadata and translations (see snippet below).

```json
{
  "detected_lang": "en",
  "transcription": "Hello everyone!",
  "diarization": {
    "identifier": "speaker-1",
    "noise": false
  },
  "translation_fr": "Bonjour à tous!"
}
```

Use this endpoint to send discrete chunks recorded in the browser or uploaded from files. The helper script [`mini_OpenAPI.yaml`](mini_OpenAPI.yaml) summarises the payload/response shape.

### `POST /tts-proxy`

* **Content type:** `application/json`
* **Headers:** `Authorization: Bearer <TTS_API_KEY>` is injected by the server when configured.
* **Body:**

```json
{
  "model": "gpt-4o-mini-tts",
  "input": "Texte à dire",
  "voice": "alloy",
  "instructions": "Speak in a cheerful and positive tone.",
  "response_format": "opus"
}
```

The response returns buffered audio bytes (not streaming).

### `POST /translate-text`

* **Content type:** `application/json`
* **Body:**

```json
{
  "text": "Hello everyone!",
  "target_lang": "fr"
}
```

* **Response:**

```json
{
  "translation": "Bonjour à tous!"
}
```

Use this endpoint to translate plain text snippets without uploading audio. The `target_lang` field defaults to `fr` when
omitted and should contain a BCP-47 language code supported by the translation provider.

#### Python usage example

```python
import os
import requests

API_BASE = os.environ.get("TRANSLATE_RT_URL", "http://localhost:8080")
payload = {"text": "How are you?", "target_lang": "es"}

response = requests.post(f"{API_BASE}/translate-text", json=payload, timeout=30)
response.raise_for_status()

print(response.json()["translation"])
```

The snippet above posts a JSON payload to the backend and prints the translated text returned by the API.

#### cURL usage example

```bash
curl -X POST "${TRANSLATE_RT_URL:-http://localhost:8080}/translate-text" \
  -H "Content-Type: application/json" \
  -d '{"text": "How are you?", "target_lang": "es"}'
```

The command above sends a JSON body to the translation endpoint using environment variable `TRANSLATE_RT_URL` when defined (defaults to `http://localhost:8080`). The response contains the translated text as a JSON object.

## Related files

* [`../static/js/code.js`](../static/js/code.js) – frontend logic that connects to `/upload` and `/tts-proxy`.
* [`mini_OpenAPI.yaml`](mini_OpenAPI.yaml) – OpenAPI snippet that can be imported into API tooling.
