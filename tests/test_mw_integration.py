"""Offline contract tests for the Merriam-Webster integrations.

These use payloads shaped like the documented Dictionary and Thesaurus API
responses. Live key checks are available from the app's Dictionary settings
screen ("Test keys"), since no API keys are stored in this repository.
"""

from __future__ import annotations

import unittest
from unittest.mock import patch

import app


SAMPLE_DICTIONARY = [
    {
        "meta": {
            "id": "happy:1",
            "syns": [["glad", "cheerful", "content"]],
            "ants": [["sad", "unhappy"]],
        },
        "hwi": {
            "hw": "happy",
            "prs": [{"mw": "ˈha-pē"}],
        },
        "fl": "adjective",
        "shortdef": ["feeling or showing pleasure or contentment"],
    }
]


SAMPLE_THESAURUS = [
    {
        "meta": {
            "id": "happy:1",
            "syns": [["glad", "cheerful", "content", "joyful"]],
            "ants": [["sad", "unhappy", "miserable"]],
        },
        "hwi": {"hw": "happy"},
        "fl": "adjective",
        "def": [
            {
                "sseq": [
                    [
                        [
                            "sense",
                            {
                                "dt": [["text", "feeling or showing pleasure"]],
                                "syn_list": [
                                    [{"wd": "glad"}, {"wd": "cheerful"}, {"wd": "content"}]
                                ],
                                "ant_list": [[{"wd": "sad"}, {"wd": "unhappy"}]],
                                "rel_list": [[{"wd": "blissful"}]],
                            },
                        ]
                    ]
                ]
            }
        ],
        "shortdef": ["feeling or showing pleasure or contentment"],
    }
]


class MerriamWebsterContractTests(unittest.TestCase):
    def test_dictionary_payload_parsing(self):
        parsed = app.parse_mw(SAMPLE_DICTIONARY, "happy")
        self.assertEqual(parsed["term"], "happy")
        self.assertEqual(parsed["senses"][0]["partOfSpeech"], "adjective")
        self.assertEqual(parsed["senses"][0]["definition"], "feeling or showing pleasure or contentment")
        self.assertIn("glad", parsed["senses"][0]["synonyms"])
        self.assertEqual(parsed["source"]["label"], "Merriam-Webster")

    def test_thesaurus_payload_parsing(self):
        synonyms, antonyms, used = app.parse_mw_thesaurus(SAMPLE_THESAURUS, "happy")
        self.assertTrue(used)
        self.assertIn("glad", synonyms)
        self.assertIn("joyful", synonyms)
        self.assertIn("sad", antonyms)
        self.assertIn("miserable", antonyms)
        # The response's "related words" list is not treated as a synonym.
        self.assertNotIn("blissful", synonyms)

    def test_thesaurus_payload_without_entry_is_safe(self):
        synonyms, antonyms, used = app.parse_mw_thesaurus(["happyish", "happily"], "happy")
        self.assertEqual(synonyms, [])
        self.assertEqual(antonyms, [])
        self.assertFalse(used)

    def test_thesaurus_words_flow_into_card_payload(self):
        parsed = app.parse_mw(SAMPLE_DICTIONARY, "happy")
        thesaurus_synonyms, thesaurus_antonyms, used = app.parse_mw_thesaurus(
            SAMPLE_THESAURUS, "happy"
        )
        self.assertTrue(used)
        result = app.enrich_lookup(
            parsed,
            "happy",
            thesaurus_synonyms + ["merry"],
            thesaurus_antonyms + ["blue"],
            [],
        )
        self.assertEqual(result["definition"], "feeling or showing pleasure or contentment")
        self.assertIn("cheerful", result["synonyms"])
        self.assertIn("merry", result["synonyms"])
        self.assertIn("sad", result["antonyms"])
        self.assertTrue(result["senses"])

    def test_missing_test_key_is_reported_without_network(self):
        result = app.test_mw_reference("", app.MW_URL, "Collegiate Dictionary")
        self.assertFalse(result["ok"])
        self.assertEqual(result["code"], "missing_key")

    def test_test_mw_keys_handles_both_missing_keys(self):
        result = app.test_mw_keys("", "")
        self.assertFalse(result["dictionary"]["ok"])
        self.assertFalse(result["thesaurus"]["ok"])
        self.assertEqual(result["dictionary"]["code"], "missing_key")
        self.assertEqual(result["thesaurus"]["code"], "missing_key")

    def test_full_merriam_lookup_merges_thesaurus_without_network(self):
        def fake_fetch(url, **kwargs):
            if "thesaurus" in url:
                return SAMPLE_THESAURUS
            return SAMPLE_DICTIONARY

        with patch.object(app, "fetch_json", side_effect=fake_fetch), patch.object(
            app, "fetch_datamuse", return_value=[]
        ):
            result = app.lookup_mw("happy", "test-dictionary-key", "test-thesaurus-key")

        self.assertEqual(result["definition"], "feeling or showing pleasure or contentment")
        self.assertTrue(result["source"].get("thesaurus"))
        self.assertEqual(result["source"]["license"], "Merriam-Webster Dictionary & Thesaurus")
        self.assertIn("joyful", result["synonyms"])
        self.assertIn("sad", result["antonyms"])

    def test_full_merriam_lookup_survives_thesaurus_failure(self):
        def fake_fetch(url, **kwargs):
            if "thesaurus" in url:
                raise app.RemoteError("thesaurus unavailable", status=500)
            return SAMPLE_DICTIONARY

        with patch.object(app, "fetch_json", side_effect=fake_fetch), patch.object(
            app, "fetch_datamuse", return_value=[]
        ):
            result = app.lookup_mw("happy", "test-dictionary-key", "test-thesaurus-key")

        self.assertEqual(result["definition"], "feeling or showing pleasure or contentment")
        self.assertFalse(result["source"].get("thesaurus", False))
        self.assertIn("glad", result["synonyms"])

    def test_key_tester_reports_both_connections_when_mocked(self):
        with patch.object(app, "fetch_json", return_value=[{"meta": {"id": "happy"}}]):
            result = app.test_mw_keys("dictionary-key", "thesaurus-key")
        self.assertTrue(result["dictionary"]["ok"])
        self.assertTrue(result["thesaurus"]["ok"])

    def test_key_tester_classifies_invalid_key_response(self):
        error = app.RemoteError("unexpected response")
        error.body_hint = "Invalid API key. Not subscribed for this reference."
        with patch.object(app, "fetch_json", side_effect=error):
            result = app.test_mw_keys("dictionary-key", "thesaurus-key")
        self.assertEqual(result["dictionary"]["code"], "invalid_key")
        self.assertEqual(result["thesaurus"]["code"], "invalid_key")

    def test_cache_namespace_does_not_contain_raw_key(self):
        namespace = app._mw_cache_namespace("secret-dictionary-key", "secret-thesaurus-key")
        self.assertTrue(namespace.startswith("mw-"))
        self.assertNotIn("secret", namespace)
        self.assertNotEqual(
            namespace,
            app._mw_cache_namespace("secret-dictionary-key", "different-thesaurus-key"),
        )


if __name__ == "__main__":
    unittest.main()
