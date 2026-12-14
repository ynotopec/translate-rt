const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, '../static/js/code.js'), 'utf8');
const body = source.slice(source.indexOf('  function translationFor('), source.indexOf('  function child('));
const translationFor = new Function(body + '\nreturn translationFor;')();
function render(result, target = 'es', primary = 'fr') {
  return translationFor(result, primary, target);
}

test('third language is translated to primary even when destination is available', () => {
  const result = render({ transcription: 'Hello', detected_lang: 'en', translation_fr: 'Bonjour', translation_es: 'Hola' });
  assert.equal(result.translated, 'Bonjour');
  assert.equal(result.ttsText, 'Bonjour');
});
test('primary language is translated towards destination with TTS', () => {
  const result = render({ transcription: 'Bonjour', detected_lang: 'fr', translation_es: 'Hola' });
  assert.equal(result.translated, 'Hola');
  assert.equal(result.ttsText, 'Hola');
});
test('destination language is translated back to primary with TTS', () => {
  const result = render({ transcription: 'Hola', detected_lang: 'es', translation_fr: 'Bonjour' });
  assert.equal(result.translated, 'Bonjour');
  assert.equal(result.ttsText, 'Bonjour');
});
test('reverse direction uses the selected primary language', () => {
  const result = render({ transcription: 'Hello', detected_lang: 'en', translation_pt: 'Olá' }, 'en', 'pt');
  assert.equal(result.translated, 'Olá');
  assert.equal(result.ttsText, 'Olá');
});
test('missing reverse translation preserves original without TTS', () => {
  const result = render({ transcription: 'Hola', detected_lang: 'es', translation_es: 'Hola' });
  assert.equal(result.translated, 'Hola');
  assert.equal(result.ttsText, null);
});
test('identical selected languages preserve original without TTS', () => {
  const result = render({ transcription: 'Bonjour', detected_lang: 'fr', translation_fr: 'Bonjour' }, 'fr');
  assert.equal(result.translated, 'Bonjour');
  assert.equal(result.ttsText, null);
});
test('unidentified language is translated to primary', () => {
  const result = render({ transcription: 'Hello', translation_fr: 'Bonjour', translation_es: 'Hola' });
  assert.equal(result.translated, 'Bonjour');
  assert.equal(result.ttsText, 'Bonjour');
});
test('missing destination for primary speech preserves original', () => {
  const result = render({ transcription: 'Bonjour', detected_lang: 'fr', translation_fr: 'Bonjour' });
  assert.equal(result.translated, 'Bonjour');
  assert.equal(result.ttsText, null);
});
test('missing primary translation for third language preserves original', () => {
  const result = render({ transcription: 'Hello', detected_lang: 'en', translation_es: 'Hola' });
  assert.equal(result.translated, 'Hello');
  assert.equal(result.ttsText, null);
});

test('noise and empty transcripts produce no messages', () => {
  assert.equal(render({ transcription: 'noise', diarization: { noise: true } }), null);
  assert.equal(render({ transcription: '  ' }), null);
});
