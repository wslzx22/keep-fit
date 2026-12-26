"""Use a temporary data directory and stub all Keep traffic at the transport boundary."""
from http.client import HTTPConnection
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import threading
import unittest
from unittest.mock import patch

import keep_import
import keep_tool as app
from records import call_keep, LIST_PATH


class ServiceTests(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        temp = Path(directory.name)
        for name, filename in (("DATA_DIR", ""), ("ACCOUNTS_PATH", "accounts.json"),
                               ("PRESETS_PATH", "presets.json"), ("LOG_PATH", "requests.log")):
            change = patch.object(app, name, str(temp / filename))
            change.start()
            self.addCleanup(change.stop)
        transport = patch.object(app, "call_keep")
        self.transport = transport.start()
        self.addCleanup(transport.stop)
        self.server = app.ThreadingHTTPServer(("127.0.0.1", 0), app.Handler)
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        threading.Thread(target=self.server.serve_forever, args=(0.02,), daemon=True).start()

    def request(self, route, payload=None, status=200, headers=None):
        client = HTTPConnection("127.0.0.1", self.server.server_port, timeout=3)
        try:
            client.request("GET" if payload is None else "POST", route,
                           json.dumps(payload) if payload is not None else None,
                           {"Content-Type": "application/json", **(headers or {})})
            response = client.getresponse()
            body = response.read()
            self.assertEqual(response.status, status)
            if response.headers.get_content_type() == "application/json":
                return json.loads(body)
            return body
        finally:
            client.close()

    def test_ui_and_fixed_routes(self):
        page = self.request("/").decode()
        self.assertEqual(page.count('data-tab="'), 2)
        self.assertIn('onclick="openVideo()"', page)
        self.assertNotIn('id="group"', page)
        self.assertNotIn('role="dialog"', page)
        for name in app.UI_FILES:
            self.assertTrue(self.request("/" + name))
        self.request("/api/proxy", {"method": "GET", "path": LIST_PATH}, 404)
        self.request("/api/records", {}, 403, {"Origin": "https://example.org"})
        self.request("/api/tokens", None, 403, {"Host": "example.org"})
        self.request("/api/write", {}, 415, {"Content-Type": "text/plain"})
        self.assertIn("error", self.request("/api/write", {"token":"demo","draft":{}}))
        self.transport.assert_not_called()
        with self.assertRaises(ValueError):
            call_keep("demo", "POST", LIST_PATH, {})

    def test_read_edit_write_and_check_returned_fields(self):
        detail = dict(id="src", startTime=1700000000000, duration=420,
                      distance=912.34, geoPoints="map", feel=4, sportLoad=70,
                      crossKmPoints=[dict(altitude=0, totalDuration=420)])
        self.transport.side_effect = [
            (200, json.dumps({"data": {"records":[detail]}})),
            (200, json.dumps({"data":detail})),
            (200, '{"ok":true,"data":{"logId":"target"}}'),
            (200, json.dumps({"data":dict(detail, id="target", feel=7)})),
        ]
        user = {"token":"Bearer demo"}
        rows = self.request("/api/records", user)["records"]
        clone = self.request("/api/clone", dict(user, logId=rows[0]["id"]))
        self.assertEqual(clone["profile"]["trainingLoad"], 70)
        edited = self.request("/api/payload/apply", dict(draft=clone["draft"],fields={
            "feel":7, "trainingLoad":72.5,
            "profile":{"hr":[[0,95],[420,122]], "alt":[[0,-9],[420,0]]}}))
        self.assertEqual(self.transport.call_count, 2)
        draft = edited["draft"]
        self.assertEqual(draft["geoPoints"],"map")
        self.assertEqual(edited["profile"]["alt"][-1],[420,0])
        uploaded = self.request("/api/write", dict(user, draft=draft))
        self.transport.assert_called_with("demo", "POST", "/pd/v5/sportlog", draft)
        self.assertTrue(uploaded["ok"])
        checked = self.request("/api/record/summary", dict(user, logId=uploaded["logId"]))
        self.assertEqual(checked["summary"]["trainingLoad"],70)
        self.assertTrue(checked["summary"]["splitOnly"])
        self.assertEqual(checked["summary"]["heartPoints"],0)
        self.assertNotIn("demo",Path(app.LOG_PATH).read_text())

    def test_duplicates_business_errors_and_timeouts_do_not_count_as_writes(self):
        draft = dict(startTime=1700000000000,duration=45,distance=120,trainingType="running")
        for status, text in [(200,'{"ok":true,"data":{"uploadStatus":"EXISTED","logId":"old"}}'),
                             (200,'{"ok":false,"errorCode":100010}'), (200,'{"message":"unknown"}'),
                             (200,'{"ok":true,"data":{"uploadStatus":"FAILED"}}'), (-1,""),(429,"")]:
            self.transport.reset_mock()
            self.transport.return_value=(status,text)
            result=self.request("/api/write", {"token":"demo","draft":draft})
            self.assertFalse(result["ok"])
            self.assertEqual(result["logId"],"")
            self.transport.assert_called_once()

    def test_import_polling_stops_on_expired_account(self):
        with patch.object(keep_import, "call_keep", return_value=(401,"")) as send:
            with self.assertRaisesRegex(ValueError,"失效"):
                keep_import.wait_record("demo",1000)
            send.assert_called_once()

    def test_custom_presets_are_local(self):
        profile = {"alt": [[0,-3],[60,8]]}
        data = {"duration": 60, "trainingLoad": 12.5, "profile": profile}
        self.request("/api/presets/save", {"name":"demo","data":data})
        self.assertEqual(self.request("/api/presets")["presets"][-1]["data"], data)
        self.request("/api/presets/delete", {"name":"demo"})
        self.assertFalse(any(p["name"]=="demo" for p in self.request("/api/presets")["presets"]))
        self.transport.assert_not_called()
