# Real-time streaming sequence

This diagram captures the end-to-end flow when the browser records speech, sends audio chunks to the backend and renders the translated output while optionally requesting text-to-speech playback.

```mermaid
sequenceDiagram
    participant User as Speaker
    participant Browser as Browser UI
    participant Flask as Flask frontend (same-origin /api/*)
    participant API as FastAPI backend
    participant Whisper as Whisper STT
    participant Diar as Diarization service
    participant GPT as Translation model
    participant TTS as TTS provider

    User->>Browser: Speak into microphone
    Browser->>Browser: Capture Opus chunk<br/>via MediaRecorder
    Browser->>Flask: POST /api/upload (chunk, metadata,<br/>X-Translate-RT header)
    Flask->>API: POST /upload (Bearer token added server-side)
    par Speech pipeline
        API->>Whisper: Transcribe audio chunk
        Whisper-->>API: Transcript + timing
        API->>GPT: Request translations
        GPT-->>API: Translated text
    and Speaker detection
        API->>Diar: Diarize audio chunk
        Diar-->>API: Speaker metadata
    end
    API-->>Flask: JSON (transcript + translations)
    Flask-->>Browser: JSON relayed to the same origin
    Browser->>Browser: Render transcript & translation
    alt Text-to-speech enabled
        Browser->>Flask: POST /api/tts-proxy (text)
        Flask->>API: POST /tts-proxy (Bearer token added server-side)
        API->>TTS: Forward TTS request
        TTS-->>API: Opus audio
        API-->>Flask: Audio response
        Flask-->>Browser: Audio relayed
        Browser->>User: Playback translated audio
    end
```

Key takeaways:

* The browser only talks to the Flask frontend origin (`/api/upload`, `/api/tts-proxy`); Flask forwards to the FastAPI backend and injects `TRANSLATE_RT_API_TOKEN` server-side, so the token never reaches the browser.
* The browser batches microphone audio into discrete Opus chunks before sending them.
* The backend starts transcription and optional diarisation together. Translation starts as soon as transcription completes, while diarisation can continue in parallel. This keeps request latency close to the slower of diarisation or the transcription-plus-translation chain instead of adding both branches together.
* The synchronous upload route runs blocking provider calls outside the ASGI event loop, and a shared HTTP session reuses upstream connections.
* When TTS is enabled, the browser issues an additional request per translation and receives the generated audio back through the same-origin proxy.
