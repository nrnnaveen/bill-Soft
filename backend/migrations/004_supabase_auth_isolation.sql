-- ==============================================================================
-- SHOP BILLING & INVENTORY MANAGEMENT SYSTEM
-- Migration 004: Supabase Auth Multi-Tenant Data Isolation & Strict RLS
-- ==============================================================================

-- 1. Add owner_id column to business tables (non-destructive)
ALTER TABLE products ADD COLUMN IF NOT EXISTS owner_id VARCHAR(64);
CREATE INDEX IF NOT EXISTS idx_products_owner_id ON products(owner_id);

ALTER TABLE invoices ADD COLUMN IF NOT EXISTS owner_id VARCHAR(64);
CREATE INDEX IF NOT EXISTS idx_invoices_owner_id ON invoices(owner_id);

ALTER TABLE stock_movements ADD COLUMN IF NOT EXISTS owner_id VARCHAR(64);
CREATE INDEX IF NOT EXISTS idx_stock_movements_owner_id ON stock_movements(owner_id);

ALTER TABLE shop_settings ADD COLUMN IF NOT EXISTS owner_id VARCHAR(64);
CREATE UNIQUE INDEX IF NOT EXISTS idx_shop_settings_owner_id ON shop_settings(owner_id);

-- 2. Strict Row Level Security (RLS) Policies using Supabase auth.uid()
-- Note: Direct client access via anon/authenticated JWT is strictly isolated to owner_id = auth.uid()::text.
-- Backend service_role maintains full administrative access for transactional RPCs.

-- Products
DROP POLICY IF EXISTS "Authenticated users can read products" ON products;
DROP POLICY IF EXISTS "Users can manage own products" ON products;
CREATE POLICY "Users can manage own products" ON products
    FOR ALL
    TO authenticated
    USING (owner_id = auth.uid()::text)
    WITH CHECK (owner_id = auth.uid()::text);

-- Invoices
DROP POLICY IF EXISTS "Authenticated users can read invoices" ON invoices;
DROP POLICY IF EXISTS "Users can manage own invoices" ON invoices;
CREATE POLICY "Users can manage own invoices" ON invoices
    FOR ALL
    TO authenticated
    USING (owner_id = auth.uid()::text)
    WITH CHECK (owner_id = auth.uid()::text);

-- Invoice Items (scoped via parent invoice owner_id)
DROP POLICY IF EXISTS "Authenticated users can read invoice_items" ON invoice_items;
DROP POLICY IF EXISTS "Users can manage own invoice_items" ON invoice_items;
CREATE POLICY "Users can manage own invoice_items" ON invoice_items
    FOR ALL
    TO authenticated
    USING (
        EXISTS (
            SELECT 1 FROM invoices
            WHERE invoices.id = invoice_items.invoice_id
              AND invoices.owner_id = auth.uid()::text
        )
    )
    WITH CHECK (
        EXISTS (
            SELECT 1 FROM invoices
            WHERE invoices.id = invoice_items.invoice_id
              AND invoices.owner_id = auth.uid()::text
        )
    );

-- Stock Movements
DROP POLICY IF EXISTS "Authenticated users can read stock_movements" ON stock_movements;
DROP POLICY IF EXISTS "Users can manage own stock_movements" ON stock_movements;
CREATE POLICY "Users can manage own stock_movements" ON stock_movements
    FOR ALL
    TO authenticated
    USING (owner_id = auth.uid()::text)
    WITH CHECK (owner_id = auth.uid()::text);

-- Shop Settings
DROP POLICY IF EXISTS "Authenticated users can read shop_settings" ON shop_settings;
DROP POLICY IF EXISTS "Users can manage own shop_settings" ON shop_settings;
CREATE POLICY "Users can manage own shop_settings" ON shop_settings
    FOR ALL
    TO authenticated
    USING (owner_id = auth.uid()::text)
    WITH CHECK (owner_id = auth.uid()::text);
