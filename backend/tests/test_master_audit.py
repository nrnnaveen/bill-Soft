import base64
import hashlib
import hmac
import json
import os
import tempfile
import time
import unittest

# Configure isolated temporary SQLite database before importing app modules
_tmp_dir = tempfile.mkdtemp(prefix="shop_billing_qa_")
os.environ["DATABASE_URL"] = f"sqlite:///{os.path.join(_tmp_dir, 'qa_test.db')}"
os.environ["REQUIRE_SUPABASE"] = "false"
os.environ["APP_ENV"] = "test"
os.environ["SUPABASE_URL"] = "https://example.supabase.co"
os.environ["SUPABASE_JWT_SECRET"] = "test-supabase-jwt-secret-key-for-unit-tests"

from fastapi.testclient import TestClient  # noqa: E402
from app.main import app  # noqa: E402
from app.database import init_db  # noqa: E402


def _make_supabase_jwt(sub: str, email: str, exp_offset: int = 3600, aud: str = "authenticated", iss: str = "https://example.supabase.co/auth/v1", secret: str = "test-supabase-jwt-secret-key-for-unit-tests") -> str:
    header = base64.urlsafe_b64encode(json.dumps({"alg": "HS256", "typ": "JWT"}).encode()).decode().rstrip("=")
    payload = base64.urlsafe_b64encode(json.dumps({
        "sub": sub,
        "email": email,
        "aud": aud,
        "iss": iss,
        "role": "authenticated",
        "exp": int(time.time()) + exp_offset,
        "user_metadata": {"full_name": email.split("@")[0]},
    }).encode()).decode().rstrip("=")
    signing_input = f"{header}.{payload}".encode("ascii")
    sig = base64.urlsafe_b64encode(hmac.new(secret.encode("utf-8"), signing_input, hashlib.sha256).digest()).decode().rstrip("=")
    return f"{header}.{payload}.{sig}"


class MasterAuditTestSuite(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        init_db()
        cls.client = TestClient(app)

    def test_01_unauthorized_requests_rejected(self):
        for method, path in [
            ("GET", "/api/products"),
            ("GET", "/api/invoices"),
            ("GET", "/api/invoices/stats/dashboard"),
            ("GET", "/api/settings"),
            ("GET", "/api/sync/pull"),
            ("POST", "/api/sync/push"),
        ]:
            res = self.client.request(method, path)
            self.assertEqual(res.status_code, 401, f"{method} {path} should require auth")

    def test_02_supabase_jwt_validation(self):
        # Valid JWT
        valid_tok = _make_supabase_jwt("sb-uid-1", "owner1@shop.com")
        res = self.client.get("/api/settings", headers={"Authorization": f"Bearer {valid_tok}"})
        self.assertEqual(res.status_code, 200)

        # Expired JWT
        expired_tok = _make_supabase_jwt("sb-uid-1", "owner1@shop.com", exp_offset=-60)
        res_exp = self.client.get("/api/settings", headers={"Authorization": f"Bearer {expired_tok}"})
        self.assertEqual(res_exp.status_code, 401)

        # Tampered signature
        tampered_tok = _make_supabase_jwt("sb-uid-1", "owner1@shop.com", secret="wrong-secret")
        res_tamper = self.client.get("/api/settings", headers={"Authorization": f"Bearer {tampered_tok}"})
        self.assertEqual(res_tamper.status_code, 401)

        # Wrong audience
        wrong_aud = _make_supabase_jwt("sb-uid-1", "owner1@shop.com", aud="anon")
        res_aud = self.client.get("/api/settings", headers={"Authorization": f"Bearer {wrong_aud}"})
        self.assertEqual(res_aud.status_code, 401)

    def test_03_multi_account_isolation(self):
        tok_a = _make_supabase_jwt("sb-owner-a", "a@shop.com")
        tok_b = _make_supabase_jwt("sb-owner-b", "b@shop.com")
        hdr_a = {"Authorization": f"Bearer {tok_a}"}
        hdr_b = {"Authorization": f"Bearer {tok_b}"}

        # Owner A creates a product
        p_res = self.client.post("/api/products", headers=hdr_a, json={
            "code": "ISO-A-001",
            "name": "Owner A Secret Widget",
            "unit": "Nos",
            "selling_price": 100.0,
            "gst_rate": 18.0,
            "stock_quantity": 20,
        })
        self.assertEqual(p_res.status_code, 201)
        prod_a_id = p_res.json()["id"]

        # Owner B cannot see Owner A's product in list or by ID
        list_b = self.client.get("/api/products", headers=hdr_b).json()
        self.assertFalse(any(p["id"] == prod_a_id for p in list_b))
        get_b = self.client.get(f"/api/products/{prod_a_id}", headers=hdr_b)
        self.assertEqual(get_b.status_code, 404)

        # Owner B cannot restock or delete Owner A's product
        restock_b = self.client.post(f"/api/products/{prod_a_id}/restock", headers=hdr_b, json={"quantity": 5})
        self.assertEqual(restock_b.status_code, 404)

    def test_04_gst_calculations_and_stock_deduction(self):
        tok = _make_supabase_jwt("sb-gst-owner", "gst@shop.com")
        hdr = {"Authorization": f"Bearer {tok}"}

        # Create product with 10 units @ Rs.100, 18% GST
        p = self.client.post("/api/products", headers=hdr, json={
            "code": "GST-100",
            "name": "LED Bulb 12W",
            "unit": "Nos",
            "selling_price": 100.0,
            "gst_rate": 18.0,
            "stock_quantity": 10,
        }).json()

        # Intrastate (Tamilnadu 33 -> 33): 2 x 100 = 200, CGST 9% = 18, SGST 9% = 18, Total = 236
        inv_intra = self.client.post("/api/invoices", headers=hdr, json={
            "payment_mode": "Cash",
            "customer_name": "Local Buyer",
            "state": "Tamilnadu",
            "state_code": "33",
            "is_gst_bill": True,
            "discount_amount": 0,
            "transport_charges": 0,
            "items": [{
                "product_id": p["id"],
                "product_code": p["code"],
                "product_name": p["name"],
                "unit": p["unit"],
                "quantity": 2,
                "unit_price": 100.0,
                "gst_rate": 18.0,
            }],
        })
        self.assertEqual(inv_intra.status_code, 201)
        d1 = inv_intra.json()
        self.assertEqual(d1["subtotal"], 200.0)
        self.assertEqual(d1["cgst_amount"], 18.0)
        self.assertEqual(d1["sgst_amount"], 18.0)
        self.assertEqual(d1["igst_amount"], 0.0)
        self.assertEqual(d1["total_amount"], 236.0)

        # Verify stock deducted to 8
        p_after = self.client.get(f"/api/products/{p['id']}", headers=hdr).json()
        self.assertEqual(p_after["stock_quantity"], 8.0)

        # Interstate (Karnataka 29): 2 x 100 = 200, IGST 18% = 36, CGST/SGST = 0
        inv_inter = self.client.post("/api/invoices", headers=hdr, json={
            "payment_mode": "UPI",
            "customer_name": "Bangalore Buyer",
            "customer_gstin": "29AAAAA0000A1Z5",
            "state": "Karnataka",
            "state_code": "29",
            "is_gst_bill": True,
            "discount_amount": 0,
            "transport_charges": 0,
            "items": [{
                "product_id": p["id"],
                "product_code": p["code"],
                "product_name": p["name"],
                "unit": p["unit"],
                "quantity": 2,
                "unit_price": 100.0,
                "gst_rate": 18.0,
            }],
        })
        self.assertEqual(inv_inter.status_code, 201)
        d2 = inv_inter.json()
        self.assertEqual(d2["igst_amount"], 36.0)
        self.assertEqual(d2["cgst_amount"], 0.0)
        self.assertEqual(d2["sgst_amount"], 0.0)
        self.assertEqual(d2["total_amount"], 236.0)

        # Prevent selling more than remaining stock (6 available, request 7)
        inv_over = self.client.post("/api/invoices", headers=hdr, json={
            "payment_mode": "Cash",
            "is_gst_bill": True,
            "transport_charges": 0,
            "items": [{
                "product_id": p["id"],
                "product_code": p["code"],
                "product_name": p["name"],
                "unit": p["unit"],
                "quantity": 7,
                "unit_price": 100.0,
                "gst_rate": 18.0,
            }],
        })
        self.assertEqual(inv_over.status_code, 400)

    def test_05_offline_sync_idempotency(self):
        tok = _make_supabase_jwt("sb-sync-owner", "sync@shop.com")
        hdr = {"Authorization": f"Bearer {tok}"}

        p = self.client.post("/api/products", headers=hdr, json={
            "code": "SYNC-01",
            "name": "Sync Item",
            "unit": "Nos",
            "selling_price": 50.0,
            "gst_rate": 12.0,
            "stock_quantity": 10,
        }).json()

        sync_payload = {
            "device_id": "DEV-ANDROID-1",
            "invoices": [{
                "payment_mode": "Cash",
                "is_gst_bill": True,
                "discount_amount": 0,
                "transport_charges": 0,
                "client_uuid": "offline-uuid-999",
                "offline_invoice_number": "INV-0001",
                "items": [{
                    "product_id": p["id"],
                    "product_code": p["code"],
                    "product_name": p["name"],
                    "unit": p["unit"],
                    "quantity": 3,
                    "unit_price": 50.0,
                    "gst_rate": 12.0,
                }],
            }],
            "stock_adjustments": [{
                "product_id": p["id"],
                "adjustment_type": "RESTOCK_LOCAL",
                "quantity": 5,
                "notes": "Offline restock",
            }],
            "products": [],
        }

        r1 = self.client.post("/api/sync/push", headers=hdr, json=sync_payload)
        self.assertEqual(r1.status_code, 200)
        self.assertEqual(len(r1.json()["synced_invoices"]), 1)

        # Replay exact same invoice client_uuid (without re-sending stock_adjustment)
        replay_payload = {
            "device_id": "DEV-ANDROID-1",
            "invoices": sync_payload["invoices"],
            "stock_adjustments": [],
            "products": [],
        }
        r2 = self.client.post("/api/sync/push", headers=hdr, json=replay_payload)
        self.assertEqual(r2.status_code, 200)

        # Stock should be 10 - 3 + 5 = 12 (NOT 9!)
        p_final = self.client.get(f"/api/products/{p['id']}", headers=hdr).json()
        self.assertEqual(p_final["stock_quantity"], 12.0)

        # Only 1 invoice should exist
        invs = self.client.get("/api/invoices", headers=hdr).json()
        self.assertEqual(len(invs), 1)


if __name__ == "__main__":
    unittest.main()
