import json
import pytest
import httpx
from fastapi.testclient import TestClient
from app import main

client = TestClient(main.app)

@pytest.fixture(autouse=True)
def clear_provider(monkeypatch):
    for key in ('AI_PROVIDER', 'GEMINI_API_KEY', 'OPENAI_API_KEY'):
        monkeypatch.delenv(key, raising=False)

def test_local_fallback():
    r = client.post('/extract', json={'text': 'INVOICE\nInvoice No: INV-42\nTotal: 1250.50'})
    assert r.status_code == 200
    assert r.json()['invoiceNumber'] == 'INV-42'
    assert r.json()['total'] == 1250.50

def test_gemini_extraction(monkeypatch):
    monkeypatch.setenv('AI_PROVIDER', 'gemini')
    monkeypatch.setenv('GEMINI_API_KEY', 'fake-test-key')
    calls = []
    def fake_post(url, **kwargs):
        calls.append((url, kwargs))
        request = httpx.Request('POST', url)
        return httpx.Response(200, request=request, json={'candidates': [{'content': {'parts': [{'text': json.dumps({
            'documentType': 'invoice', 'invoiceNumber': 'INV-42', 'vendor': 'Example Ltd',
            'invoiceDate': '2026-10-04', 'currency': 'INR', 'subtotal': 1000,
            'tax': 250.5, 'total': 1250.5, 'summary': 'Invoice'
        })}]}}]})
    monkeypatch.setattr(main.httpx if hasattr(main, 'httpx') else __import__('httpx'), 'post', fake_post)
    r = client.post('/extract', json={'text': 'Invoice No: INV-42 Total: 1250.50'})
    assert r.status_code == 200, r.text
    assert r.json()['provider'] == 'gemini'
    assert r.json()['total'] == 1250.5
    assert calls[0][1]['headers']['x-goog-api-key'] == 'fake-test-key'
    assert calls[0][1]['json']['generationConfig']['responseMimeType'] == 'application/json'

def test_gemini_chat(monkeypatch):
    monkeypatch.setenv('AI_PROVIDER', 'gemini')
    monkeypatch.setenv('GEMINI_API_KEY', 'fake-test-key')
    monkeypatch.setattr(main, 'gemini_generate', lambda prompt, json_mode=False: 'Total is INR 1250.50')
    r = client.post('/chat', json={'question': 'What is the total?', 'text': 'Total 1250.50',
                                  'extraction': {'total': 1250.5}})
    assert r.status_code == 200
    assert r.json() == {'answer': 'Total is INR 1250.50', 'provider': 'gemini'}

def test_gemini_missing_key_returns_502(monkeypatch):
    monkeypatch.setenv('AI_PROVIDER', 'gemini')
    r = client.post('/extract', json={'text': 'Invoice Total: 10'})
    assert r.status_code == 502
    assert 'key' not in r.text.lower()

def test_auto_selects_gemini(monkeypatch):
    monkeypatch.setenv('GEMINI_API_KEY', 'fake')
    monkeypatch.setenv('OPENAI_API_KEY', 'fake')
    assert client.get('/health').json()['provider'] == 'gemini'

def test_empty_question_rejected():
    assert client.post('/chat', json={'question': '  '}).status_code == 400

def test_no_hallucinated_local_answer():
    r = client.post('/chat', json={'question': 'What is the tax?', 'extraction': {}})
    assert 'not available' in r.json()['answer'].lower()
