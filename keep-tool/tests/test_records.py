import json
import unittest
from unittest.mock import Mock, call, patch

from records import LIST_PATH, normalize_token, read_record, read_records


def reply(data):
    return 200, json.dumps({"ok": True, "data": data})


class RecordReadTests(unittest.TestCase):
    def test_explicit_token_and_safe_record_ids(self):
        self.assertEqual(normalize_token(" Authorization:   beARer  abc.def "), "abc.def")
        send = Mock()
        for token in ("", None, "Bearer ", "one two", "one\nAnother: two"):
            with self.subTest(token=token), self.assertRaises(ValueError):
                read_records(token, send)
        for key in ("", None, "../admin", "a?b", "a#b", "%2f", "a/b", "x" * 129):
            with self.subTest(key=key), self.assertRaises(ValueError):
                read_record("one", key, send)
        send.assert_not_called()

    def test_grouped_flat_and_large_id_rows(self):
        row = {"id": 9999999999999999999, "distance": "5010.5", "startTime": 500,
               "vendor": {"source": "test", "extra": "not for UI"}}
        data = {"records": [{"logs": [{"stats": row}, {"stats": row}, {}]},
                            {"logs": [{"logId": "other", "stats": {"startTime": 600}}]},
                            {"logId": "first", "startTime": 900, "distance": "NaN"}]}
        send = Mock(return_value=reply(data))
        rows = read_records("Bearer account-A", send)
        send.assert_called_once_with("account-A", "GET", LIST_PATH, None)
        self.assertEqual([r["id"] for r in rows], ["first", "other", str(row["id"])])
        self.assertIsNone(rows[0]["distance"])
        self.assertEqual(rows[-1]["distance"], 5010.5)
        self.assertEqual(rows[-1]["vendor"], {"source": "test"})

    def test_empty_lists_are_distinct_from_missing_or_invalid_data(self):
        for data in ([], {"records": []}, {"records": [{"logs": []}]}, {"logs": []}):
            with self.subTest(data=data):
                self.assertEqual(read_records("one", Mock(return_value=reply(data))), [])
        for data in (None, {}, {"records": "oops"}, {"records": [{"logs": [{"stats": {}}]}]}):
            with self.subTest(data=data), self.assertRaises(ValueError):
                read_records("one", Mock(return_value=reply(data)))

    def test_no_retries_on_auth_throttling_or_invalid_json(self):
        cases = [
            (200, '{"ok":false,"errorCode":100010,"data":{"records":[]}}', "失效"),
            (200, '{"ok":false,"errorCode":"123456","data":{"records":[]}}', "123456"),
            (200, '{"success":false,"data":{"records":[]}}', "未能返回"),
            (200, "not JSON", "解析"),
            (401, "", "失效"), (403, "", "拒绝"), (429, "", "限制"),
        ]
        for status, body, message in cases:
            send = Mock(return_value=(status, body))
            with self.subTest(status=status, body=body), self.assertRaisesRegex(ValueError, message):
                read_records("one", send)
            send.assert_called_once()

    @patch("records.time.sleep")
    def test_one_retry_for_transient_get_errors_only(self, sleep):
        for failure in (TimeoutError(), (-1, ""), (503, "busy")):
            with self.subTest(failure=failure):
                send = Mock(side_effect=[failure, reply({"records": []})])
                self.assertEqual(read_records("two", send), [])
                self.assertEqual(send.call_args_list, [call("two", "GET", LIST_PATH, None)] * 2)
        send = Mock(return_value=(-1, "private details"))
        with self.assertRaisesRegex(ValueError, "网络") as ctx:
            read_records("one", send)
        self.assertEqual(send.call_count, 2)
        self.assertNotIn("private details", str(ctx.exception))
        self.assertEqual(sleep.call_count, 4)

    def test_record_for_selected_account_only(self):
        model = {"id": "r-1", "startTime": 1000, "duration": 120, "geoPoints": "sample"}
        send = Mock(return_value=reply(model))
        self.assertEqual(read_record("two", " r-1 ", send), model)
        send.assert_called_once_with("two", "GET", "/pd/v3/runninglog/r-1", None)
        for bad in (None, [], {}, dict(model, duration=0), dict(model, id="another")):
            with self.subTest(model=bad), self.assertRaises(ValueError):
                read_record("two", "r-1", Mock(return_value=reply(bad)))


if __name__ == "__main__":
    unittest.main()
