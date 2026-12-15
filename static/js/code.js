(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const config = window.TRANSLATE_RT_CONFIG || {};
  const view = $('workspace');
  const log = $('transcriptionResult');
  const mic = $('recordButton');
  const tts = $('toggleTTS');
  const languageList = $('langSelect');
  const languages = [...languageList.options];
  const names = new Map(languages.map(option => [option.value, option.textContent]));
  const read = key => { try { return localStorage.getItem(key); } catch { return null; } };
  const save = (key, value) => { try { localStorage.setItem(key, value); } catch {} };
  const pauseDuringSpeech = $('pauseDuringSpeech');
  pauseDuringSpeech.checked = read('pauseDuringSpeech') === 'true';
  pauseDuringSpeech.onchange = () => save('pauseDuringSpeech', pauseDuringSpeech.checked);
  const savedLanguage = (key, fallback) => names.has(read(key)) ? read(key) : fallback;
  let primary = savedLanguage('primaryLang', 'fr');
  let target = savedLanguage('targetLang', 'en');
  if (target === primary) target = primary === 'fr' ? 'en' : 'fr';
  const history = [];
  const voices = new Map();
  let nextVoice = 1;
  const now = () => performance.now();
  const State = {
    recording: false, starting: false, closing: false,
    mediaRecorder: null, stream: null, audioContext: null,
    levelEMA: 0, noiseFloor: .002, vadTimer: null,
  };

  // VAD and sentence continuity share a clock that stops during playback.
  // Network timeouts and the translation circuit breaker still use wall time.
  const captureNow = () => (State.pausedAt ?? now()) - State.pauseDuration;

  function warn(message) {
    $('error').querySelector('span').textContent = message;
    $('error').hidden = false;
  }

  function status() {
    const { recording, starting, closing } = State;
    const pending = closing || uploads.length > 0;
    mic.disabled = starting || (!recording && pending);
    mic.classList.toggle('live', recording);
    mic.querySelector('span').textContent = recording ? 'Arrêter' : 'Démarrer';
    pauseDuringSpeech.disabled = recording || starting;
    $('clear').disabled = $('diarize').disabled = recording || starting || pending;
    $('saveLogButton').disabled = !history.length || pending;
    for (const id of ['primary', 'target', 'swap']) $(id).disabled = recording || starting;
    $('status').classList.toggle('live', recording && (!playing || State.duplex));
    $('status').textContent = starting ? 'Autorisez le micro…'
      : playing && recording && State.duplex ? 'Lecture · micro actif'
      : playing ? (recording ? 'Lecture · micro en pause' : 'Lecture en cours')
      : recording ? (pending ? 'Écoute · transcription…' : 'À l’écoute')
      : pending ? 'Transcription en cours…' : 'Micro arrêté';
  }

  function updatePair() {
    for (const [id, lang, label] of [['primary', primary, 'Langue principale'], ['target', target, 'Seconde langue']]) {
      $(id).textContent = names.get(lang).replace(' (États-Unis)', '').replace(' (Brésil)', '');
      $(id).title = names.get(lang);
      $(id).setAttribute('aria-label', label + ' : ' + names.get(lang));
    }
    save('primaryLang', primary);
    save('targetLang', target);
  }

  const normalize = value => value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  let editing;
  function filterLanguages() {
    const query = normalize($('search').value.trim());
    const matches = languages.filter(o => normalize(o.textContent).includes(query) || o.value === query);
    languageList.replaceChildren(...matches);
    const current = editing === 'primary' ? primary : target;
    languageList.value = matches.find(o => o.value === current)?.value || matches[0]?.value || '';
    $('noMatch').hidden = !!matches.length;
    $('apply').disabled = !matches.length;
  }
  for (const id of ['primary', 'target']) {
    $(id).onclick = () => {
      editing = id;
      $('languageTitle').textContent = id === 'primary' ? 'Langue principale' : 'Seconde langue';
      $('search').value = '';
      filterLanguages();
      $('languages').showModal();
      $('search').focus();
    };
  }
  $('search').oninput = filterLanguages;
  $('languages').querySelector('form').onsubmit = event => {
    event.preventDefault();
    const lang = languageList.value;
    if (!names.has(lang)) return;
    if (editing === 'primary') {
      if (lang === target) target = primary;
      primary = lang;
    } else {
      if (lang === primary) primary = target;
      target = lang;
    }
    updatePair();
    $('languages').close();
  };
  $('swap').onclick = () => { [primary, target] = [target, primary]; updatePair(); };
  $('settings').onclick = () => $('preferences').showModal();
  document.querySelectorAll('.close').forEach(button => {
    button.onclick = () => button.closest('dialog').close();
  });
  $('dismiss').onclick = () => { $('error').hidden = true; };
  $('expand').onclick = async () => {
    if (document.fullscreenElement) return document.exitFullscreen();
    if (!view.classList.contains('expanded') && view.requestFullscreen) {
      try { await view.requestFullscreen(); return; } catch {}
    }
    view.classList.toggle('expanded');
    syncFullscreen();
  };
  function syncFullscreen() {
    const expanded = !!document.fullscreenElement || view.classList.contains('expanded');
    $('expand').setAttribute('aria-pressed', String(expanded));
    $('expand').textContent = expanded ? 'Réduire' : 'Plein écran';
  }
  document.addEventListener('fullscreenchange', syncFullscreen);
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && !document.querySelector('dialog[open]')) {
      view.classList.remove('expanded');
      syncFullscreen();
    }
  });
  function appearance() {
    view.classList.toggle('face', $('face').checked);
    view.classList.toggle('hide-original', !$('original').checked);
    view.style.setProperty('--size', $('size').value + 'rem');
  }
  for (const id of ['face', 'original', 'size']) $(id).onchange = appearance;

  const Limits = {
    minChunkDuration: 1000, maxSpeechDuration: 6500, maxChunkDuration: 13000,
    continuationMs: 1500, minSilenceMs: 700,
    minVoiceMs: 250, minSpeechRms: .012, minSpeechFrames: 5,
  };
  const VADParams = {
    alphaLevel: 0.85,
    alphaNoise: 0.995,
    speechStartMargin: 3.0,
    speechStopMargin: 2.2,
    silenceHoldMs: 120,
    initNoiseFloor: 0.002,
    intervalMs: 50,
  };

  const Recorder = {
    async start() {
      if (State.starting || State.recording || State.closing || uploads.length) return;
      cancelSpeech();
      $('error').hidden = true;
      State.starting = true;
      status();
      try {
        if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) {
          warn('Utilisez un navigateur compatible et une connexion HTTPS pour accéder au micro.');
          return;
        }
        const audio = {
          noiseSuppression: true, echoCancellation: true, autoGainControl: true,
          channelCount: 1,
        };
        State.stream = await navigator.mediaDevices.getUserMedia({ audio });
        const track = State.stream.getAudioTracks()[0];
        const { echoCancellation: echo, autoGainControl } = track.getSettings?.() || {};
        console.info('[translate-rt] microphone', { echoCancellation: echo, autoGainControl });
        State.duplex = !pauseDuringSpeech.checked;
        const context = State.audioContext = new AudioContext();
        await context.resume();
        State.analyser = context.createAnalyser();
        State.analyser.fftSize = 2048;
        State.dataArray = new Float32Array(State.analyser.fftSize);
        context.createMediaStreamSource(State.stream).connect(State.analyser);
        // Keep the analysis branch active without sending the mic to the speakers.
        const silent = context.createGain();
        silent.gain.value = 0;
        State.analyser.connect(silent).connect(context.destination);
        const mimeType = ['audio/webm;codecs=opus', 'audio/ogg;codecs=opus']
          .find(type => MediaRecorder.isTypeSupported(type));
        const recorder = State.mediaRecorder = new MediaRecorder(State.stream,
          mimeType ? { mimeType, audioBitsPerSecond: 32000 } : {});
        const chunks = [];
        recorder.ondataavailable = e => { if (e.data.size) chunks.push(e.data); };
        recorder.onerror = () => { warn('Enregistrement interrompu. Relancez le micro.'); Recorder.stop(); };
        track.onended = () => {
          warn('Micro déconnecté. Vérifiez le périphérique.');
          Recorder.stop();
        };
        recorder.onstop = () => {
          if (recorder !== State.mediaRecorder) return;
          const blob = new Blob(chunks.splice(0), { type: recorder.mimeType || 'audio/webm' });
          if (State.send && blob.size) enqueueUpload(blob);
          State.closing = false;
          if (!uploads.length && (!State.send || !blob.size)) flushTail();
          if (State.recording) {
            try { Recorder.beginChunk(); }
            catch { warn('Impossible de reprendre le micro.'); Recorder.stop(); }
          }
          status();
        };
        State.pausedAt = null;
        State.pauseDuration = 0;
        State.levelEMA = 0;
        State.noiseFloor = VADParams.initNoiseFloor;
        Recorder.beginChunk();
        session++;
        State.recording = true;
      } catch (error) {
        Recorder.release();
        warn(error.name === 'NotAllowedError'
          ? 'Accès refusé. Autorisez le microphone dans les paramètres du navigateur.'
          : 'Micro indisponible. Vérifiez sa connexion et les autorisations du navigateur.');
      } finally {
        State.starting = false;
        status();
      }
    },
    beginChunk() {
      State.send = false;
      VAD.resetSpeechTracking();
      State.mediaRecorder.start();
      State.recordingStart = captureNow();
      if (playing && !State.duplex) Recorder.pause();
      else VAD.start();
    },
    finishChunk(forced = false) {
      VAD.stop();
      if (State.mediaRecorder?.state === 'inactive') return;
      State.send = VAD._shouldSendChunk();
      State.forced = forced;
      State.closing = true;
      State.mediaRecorder.stop();
    },
    release() {
      State.stream?.getTracks().forEach(track => { track.onended = null; track.stop(); });
      State.audioContext?.close().catch(() => {});
      State.stream = State.audioContext = State.analyser = null;
    },
    stop() {
      State.recording = false;
      cancelSpeech();
      if (State.mediaRecorder) Recorder.finishChunk();
      Recorder.release();
      status();
    },
    pause() {
      if (State.mediaRecorder?.state !== 'recording') return;
      VAD.stop();
      State.pausedAt = now();
      State.mediaRecorder.pause();
    },
    resume() {
      if (!State.recording || State.mediaRecorder?.state !== 'paused') return;
      State.pauseDuration += now() - State.pausedAt;
      State.pausedAt = null;
      State.mediaRecorder.resume();
      VAD.start();
    },
  };
  const VAD = {
    start() {
      VAD.stop();
      State.vadTimer = setInterval(VAD._tick, VADParams.intervalMs);
    },

    stop() {
      if (State.vadTimer) {
        clearInterval(State.vadTimer);
        State.vadTimer = null;
      }
    },

    resetSpeechTracking() {
      State.playbackTexts = new Set();
      State.firstVoice = State.lastVoice = 0;
      State.hadSpeechSinceResume = false;
      State.maxRmsSinceResume = 0;
      State.totalSpeechFrames = 0;
      State.isSpeech = false;
      State.speechStartTime = 0;
      State.silenceStart = 0;
    },

    _shouldSendChunk() {
      if (!State.hadSpeechSinceResume) return false;
      if (State.maxRmsSinceResume < Limits.minSpeechRms) return false;
      if (State.totalSpeechFrames < Limits.minSpeechFrames) return false;
      return true;
    },

    _tick() {
      if (!State.mediaRecorder || State.mediaRecorder.state !== 'recording') return;
      if (!State.analyser || !State.dataArray) return;

      State.analyser.getFloatTimeDomainData(State.dataArray);

      let sumSquares = 0;

      for (let i = 0; i < State.dataArray.length; i++) {
        const sample = State.dataArray[i];
        sumSquares += sample * sample;
      }

      const rms = Math.sqrt(sumSquares / State.dataArray.length);

      State.levelEMA = VADParams.alphaLevel * State.levelEMA + (1 - VADParams.alphaLevel) * rms;

      const speechStartThreshold = State.noiseFloor * VADParams.speechStartMargin;
      const speechStopThreshold = State.noiseFloor * VADParams.speechStopMargin;
      const t = captureNow();

      if (State.levelEMA >= speechStartThreshold) {
        if (!State.isSpeech) {
          State.isSpeech = true;
          State.speechStartTime = t;
        }

        State.silenceStart = 0;
        State.maxRmsSinceResume = Math.max(State.maxRmsSinceResume, rms);
        State.totalSpeechFrames++;
        State.lastVoice = t;
        if (playing && State.duplex) State.playbackTexts.add(current.text);

        if (!State.hadSpeechSinceResume && (t - State.speechStartTime > Limits.minVoiceMs)) {
          State.hadSpeechSinceResume = true;
          State.firstVoice = State.speechStartTime;
        }
      } else if (State.levelEMA <= speechStopThreshold) {
        if (!State.silenceStart) State.silenceStart = t;

        if (State.isSpeech && t - State.silenceStart >= VADParams.silenceHoldMs) {
          State.isSpeech = false;
          State.speechStartTime = 0;
        }

        if (!State.isSpeech) {
          State.noiseFloor = VADParams.alphaNoise * State.noiseFloor + (1 - VADParams.alphaNoise) * State.levelEMA;
        }
      } else if (!State.isSpeech && !State.silenceStart) {
        State.silenceStart = t;
      }

      if (tail) checkTail();
      const elapsed = t - State.recordingStart;
      const chunkLongEnough = elapsed > Limits.minChunkDuration;
      // Leading silence must not consume the speaker's time budget. Rotate
      // idle clips only if there is no candidate onset awaiting confirmation.
      const speechLimit = State.hadSpeechSinceResume && t - State.firstVoice >= Limits.maxSpeechDuration;
      const idle = !State.hadSpeechSinceResume && !State.isSpeech && elapsed >= Limits.maxSpeechDuration;
      const silence = !State.isSpeech && State.hadSpeechSinceResume && State.silenceStart &&
        t - State.silenceStart >= Limits.minSilenceMs;
      if ((chunkLongEnough && silence) || speechLimit || idle || elapsed >= Limits.maxChunkDuration) {
        Recorder.finishChunk(!silence);
      } else if (current?.ready && !tail && !State.isSpeech && !State.hadSpeechSinceResume &&
                 elapsed >= Limits.minVoiceMs) {
        // Check a fresh VAD sample before playing. A forced cut also starts
        // a new clip, so give the detector time to recognise continuous speech.
        current.ready();
      }
    },
  };

  // Keep completed results behind earlier jobs until the head settles.
  const uploads = [];
  let active = 0;
  function enqueueUpload(blob) {
    uploads.push({ blob, primary, target, diarize: $('diarize').checked,
      playbackTexts: State.playbackTexts,
      firstVoice: State.firstVoice, lastVoice: State.lastVoice, forced: State.forced });
    if (uploads.length >= 8 && State.recording) {
      Recorder.stop();
      warn('Service ralenti. Micro arrêté pour terminer les transcriptions en attente.');
    }
    pump();
  }
  function pump() {
    while (uploads[0]?.done) {
      const job = uploads.shift();
      if (job.error) {
        flushTail();
        warn(job.error);
      } else processSegment(job);
    }
    for (const job of uploads) {
      if (active >= 2) break;
      if (job.started) continue;
      job.started = true;
      active++;
      upload(job).finally(() => {
        job.done = true;
        active--;
        pump();
      });
    }
    status();
  }
  async function upload(job) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 120000);
    try {
      const data = new FormData();
      const ext = job.blob.type.includes('ogg') ? 'ogg' : job.blob.type.includes('mp4') ? 'mp4' : 'webm';
      data.append('file', job.blob, 'record.' + ext);
      data.append('primary_lang', job.primary);
      data.append('target_lang', job.target);
      data.append('conversation', 'true');
      data.append('transcribe_only', 'true');
      data.append('diarize', String(job.diarize));
      const response = await fetch(config.UPLOAD_URL || '/api/upload', {
        method: 'POST', headers: { 'X-Translate-RT': '1' }, body: data, signal: controller.signal,
      });
      if (!response.ok) {
        job.error = 'Segment non transcrit (HTTP ' + response.status + '). Vérifiez le service.';
        return;
      }
      job.result = await response.json();
    } catch {
      job.error = 'Segment non transcrit. Vérifiez la connexion au service.';
    } finally {
      clearTimeout(timeout);
      job.blob = null;
    }
  }

  const speech = [];
  let current = null;
  let playing = false;
  // Scope the comparison to audio heard during this clip, even if ASR is slow.
  function possibleEcho(text, playbackTexts) {
    if (!playbackTexts.size) return false;
    const normalize = value => value.normalize('NFKC').toLowerCase()
      .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim();
    const heard = normalize(text);
    if (!heard) return false;
    for (const value of playbackTexts) {
      const spoken = normalize(value);
      if (spoken === heard || (heard.length >= 12 && spoken.includes(heard))) return true;
    }
    return false;
  }

  function cancelSpeech() {
    speech.length = 0;
    if (current) {
      current.controller.abort();
      finishSpeech(current);
    }
  }
  function finishSpeech(task) {
    if (current !== task) return;
    current = null;
    clearTimeout(task.timeout);
    if (task.mediaNode) task.mediaNode.disconnect();
    if (task.gain) task.gain.disconnect();
    if (task.source) {
      task.source.onended = null;
      if (task.started) task.source.stop();
      task.source.disconnect();
    }
    if (task.url) URL.revokeObjectURL(task.url);
    if (task.audio) {
      task.audio.onended = task.audio.onerror = null;
      task.audio.pause();
    }
    task.row.classList.remove('playing');
    task.row.querySelector('.replay').textContent = 'Écouter';
    playing = false;
    Recorder.resume();
    status();
    nextSpeech();
  }
  async function nextSpeech() {
    if (current || !speech.length) return;
    const task = current = speech.shift();
    task.controller = new AbortController();
    task.timeout = setTimeout(() => task.controller.abort(), 30000);
    function failed() {
      if (current !== task) return;
      warn('Lecture indisponible. Vous pouvez réessayer avec le bouton Écouter.');
      finishSpeech(task);
    }
    try {
      const response = await fetch(config.TTS_URL || '/api/tts-proxy', {
        method: 'POST', signal: task.controller.signal,
        headers: { 'Content-Type': 'application/json', 'X-Translate-RT': '1' },
        body: JSON.stringify({ model: 'gpt-4o-mini-tts', voice: 'alloy', response_format: 'opus', input: task.text }),
      });
      if (!response.ok) throw new Error('TTS');
      const blob = await response.blob();
      if (current !== task) return;
      clearTimeout(task.timeout);
      task.timeout = setTimeout(failed, 120000);
      if (State.recording && State.duplex) {
        // Use the same Web Audio context for microphone analysis and TTS output.
        const context = State.audioContext;
        let buffer;
        try {
          buffer = await context.decodeAudioData(await blob.arrayBuffer());
        } catch {
          if (current !== task) return;
          // Some browsers support the container only via HTMLAudioElement.
          console.info('[translate-rt] TTS via MediaElementAudioSourceNode');
        }
        if (current !== task) return;
        task.gain = context.createGain();
        task.gain.connect(context.destination);
        if (buffer) {
          task.source = context.createBufferSource();
          task.source.buffer = buffer;
          task.source.connect(task.gain);
          task.source.onended = () => finishSpeech(task);
        }
      }
      if (!task.source) {
        task.url = URL.createObjectURL(blob);
        task.audio = new Audio(task.url);
        task.audio.onended = () => finishSpeech(task);
        task.audio.onerror = failed;
        if (task.gain) {
          task.mediaNode = task.gain.context.createMediaElementSource(task.audio);
          task.mediaNode.connect(task.gain);
        }
      }
      const play = async () => {
        task.ready = null;
        playing = true;
        if (!task.gain) Recorder.pause();
        task.row.classList.add('playing');
        task.row.querySelector('.replay').textContent = 'Arrêter';
        status();
        try {
          if (task.gain?.context.state === 'suspended') await task.gain.context.resume();
          if (current !== task) return;
          if (task.source) {
            task.source.start();
            task.started = true;
          } else await task.audio.play();
        } catch { failed(); }
      };
      if (task.automatic && State.recording && !State.duplex) task.ready = play;
      else await play();
    } catch { failed(); }
  }
  tts.checked = read('ttsEnabled') === 'true';
  tts.onchange = () => {
    save('ttsEnabled', tts.checked);
    if (!tts.checked) cancelSpeech();
  };

  // One independent FIFO preserves automatic speech order without holding an upload slot.
  const translations = [];
  let translationController = null;
  let resumeAt = 0;
  let session = 0;

  function scheduleTranslation(job, manual = false) {
    if ((!manual && now() < resumeAt) || translations.length >= 6) {
      job.unavailable();
      return;
    }
    job.pending();
    translations.push({ ...job, manual });
    drainTranslations();
  }

  async function drainTranslations() {
    if (translationController) return;
    try {
      while (translations.length) {
        const job = translations.shift();
        if (!job.manual && now() < resumeAt) {
          job.unavailable();
          continue;
        }
        const controller = new AbortController();
        translationController = controller;
        const timer = setTimeout(() => controller.abort(), 12000);
        try {
          const response = await fetch('/api/translate-text', {
            method: 'POST',
            headers: { 'X-Translate-RT': '1', 'Content-Type': 'application/json' },
            body: JSON.stringify({ text: job.original, target_lang: job.output }),
            signal: controller.signal,
          });
          if (!response.ok) throw new Error('Translation unavailable');
          const { translation } = await response.json();
          if (typeof translation !== 'string' || !translation.trim()) throw new Error('Empty translation');
          if (job.row.isConnected) {
            resumeAt = 0;
            job.complete(translation.trim(), !job.manual && job.session === session);
          }
        } catch {
          if (job.row.isConnected) {
            resumeAt = now() + 15000;
            job.unavailable();
          }
        } finally {
          clearTimeout(timer);
        }
      }
    } finally {
      translationController = null;
    }
  }

  function translationFor(result, primary, target) {
    const original = String(result?.transcription || '').trim();
    if (!original || result.diarization?.noise) return null;
    const source = result.detected_lang || 'und';
    const output = source === primary ? target : primary;
    const translated = (source !== output && result['translation_' + output]) || original;
    return { original, translated, source, output, ttsText: translated !== original ? translated : null };
  }

  function child(parent, tag, text, className) {
    const element = document.createElement(tag);
    element.textContent = text;
    if (className) element.className = className;
    parent.appendChild(element);
    return element;
  }
  const nearBottom = () => log.scrollHeight - log.clientHeight - log.scrollTop < 36;
  $('latest').onclick = () => { log.scrollTop = log.scrollHeight; $('latest').hidden = true; };
  log.onscroll = () => { if (nearBottom()) $('latest').hidden = true; };

  // Only the last visible row may be waiting for a continuation.
  let tail = null;
  function flushTail() {
    if (!tail) return;
    scheduleTranslation(tail.job);
    tail = null;
  }

  function checkTail() {
    if (!tail) return;
    // Use microphone time, even if ASR replies arrive late or out of order.
    const next = uploads[0];
    if (next) {
      if (next.firstVoice > tail.deadline) flushTail();
      return;
    }
    if (captureNow() < tail.deadline) return;
    if (VAD._shouldSendChunk() && State.firstVoice <= tail.deadline) return;
    if (State.isSpeech && State.speechStartTime <= tail.deadline && State.recording) return;
    flushTail();
  }

  function splitTail(text, source, forced) {
    // A terminal period is sometimes inserted by ASR after a dangling word.
    const endings = {
      fr: /(?:^|\s)(?:si vous|si tu|parce que|afin de|pour que|que|avec|dans|pour|de|du|le|la|les|une?)\.?$/iu,
      en: /(?:^|\s)(?:if you|because|that the|with|for|to|of|the|an?)\.?$/iu,
      es: /(?:^|\s)(?:porque|para que|que|con|para|de|del|el|la|los|las|una?)\.?$/iu,
    };
    const dangling = endings[source]?.test(text);
    if (!dangling && !/[,，:…–—-]$/u.test(text) &&
        (!forced || /[.!?。！？]["'»”)]*$/u.test(text))) return [text, ''];
    let index = 0;
    for (const match of text.matchAll(/[.!?。！？]["'»”)]*\s+|[。！？]/gu)) {
      index = match.index + match[0].length;
    }
    return [text.slice(0, index).trim(), text.slice(index).trim()];
  }

  // A speaker label may drift mid-sentence. Cross that boundary only
  // for a recognisable grammatical connection, never just a short pause.
  function strongContinuation(source, left, right) {
    const rules = {
      fr: [
        [/(?:^|\s)vous$/iu, /^(?:êtes|avez|pouvez|voulez|souhaitez|allez|savez|devez)\b/iu],
        [/(?:^|\s)tu$/iu, /^(?:es|as|peux|veux|vas|sais|dois)\b/iu],
        [/(?:^|\s)que$/iu, /^(?:je|nous|vous|tu|il|elle|on|ils|elles)\s+\p{L}/iu],
      ],
      en: [[/(?:^|\s)you$/iu, /^(?:are|have|can|will|would|could|should)\b/iu]],
      es: [[/(?:^|\s)que$/iu, /^(?:usted|ustedes|nosotros|ellos|ellas)\s+\p{L}/iu]],
    };
    return rules[source]?.some(([end, start]) =>
      end.test(left.replace(/[.,…]$/u, '')) && start.test(right));
  }

  function speakerLabel(id) {
    if (!id) return '';
    if (!voices.has(id)) {
      if (voices.size >= 5000) voices.delete(voices.keys().next().value);
      voices.set(id, nextVoice++);
    }
    return 'Locuteur ' + voices.get(id);
  }

  function processSegment(segment) {
    const { result, primary, target, firstVoice, lastVoice, forced } = segment;
    const message = translationFor(result, primary, target);
    if (message && possibleEcho(message.original, segment.playbackTexts)) {
      // Preserve possible human repetitions without feeding them back to TTS.
      flushTail();
      render(segment, message, false, true);
      return;
    }
    if (!message || message.source === 'und' || message.source === message.output ||
        result['translation_' + message.output]) {
      flushTail();
      if (message) render(segment, message);
      return;
    }
    const { original, source, output } = message;
    const speaker = result.diarization?.identifier;
    const changedSpeaker = tail && speaker !== tail.speaker;
    if (tail && (firstVoice > tail.deadline || source !== tail.source || output !== tail.job.output ||
        (changedSpeaker && !strongContinuation(source, tail.job.original, original)))) flushTail();

    // Stop drains the final upload. Never hold an unpunctuated monologue indefinitely.
    const canWait = uploads.length || State.recording || (State.closing && State.send);
    const [complete, fragment] = canWait ? splitTail(original, source, forced) : [original, ''];
    if (tail) {
      const separator = /[\u3040-\u30ff\u3400-\u9fff]$/u.test(tail.job.original) ? '' : ' ';
      const joined = tail.job.original.replace(/\.$/u, '') + separator + (complete || original);
      tail.job.replaceOriginal(joined, changedSpeaker, speaker);
      flushTail();
      if (!complete) return;
    } else if (complete) render(segment, { ...message, original: complete });

    if (fragment) {
      const job = render(segment, { ...message, original: fragment }, true);
      tail = { job, speaker, source, deadline: lastVoice + Limits.continuationMs };
      checkTail();
    }
  }

  function render({ result, target }, message, defer = false, echo = false) {
    let { original } = message;
    const { source, output } = message;
    const speaker = speakerLabel(result.diarization?.identifier);
    const follow = nearBottom();
    const row = document.createElement('article');
    row.className = output === target ? 'message outgoing' : 'message';
    const meta = child(row, 'div', '', 'meta');
    const label = child(meta, 'span', '');
    const prefix = () => (entry.speaker ? entry.speaker + ' · ' : '') + (source === 'und' ? '?' : source.toUpperCase());
    const entry = { speaker, translated: original, original, phrase: original,
      timestamp: new Date().toISOString(), source, output };
    history.push(entry);
    if (history.length > 5000) history.shift();
    const retry = child(meta, 'button', 'Traduire', 'retry');
    retry.hidden = true;
    const copy = child(meta, 'button', 'Copier');
    copy.onclick = async () => {
      try {
        await navigator.clipboard.writeText(entry.translated);
        copy.textContent = 'Copié';
        setTimeout(() => { copy.textContent = 'Copier'; }, 1600);
      } catch { warn('Copie indisponible. Sélectionnez le texte pour le copier.'); }
    };
    const replay = child(meta, 'button', 'Écouter', 'replay');
    replay.onclick = () => {
      if (State.starting) return;
      const stop = current?.row === row;
      cancelSpeech();
      if (!stop) { speech.push({ text: entry.translated, row }); nextSpeech(); }
    };
    const text = child(row, 'p', original, 'text');
    text.lang = source;
    text.dir = 'auto';
    $('empty').hidden = true;
    if (log.childElementCount >= 300) log.firstElementChild.remove();
    log.appendChild(row);

    const job = {
      row, original, output, session,
      replaceOriginal(value, changedSpeaker, nextId) {
        if (changedSpeaker) entry.speaker = (speaker || '?') + ' / ' + (speakerLabel(nextId) || '?');
        original = value;
        job.original = value;
        Object.assign(entry, { original: value, translated: value, phrase: value });
        text.textContent = value;
      },
      pending() {
        retry.hidden = true;
        label.textContent = prefix() + ' · Traduction…';
      },
      unavailable() {
        label.textContent = prefix() + ' · Original';
        retry.hidden = false;
      },
      complete(value, autoplay) {
        const pinned = nearBottom();
        label.textContent = prefix() + ' → ' + output.toUpperCase();
        entry.translated = value;
        text.textContent = value;
        text.lang = output;
        if (value !== original) {
          entry.phrase = value + ' (' + original + ')';
          const detail = child(row, 'p', original, 'source');
          detail.lang = source;
          detail.dir = 'auto';
          if (autoplay && State.recording && tts.checked) {
            if (speech.length >= 5) warn('Retard de lecture. Utilisez Écouter pour ce message.');
            else { speech.push({ text: value, row, automatic: true }); nextSpeech(); }
          }
        }
        if (pinned) $('latest').onclick();
      },
    };
    retry.onclick = () => scheduleTranslation(job, true);
    // Older APIs may already have translated the segment.
    if (echo) {
      label.textContent = prefix() + ' · Écho possible';
      retry.hidden = source === output;
    } else if (defer) label.textContent = prefix() + ' · Suite attendue…';
    else if (source === output || result['translation_' + output]) job.complete(message.translated, !!message.ttsText);
    else scheduleTranslation(job);
    if (follow) $('latest').onclick();
    else $('latest').hidden = false;
    return job;
  }

  $('clear').onclick = () => {
    if (history.length && !confirm('Effacer la conversation et son historique d’export ?')) return;
    cancelSpeech();
    translations.length = 0;
    translationController?.abort();
    log.replaceChildren();
    history.length = 0;
    voices.clear();
    nextVoice = 1;
    $('empty').hidden = false;
    $('latest').hidden = $('error').hidden = true;
    $('preferences').close();
    status();
  };
  $('saveLogButton').onclick = () => {
    const blob = new Blob([JSON.stringify(history, null, 2)], { type: 'application/json' });
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = 'transcription-' + Date.now() + '.json';
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  };
  mic.onclick = () => State.recording ? Recorder.stop() : Recorder.start();
  window.addEventListener('offline', () => warn('Connexion interrompue. Vérifiez votre réseau.'));
  updatePair();
  appearance();
  status();
})();
