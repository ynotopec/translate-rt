"""Make the standalone API importable without installing or starting services."""
import os
import sys
from pathlib import Path

# The API validates provider configuration at import time; give tests a
# deterministic placeholder domain instead of relying on production defaults.
os.environ.setdefault('AI_DEV_API_DOMAIN', 'providers.example.invalid')
# The Flask proxy needs a configured backend base; tests mock the outbound
# requests.post call, so a placeholder is enough.
os.environ.setdefault('TRANSLATE_RT_API_BASE', 'https://api.example.invalid')

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

# The Flask frontend imports its sibling security module.
sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
