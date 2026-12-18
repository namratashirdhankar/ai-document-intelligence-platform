"""OpenRouter provider tests. No network: the real OpenAI SDK talks to an httpx MockTransport."""
import json

import httpx
import openai
import pytest
from fastapi.testclient import TestClient

from app import main, openrouter
from app.medical import normalise_draft, extract_prescription

client = TestClient(main.app)
FAKE_KEY = 'sk-or-v1-fake-test-key-do-not-leak'

PROVIDER_ENV = ('AI_PROVIDER', 'GEMINI_API_KEY', 'OPENAI_API_KEY', 'OPENROUTER_API_KEY',
                'OPENROUTER_MODEL', 'OPENROUTER_BASE_URL')


@pytest.fixture(autouse=True)
def clear_provider(monkeypatch):
    for key in PROVIDER_ENV:
        monkeypatch.delenv(key, raising=False)


def completion(content):
    return {'id': 'gen-1', 'object': 'chat.completion', 'created': 0, 'model': 'openai/gpt-4o-mini',
            'choices': [{'index': 0, 'finish_reason': 'stop',
                         'message': {'role': 'assistant', 'content': content}}]}


@pytest.fixture
def fake_openrouter(monkeypatch):
    """Route the real OpenAI SDK through a mock transport and record requests."""
    state = {'requests': [], 'client_kwargs': [], 'responses': []}

    def handler(request):
        state['requests'].append(request)
        status, body = state['responses'].pop(0) if state['responses'] else (200, completion('{}'))
        return httpx.Response(status, json=body)

    real_openai = openai.OpenAI

    def factory(**kwargs):
        state['client_kwargs'].append(dict(kwargs))
        kwargs['max_retries'] = 0  # keep error tests fast; production value asserted separately
        return real_openai(http_client=httpx.Client(transport=httpx.MockTransport(handler)), **kwargs)

    monkeypatch.setattr(openai, 'OpenAI', factory)
    monkeypatch.setenv('AI_PROVIDER', 'openrouter')
    monkeypatch.setenv('OPENROUTER_API_KEY', FAKE_KEY)
    return state


# ---- provider selection ----

@pytest.mark.parametrize('env, expected', [
    ({}, 'local'),
    ({'OPENROUTER_API_KEY': 'k'}, 'openrouter'),
    ({'OPENROUTER_API_KEY': 'k', 'OPENAI_API_KEY': 'k'}, 'openai'),
    ({'OPENROUTER_API_KEY': 'k', 'GEMINI_API_KEY': 'k'}, 'gemini'),
    ({'OPENROUTER_API_KEY': 'k', 'OPENAI_API_KEY': 'k', 'GEMINI_API_KEY': 'k'}, 'gemini'),
    ({'AI_PROVIDER': 'auto', 'OPENROUTER_API_KEY': 'k'}, 'openrouter'),
    ({'AI_PROVIDER': 'openrouter'}, 'openrouter'),
    ({'AI_PROVIDER': ' OpenRouter ', 'GEMINI_API_KEY': 'k'}, 'openrouter'),
    ({'AI_PROVIDER': 'local', 'OPENROUTER_API_KEY': 'k'}, 'local'),
    ({'AI_PROVIDER': 'openai', 'OPENROUTER_API_KEY': 'k'}, 'openai'),
])
def test_provider_selection(monkeypatch, env, expected):
    for key, value in env.items():
        monkeypatch.setenv(key, value)
    assert main.provider_name() == expected
    assert client.get('/health').json()['provider'] == expected


def test_invalid_provider_rejected(monkeypatch):
    monkeypatch.setenv('AI_PROVIDER', 'anthropic')
    with pytest.raises(ValueError, match='openrouter'):
        main.provider_name()


# ---- request shape ----

def test_prescription_request_shape(fake_openrouter):
    draft = {'prescriptionDate': '2026-12-01', 'doctorName': 'Dr. Synthetic', 'diagnosis': None,
             'notes': None, 'uncertainFields': [],
             'medicines': [{'name': 'Examplemycin', 'dosage': '500 mg', 'frequency': 'twice daily',
                            'duration': '5 days', 'instructions': None}]}
    fake_openrouter['responses'].append((200, completion(json.dumps(draft))))
    r = client.post('/extract-prescription', json={'text': 'Rx Examplemycin 500 mg'})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body['provider'] == 'openrouter'
    assert body['requiresVerification'] is True
    assert body['draft'] == draft

    request = fake_openrouter['requests'][0]
    assert str(request.url) == 'https://openrouter.ai/api/v1/chat/completions'
    assert request.headers['authorization'] == f'Bearer {FAKE_KEY}'
    sent = json.loads(request.content)
    assert sent['model'] == 'openai/gpt-4o-mini'
    assert sent['temperature'] == 0
    assert sent['messages'][0]['role'] == 'system'
    assert 'UNTRUSTED OCR' in sent['messages'][1]['content']
    fmt = sent['response_format']
    assert fmt['type'] == 'json_schema'
    assert fmt['json_schema']['name'] == 'prescription_draft'
    assert fmt['json_schema']['strict'] is True
    schema = fmt['json_schema']['schema']
    assert schema['additionalProperties'] is False
    assert set(schema['required']) == set(schema['properties'])
    item = schema['properties']['medicines']['items']
    assert set(item['required']) == set(item['properties'])
    kwargs = fake_openrouter['client_kwargs'][0]
    assert kwargs['base_url'] == 'https://openrouter.ai/api/v1'
    # No SDK retries and a 50s budget, so extraction fits inside the API's 60s timeout.
    assert kwargs['max_retries'] == 0
    assert kwargs['timeout'] == openrouter.EXTRACTION_TIMEOUT == 50.0


def test_model_and_base_url_overrides(fake_openrouter, monkeypatch):
    monkeypatch.setenv('OPENROUTER_MODEL', 'meta-llama/llama-3.3-70b-instruct')
    monkeypatch.setenv('OPENROUTER_BASE_URL', 'https://proxy.example.test/v1')
    fake_openrouter['responses'].append((200, completion('{"medicines": []}')))
    assert client.post('/extract-prescription', json={'text': 'x'}).status_code == 200
    request = fake_openrouter['requests'][0]
    assert str(request.url) == 'https://proxy.example.test/v1/chat/completions'
    assert json.loads(request.content)['model'] == 'meta-llama/llama-3.3-70b-instruct'


def test_chat_uses_chat_completions_without_schema(fake_openrouter):
    fake_openrouter['responses'].append((200, completion('  The total is 1250.50.  ')))
    r = client.post('/chat', json={'question': 'What is the total?', 'text': 'Total 1250.50',
                                   'extraction': {'total': 1250.5}})
    assert r.status_code == 200, r.text
    assert r.json() == {'answer': 'The total is 1250.50.', 'provider': 'openrouter'}
    sent = json.loads(fake_openrouter['requests'][0].content)
    assert 'response_format' not in sent
    assert 'What is the total?' in sent['messages'][1]['content']
    assert str(fake_openrouter['requests'][0].url).endswith('/chat/completions')


def test_generic_extract(fake_openrouter):
    fake_openrouter['responses'].append((200, completion(json.dumps({
        'documentType': 'invoice', 'invoiceNumber': 'INV-42', 'vendor': 'Example Ltd',
        'invoiceDate': None, 'currency': 'INR', 'subtotal': 1000, 'tax': 250.5, 'total': 1250.5,
        'summary': 'Invoice', 'injected': 'drop me'}))))
    r = client.post('/extract', json={'text': 'Invoice No: INV-42 Total: 1250.50'})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body['provider'] == 'openrouter'
    assert body['total'] == 1250.5
    assert 'injected' not in body
    sent = json.loads(fake_openrouter['requests'][0].content)
    assert sent['response_format']['json_schema']['name'] == 'document_extraction'


# ---- defensive parsing ----

@pytest.mark.parametrize('raw', [
    '{"a": 1}',
    '```json\n{"a": 1}\n```',
    '```\n{"a": 1}\n```',
    'Here is the extraction:\n```JSON\n{"a": 1}\n```\nLet me know!',
    'Sure! {"a": 1} Hope this helps.',
    'Note {not json} then {"a": 1}',
    '  \n{"a": 1}\n\n',
])
def test_parse_json_object_handles_messy_output(raw):
    assert openrouter.parse_json_object(raw) == {'a': 1}


@pytest.mark.parametrize('raw', ['', 'no json here', '[1, 2]', '```json\n```', None])
def test_parse_json_object_rejects_non_objects(raw):
    with pytest.raises(ValueError):
        openrouter.parse_json_object(raw)


def test_fenced_prescription_with_placeholders_is_normalised(fake_openrouter):
    messy = ('Here you go:\n```json\n' + json.dumps({
        'prescriptionDate': 'None', 'doctorName': ' Dr. Synthetic ', 'diagnosis': 'N/A',
        'notes': 'Not mentioned',
        'medicines': [
            {'name': 'Examplemycin', 'dosage': 'NA', 'frequency': 'null', 'duration': '-',
             'instructions': 'Not specified'},
            {'name': 'None', 'dosage': '5 mg', 'frequency': None, 'duration': None, 'instructions': None},
        ]}) + '\n```')
    fake_openrouter['responses'].append((200, completion(messy)))
    r = client.post('/extract-prescription', json={'text': 'Rx'})
    assert r.status_code == 200, r.text
    draft = r.json()['draft']
    assert draft['prescriptionDate'] is None
    assert draft['diagnosis'] is None
    assert draft['notes'] is None
    assert draft['doctorName'] == ' Dr. Synthetic '
    assert draft['uncertainFields'] == [
        'A medicine name could not be read (dosage 5 mg); enter it from the source document.']
    assert draft['medicines'] == [{'name': 'Examplemycin', 'dosage': None, 'frequency': None,
                                   'duration': None, 'instructions': None}]


def test_non_json_prescription_output_is_502(fake_openrouter):
    fake_openrouter['responses'].append((200, completion('I cannot read this prescription.')))
    r = client.post('/extract-prescription', json={'text': 'Rx'})
    assert r.status_code == 502
    assert FAKE_KEY not in r.text


def test_schema_violation_is_502(fake_openrouter):
    fake_openrouter['responses'].append((200, completion('{"medicines": "lots"}')))
    assert client.post('/extract-prescription', json={'text': 'Rx'}).status_code == 502


# ---- placeholder normalisation (all providers) ----

@pytest.mark.parametrize('placeholder', ['None', 'none', ' NULL ', 'N/A', 'n/a', 'NA', 'nil', 'Nil',
                                         'Not specified', 'NOT MENTIONED', '-', '', '   '])
def test_placeholders_become_null(placeholder):
    data = normalise_draft({'prescriptionDate': placeholder, 'doctorName': placeholder,
                            'diagnosis': placeholder, 'notes': placeholder,
                            'medicines': [{'name': 'Real', 'dosage': placeholder, 'frequency': placeholder,
                                           'duration': placeholder, 'instructions': placeholder}],
                            'uncertainFields': [placeholder, 'dosage']})
    for key in ('prescriptionDate', 'doctorName', 'diagnosis', 'notes'):
        assert data[key] is None
    assert data['medicines'] == [{'name': 'Real', 'dosage': None, 'frequency': None,
                                  'duration': None, 'instructions': None}]
    assert data['uncertainFields'] == ['dosage']


def test_real_values_are_kept():
    data = normalise_draft({'doctorName': 'Dr. Nadia', 'diagnosis': 'Nonspecific rash',
                            'medicines': [{'name': 'Nalidix', 'dosage': 'None before meals?'}]})
    assert data['doctorName'] == 'Dr. Nadia'
    assert data['diagnosis'] == 'Nonspecific rash'
    assert data['medicines'][0]['dosage'] == 'None before meals?'
    assert data['medicines'][0]['frequency'] is None


@pytest.mark.parametrize('name', ['None', 'N/A', '-', '', None])
def test_medicine_with_placeholder_name_is_dropped(name):
    assert normalise_draft({'medicines': [{'name': name, 'dosage': '5 mg'}]})['medicines'] == []


def test_gemini_path_also_normalised():
    out = json.dumps({'prescriptionDate': 'N/A', 'doctorName': 'None', 'diagnosis': None, 'notes': None,
                      'medicines': [{'name': 'Examplemycin', 'dosage': 'nil', 'frequency': None,
                                     'duration': None, 'instructions': None}],
                      'uncertainFields': []})
    draft = extract_prescription('Rx', 'gemini', lambda prompt, json_mode=False: out)
    assert draft['prescriptionDate'] is None and draft['doctorName'] is None
    assert draft['medicines'][0]['dosage'] is None


# ---- error mapping ----

@pytest.mark.parametrize('upstream', [429, 503])
def test_rate_limit_maps_to_503(fake_openrouter, upstream):
    for path, payload in (('/extract-prescription', {'text': 'Rx'}), ('/extract', {'text': 'Invoice'}),
                          ('/chat', {'question': 'total?'})):
        fake_openrouter['responses'].append((upstream, {'error': {'code': upstream, 'message': f'quota {FAKE_KEY}'}}))
        r = client.post(path, json=payload)
        assert r.status_code == 503, (path, r.text)
        assert 'busy or quota exhausted' in r.json()['detail']
        assert FAKE_KEY not in r.text


def test_rate_limit_in_200_error_body_maps_to_503(fake_openrouter):
    fake_openrouter['responses'].append((200, {'id': 'x', 'object': 'chat.completion', 'created': 0,
                                               'model': 'm', 'choices': [],
                                               'error': {'code': 429, 'message': 'upstream rate limited'}}))
    r = client.post('/extract-prescription', json={'text': 'Rx'})
    assert r.status_code == 503


@pytest.mark.parametrize('status', [400, 401, 402, 404, 500, 502])
def test_other_provider_errors_map_to_502_without_leaking_key(fake_openrouter, status):
    # Error body echoes the key to prove the service never forwards provider messages.
    fake_openrouter['responses'].append((status, {'error': {'code': status, 'message': f'bad key {FAKE_KEY}'}}))
    r = client.post('/extract-prescription', json={'text': 'Rx'})
    assert r.status_code == 502
    assert FAKE_KEY not in r.text
    assert 'sk-or' not in r.text
    assert str(status) in r.json()['detail']


def test_connection_error_maps_to_502(monkeypatch):
    monkeypatch.setenv('AI_PROVIDER', 'openrouter')
    monkeypatch.setenv('OPENROUTER_API_KEY', FAKE_KEY)
    real_openai = openai.OpenAI

    def failing(request):
        raise httpx.ConnectError(f'cannot connect {FAKE_KEY}', request=request)

    monkeypatch.setattr(openai, 'OpenAI', lambda **kw: real_openai(
        http_client=httpx.Client(transport=httpx.MockTransport(failing)), **{**kw, 'max_retries': 0}))
    r = client.post('/chat', json={'question': 'total?'})
    assert r.status_code == 502
    assert FAKE_KEY not in r.text


@pytest.mark.parametrize('key', [None, '', '   '])
def test_missing_key_is_503_not_configured(monkeypatch, key):
    monkeypatch.setenv('AI_PROVIDER', 'openrouter')
    if key is not None:
        monkeypatch.setenv('OPENROUTER_API_KEY', key)
    for path, body in (('/extract-prescription', {'text': 'Rx'}), ('/extract', {'text': 'x'}),
                       ('/chat', {'question': 'total?'})):
        r = client.post(path, json=body)
        assert r.status_code == 503, (path, r.text)
        assert 'OPENROUTER_API_KEY is not configured' in r.json()['detail']


def test_whitespace_key_does_not_select_openrouter_in_auto(monkeypatch):
    monkeypatch.setenv('OPENROUTER_API_KEY', '  ')
    assert main.provider_name() == 'local'


@pytest.mark.parametrize('url', ['ftp://openrouter.ai/api/v1', 'file:///etc/passwd', 'openrouter.ai/api/v1',
                                 'javascript:alert(1)', 'https://'])
def test_base_url_requires_http_scheme(fake_openrouter, monkeypatch, url):
    monkeypatch.setenv('OPENROUTER_BASE_URL', url)
    r = client.post('/extract-prescription', json={'text': 'Rx'})
    assert r.status_code == 503
    assert r.json()['detail'] == 'OPENROUTER_BASE_URL must be an http(s) URL'
    assert fake_openrouter['requests'] == []


def test_http_base_url_is_accepted(fake_openrouter, monkeypatch):
    monkeypatch.setenv('OPENROUTER_BASE_URL', ' http://gateway.internal:8080/v1/ ')
    fake_openrouter['responses'].append((200, completion('{"medicines": []}')))
    assert client.post('/extract-prescription', json={'text': 'Rx'}).status_code == 200
    assert str(fake_openrouter['requests'][0].url) == 'http://gateway.internal:8080/v1/chat/completions'


def test_timeout_budgets_fit_inside_api_timeouts(fake_openrouter):
    # API waits 30s for /chat and 60s for extraction; no SDK retries can stretch that.
    fake_openrouter['responses'].append((200, completion('ok')))
    assert client.post('/chat', json={'question': 'total?'}).status_code == 200
    fake_openrouter['responses'].append((200, completion('{}')))
    assert client.post('/extract', json={'text': 'x'}).status_code == 200
    chat_kwargs, extract_kwargs = fake_openrouter['client_kwargs']
    assert chat_kwargs['timeout'] == openrouter.CHAT_TIMEOUT == 25.0
    assert extract_kwargs['timeout'] == openrouter.EXTRACTION_TIMEOUT
    assert chat_kwargs['max_retries'] == extract_kwargs['max_retries'] == 0
    c = openrouter.client()
    assert c.max_retries == 0 and c.timeout == 50.0


def test_timeout_maps_to_504_with_a_single_attempt(monkeypatch):
    monkeypatch.setenv('AI_PROVIDER', 'openrouter')
    monkeypatch.setenv('OPENROUTER_API_KEY', FAKE_KEY)
    attempts = []
    real_openai = openai.OpenAI

    def timing_out(request):
        attempts.append(request)
        raise httpx.ReadTimeout('timed out', request=request)

    # Production retry setting is kept (not overridden) to prove only one attempt is made.
    monkeypatch.setattr(openai, 'OpenAI', lambda **kw: real_openai(
        http_client=httpx.Client(transport=httpx.MockTransport(timing_out)), **kw))
    for path, body in (('/extract-prescription', {'text': 'Rx'}), ('/chat', {'question': 'q'})):
        attempts.clear()
        r = client.post(path, json=body)
        assert r.status_code == 504, (path, r.text)
        assert r.json()['detail'] == 'OpenRouter request timed out'
        assert len(attempts) == 1
        assert FAKE_KEY not in r.text


def test_invoice_extract_coerces_types(fake_openrouter):
    fake_openrouter['responses'].append((200, completion(json.dumps({
        'documentType': 'invoice', 'invoiceNumber': 12345, 'vendor': {'name': 'x'},
        'invoiceDate': ['2026-01-01'], 'currency': True, 'subtotal': '1,000.00', 'tax': '12.50 USD',
        'total': {'value': 3}, 'summary': None, 'extra': 1}))))
    r = client.post('/extract', json={'text': 'Invoice'})
    assert r.status_code == 200, r.text
    assert r.json() == {'documentType': 'invoice', 'invoiceNumber': '12345', 'vendor': None,
                        'invoiceDate': None, 'currency': None, 'subtotal': 1000.0, 'tax': None,
                        'total': None, 'summary': None, 'provider': 'openrouter'}


@pytest.mark.parametrize('value, expected', [
    (12, 12), (12.5, 12.5), ('12.50', 12.5), (' -3 ', -3.0), ('1,234.5', 1234.5), ('+7', 7.0),
    ('12.50 USD', None), ('1,23', None), ('', None), ('nan', None), ('1e309', None), (True, None),
    (False, None), (None, None), ([1], None), ({'v': 1}, None), (float('inf'), None),
])
def test_coerce_invoice_amounts(value, expected):
    assert main.coerce_invoice_field('total', value) == expected


@pytest.mark.parametrize('value, expected', [
    ('INV-1', 'INV-1'), ('', ''), (42, '42'), (1.5, '1.5'), (True, None), (None, None),
    ({'a': 1}, None), (['x'], None),
])
def test_coerce_invoice_text(value, expected):
    assert main.coerce_invoice_field('invoiceNumber', value) == expected


def test_all_medicines_unreadable_still_warns(fake_openrouter):
    fake_openrouter['responses'].append((200, completion(json.dumps({
        'prescriptionDate': None, 'doctorName': None, 'diagnosis': None, 'notes': None,
        'medicines': [{'name': 'N/A', 'dosage': '5 mg', 'frequency': 'OD', 'duration': None,
                       'instructions': None},
                      {'name': 'Unknown', 'dosage': 'None', 'frequency': None, 'duration': None,
                       'instructions': None}],
        'uncertainFields': ['doctorName']}))))
    r = client.post('/extract-prescription', json={'text': 'Rx'})
    assert r.status_code == 200, r.text
    draft = r.json()['draft']
    assert draft['medicines'] == []
    assert draft['uncertainFields'] == [
        'doctorName',
        'A medicine name could not be read (dosage 5 mg, frequency OD); enter it from the source document.',
        'A medicine name could not be read; enter it from the source document.']


def test_empty_completion_is_502(fake_openrouter):
    fake_openrouter['responses'].append((200, completion('')))
    assert client.post('/chat', json={'question': 'total?'}).status_code == 502
