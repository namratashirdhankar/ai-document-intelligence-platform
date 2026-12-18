"""OpenRouter provider: OpenAI-compatible Chat Completions (OpenRouter has no Responses API)."""
import json
import os
import re

DEFAULT_BASE_URL = 'https://openrouter.ai/api/v1'
DEFAULT_MODEL = 'openai/gpt-4o-mini'


class ProviderError(Exception):
    """Provider failure with an HTTP status and a message that is safe to return to clients."""

    def __init__(self, status_code: int, detail: str):
        super().__init__(detail)
        self.status_code = status_code
        self.detail = detail


BUSY = ProviderError(503, 'OpenRouter model busy or quota exhausted; retry later')

# Per-request budgets that fit inside the API's own timeouts (30s for /chat, 60s for
# /extract and /extract-prescription). The SDK does not retry, so these are worst cases.
CHAT_TIMEOUT = 25.0
EXTRACTION_TIMEOUT = 50.0


def model_name():
    return os.getenv('OPENROUTER_MODEL') or DEFAULT_MODEL


def base_url():
    url = (os.getenv('OPENROUTER_BASE_URL') or '').strip() or DEFAULT_BASE_URL
    if not re.match(r'^https?://[^\s/]+', url, re.I):
        raise ProviderError(503, 'OPENROUTER_BASE_URL must be an http(s) URL')
    return url.rstrip('/')


def client(timeout=EXTRACTION_TIMEOUT):
    key = (os.getenv('OPENROUTER_API_KEY') or '').strip()
    if not key:
        raise ProviderError(503, 'OpenRouter is selected but OPENROUTER_API_KEY is not configured')
    url = base_url()
    from openai import OpenAI
    return OpenAI(
        api_key=key,
        base_url=url,
        timeout=timeout,
        max_retries=0,
        default_headers={'X-Title': 'AI Document Intelligence Platform'},
    )


def _status_of(exc):
    status = getattr(exc, 'status_code', None)
    if status is None:
        status = getattr(getattr(exc, 'response', None), 'status_code', None)
    return status


def complete(messages, schema=None, schema_name='response', timeout=CHAT_TIMEOUT):
    """Run one chat completion and return the assistant text.

    Raw provider exceptions are never surfaced: their text can include request details.
    """
    import openai
    kwargs = {'model': model_name(), 'messages': messages, 'temperature': 0}
    if schema is not None:
        kwargs['response_format'] = {
            'type': 'json_schema',
            'json_schema': {'name': schema_name, 'strict': True, 'schema': schema},
        }
    try:
        completion = client(timeout).chat.completions.create(**kwargs)
    except ProviderError:
        raise
    except openai.RateLimitError:
        raise BUSY from None
    except openai.APIStatusError as exc:
        if _status_of(exc) in (429, 503):  # rate limited, or no upstream provider available
            raise BUSY from None
        raise ProviderError(502, f'OpenRouter request failed (HTTP {_status_of(exc)})') from None
    except openai.APITimeoutError:
        raise ProviderError(504, 'OpenRouter request timed out') from None
    except Exception as exc:  # connection errors, malformed responses
        raise ProviderError(502, f'OpenRouter request failed ({type(exc).__name__})') from None
    # OpenRouter can answer HTTP 200 with an error object instead of choices.
    error = getattr(completion, 'error', None)
    if error is None and getattr(completion, 'model_extra', None):
        error = completion.model_extra.get('error')
    if error:
        code = error.get('code') if isinstance(error, dict) else getattr(error, 'code', None)
        if str(code) == '429':
            raise BUSY
        raise ProviderError(502, 'OpenRouter returned an error instead of a completion')
    choices = getattr(completion, 'choices', None) or []
    content = choices[0].message.content if choices and choices[0].message else None
    if not content or not content.strip():
        raise ProviderError(502, 'OpenRouter returned an empty completion')
    return content


def parse_json_object(text):
    """Parse a JSON object from model output that may be fenced or wrapped in prose."""
    if not isinstance(text, str):
        raise ValueError('model output is not text')
    cleaned = text.strip()
    fenced = re.search(r'```(?:json|JSON)?\s*(.*?)```', cleaned, re.S)
    if fenced:
        cleaned = fenced.group(1).strip()
    try:
        data = json.loads(cleaned)
    except ValueError:
        data = None
        decoder = json.JSONDecoder()
        for match in re.finditer(r'\{', cleaned):
            try:
                data, _ = decoder.raw_decode(cleaned, match.start())
                break
            except ValueError:
                continue
    if not isinstance(data, dict):
        raise ValueError('model output did not contain a JSON object')
    return data


def complete_json(system, user, schema, schema_name):
    content = complete(
        [{'role': 'system', 'content': system + ' Respond with a single JSON object only.'},
         {'role': 'user', 'content': user}],
        schema=schema, schema_name=schema_name, timeout=EXTRACTION_TIMEOUT,
    )
    try:
        return parse_json_object(content)
    except ValueError:
        raise ProviderError(502, 'OpenRouter returned output that is not valid JSON') from None
