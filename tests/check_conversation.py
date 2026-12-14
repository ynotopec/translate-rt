"""Optional Chromium smoke test. Never sends microphone data or contacts providers."""
import os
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
  requests.push({url, init, reply: data => resolve(Response.json(data))});
});
navigator.mediaDevices.getUserMedia = async () => {
  const ctx = new AudioContext();
  const stream = ctx.createMediaStreamDestination();
  const tone = ctx.createOscillator();
  tone.connect(stream);
  tone.start();
  await ctx.resume();
  return stream.stream;
};
window.Audio = class {
  play() { plays++; return Promise.resolve(); }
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
    page.wait_for_function('requests.length === 3')
    expect(page.locator('.message')).to_have_count(0)
    page.evaluate("requests[0].reply({transcription:'Un', detected_lang:'fr', translation_es:'Uno'})")
    expect(page.locator('.text')).to_have_text(['Uno', 'Deux'])
    assert page.evaluate('requests[3].url') == '/api/tts-proxy'
    page.uncheck('#toggleTTS')
    assert page.evaluate('requests[3].init.signal.aborted')
    page.evaluate('requests[3].reply({})')
    page.wait_for_timeout(800)
    page.click('#recordButton')
    page.wait_for_function('requests.length === 5')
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
    page.wait_for_function('requests.length === 6')
    assert page.evaluate("requests[5].init.body.get('diarize')") == 'false'
    page.evaluate('requests[5].reply({})')
    expect(page.locator('#status')).to_have_text('Micro arrêté')
    assert not errors, errors
    page.close()


if __name__ == '__main__':
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=os.getenv('CHROMIUM_PATH'))
        run(browser)
        browser.close()
