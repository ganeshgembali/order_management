import unittest
from unittest.mock import patch

import app as app_module
from pydantic import ValidationError


class OrderExtractionTests(unittest.TestCase):
    @patch("app.generate_text")
    def test_extract_order_returns_structured_items(self, generate):
        generate.return_value = (
            '{"intent":"PLACE_ORDER","language":"English","items":['
            '{"requestedName":"Maggi","quantity":10,"unit":"box","packSize":null},'
            '{"requestedName":"Oil","quantity":5,"unit":"tin","packSize":null}'
            '],"needsClarification":false}'
        )

        result = app_module.extract_order(
            app_module.OrderExtractionRequest(
                text="I need 10 Maggi boxes and 5 oil tins."
            )
        )

        self.assertEqual(result.intent, "PLACE_ORDER")
        self.assertEqual(result.items[0].requestedName, "Maggi")
        self.assertEqual(result.items[0].quantity, 10)
        self.assertFalse(result.needsClarification)

    def test_missing_quantity_is_preserved_for_clarification(self):
        parsed = app_module.parse_extraction_json(
            '{"intent":"PLACE_ORDER","language":"English","items":'
            '[{"requestedName":"Rice","quantity":null,"unit":"bag","packSize":null}],'
            '"needsClarification":true}'
        )
        result = app_module.OrderExtractionResponse.model_validate(parsed)

        self.assertIsNone(result.items[0].quantity)
        self.assertTrue(result.needsClarification)

    def test_extracted_brand_is_preserved_for_product_validation(self):
        parsed = app_module.parse_extraction_json(
            '{"intent":"PLACE_ORDER","language":"English","items":'
            '[{"requestedName":"noodles","brand":"Maggi","quantity":2,'
            '"unit":"box","packSize":12}],"needsClarification":false}'
        )
        result = app_module.OrderExtractionResponse.model_validate(parsed)

        self.assertEqual(result.items[0].brand, "Maggi")
        self.assertEqual(result.items[0].packSize, 12)

    def test_malformed_json_is_rejected(self):
        with self.assertRaisesRegex(ValueError, "malformed JSON"):
            app_module.parse_extraction_json("not json")

    def test_invalid_output_shape_is_rejected(self):
        with self.assertRaises(ValidationError):
            app_module.OrderExtractionResponse.model_validate(
                {"intent": "UNKNOWN", "language": "English", "items": [], "needsClarification": False}
            )


if __name__ == "__main__":
    unittest.main()
