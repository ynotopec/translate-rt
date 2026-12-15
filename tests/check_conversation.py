"""Chromium smoke test. Never sends microphone data or contacts providers."""
import base64
import os
import subprocess
import sys
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from app import app

# Real Web Audio and MediaRecorder, controlled network and playback.
HARNESS = """
window.requests = [];
window.plays = 0;
window.fetch = (url, init) => new Promise(resolve => {
  requests.push({url, init, replyAudio: data => resolve(new Response(
    Uint8Array.from(atob(data), c => c.charCodeAt(0)), {headers: {'Content-Type': 'audio/ogg'}}
  )), reply: (data, status = 200) => resolve(Response.json(data, {status}))});
});
navigator.mediaDevices.getUserMedia = async ({audio}) => {
  window.micOptions = audio;
  const ctx = new AudioContext();
  const stream = ctx.createMediaStreamDestination();
  const tone = ctx.createOscillator();
  tone.connect(stream);
  window.startTone = () => tone.start();
  if (!window.delayTone) startTone();
  window.mute = () => tone.stop();
  await ctx.resume();
  return stream.stream;
};
const input = AudioContext.prototype.createMediaStreamSource;
AudioContext.prototype.createMediaStreamSource = function(stream) {
  window.inputContext = this;
  return input.call(this, stream);
};
const connect = AudioNode.prototype.connect;
AudioNode.prototype.connect = function(node, ...args) {
  if (this instanceof AudioBufferSourceNode) window.outputGain = node;
  return connect.call(this, node, ...args);
};
const start = AudioBufferSourceNode.prototype.start;
AudioBufferSourceNode.prototype.start = function(...args) {
  window.playback = this;
  plays++;
  return start.apply(this, args);
};
window.Audio = class {
  play() { window.audioPlaying = this; plays++; return Promise.resolve(); }
  pause() {}
};
"""


def run(browser):
    page = browser.new_page(service_workers='block')
    errors = []
    page.on('pageerror', lambda error: errors.append(str(error)))
    client = app.test_client()

    def serve(route):
        url = route.request.url
        if not url.startswith('https://localhost/'):
            return route.abort()
        response = client.get(url.removeprefix('https://localhost'))
        route.fulfill(status=response.status_code, headers=dict(response.headers), body=response.data)

    page.route('**/*', serve)
    page.add_init_script(HARNESS)
    page.goto('https://localhost/')

    # Poll from Playwright without requiring unsafe-eval in the page CSP.
    def wait_for_request(condition):
        for _ in range(100):
            if page.evaluate(condition):
                return
            page.wait_for_timeout(50)
        raise AssertionError(condition)

    for width, height in [(320, 568), (390, 844), (1280, 800)]:
        page.set_viewport_size({'width': width, 'height': height})
        assert page.evaluate('document.body.scrollWidth <= innerWidth')
        expect(page.locator('#recordButton')).to_be_in_viewport(ratio=1)
    page.click('#target')
    page.fill('#search', 'espagnol')
    page.click('#apply')
    page.reload()
    expect(page.locator('#target')).to_contain_text('Espagnol')
    page.click('#swap')
    expect(page.locator('#primary')).to_contain_text('Espagnol')
    page.click('#swap')
    page.check('#toggleTTS')
    page.click('#recordButton')
    expect(page.locator('#status')).to_have_text('À l’écoute')
    assert page.evaluate('micOptions') == {
        'autoGainControl': True, 'echoCancellation': True,
        'noiseSuppression': True, 'channelCount': 1,
    }
    # Accelerate max-duration cuts using a synthetic clock offset.
    for i in range(3):
        page.wait_for_timeout(800)
        page.evaluate('''() => {
          const previous = performance.now.bind(performance);
          performance.now = () => previous() + 7000;
        }''')
        page.wait_for_timeout(200)
        assert page.evaluate('requests.length') == min(i + 1, 2)
    assert page.evaluate("requests[0].init.body.get('file').size") > 0
    assert page.evaluate("requests[0].init.body.get('diarize')") == 'true'
    page.evaluate("requests[1].reply({transcription:'Dos', detected_lang:'es', translation_fr:'Deux'})")
    wait_for_request('requests.length === 3')
    expect(page.locator('.message')).to_have_count(0)
    page.evaluate("requests[0].reply({transcription:'Un', detected_lang:'fr', translation_es:'Uno'})")
    expect(page.locator('.text')).to_have_text(['Uno', 'Deux'])
    assert page.evaluate('requests[3].url') == '/api/tts-proxy'
    page.uncheck('#toggleTTS')
    assert page.evaluate('requests[3].init.signal.aborted')
    page.evaluate('requests[3].reply({})')
    page.wait_for_timeout(800)
    page.click('#recordButton')
    wait_for_request('requests.length === 5')
    assert page.evaluate('plays') == 0
    page.evaluate("requests[4].reply({transcription:'Fin', detected_lang:'fr', translation_es:'Final'})")
    page.evaluate('requests[2].reply({transcription:"Bruit", diarization:{noise:true}})')
    expect(page.locator('.text')).to_have_text(['Uno', 'Deux', 'Final'])
    expect(page.locator('#status')).to_have_text('Micro arrêté')
    page.click('#settings')
    page.check('#face')
    page.uncheck('#original')
    page.click('#preferences .close')
    expect(page.locator('.source').first).to_be_hidden()
    page.click('#settings')
    page.once('dialog', lambda dialog: dialog.accept())
    page.click('#clear')
    expect(page.locator('.message')).to_have_count(0)
    page.click('#settings')
    page.uncheck('#diarize')
    page.click('#preferences .close')
    page.click('#recordButton')
    expect(page.locator('#status')).to_have_text('À l’écoute')
    page.wait_for_timeout(800)
    page.click('#recordButton')
    wait_for_request('requests.length === 6')
    assert page.evaluate("requests[5].init.body.get('diarize')") == 'false'
    assert page.evaluate("requests[5].init.body.get('transcribe_only')") == 'true'
    page.evaluate("requests[5].reply({transcription:'Bonjour', detected_lang:'fr'})")
    expect(page.locator('.text')).to_have_text('Bonjour')
    expect(page.locator('#status')).to_have_text('Micro arrêté')
    assert page.evaluate('requests[6].url') == '/api/translate-text'
    assert page.evaluate('JSON.parse(requests[6].init.body)') == {'text': 'Bonjour', 'target_lang': 'es'}

    def clip(text):
        index = page.evaluate('requests.length')
        page.click('#recordButton')
        expect(page.locator('#status')).to_have_text('À l’écoute')
        page.wait_for_timeout(800)
        page.click('#recordButton')
        wait_for_request(f"requests[{index}]?.url === '/api/upload'")
        page.evaluate("text => requests.at(-1).reply({transcription:text, detected_lang:'es'})", text)
        expect(page.locator('.text').last).to_have_text(text)

    # A slow translation does not block the next upload. Saturation opens the circuit.
    clip('Dos')
    page.evaluate('requests[6].reply({}, 503)')
    expect(page.locator('.retry:visible')).to_have_count(2)
    clip('Tres')
    expect(page.locator('.retry:visible')).to_have_count(3)
    assert page.evaluate('requests.length') == 9
    page.evaluate('''() => {
      const previous = performance.now.bind(performance);
      performance.now = () => previous() + 16000;
    }''')
    clip('Cuatro')
    assert page.evaluate('JSON.parse(requests[10].init.body).target_lang') == 'fr'
    page.evaluate("requests[10].reply({translation:'Quatre'})")
    expect(page.locator('.text').last).to_have_text('Quatre')
    page.locator('.retry').first.click()
    assert page.evaluate('requests[11].url') == '/api/translate-text'
    page.evaluate("requests[11].reply({translation:'Hola'})")
    expect(page.locator('.text')).to_have_text(['Hola', 'Dos', 'Tres', 'Quatre'])
    expect(page.locator('.source')).to_have_text(['Bonjour', 'Cuatro'])
    # Capture two adjacent chunks before ASR answers. The second may take
    # longer than the silence window to finish or to reach the browser.
    def cut(*, stop_tone=False):
        page.wait_for_timeout(800)
        if stop_tone:
            # Drain buffered samples before the next clip starts. Waiting for
            # the upload first can leave real tone samples in the next clip.
            page.evaluate('mute()')
            page.wait_for_timeout(350)
        page.evaluate('''() => {
          const previous = performance.now.bind(performance);
          performance.now = () => previous() + 7000;
        }''')

    def reply(index, text, speaker='A'):
        page.evaluate('''([i, text, identifier]) => requests[i].reply({
          transcription:text, detected_lang:'fr', diarization:{identifier}
        })''', [index, text, speaker])

    page.click('#recordButton')
    expect(page.locator('#status')).to_have_text('À l’écoute')
    cut()
    wait_for_request('requests.length === 13')
    cut()
    wait_for_request('requests.length === 14')
    reply(12, 'Bonjour. Je voudrais savoir si vous.')
    expect(page.locator('.text')).to_have_text(
        ['Hola', 'Dos', 'Tres', 'Quatre', 'Bonjour.', 'Je voudrais savoir si vous.'])
    assert page.evaluate('JSON.parse(requests[14].init.body).text') == 'Bonjour.'
    page.evaluate("requests[14].reply({translation:'Buenos días.'})")
    expect(page.locator('.text').nth(4)).to_have_text('Buenos días.')
    assert page.evaluate('requests.length') == 15
    # A strong grammatical link survives a changed diarization label.
    reply(13, 'êtes disponible demain ?', 'B')
    joined = 'Je voudrais savoir si vous êtes disponible demain ?'
    expect(page.locator('.text').last).to_have_text(joined)
    assert page.evaluate('JSON.parse(requests[15].init.body).text') == joined
    page.evaluate("requests[15].reply({translation:'¿Está disponible mañana?'})")
    expect(page.locator('.source').last).to_have_text(joined)
    expect(page.locator('.meta').last).to_contain_text('Locuteur 1 / Locuteur 2')

    cut()
    wait_for_request('requests.length === 17')
    reply(16, 'Je pensais que')
    expect(page.locator('.text').last).to_have_text('Je pensais que')
    page.wait_for_timeout(800)
    page.click('#recordButton')
    wait_for_request('requests.length === 18')
    assert page.evaluate('requests[17].url') == '/api/upload'
    reply(17, 'Oui', 'B')
    wait_for_request('requests.length === 19')
    assert page.evaluate('JSON.parse(requests[18].init.body).text') == 'Je pensais que'
    page.evaluate("requests[18].reply({translation:'Pensaba que'})")
    wait_for_request('requests.length === 20')
    assert page.evaluate('JSON.parse(requests[19].init.body).text') == 'Oui'
    page.evaluate("requests[19].reply({translation:'Sí'})")
    expect(page.locator('.text').last).to_have_text('Sí')
    # No continuation: release the original once without waiting for another upload.
    page.click('#recordButton')
    expect(page.locator('#status')).to_have_text('À l’écoute')
    cut(stop_tone=True)
    wait_for_request('requests.length === 21')
    reply(20, 'Nous attendons le train')
    expect(page.locator('.text').last).to_have_text('Nous attendons le train')
    assert page.evaluate('requests.length') == 21
    wait_for_request('requests.length === 22')
    assert page.evaluate('requests[21].url') == '/api/translate-text'
    assert page.evaluate('JSON.parse(requests[21].init.body).text') == 'Nous attendons le train'
    page.click('#recordButton')
    expect(page.locator('#status')).to_have_text('Micro arrêté')
    assert page.evaluate('requests.length') == 22
    # TTS for the complete prefix becomes ready during the next spoken clip.
    page.evaluate("requests[21].reply({translation:'Esperamos el tren'})")
    expect(page.locator('.text').last).to_have_text('Esperamos el tren')
    page.click('#settings')
    page.check('#pauseDuringSpeech')
    page.click('#preferences .close')
    page.check('#toggleTTS')
    page.click('#recordButton')
    expect(page.locator('#status')).to_have_text('À l’écoute')
    cut()
    wait_for_request('requests.length === 23')
    reply(22, 'Bonjour. Je voudrais savoir si vous')
    wait_for_request('requests.length === 24')
    page.evaluate("requests[23].reply({translation:'Hola.'})")
    wait_for_request('requests.length === 25')
    page.wait_for_timeout(600)
    page.evaluate('requests[24].reply({})')
    page.wait_for_timeout(300)
    assert page.evaluate('plays') == 0, 'TTS interrupted ongoing speech'
    page.evaluate('mute()')
    wait_for_request('requests.length === 26')
    assert page.evaluate('requests[25].url') == '/api/upload'
    reply(25, 'êtes disponible demain ?')
    wait_for_request('requests.length === 27')
    assert page.evaluate('JSON.parse(requests[26].init.body).text') == joined
    wait_for_request('plays === 1')
    expect(page.locator('#status')).to_have_text('Lecture · micro en pause')
    page.evaluate('audioPlaying.onended()')
    expect(page.locator('#status')).to_have_text('À l’écoute')
    page.click('#recordButton')

    # Manual playback may pause capture longer than the continuation window.
    page.reload()
    page.uncheck('#toggleTTS')
    page.click('#recordButton')
    expect(page.locator('#status')).to_have_text('À l’écoute')
    cut()
    wait_for_request('requests.length === 1')
    reply(0, 'Je voudrais savoir si vous')
    expect(page.locator('.meta')).to_contain_text('Suite attendue')
    page.locator('.replay').click()
    wait_for_request('requests.length === 2')
    assert page.evaluate('requests[1].url') == '/api/tts-proxy'
    page.evaluate('requests[1].reply({})')
    wait_for_request('plays === 1')
    page.wait_for_timeout(1750)
    assert page.evaluate('requests.length') == 2
    page.evaluate('audioPlaying.onended()')
    page.wait_for_timeout(800)
    page.click('#recordButton')
    wait_for_request('requests.length === 3')
    assert page.evaluate('requests[2].url') == '/api/upload'
    reply(2, 'êtes disponible demain ?')
    wait_for_request('requests.length === 4')
    assert page.evaluate('JSON.parse(requests[3].init.body).text') == joined
    expect(page.locator('.text')).to_have_text(joined)

    # Full duplex: live microphone, constant playback volume, delayed ASR echo and manual retry.
    page.reload()
    page.click('#settings')
    page.uncheck('#pauseDuringSpeech')
    page.click('#preferences .close')
    page.check('#toggleTTS')
    page.click('#recordButton')
    expect(page.locator('#status')).to_have_text('À l’écoute')
    cut()
    wait_for_request('requests.length === 1')
    reply(0, 'Bonjour à tous.')
    wait_for_request('requests.length === 2')
    page.evaluate("requests[1].reply({translation:'¡Hola a todos!'})")
    wait_for_request('requests.length === 3')
    opus = subprocess.check_output([
        'ffmpeg', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=560:sample_rate=48000',
        '-t', '12', '-c:a', 'libopus', '-f', 'ogg', 'pipe:1',
    ])
    page.evaluate('data => requests[2].replyAudio(data)', base64.b64encode(opus).decode())
    expect(page.locator('#status')).to_have_text('Lecture · micro actif')
    assert page.evaluate('playback.context === inputContext')
    assert page.evaluate('outputGain instanceof GainNode')
    assert page.evaluate('outputGain.gain.value') == 1
    cut()
    wait_for_request('requests.length === 4')
    assert page.evaluate('requests[3].url') == '/api/upload'
    page.wait_for_timeout(700)
    assert page.evaluate('outputGain.gain.value') == 1  # Speech during playback
    page.evaluate('mute()')
    wait_for_request('requests.length === 5')
    assert page.evaluate('outputGain.gain.value') == 1  # Silence after speech
    page.evaluate('playback.stop()')
    page.evaluate("requests[3].reply({transcription:'HOLA a todos.', detected_lang:'es'})")
    expect(page.locator('.meta').last).to_contain_text('Écho possible')
    assert page.evaluate('requests.length') == 5
    reply(4, 'Une autre phrase.')
    wait_for_request('requests.length === 6')
    assert page.evaluate('JSON.parse(requests[5].init.body).text') == 'Une autre phrase.'
    page.click('#recordButton')
    page.evaluate("requests[5].reply({translation:'Otra frase.'})")
    expect(page.locator('.text').last).to_have_text('Otra frase.')
    page.locator('.retry:visible').click()
    wait_for_request('requests.length === 7')
    assert page.evaluate('JSON.parse(requests[6].init.body).text') == 'HOLA a todos.'
    page.evaluate("requests[6].reply({translation:'Bonjour à tous.'})")
    expect(page.locator('.text').nth(1)).to_have_text('Bonjour à tous.')
    assert page.evaluate('requests.length') == 7

    # Opt out even on an AEC-capable device. Reload must retain the choice.
    page.click('#settings')
    page.check('#pauseDuringSpeech')
    page.reload()
    expect(page.locator('#pauseDuringSpeech')).to_be_checked()
    page.click('#recordButton')
    expect(page.locator('#status')).to_have_text('À l’écoute')
    cut()
    wait_for_request('requests.length === 1')
    reply(0, 'Bonjour.')
    wait_for_request('requests.length === 2')
    page.locator('.replay').click()
    wait_for_request('requests.length === 3')
    page.evaluate('requests[2].reply({})')
    expect(page.locator('#status')).to_have_text('Lecture · micro en pause')
    page.click('#recordButton')

    # A two-second utterance after five seconds of quiet crosses the old
    # recording-based cut. It must remain in one upload, sent after silence.
    page.reload()
    page.evaluate('window.delayTone = true')
    page.click('#recordButton')
    expect(page.locator('#status')).to_have_text('À l’écoute')
    page.wait_for_timeout(5000)
    page.evaluate('startTone()')
    page.wait_for_timeout(2100)
    assert page.evaluate('requests.length') == 0
    page.evaluate('mute()')
    wait_for_request('requests.length === 1')
    assert page.evaluate('requests[0].url') == '/api/upload'
    page.evaluate('requests[0].reply({transcription:"", diarization:{noise:true}})')
    page.click('#recordButton')
    expect(page.locator('#status')).to_have_text('Micro arrêté')
    assert page.evaluate('requests.length') == 1
    assert not errors, errors
    page.close()


if __name__ == '__main__':
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=os.getenv('CHROMIUM_PATH'))
        run(browser)
        browser.close()
