"""Offline Keep draft and actual route studio → FIT → Python regression tests."""

import base64
import copy
import gzip
import json
from pathlib import Path
import shutil
import subprocess
import sys
import unittest
from unittest.mock import patch

TOOL = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(TOOL))

import keep_tool as app
import workout


def source():
    return {
        "startTime": 1_700_000_000_000, "duration": 600, "distance": 2000,
        "geoPoints": "preserve-existing-track", "calorie": 100,
        "averageStepFrequency": 162, "totalSteps": 1630,
        "feel": 13, "trainingLoad": 101.5,
        "heartRate": {**workout.heart_payload([[0, 100], [300, 150], [600, 120]], 600),
                      "wearableDevices": ["original-device"]},
        "altitudePoints": [{"timeAxis": 0, "altitude": -10},
                           {"timeAxis": 300, "altitude": 40},
                           {"timeAxis": 600, "altitude": 0}],
        "crossKmPoints": [{"totalDuration": 300, "altitude": 40, "latitude": 32.5},
                          {"totalDuration": 600, "altitude": 0, "latitude": 32.6}],
    }


class DraftTests(unittest.TestCase):
    def setUp(self):
        self.model = source()
        self.draft = app.build_clone_payload(self.model)

    def apply(self, **fields):
        return app.apply_clone_fields(self.draft, self.model, fields)

    def test_read_and_unchanged_form_preserve_opaque_source(self):
        self.assertEqual(self.apply(), self.draft)
        edited = self.apply(distance=2000, duration=600, cadence=162, calorie=100,
                            hrAvg=130, hrMax=150, profile={}, startTime=1_800_000_000_000)
        self.assertEqual(edited["endTime"], 1_800_000_600_000)
        for key in ("geoPoints", "heartRate", "altitudePoints", "crossKmPoints",
                    "feel", "trainingLoad", "totalSteps"):
            self.assertEqual(edited[key], self.model[key])
        self.assertEqual(app.profile_preview(edited)["alt"], [[0, -10], [300, 40], [600, 0]])

    def test_numeric_strings_from_keep_are_writable(self):
        source_row = dict(self.model, startTime="1700000000000.0", duration="600.0", distance="2000.52")
        draft = app.build_clone_payload(source_row, shift_sec=60)
        self.assertEqual(draft["distance"], 2000.52)
        self.assertEqual(draft["duration"], 600)
        self.assertEqual(draft["startTime"], 1_700_000_060_000)
        self.assertEqual(draft["endTime"], 1_700_000_660_000)

    def test_new_curves_keep_exact_nodes_and_recompute_splits(self):
        original = copy.deepcopy(self.model)
        profile = {"hr": [[0, 80], [300, 180], [600, 120]], "alt": [[0, 0], [300, 80], [600, -5]]}
        edited = self.apply(profile=profile, trainingLoad=0, feel=30, hrAvg=140)
        self.assertEqual(self.model, original)
        self.assertEqual(edited["heartRate"]["averageHeartRate"], 140)
        self.assertEqual(edited["heartRate"]["maxHeartRate"], 180)
        points = json.loads(gzip.decompress(base64.b64decode(edited["heartRate"]["heartRates"])))
        self.assertEqual([(p["timeAxis"], p["beatsPerMinute"]) for p in points[::300]],
                         [(0, 80), (300, 180), (600, 120)])
        self.assertEqual([p["averageHeartRate"] for p in edited["crossKmPoints"]], [130, 150])
        self.assertEqual([p["altitude"] for p in edited["crossKmPoints"]], [80, -5])
        self.assertEqual(edited["crossKmPoints"][1]["latitude"], 32.6)
        self.assertEqual([edited[k] for k in ("totalAscent", "totalDescent")], [80, 85])
        self.assertEqual(edited["trainingLoad"], 0)
        self.assertEqual(edited["feel"], 30)

    def test_edit_only_altitude_preserves_original_heart(self):
        edited = self.apply(profile={"alt": [[0, -30], [600, 90]]})
        self.assertEqual(edited["heartRate"], self.draft["heartRate"])
        self.assertEqual(edited["crossKmPoints"][0]["altitude"], 30)
        self.assertEqual(edited["trainingLoad"], 101.5)

    def test_duration_scales_source_and_recomputes_pace(self):
        edited = self.apply(duration=900)
        preview = app.profile_preview(edited)
        self.assertEqual(preview["hr"], [[0, 100], [450, 150], [900, 120]])
        self.assertEqual(preview["alt"], [[0, -10], [450, 40], [900, 0]])
        self.assertEqual(edited["heartRate"]["wearableDevices"], ["original-device"])
        self.assertEqual(edited["averagePace"], 450)
        self.assertEqual(edited["averageSpeed"], 8)
        self.assertEqual(edited["totalSteps"], 2430)
        self.assertEqual(edited["geoPoints"], self.model["geoPoints"])

    def test_sparse_source_has_split_altitudes_and_alternate_load(self):
        self.draft.pop("altitudePoints")
        self.draft["sportLoad"] = self.draft.pop("trainingLoad")
        preview = app.profile_preview(self.draft)
        self.assertEqual(preview["alt"], [[300, 40], [600, 0]])
        self.assertEqual(preview["trainingLoad"], 101.5)
        self.assertEqual(self.apply(trainingLoad=82)["sportLoad"], 82)

    def test_unknown_compressed_payload_stays_untouched_and_bounded(self):
        self.draft["heartRate"]["heartRates"] = "not-a-curve"
        self.assertEqual(app.profile_preview(self.draft)["hr"], [])
        self.assertEqual(self.apply(feel=19)["heartRate"], self.draft["heartRate"])
        self.draft["heartRate"]["heartRates"] = base64.b64encode(gzip.compress(b"x" * 4096)).decode()
        with patch.object(workout, "MAX_DECODED", 100):
            self.assertEqual(app.profile_preview(self.draft)["hr"], [])

    def test_short_legacy_preset_finishes_at_actual_duration(self):
        edited = self.apply(duration=3, hrAvg=120, hrMax=140)
        points = app.profile_preview(edited)["hr"]
        self.assertEqual([p[0] for p in points], [0, 1, 2, 3])
        self.assertEqual(points[-1], [3, 140])

    def test_long_curve_retains_off_grid_peak_in_preview(self):
        edited = self.apply(duration=7200,
                            profile={"hr": [[0, 90], [386, 110], [387, 200], [389, 110], [7200, 100]]})
        preview = app.profile_preview(edited)
        self.assertLessEqual(len(preview["hr"]), 512)
        self.assertIn([387, 200], preview["hr"])
        self.assertEqual(preview["hr"][-1], [7200, 100])

    def test_fit_uses_measured_km_time_and_does_not_invent_altitude(self):
        draft = app.build_payload_guess({
            "distanceM": 2000, "elapsedSec": 600, "startEpochMs": self.model["startTime"],
            "points": [
                {"timeAxis": 0, "dist": 0, "hr": 110},
                {"timeAxis": 190, "dist": 950, "hr": 130},
                {"timeAxis": 210, "dist": 1050, "hr": 140},
                {"timeAxis": 600, "dist": 2000, "hr": 160},
            ],
        })
        self.assertEqual(draft["crossKmPoints"][0]["totalDuration"], 200)
        self.assertEqual(app.profile_preview(draft)["alt"], [])

    def test_all_feel_values_survive_rpe_scaling(self):
        for n in range(1, 31):
            fields = workout.fit_session_metrics({"workout_rpe": round(n * 100 / 30)})
            self.assertEqual(fields["feel"], n)

    def test_bad_input_is_rejected_before_allocation(self):
        for params in ({"duration": 0}, {"duration": 999_999_999}, {"distance": -1},
                       {"trainingLoad": float("nan")}, {"trainingLoad": -1}, {"feel": 31},
                       {"feel": 0}, {"feel": 3.2}, {"laps": 999_999_999}, {"profile": []},
                       {"profile": {"hr": [[0, 100], [600, 255]]}},
                       {"profile": {"hr": [[0, 100], [599, 155]]}},
                       {"profile": {"hr": [[0, 100.1], [600, 155]]}},
                       {"profile": {"alt": [[0.1, 100], [600, 155]]}},
                       {"profile": {"hr": [[0, 90], [0, 95]]}},
                       {"profile": {"alt": [[0, -501], [600, 0]]}},
                       {"profile": {"alt": [[0, 20], [601, 0]]}}):
            with self.subTest(params=params), self.assertRaises(ValueError):
                self.apply(**params)


@unittest.skipUnless(app.fitdecode and shutil.which("node"), "requires fitdecode and Node")
class FitRoundTripTests(unittest.TestCase):
    def make_fit(self, metrics):
        script = """
          import { simulate } from './src/core/simulate.js';
          import { buildFit } from './src/core/build.js';
          const sim = simulate({
            route: [{lat:30.48,lng:114.30},{lat:30.482,lng:114.30},{lat:30.482,lng:114.302}],
            mode: 'run', seed: 44, startTime: '2026-12-01T07:00:00+08:00', duration: 320,
            profile: {hr:[[0,90],[157,177],[320,133]],alt:[[0,0],[163,66.2],[320,-5.4]]},
            ...JSON.parse(process.argv[1])
          });
          process.stdout.write(buildFit(sim));
        """
        raw = subprocess.check_output(["node", "--input-type=module", "-e", script, json.dumps(metrics)],
                                      cwd=TOOL.parent / "fit-route-studio", timeout=15)
        parsed = app.parse_fit(raw)
        draft = app.build_payload_guess(parsed)
        json.dumps(draft, allow_nan=False)
        return parsed, draft, app.profile_preview(draft)

    def test_real_fit_file_contains_both_curves_rpe_and_load(self):
        parsed, draft, preview = self.make_fit({"feel": 17, "trainingLoad": 83.25})
        self.assertEqual(parsed["feel"], 17)
        self.assertEqual(parsed["trainingLoad"], 83.25)
        self.assertEqual(preview["feel"], 17)
        self.assertEqual(preview["trainingLoad"], 83.25)
        self.assertEqual(preview["hr"][0], [0, 90])
        self.assertIn([157, 177], preview["hr"])
        self.assertEqual(preview["hr"][-1], [320, 133])
        self.assertEqual(preview["alt"][0], [0, 0])
        self.assertIn([163, 66.2], preview["alt"])
        self.assertEqual(preview["alt"][-1], [320, -5.4])
        self.assertEqual(draft["crossKmPoints"][-1]["altitude"], -5.4)
        self.assertGreater(draft["averageStepFrequency"], 0)
        self.assertNotIn("profile", draft)
        self.assertNotIn("geoPoints", draft)

    def test_missing_metrics_do_not_invent_values(self):
        parsed, draft, preview = self.make_fit({})
        self.assertIsNone(parsed["feel"])
        self.assertIsNone(preview["trainingLoad"])
        self.assertNotIn("trainingLoad", draft)
        self.assertEqual(draft["feel"], -1)


if __name__ == "__main__":
    unittest.main()
