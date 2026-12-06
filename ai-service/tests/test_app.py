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

    @patch("app.generate_text")
    def test_extract_order_classifies_intents_and_uses_conversation_context(self, generate):
        for intent in (
            "PLACE_ORDER",
            "INQUIRE",
            "CHECK_STOCK",
            "CHECK_CREDIT",
            "CHECK_ORDER_STATUS",
            "CHECK_PAYMENT_DUE",
            "CANCEL",
            "OTHER",
        ):
            with self.subTest(intent=intent):
                generate.return_value = (
                    '{"intent":"' + intent + '","language":"Hindi","items":[],'
                    '"needsClarification":false,"orderNumber":null}'
                )
                result = app_module.extract_order(
                    app_module.OrderExtractionRequest(
                        text="aur 2 aur",
                        context=[
                            app_module.ContextMessage(
                                role="customer", content="5 Maggi boxes"
                            )
                        ],
                    )
                )
                self.assertEqual(result.intent, intent)
                self.assertIn("5 Maggi boxes", generate.call_args.args[0])

    def test_prompt_defines_account_intents_without_requiring_a_product(self):
        prompt = app_module.build_order_extraction_prompt("What is my order status?")
        for intent in ("CHECK_ORDER_STATUS", "CHECK_PAYMENT_DUE", "CHECK_CREDIT"):
            self.assertIn(intent, prompt)
        self.assertIn("never requiring a product", prompt)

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

    def test_reasoning_block_and_surrounding_text_are_tolerated(self):
        payload = '{"intent":"OTHER","language":"English","items":[],"needsClarification":false}'
        for raw in (
            "<think>The customer wants rice.\n{not json}</think>\n" + payload,
            "Here is the JSON:\n" + payload + "\nHope that helps.",
            "```json\n" + payload + "\n```",
        ):
            with self.subTest(raw=raw[:30]):
                self.assertEqual(
                    app_module.parse_extraction_json(raw)["intent"], "OTHER"
                )

    @patch("app.generate_text")
    def test_extra_model_keys_do_not_discard_a_valid_extraction(self, generate):
        generate.return_value = (
            '<think>reasoning</think>{"intent":"PLACE_ORDER","language":"English",'
            '"items":[{"requestedName":"basmati rice","quantity":20,"unit":"bags",'
            '"note":"urgent"}],"needsClarification":false,"confidence":0.9}'
        )

        result = app_module.extract_order(
            app_module.OrderExtractionRequest(text="I need 20 bags of basmati rice")
        )

        self.assertEqual(result.items[0].requestedName, "basmati rice")
        self.assertEqual(result.items[0].quantity, 20)
        self.assertEqual(result.items[0].unit, "bags")

    def test_invalid_output_shape_is_rejected(self):
        with self.assertRaises(ValidationError):
            app_module.OrderExtractionResponse.model_validate(
                {"intent": "UNKNOWN", "language": "English", "items": [], "needsClarification": False}
            )

    @patch("app.generate_text")
    def test_reranker_can_only_select_a_retrieved_candidate(self, generate):
        product_id = "0123456789abcdef01234567"
        request = app_module.ProductRerankRequest(
            request="Maggi noodles",
            intent="PLACE_ORDER",
            candidates=[
                app_module.RerankCandidate(
                    productId=product_id,
                    name="Maggi Noodles 12-Pack",
                    brand="Maggi",
                    unit="box",
                    packSize=12,
                )
            ],
        )
        generate.return_value = (
            '{"selectedProductId":"' + product_id
            + '","confidence":0.94,"ambiguous":false,"reason":"Name and pack match"}'
        )

        result = app_module.rerank_products(request)

        self.assertEqual(result.selectedProductId, product_id)
        self.assertFalse(result.ambiguous)

    @patch("app.generate_text")
    def test_reranker_rejects_an_id_not_in_catalogue_candidates(self, generate):
        request = app_module.ProductRerankRequest(
            request="rice",
            intent="CHECK_STOCK",
            candidates=[
                app_module.RerankCandidate(
                    productId="0123456789abcdef01234567",
                    name="Rice bag",
                    unit="bag",
                )
            ],
        )
        generate.return_value = (
            '{"selectedProductId":"fedcba9876543210fedcba98","confidence":0.99,'
            '"ambiguous":false,"reason":"invented"}'
        )

        with self.assertRaises(app_module.HTTPException) as raised:
            app_module.rerank_products(request)
        self.assertEqual(raised.exception.status_code, 502)

    @patch("app.generate_text")
    def test_grounded_response_returns_validated_short_text(self, generate):
        generate.return_value = '{"reply":"There are 12 bags in stock."}'
        response = app_module.grounded_response(
            app_module.GroundedResponseRequest(
                intent="CHECK_STOCK",
                language="English",
                question="How many?",
                facts={"stock": 12, "unit": "bag"},
            )
        )
        self.assertEqual(response.reply, "There are 12 bags in stock.")


if __name__ == "__main__":
    unittest.main()
