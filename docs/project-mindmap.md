# Project mind map

```mermaid
mindmap
  root((translate-rt))
    Frontend (Flask, repo root)
      "app.py"
        "Exposes '/' route"
        "Same-origin /api/* proxy to the backend"
        "X-Translate-RT header + origin checks"
      "frontend_security.py"
        "FRONTEND_AUTH_MODE: none/basic/proxy"
        "CSP nonces, security headers"
        "/.well-known/security.txt"
      "Static UI"
        "static/html/index.html"
        "DSFR layout + controls"
      "Recorder & UI logic"
        "static/js/code.js"
        "Modules"
          "Utilities & DOM bindings"
          "Config: Net, Limits, VADParams"
          "Centralised State store"
          "Recorder lifecycle"
          "Custom VAD loop"
          "Network uploads & responses"
          "Renderer for transcript/translation"
          "TTS queue + playback"
        "Helpers"
          "Error banners"
          "JSON export"
    Backend (FastAPI, api-translate-rt/)
      "app.py"
      Services
        "Environment-driven Cfg"
        "requests Session pooling"
        "Whisper transcription proxy"
        "Optional diarisation"
        "Provider-backed translations (no cache)"
      Guards
        "guards.py: Bearer token, size, concurrency, rate limits"
      Endpoints
        "/upload"
          "Validate chunk size"
          "Invoke diarisation + Whisper"
          "Filter noise/empty text"
          "Detect language"
          "Assemble translations"
        "/translate-text"
          "Pydantic request/response"
          "Dedicated translate_text helper"
        "/tts-proxy"
          "Relay JSON payload to TTS"
        "/healthz"
      Entrypoint
        "uvicorn runner (run.sh)"
    Deployment
      "Dockerfile + compose.yaml"
      "deploy/nginx.conf (standalone example)"
      "deploy/translate-rt.service (systemd example)"
      "install.sh / run.sh (uv venv in ~/venv/<dir>)"
    Docs
      "README.md overview"
      "SECURITY.md"
      "docs/streaming-sequence.md"
      "api-translate-rt/README.md"
      "api-translate-rt/mini_OpenAPI.yaml"
```

This Mermaid mind map highlights the major subsystems, files and responsibilities in the real-time translation project.