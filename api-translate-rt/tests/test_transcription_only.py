from unittest.mock import patch

from fastapi.testclient import TestClient

from test_pipeline import api


def test_transcription_only_skips_translation_and_preserves_speaker():
    with (
        TestClient(api.app) as client,
        patch.object(api, 'call_whisper', return_value={'text': 'Bonjour à tous', 'language': 'fr'}),
        patch.object(api, 'call_diarization', return_value={'identifier': 'Alice'}),
        patch.object(api, 'translate_text', return_value='Hello everyone') as translate,
    ):
        files = {'file': ('clip.webm', b'clip', 'audio/webm')}
        data = {'conversation': 'true', 'primary_lang': 'fr', 'target_lang': 'en'}
        response = client.post('/upload', files=files, data={**data, 'transcribe_only': 'true'})
        assert response.status_code == 200
        assert response.json() == {
            'transcription': 'Bonjour à tous', 'detected_lang': 'fr',
            'diarization': {'identifier': 'Alice'},
        }
        translate.assert_not_called()
        legacy = client.post('/upload', files=files, data=data)
        assert legacy.json()['translation_en'] == 'Hello everyone'
        translate.assert_called_once_with('Bonjour à tous', 'en')
