import http.client
import io
import json
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from discipline_ai import HOST, Provider, Relay, load_provider, scan_with_provider

TOKEN = "fixture-pairing-code"
PROVIDER = Provider("https://fixture.invalid/v1/messages", "fixture.invalid", "test-model", "Authorization", "Bearer fixture-secret")
DATA = {"notes": [{"id": 1, "text": "模拟失败原因"}], "known": []}


class RelayTests(unittest.TestCase):
    def setUp(self):
        self.calls = []

        def mock_scan(provider, data):
            self.calls.append(data)
            return {"groups": []}

        self.server = Relay((HOST, 0), TOKEN, PROVIDER, mock_scan)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join()

    def req(self, path="/status", method="POST", token=TOKEN, origin="null", data=None, extra=None):
        headers = {"Origin": origin, "Content-Type": "application/json"}
        if token:
            headers["Authorization"] = f"Bearer {token}"
        conn = http.client.HTTPConnection(HOST, self.server.server_port, timeout=5)
        try:
            conn.request(method, path, json.dumps(data or {}), {**headers, **(extra or {})})
            res = conn.getresponse()
            return res.status, dict(res.getheaders()), res.read()
        finally:
            conn.close()

    def test_file_origin_preflight_and_status_never_call_model_or_return_credentials(self):
        status, headers, _ = self.req(method="OPTIONS", token=None, extra={"Access-Control-Request-Method": "POST"})
        self.assertEqual(status, 204)
        self.assertEqual(headers["Access-Control-Allow-Origin"], "null")
        self.assertIn("Authorization", headers["Access-Control-Allow-Headers"])
        status, _, body = self.req()
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body), {"host": "fixture.invalid", "model": "test-model"})
        self.assertEqual(self.calls, [])

    def test_scan_requires_pairing_and_rejects_extra_trade_fields(self):
        self.assertEqual(self.req("/scan", token=None, data=DATA)[0], 401)
        self.assertEqual(self.req("/scan", origin="https://test.invalid", data=DATA)[0], 403)
        self.assertEqual(self.req("/scan", data=DATA, extra={"Host": "test.invalid"})[0], 403)
        self.assertEqual(self.req("/scan", data={**DATA, "trades": []})[0], 400)
        self.assertEqual(self.calls, [])
        self.assertEqual(self.req("/scan", data=DATA)[0], 200)
        self.assertEqual(self.calls, [DATA])


class ProviderTests(unittest.TestCase):
    def test_config_mapping_without_printing_token_or_requiring_network(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "settings.json"
            config = {"env": {"ANTHROPIC_BASE_URL": "https://fixture.invalid/v1", "ANTHROPIC_AUTH_TOKEN": "fixture-secret",
                              "ANTHROPIC_DEFAULT_HAIKU_MODEL": "test-model"}}
            path.write_text(json.dumps(config), encoding="utf-8")
            self.assertEqual(load_provider(path), PROVIDER)
            config["env"]["ANTHROPIC_BASE_URL"] = "http://fixture.invalid"
            path.write_text(json.dumps(config), encoding="utf-8")
            with self.assertRaises(ValueError):
                load_provider(path)

    @patch("discipline_ai.build_opener")
    def test_messages_request_passes_only_given_evidence_and_parses_provider_output(self, make_opener):
        data = {"stop_reason": "end_turn", "content": [
            {"type": "text", "text": '```json\n{"groups": []}\n```'}
        ]}
        make_opener.return_value.open.return_value = io.BytesIO(json.dumps(data).encode())
        self.assertEqual(scan_with_provider(PROVIDER, DATA), {"groups": []})
        request = make_opener.return_value.open.call_args.args[0]
        payload = json.loads(request.data)
        self.assertEqual(request.full_url, PROVIDER.url)
        self.assertEqual(request.get_header("Authorization"), PROVIDER.credential)
        self.assertEqual(json.loads(payload["messages"][0]["content"]), DATA)
        self.assertNotIn("tools", payload)
        data["stop_reason"] = "max_tokens"
        make_opener.return_value.open.return_value = io.BytesIO(json.dumps(data).encode())
        with self.assertRaises(RuntimeError):
            scan_with_provider(PROVIDER, DATA)


if __name__ == "__main__":
    unittest.main()
