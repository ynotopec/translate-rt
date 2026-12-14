from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient

from test_pipeline import api


@pytest.mark.parametrize('language,expected', [('en', 'fr'), ('de', 'fr'), ('fr', 'en'), ('', 'fr')])
def test_short_conversation_clip(language, expected):
    text = 'An example utterance'
    with (
        TestClient(api.app) as client,
        patch.object(api, 'call_whisper', return_value={'text': text, 'language': language}),
        patch.object(api, 'detect_language', return_value='') as detect,
        patch.object(api, 'translate_text', return_value='Translated') as translate,
        patch.object(api, 'call_diarization') as diarize,
    ):
        response = client.post('/upload', data={
            'primary_lang': 'fr', 'target_lang': 'en', 'conversation': 'true', 'diarize': 'false',
        }, files={'file': ('clip.webm', b'x' * 4000, 'audio/webm')})
    assert response.status_code == 200
    assert response.json()[f'translation_{expected}'] == 'Translated'
    translate.assert_called_once_with(text, expected)
    diarize.assert_not_called()
    assert detect.call_count == (0 if language else 1)


def test_default_upload_retains_small_file_filter_and_two_targets():
    with (
        TestClient(api.app) as client,
        patch.object(api, 'call_whisper', return_value={'text': 'A long enough utterance'}) as transcribe,
        patch.object(api, 'detect_language', return_value='de'),
        patch.object(api, 'translate_text', side_effect=lambda text, lang: lang),
        patch.object(api, 'call_diarization', return_value={}) as diarize,
    ):
        for size in (4000, 16000):
            response = client.post('/upload', data={'primary_lang': 'fr', 'target_lang': 'en'},
                                   files={'file': ('clip.webm', b'x' * size, 'audio/webm')})
            assert response.status_code == 200
            if size == 4000:
                assert response.json()['transcription'] == ''
        assert response.json()['translation_fr'] == 'fr'
        assert response.json()['translation_en'] == 'en'
        diarize.assert_called_once()
        transcribe.assert_called_once()
