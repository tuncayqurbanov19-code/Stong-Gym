-- =================================================================
-- STRONGBAR — TARİXƏ GÖRƏ ANBAR, MƏHSUL TARİXÇƏSİ, SAYIM (İNVENTARİZASİYA)
-- VƏ AVTOMATİK STOK / JURNAL TRİGGERLƏRİ (NON-DESTRUCTIVE, İDEMPOTENT)
-- =================================================================
-- QEYD: Bu skript tam qeyri-destruktivdir (DROP TABLE / TRUNCATE yoxdur).
-- Supabase Dashboard -> SQL Editor bölməsində yuxarıdan aşağı icra edin.

-- 1. Məhsullar və Mal Qəbulu cədvəllərinə yeni sütunların təhlükəsiz əlavəsi
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS adjustment_offset INTEGER NOT NULL DEFAULT 0;
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS current_stock INTEGER NOT NULL DEFAULT 0;
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now());

ALTER TABLE public.purchases ADD COLUMN IF NOT EXISTS idempotency_key TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_purchases_idempotency_key
  ON public.purchases(idempotency_key)
  WHERE idempotency_key IS NOT NULL;

-- 2. Sayım Sessiyaları (Inventory Counts) Cədvəli
CREATE TABLE IF NOT EXISTS public.inventory_counts (
    id TEXT PRIMARY KEY,
    count_number TEXT UNIQUE NOT NULL,
    count_date TEXT NOT NULL,
    note TEXT,
    status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'confirmed')),
    created_by TEXT NOT NULL DEFAULT 'admin',
    confirmed_by TEXT,
    confirmed_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())
);

-- 3. Sayım Məhsul Sətirləri (Inventory Count Items) Cədvəli
CREATE TABLE IF NOT EXISTS public.inventory_count_items (
    id TEXT PRIMARY KEY,
    count_id TEXT NOT NULL REFERENCES public.inventory_counts(id) ON DELETE CASCADE,
    product_id TEXT NOT NULL REFERENCES public.products(id) ON DELETE RESTRICT,
    product_name TEXT NOT NULL,
    system_qty INTEGER NOT NULL DEFAULT 0,
    real_qty INTEGER NOT NULL DEFAULT 0 CHECK (real_qty >= 0),
    difference INTEGER GENERATED ALWAYS AS (real_qty - system_qty) STORED,
    note TEXT,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    UNIQUE (count_id, product_id)
);

-- 4. Depo Hərəkət Jurnalı (Depo Movements) Cədvəlinin zəmanətli yaradılması və yenilənməsi
CREATE TABLE IF NOT EXISTS public.depo_movements (
    id TEXT PRIMARY KEY,
    movement_type TEXT NOT NULL CHECK (movement_type IN ('normal_sale_out', 'balance_product_out', 'purchase_in', 'manual_adjustment', 'inventory_count_adjustment')),
    product_id TEXT NOT NULL REFERENCES public.products(id) ON DELETE CASCADE,
    product_name TEXT NOT NULL,
    quantity_delta INTEGER NOT NULL,
    stock_before INTEGER,
    stock_after INTEGER,
    unit_price NUMERIC(10, 2),
    total_amount NUMERIC(10, 2),
    customer_name TEXT,
    reference_id TEXT,
    count_id TEXT REFERENCES public.inventory_counts(id) ON DELETE SET NULL,
    movement_date TEXT NOT NULL,
    movement_time TEXT NOT NULL DEFAULT '00:00',
    source_label TEXT,
    note TEXT,
    created_by TEXT NOT NULL DEFAULT 'admin',
    idempotency_key TEXT UNIQUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())
);

ALTER TABLE public.depo_movements ADD COLUMN IF NOT EXISTS stock_before INTEGER;
ALTER TABLE public.depo_movements ADD COLUMN IF NOT EXISTS stock_after INTEGER;
ALTER TABLE public.depo_movements ADD COLUMN IF NOT EXISTS unit_price NUMERIC(10, 2);
ALTER TABLE public.depo_movements ADD COLUMN IF NOT EXISTS total_amount NUMERIC(10, 2);
ALTER TABLE public.depo_movements ADD COLUMN IF NOT EXISTS customer_name TEXT;
ALTER TABLE public.depo_movements ADD COLUMN IF NOT EXISTS reference_id TEXT;
ALTER TABLE public.depo_movements ADD COLUMN IF NOT EXISTS count_id TEXT REFERENCES public.inventory_counts(id) ON DELETE SET NULL;
ALTER TABLE public.depo_movements ADD COLUMN IF NOT EXISTS source_label TEXT;
ALTER TABLE public.depo_movements ADD COLUMN IF NOT EXISTS note TEXT;
ALTER TABLE public.depo_movements ADD COLUMN IF NOT EXISTS idempotency_key TEXT;

DO $$
DECLARE
  v_conname TEXT;
BEGIN
  FOR v_conname IN
    SELECT c.conname
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'public'
      AND t.relname = 'depo_movements'
      AND c.contype = 'c'
      AND pg_get_constraintdef(c.oid) ILIKE '%movement_type%'
  LOOP
    EXECUTE format('ALTER TABLE public.depo_movements DROP CONSTRAINT IF EXISTS %I', v_conname);
  END LOOP;

  ALTER TABLE public.depo_movements
    ADD CONSTRAINT depo_movements_movement_type_check
    CHECK (movement_type IN ('normal_sale_out', 'balance_product_out', 'purchase_in', 'manual_adjustment', 'inventory_count_adjustment'));
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS idx_depo_movements_idempotency_key
  ON public.depo_movements(idempotency_key)
  WHERE idempotency_key IS NOT NULL;

-- 5. İndekslər
CREATE INDEX IF NOT EXISTS idx_inventory_counts_date ON public.inventory_counts(count_date);
CREATE INDEX IF NOT EXISTS idx_inventory_counts_status ON public.inventory_counts(status);
CREATE INDEX IF NOT EXISTS idx_inventory_count_items_count_id ON public.inventory_count_items(count_id);
CREATE INDEX IF NOT EXISTS idx_inventory_count_items_product_id ON public.inventory_count_items(product_id);
CREATE INDEX IF NOT EXISTS idx_depo_movements_product_id ON public.depo_movements(product_id);
CREATE INDEX IF NOT EXISTS idx_depo_movements_type ON public.depo_movements(movement_type);
CREATE INDEX IF NOT EXISTS idx_depo_movements_date ON public.depo_movements(movement_date);
CREATE INDEX IF NOT EXISTS idx_depo_movements_product_date ON public.depo_movements(product_id, movement_date, movement_time);
CREATE INDEX IF NOT EXISTS idx_depo_movements_count_id ON public.depo_movements(count_id);
CREATE INDEX IF NOT EXISTS idx_depo_movements_reference_id ON public.depo_movements(reference_id);
CREATE INDEX IF NOT EXISTS idx_purchases_product_date ON public.purchases(product_id, date);

-- 6. Cari Anbar Qalığının Vahid Hesablama Funksiyaları
CREATE OR REPLACE FUNCTION public.get_product_current_stock(p_product_id TEXT)
RETURNS INTEGER
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_prod public.products%ROWTYPE;
  v_purchased INTEGER := 0;
  v_sold INTEGER := 0;
BEGIN
  SELECT * INTO v_prod FROM public.products WHERE id = p_product_id;
  IF NOT FOUND THEN
    RETURN 0;
  END IF;

  SELECT COALESCE(SUM(quantity), 0)::integer
  INTO v_purchased
  FROM public.purchases
  WHERE product_id = p_product_id;

  SELECT COALESCE(SUM(COALESCE((elem->>'quantity')::integer, 0)), 0)::integer
  INTO v_sold
  FROM public.sales s
  CROSS JOIN LATERAL jsonb_array_elements(COALESCE(s.items, '[]'::jsonb)) AS elem
  WHERE COALESCE(s.is_cancelled, false) = false
    AND (s.is_confirmed = true OR s.payment_type = 'borc' OR COALESCE((s.payment_split->>'borc')::numeric, 0) > 0)
    AND elem->>'productId' = p_product_id;

  RETURN COALESCE(v_prod.initial_stock, 0) + v_purchased - v_sold + COALESCE(v_prod.adjustment_offset, 0);
END;
$$;

CREATE OR REPLACE FUNCTION public.recalculate_product_current_stock(p_product_id TEXT)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_stock INTEGER := 0;
BEGIN
  v_stock := public.get_product_current_stock(p_product_id);
  UPDATE public.products
  SET current_stock = v_stock,
      updated_at = timezone('utc'::text, now())
  WHERE id = p_product_id;
  RETURN v_stock;
END;
$$;

-- 7. Təsdiqlənmiş Sayımın Dəyişdirilməsini/Silinməsini Bloklayan İmperativ Triggerlər
CREATE OR REPLACE FUNCTION public.fn_prevent_confirmed_inventory_count_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD.status = 'confirmed' THEN
    RAISE EXCEPTION 'Təsdiqlənmiş sayım (%) redaktə edilə və ya silinə bilməz.', OLD.count_number;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_prevent_confirmed_inventory_count_mutation ON public.inventory_counts;
CREATE TRIGGER trg_prevent_confirmed_inventory_count_mutation
BEFORE UPDATE OR DELETE ON public.inventory_counts
FOR EACH ROW
EXECUTE FUNCTION public.fn_prevent_confirmed_inventory_count_mutation();

CREATE OR REPLACE FUNCTION public.fn_prevent_confirmed_inventory_count_items_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  v_status TEXT;
  v_count_id TEXT := COALESCE(NEW.count_id, OLD.count_id);
BEGIN
  IF current_setting('app.confirming_count', true) = 'on' THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;

  SELECT status INTO v_status FROM public.inventory_counts WHERE id = v_count_id;
  IF v_status = 'confirmed' THEN
    RAISE EXCEPTION 'Təsdiqlənmiş sayımın məhsul sətirləri dəyişdirilə və ya silinə bilməz.';
  END IF;

  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_prevent_confirmed_inventory_count_items_mutation ON public.inventory_count_items;
CREATE TRIGGER trg_prevent_confirmed_inventory_count_items_mutation
BEFORE INSERT OR UPDATE OR DELETE ON public.inventory_count_items
FOR EACH ROW
EXECUTE FUNCTION public.fn_prevent_confirmed_inventory_count_items_mutation();

-- 8. Mal Qəbulu (Purchases) Üçün Avtomatik Jurnal və Stok Sinxronizasiyası Triggeri
CREATE OR REPLACE FUNCTION public.fn_purchases_sync_stock_and_ledger()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_stock_after INTEGER;
  v_stock_before INTEGER;
  v_qty INTEGER;
  v_time TEXT;
BEGIN
  IF TG_OP = 'INSERT' THEN
    v_qty := ABS(COALESCE(NEW.quantity, 0));
    v_stock_after := public.recalculate_product_current_stock(NEW.product_id);
    v_stock_before := v_stock_after - v_qty;
    v_time := to_char(COALESCE(NEW.created_at, timezone('utc'::text, now())) AT TIME ZONE 'Asia/Baku', 'HH24:MI');

    IF v_qty > 0 AND NOT EXISTS (
      SELECT 1 FROM public.depo_movements
      WHERE reference_id = NEW.id AND movement_type = 'purchase_in'
    ) THEN
      INSERT INTO public.depo_movements (
        id, movement_type, product_id, product_name, quantity_delta, stock_before, stock_after,
        total_amount, reference_id, movement_date, movement_time, source_label, note,
        created_by, idempotency_key, created_at
      ) VALUES (
        'dm-' || NEW.id,
        'purchase_in',
        NEW.product_id,
        NEW.product_name,
        v_qty,
        v_stock_before,
        v_stock_after,
        COALESCE(NEW.paid_amount, 0),
        NEW.id,
        NEW.date,
        COALESCE(NULLIF(v_time, ''), '00:00'),
        'Mal qəbulu',
        NEW.note,
        COALESCE(NULLIF(TRIM(NEW.created_by), ''), 'admin'),
        COALESCE(NULLIF(TRIM(NEW.idempotency_key), ''), 'pur-' || NEW.id),
        COALESCE(NEW.created_at, timezone('utc'::text, now()))
      )
      ON CONFLICT DO NOTHING;
    END IF;
    RETURN NEW;
  ELSIF TG_OP = 'DELETE' THEN
    DELETE FROM public.depo_movements
    WHERE reference_id = OLD.id AND movement_type = 'purchase_in';
    PERFORM public.recalculate_product_current_stock(OLD.product_id);
    RETURN OLD;
  END IF;
  RETURN COALESCE(NEW, OLD);
END;
$$;

DROP TRIGGER IF EXISTS trg_purchases_sync_stock_and_ledger ON public.purchases;
CREATE TRIGGER trg_purchases_sync_stock_and_ledger
AFTER INSERT OR DELETE ON public.purchases
FOR EACH ROW
EXECUTE FUNCTION public.fn_purchases_sync_stock_and_ledger();

-- 9. Satışlar (Sales) Üçün Avtomatik Jurnal və Stok Sinxronizasiyası Triggeri
CREATE OR REPLACE FUNCTION public.fn_sales_sync_stock_and_ledger()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_old_active BOOLEAN := false;
  v_new_active BOOLEAN := false;
  v_is_balance_out BOOLEAN := false;
  v_elem JSONB;
  v_idx INTEGER := 0;
  v_prod_id TEXT;
  v_prod_name TEXT;
  v_qty INTEGER;
  v_unit_price NUMERIC(10, 2);
  v_total_price NUMERIC(10, 2);
  v_stock_after INTEGER;
  v_stock_before INTEGER;
  v_mv_type TEXT;
  v_source_label TEXT;
BEGIN
  IF TG_OP IN ('UPDATE', 'DELETE') THEN
    v_old_active := COALESCE(OLD.is_cancelled, false) = false
      AND (OLD.is_confirmed = true OR OLD.payment_type = 'borc' OR COALESCE((OLD.payment_split->>'borc')::numeric, 0) > 0);
  END IF;

  IF TG_OP IN ('INSERT', 'UPDATE') THEN
    v_new_active := COALESCE(NEW.is_cancelled, false) = false
      AND (NEW.is_confirmed = true OR NEW.payment_type = 'borc' OR COALESCE((NEW.payment_split->>'borc')::numeric, 0) > 0);
  END IF;

  -- Ləğv edilibsə və ya silinibsə köhnə hərəkətləri təmizlə və stoku bərpa et
  IF (TG_OP = 'DELETE' AND v_old_active) OR (TG_OP = 'UPDATE' AND v_old_active AND NOT v_new_active) THEN
    DELETE FROM public.depo_movements
    WHERE reference_id = OLD.id
      AND movement_type IN ('normal_sale_out', 'balance_product_out');

    FOR v_elem IN SELECT * FROM jsonb_array_elements(COALESCE(OLD.items, '[]'::jsonb))
    LOOP
      v_prod_id := v_elem->>'productId';
      IF v_prod_id IS NOT NULL AND v_prod_id <> '' THEN
        PERFORM public.recalculate_product_current_stock(v_prod_id);
      END IF;
    END LOOP;
  END IF;

  -- Yeni aktiv satışdırsa (və ya yeni təsdiqlənibsə) jurnal yaz və stoku yenilə
  IF (TG_OP = 'INSERT' AND v_new_active) OR (TG_OP = 'UPDATE' AND NOT v_old_active AND v_new_active) THEN
    v_is_balance_out := NEW.payment_type = 'balans'
      OR (NEW.payment_type = 'qarisik' AND COALESCE((NEW.payment_split->>'balans')::numeric, 0) >= COALESCE(NEW.total_amount, 0) AND COALESCE(NEW.total_amount, 0) > 0);
    v_mv_type := CASE WHEN v_is_balance_out THEN 'balance_product_out' ELSE 'normal_sale_out' END;
    v_source_label := CASE
      WHEN v_is_balance_out THEN 'Müştəri balansından məhsul çıxarışı'
      WHEN NEW.payment_type = 'qarisik' THEN 'Satış (Qarışıq)'
      ELSE 'Satış (' || upper(NEW.payment_type) || ')'
    END;

    v_idx := 0;
    FOR v_elem IN SELECT * FROM jsonb_array_elements(COALESCE(NEW.items, '[]'::jsonb))
    LOOP
      v_prod_id := v_elem->>'productId';
      v_prod_name := COALESCE(v_elem->>'productName', 'Məhsul');
      v_qty := ABS(COALESCE((v_elem->>'quantity')::integer, 0));
      v_unit_price := COALESCE((v_elem->>'unitPrice')::numeric, 0);
      v_total_price := COALESCE((v_elem->>'totalPrice')::numeric, ROUND(v_unit_price * v_qty, 2));

      IF v_prod_id IS NOT NULL AND v_prod_id <> '' AND v_qty > 0 THEN
        v_stock_after := public.recalculate_product_current_stock(v_prod_id);
        v_stock_before := v_stock_after + v_qty;

        IF NOT EXISTS (
          SELECT 1 FROM public.depo_movements
          WHERE reference_id = NEW.id AND product_id = v_prod_id AND movement_type = v_mv_type
        ) THEN
          INSERT INTO public.depo_movements (
            id, movement_type, product_id, product_name, quantity_delta, stock_before, stock_after,
            unit_price, total_amount, customer_name, reference_id, movement_date, movement_time,
            source_label, note, created_by, idempotency_key, created_at
          ) VALUES (
            'dm-' || NEW.id || '-' || v_prod_id || '-' || v_idx,
            v_mv_type,
            v_prod_id,
            v_prod_name,
            -v_qty,
            v_stock_before,
            v_stock_after,
            v_unit_price,
            v_total_price,
            NEW.debtor_name,
            NEW.id,
            NEW.date,
            COALESCE(NULLIF(NEW.time, ''), '00:00'),
            v_source_label,
            CASE WHEN NEW.debtor_name IS NOT NULL THEN 'Müştəri: ' || NEW.debtor_name ELSE NULL END,
            COALESCE(NULLIF(TRIM(NEW.created_by), ''), 'isci'),
            'sale-' || NEW.id || '-' || v_prod_id || '-' || v_idx,
            COALESCE(NEW.created_at, timezone('utc'::text, now()))
          )
          ON CONFLICT DO NOTHING;
        END IF;
      END IF;
      v_idx := v_idx + 1;
    END LOOP;
  END IF;

  RETURN COALESCE(NEW, OLD);
END;
$$;

DROP TRIGGER IF EXISTS trg_sales_sync_stock_and_ledger ON public.sales;
CREATE TRIGGER trg_sales_sync_stock_and_ledger
AFTER INSERT OR UPDATE OR DELETE ON public.sales
FOR EACH ROW
EXECUTE FUNCTION public.fn_sales_sync_stock_and_ledger();

-- 10. Balansdan Məhsul Çıxarışı RPC-sini adjustment_offset + trigger uyğunluğuna yenilə
CREATE OR REPLACE FUNCTION public.withdraw_product_from_balance(
  p_customer_id TEXT,
  p_product_id TEXT,
  p_quantity INTEGER,
  p_date TEXT DEFAULT NULL,
  p_time TEXT DEFAULT NULL,
  p_note TEXT DEFAULT NULL,
  p_actor_username TEXT DEFAULT 'isci',
  p_idempotency_key TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_cust public.customer_accounts%ROWTYPE;
  v_prod public.products%ROWTYPE;
  v_active_stock INTEGER := 0;
  v_unit_price NUMERIC(10, 2);
  v_total_amount NUMERIC(10, 2);
  v_bal_after NUMERIC(10, 2);
  v_date TEXT;
  v_time TEXT;
  v_actor TEXT;
  v_now TIMESTAMPTZ := timezone('utc'::text, now());
  v_ts BIGINT := (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint;
  v_sale_id TEXT := 'sale-' || v_ts::text;
  v_tx_id TEXT := 'ctx-' || (v_ts + 1)::text;
  v_dm_id TEXT := 'dm-' || v_sale_id || '-' || p_product_id || '-0';
  v_tx_obj JSONB;
  v_sale_items JSONB;
  v_existing_tx public.customer_balance_transactions%ROWTYPE;
BEGIN
  IF p_idempotency_key IS NOT NULL AND TRIM(p_idempotency_key) <> '' THEN
    SELECT * INTO v_existing_tx FROM public.customer_balance_transactions WHERE idempotency_key = TRIM(p_idempotency_key) LIMIT 1;
    IF FOUND THEN RETURN jsonb_build_object('status', 'duplicate', 'tx_id', v_existing_tx.id, 'sale_id', v_existing_tx.sale_id); END IF;
  END IF;

  IF COALESCE(p_quantity, 0) <= 0 THEN RAISE EXCEPTION 'Məhsul miqdarı ən azı 1 ədəd olmalıdır.'; END IF;
  SELECT * INTO v_cust FROM public.customer_accounts WHERE id = p_customer_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Müştəri hesabı tapılmadı: %', p_customer_id; END IF;
  SELECT * INTO v_prod FROM public.products WHERE id = p_product_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Məhsul depoda tapılmadı: %', p_product_id; END IF;

  v_active_stock := public.get_product_current_stock(v_prod.id);
  IF v_active_stock < p_quantity THEN
    RAISE EXCEPTION '"%" üçün depoda kifayət qədər stok yoxdur! Mövcud: %, Tələb: %', v_prod.name, v_active_stock, p_quantity;
  END IF;

  v_unit_price := ROUND(COALESCE(v_prod.sale_price, 0)::numeric, 2);
  v_total_amount := ROUND(v_unit_price * p_quantity, 2);
  IF v_cust.balance < v_total_amount THEN
    RAISE EXCEPTION 'Müştərinin balansında kifayət qədər vəsait yoxdur! Balans: % AZN, Tələb: % AZN', v_cust.balance, v_total_amount;
  END IF;

  v_date := COALESCE(NULLIF(TRIM(p_date), ''), to_char(timezone('Asia/Baku', now()), 'YYYY-MM-DD'));
  v_time := COALESCE(NULLIF(TRIM(p_time), ''), to_char(timezone('Asia/Baku', now()), 'HH24:MI'));
  v_actor := COALESCE(NULLIF(TRIM(p_actor_username), ''), 'isci');
  v_bal_after := ROUND(v_cust.balance - v_total_amount, 2);
  v_sale_items := jsonb_build_array(jsonb_build_object(
    'productId', v_prod.id, 'productName', v_prod.name, 'quantity', p_quantity, 'unitPrice', v_unit_price, 'totalPrice', v_total_amount
  ));

  INSERT INTO public.sales (
    id, date, time, items, subtotal_amount, discount_amount, total_amount,
    payment_type, debtor_name, original_date, is_confirmed, confirmed_at, confirmed_by,
    is_cancelled, edit_history, created_at, created_by
  ) VALUES (
    v_sale_id, v_date, v_time, v_sale_items, v_total_amount, 0, v_total_amount,
    'balans', v_cust.name, v_date, true, v_now, v_actor,
    false, jsonb_build_array(jsonb_build_object('timestamp', v_now, 'editedBy', v_actor, 'action', 'created', 'details', 'Müştəri balansından məhsul çıxarışı')),
    v_now, v_actor
  );

  v_tx_obj := jsonb_build_object(
    'id', v_tx_id, 'customerId', v_cust.id, 'customerName', v_cust.name, 'type', 'product_out',
    'amount', v_total_amount, 'balanceBefore', v_cust.balance, 'balanceAfter', v_bal_after,
    'paymentMethod', 'balans', 'productId', v_prod.id, 'productName', v_prod.name, 'quantity', p_quantity, 'unitPrice', v_unit_price,
    'saleId', v_sale_id, 'date', v_date, 'time', v_time,
    'note', COALESCE(NULLIF(TRIM(p_note), ''), 'Müştəri balansından məhsul çıxarışı: ' || v_prod.name || ' × ' || p_quantity),
    'createdBy', v_actor, 'createdAt', v_now
  );

  UPDATE public.customer_accounts
  SET balance = v_bal_after, total_spent = ROUND(total_spent + v_total_amount, 2),
      transactions = jsonb_build_array(v_tx_obj) || COALESCE(transactions, '[]'::jsonb),
      updated_at = v_now, updated_by = v_actor
  WHERE id = v_cust.id;

  INSERT INTO public.customer_balance_transactions (
    id, customer_id, customer_name, tx_type, amount, balance_before, balance_after,
    payment_method, product_id, product_name, quantity, unit_price, sale_id, tx_date, tx_time, note, created_by, idempotency_key, created_at
  ) VALUES (
    v_tx_id, v_cust.id, v_cust.name, 'product_out', v_total_amount, v_cust.balance, v_bal_after,
    'balans', v_prod.id, v_prod.name, p_quantity, v_unit_price, v_sale_id, v_date, v_time, v_tx_obj->>'note', v_actor, NULLIF(TRIM(p_idempotency_key), ''), v_now
  );

  RETURN jsonb_build_object(
    'status', 'completed', 'sale_id', v_sale_id, 'tx_id', v_tx_id, 'depo_movement_id', v_dm_id,
    'customer_id', v_cust.id, 'balance_after', v_bal_after, 'stock_after', v_active_stock - p_quantity
  );
END;
$$;

-- 11. Atomik Mal Qəbulu RPC Funksiyası (Yeni mal qəbulu + təkrar klik qoruması + kilidləmə)
CREATE OR REPLACE FUNCTION public.record_purchase_intake(
  p_product_id TEXT,
  p_quantity INTEGER,
  p_paid_amount NUMERIC DEFAULT 0,
  p_date TEXT DEFAULT NULL,
  p_note TEXT DEFAULT NULL,
  p_actor_username TEXT DEFAULT 'admin',
  p_idempotency_key TEXT DEFAULT NULL,
  p_purchase_id TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_prod public.products%ROWTYPE;
  v_existing public.purchases%ROWTYPE;
  v_qty INTEGER := COALESCE(p_quantity, 0);
  v_paid NUMERIC(10, 2) := ROUND(GREATEST(0, COALESCE(p_paid_amount, 0))::numeric, 2);
  v_date TEXT := COALESCE(NULLIF(TRIM(p_date), ''), to_char(timezone('Asia/Baku', now()), 'YYYY-MM-DD'));
  v_actor TEXT := COALESCE(NULLIF(TRIM(p_actor_username), ''), 'admin');
  v_idem TEXT := NULLIF(TRIM(COALESCE(p_idempotency_key, '')), '');
  v_pur_id TEXT := COALESCE(NULLIF(TRIM(p_purchase_id), ''), 'pur-' || (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint::text);
  v_now TIMESTAMPTZ := timezone('utc'::text, now());
  v_stock_before INTEGER := 0;
  v_stock_after INTEGER := 0;
BEGIN
  IF v_qty <= 0 THEN
    RAISE EXCEPTION 'Qəbul miqdarı ən azı 1 ədəd olmalıdır.';
  END IF;

  IF v_idem IS NOT NULL THEN
    SELECT * INTO v_existing FROM public.purchases WHERE idempotency_key = v_idem LIMIT 1;
    IF FOUND THEN
      v_stock_after := public.get_product_current_stock(v_existing.product_id);
      RETURN jsonb_build_object(
        'status', 'duplicate',
        'purchase_id', v_existing.id,
        'product_id', v_existing.product_id,
        'stock_after', v_stock_after
      );
    END IF;
  END IF;

  SELECT * INTO v_prod FROM public.products WHERE id = p_product_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Məhsul tapılmadı: %', p_product_id;
  END IF;

  v_stock_before := public.get_product_current_stock(v_prod.id);

  INSERT INTO public.purchases (
    id, date, product_id, product_name, quantity, paid_amount, note, created_at, created_by, idempotency_key
  ) VALUES (
    v_pur_id, v_date, v_prod.id, v_prod.name, v_qty, v_paid, NULLIF(TRIM(p_note), ''), v_now, v_actor, v_idem
  );

  v_stock_after := v_stock_before + v_qty;

  RETURN jsonb_build_object(
    'status', 'completed',
    'purchase_id', v_pur_id,
    'product_id', v_prod.id,
    'stock_before', v_stock_before,
    'stock_after', v_stock_after,
    'movement_id', 'dm-' || v_pur_id
  );
END;
$$;

-- 12. Admin Əl ilə Depo Düzəlişi RPC (initial_stock-u pozmadan adjustment_offset üzərindən)
CREATE OR REPLACE FUNCTION public.record_manual_depo_adjustment(
  p_product_id TEXT,
  p_target_active_stock INTEGER,
  p_date TEXT DEFAULT NULL,
  p_time TEXT DEFAULT NULL,
  p_note TEXT DEFAULT NULL,
  p_actor_username TEXT DEFAULT 'admin'
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_is_admin BOOLEAN;
  v_prod public.products%ROWTYPE;
  v_old_active INTEGER := 0;
  v_new_active INTEGER := GREATEST(0, COALESCE(p_target_active_stock, 0));
  v_delta INTEGER := 0;
  v_date TEXT := COALESCE(NULLIF(TRIM(p_date), ''), to_char(timezone('Asia/Baku', now()), 'YYYY-MM-DD'));
  v_time TEXT := COALESCE(NULLIF(TRIM(p_time), ''), to_char(timezone('Asia/Baku', now()), 'HH24:MI'));
  v_actor TEXT := COALESCE(NULLIF(TRIM(p_actor_username), ''), 'admin');
  v_dm_id TEXT := 'dm-adj-' || (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint::text;
BEGIN
  SELECT EXISTS (
    SELECT 1 FROM public.users u
    WHERE lower(u.username) = lower(v_actor) AND u.role = 'admin' AND u.is_active = true
  ) INTO v_is_admin;
  IF NOT v_is_admin THEN
    RAISE EXCEPTION 'İcazə yoxdur: Yalnız Admin depo qalığını düzəldə bilər.';
  END IF;

  SELECT * INTO v_prod FROM public.products WHERE id = p_product_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Məhsul tapılmadı: %', p_product_id; END IF;

  v_old_active := public.get_product_current_stock(v_prod.id);
  v_delta := v_new_active - v_old_active;

  IF v_delta <> 0 THEN
    UPDATE public.products
    SET adjustment_offset = COALESCE(adjustment_offset, 0) + v_delta,
        current_stock = v_new_active,
        updated_at = timezone('utc'::text, now())
    WHERE id = v_prod.id;

    INSERT INTO public.depo_movements (
      id, movement_type, product_id, product_name, quantity_delta, stock_before, stock_after,
      movement_date, movement_time, source_label, note, created_by
    ) VALUES (
      v_dm_id, 'manual_adjustment', v_prod.id, v_prod.name, v_delta, v_old_active, v_new_active,
      v_date, v_time, 'Admin düzəlişi',
      COALESCE(NULLIF(TRIM(p_note), ''), 'Əl ilə qalıq düzəlişi (' || v_old_active || ' -> ' || v_new_active || ')'), v_actor
    );
  END IF;

  RETURN jsonb_build_object(
    'product_id', v_prod.id,
    'stock_before', v_old_active,
    'stock_after', v_new_active,
    'delta', v_delta,
    'movement_id', v_dm_id
  );
END;
$$;

-- 13. Sayım Təsdiqləmə Atomik RPC Funksiyası (Yalnız Admin + Transaksiya + İdempotentlik)
CREATE OR REPLACE FUNCTION public.confirm_inventory_count(
  p_count_id TEXT,
  p_actor_username TEXT DEFAULT 'admin'
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_is_admin BOOLEAN;
  v_actor TEXT := COALESCE(NULLIF(TRIM(p_actor_username), ''), 'admin');
  v_count public.inventory_counts%ROWTYPE;
  v_item public.inventory_count_items%ROWTYPE;
  v_prod public.products%ROWTYPE;
  v_live_stock INTEGER;
  v_diff INTEGER;
  v_now TIMESTAMPTZ := timezone('utc'::text, now());
  v_time TEXT := to_char(timezone('Asia/Baku', now()), 'HH24:MI');
  v_adjusted_count INTEGER := 0;
  v_surplus_units INTEGER := 0;
  v_shortage_units INTEGER := 0;
BEGIN
  SELECT EXISTS (
    SELECT 1 FROM public.users u
    WHERE lower(u.username) = lower(v_actor) AND u.role = 'admin' AND u.is_active = true
  ) INTO v_is_admin;

  IF NOT v_is_admin THEN
    RAISE EXCEPTION 'İcazə yoxdur: Sayımı yalnız Admin təsdiqləyə bilər.';
  END IF;

  SELECT * INTO v_count FROM public.inventory_counts WHERE id = p_count_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Sayım sessiyası tapılmadı: %', p_count_id;
  END IF;

  IF v_count.status = 'confirmed' THEN
    RETURN jsonb_build_object(
      'status', 'already_confirmed',
      'count_id', v_count.id,
      'count_number', v_count.count_number,
      'confirmed_by', v_count.confirmed_by,
      'confirmed_at', v_count.confirmed_at
    );
  END IF;

  IF NOT EXISTS (SELECT 1 FROM public.inventory_count_items WHERE count_id = p_count_id) THEN
    RAISE EXCEPTION 'Boş sayım sessiyasını təsdiqləmək olmaz. Ən azı 1 məhsul daxil edin.';
  END IF;

  PERFORM set_config('app.confirming_count', 'on', true);

  FOR v_item IN
    SELECT * FROM public.inventory_count_items
    WHERE count_id = p_count_id
    ORDER BY product_id
    FOR UPDATE
  LOOP
    SELECT * INTO v_prod FROM public.products WHERE id = v_item.product_id FOR UPDATE;
    IF NOT FOUND THEN
      CONTINUE;
    END IF;

    -- Təsdiq anındakı canlı sistem qalığını götür
    v_live_stock := public.get_product_current_stock(v_item.product_id);
    v_diff := v_item.real_qty - v_live_stock;

    UPDATE public.inventory_count_items
    SET system_qty = v_live_stock,
        updated_at = v_now
    WHERE id = v_item.id;

    IF v_diff <> 0 THEN
      v_adjusted_count := v_adjusted_count + 1;
      IF v_diff > 0 THEN
        v_surplus_units := v_surplus_units + v_diff;
      ELSE
        v_shortage_units := v_shortage_units + ABS(v_diff);
      END IF;

      UPDATE public.products
      SET adjustment_offset = COALESCE(adjustment_offset, 0) + v_diff,
          current_stock = v_item.real_qty,
          updated_at = v_now
      WHERE id = v_item.product_id;

      INSERT INTO public.depo_movements (
        id, movement_type, product_id, product_name, quantity_delta, stock_before, stock_after,
        reference_id, count_id, movement_date, movement_time, source_label, note,
        created_by, idempotency_key, created_at
      ) VALUES (
        'dm-cnt-' || p_count_id || '-' || v_item.product_id,
        'inventory_count_adjustment',
        v_item.product_id,
        v_item.product_name,
        v_diff,
        v_live_stock,
        v_item.real_qty,
        p_count_id,
        p_count_id,
        v_count.count_date,
        v_time,
        'Sayım düzəlişi',
        COALESCE(NULLIF(TRIM(v_item.note), ''), 'Sayım ' || v_count.count_number || ' (' || v_live_stock || ' -> ' || v_item.real_qty || ')'),
        v_actor,
        'cnt-' || p_count_id || '-' || v_item.product_id,
        v_now
      )
      ON CONFLICT DO NOTHING;
    END IF;
  END LOOP;

  UPDATE public.inventory_counts
  SET status = 'confirmed',
      confirmed_by = v_actor,
      confirmed_at = v_now,
      updated_at = v_now
  WHERE id = p_count_id;

  PERFORM set_config('app.confirming_count', 'off', true);

  RETURN jsonb_build_object(
    'status', 'confirmed',
    'count_id', p_count_id,
    'count_number', v_count.count_number,
    'adjusted_items', v_adjusted_count,
    'surplus_units', v_surplus_units,
    'shortage_units', v_shortage_units,
    'confirmed_by', v_actor,
    'confirmed_at', v_now
  );
END;
$$;

-- 14. Məhsul Tarixçəsi View & Tarixə Görə Anbar Axtarışı Funksiyası
CREATE OR REPLACE VIEW public.v_product_movement_history AS
SELECT
  dm.id,
  dm.product_id,
  COALESCE(p.name, dm.product_name) AS product_name,
  dm.movement_date,
  dm.movement_time,
  dm.movement_type,
  CASE dm.movement_type
    WHEN 'purchase_in' THEN 'Mal qəbulu'
    WHEN 'normal_sale_out' THEN 'Satış'
    WHEN 'balance_product_out' THEN 'Balansdan çıxarış'
    WHEN 'manual_adjustment' THEN 'Admin düzəlişi'
    WHEN 'inventory_count_adjustment' THEN 'Sayım düzəlişi'
    ELSE COALESCE(dm.source_label, dm.movement_type)
  END AS operation_label,
  dm.quantity_delta,
  dm.stock_before,
  dm.stock_after,
  dm.created_by,
  dm.reference_id,
  dm.count_id,
  ic.count_number,
  dm.customer_name,
  dm.note,
  dm.created_at
FROM public.depo_movements dm
LEFT JOIN public.products p ON p.id = dm.product_id
LEFT JOIN public.inventory_counts ic ON ic.id = dm.count_id;

CREATE OR REPLACE FUNCTION public.get_warehouse_stock_by_date_range(
  p_start_date TEXT,
  p_end_date TEXT,
  p_search TEXT DEFAULT NULL
)
RETURNS TABLE (
  product_id TEXT,
  product_name TEXT,
  barcode TEXT,
  category TEXT,
  opening_stock INTEGER,
  received_in INTEGER,
  sold_out INTEGER,
  adjustment_delta INTEGER,
  closing_stock INTEGER,
  current_live_stock INTEGER
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  WITH dated_events AS (
    -- Mal qəbulu
    SELECT
      pur.product_id,
      pur.date AS ev_date,
      ABS(pur.quantity)::integer AS delta,
      ABS(pur.quantity)::integer AS in_qty,
      0::integer AS out_qty,
      0::integer AS adj_qty
    FROM public.purchases pur
    UNION ALL
    -- Aktiv satışlar (kassa + balans + nisyə)
    SELECT
      elem->>'productId' AS product_id,
      s.date AS ev_date,
      -ABS(COALESCE((elem->>'quantity')::integer, 0))::integer AS delta,
      0::integer AS in_qty,
      ABS(COALESCE((elem->>'quantity')::integer, 0))::integer AS out_qty,
      0::integer AS adj_qty
    FROM public.sales s
    CROSS JOIN LATERAL jsonb_array_elements(COALESCE(s.items, '[]'::jsonb)) AS elem
    WHERE COALESCE(s.is_cancelled, false) = false
      AND (s.is_confirmed = true OR s.payment_type = 'borc' OR COALESCE((s.payment_split->>'borc')::numeric, 0) > 0)
      AND NULLIF(elem->>'productId', '') IS NOT NULL
    UNION ALL
    -- Yalnız sayım düzəlişləri (və ya gələcək offset dəyişiklikləri)
    SELECT
      dm.product_id,
      dm.movement_date AS ev_date,
      dm.quantity_delta::integer AS delta,
      0::integer AS in_qty,
      0::integer AS out_qty,
      dm.quantity_delta::integer AS adj_qty
    FROM public.depo_movements dm
    WHERE dm.movement_type IN ('inventory_count_adjustment', 'manual_adjustment')
  ),
  prod_live AS (
    SELECT
      p.id,
      p.name,
      p.barcode,
      p.category,
      public.get_product_current_stock(p.id) AS live_stock
    FROM public.products p
    WHERE p_search IS NULL OR TRIM(p_search) = ''
       OR lower(p.name) LIKE '%' || lower(TRIM(p_search)) || '%'
       OR lower(COALESCE(p.barcode, '')) LIKE '%' || lower(TRIM(p_search)) || '%'
       OR lower(COALESCE(p.category, '')) LIKE '%' || lower(TRIM(p_search)) || '%'
  ),
  agg AS (
    SELECT
      pl.id AS product_id,
      COALESCE(SUM(de.delta), 0)::integer AS total_all_deltas,
      COALESCE(SUM(CASE WHEN de.ev_date < p_start_date THEN de.delta ELSE 0 END), 0)::integer AS before_start_deltas,
      COALESCE(SUM(CASE WHEN de.ev_date >= p_start_date AND de.ev_date <= p_end_date THEN de.in_qty ELSE 0 END), 0)::integer AS period_in,
      COALESCE(SUM(CASE WHEN de.ev_date >= p_start_date AND de.ev_date <= p_end_date THEN de.out_qty ELSE 0 END), 0)::integer AS period_out,
      COALESCE(SUM(CASE WHEN de.ev_date >= p_start_date AND de.ev_date <= p_end_date THEN de.adj_qty ELSE 0 END), 0)::integer AS period_adj
    FROM prod_live pl
    LEFT JOIN dated_events de ON de.product_id = pl.id
    GROUP BY pl.id
  )
  SELECT
    pl.id AS product_id,
    pl.name AS product_name,
    pl.barcode,
    pl.category,
    ((pl.live_stock - a.total_all_deltas) + a.before_start_deltas)::integer AS opening_stock,
    a.period_in AS received_in,
    a.period_out AS sold_out,
    a.period_adj AS adjustment_delta,
    ((pl.live_stock - a.total_all_deltas) + a.before_start_deltas + a.period_in - a.period_out + a.period_adj)::integer AS closing_stock,
    pl.live_stock AS current_live_stock
  FROM prod_live pl
  JOIN agg a ON a.product_id = pl.id
  ORDER BY pl.name ASC;
$$;

-- 15. Realtime & Row Level Security (RLS)
DO $$
BEGIN
  BEGIN
    ALTER PUBLICATION supabase_realtime ADD TABLE
      public.depo_movements,
      public.inventory_counts,
      public.inventory_count_items;
  EXCEPTION
    WHEN duplicate_object THEN NULL;
    WHEN undefined_object THEN NULL;
  END;
END $$;

ALTER TABLE public.depo_movements ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.inventory_counts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.inventory_count_items ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Anon Select DepoMovements" ON public.depo_movements;
CREATE POLICY "Anon Select DepoMovements" ON public.depo_movements FOR SELECT USING (true);
DROP POLICY IF EXISTS "Anon Modify DepoMovements" ON public.depo_movements;
CREATE POLICY "Anon Modify DepoMovements" ON public.depo_movements FOR ALL USING (true);

DROP POLICY IF EXISTS "Anon Select InventoryCounts" ON public.inventory_counts;
CREATE POLICY "Anon Select InventoryCounts" ON public.inventory_counts FOR SELECT USING (true);
DROP POLICY IF EXISTS "Anon Modify InventoryCounts" ON public.inventory_counts;
CREATE POLICY "Anon Modify InventoryCounts" ON public.inventory_counts FOR ALL USING (true);

DROP POLICY IF EXISTS "Anon Select InventoryCountItems" ON public.inventory_count_items;
CREATE POLICY "Anon Select InventoryCountItems" ON public.inventory_count_items FOR SELECT USING (true);
DROP POLICY IF EXISTS "Anon Modify InventoryCountItems" ON public.inventory_count_items;
CREATE POLICY "Anon Modify InventoryCountItems" ON public.inventory_count_items FOR ALL USING (true);

-- 16. Mövcud Tarixi Məlumatların Jurnal & current_stock Üçün Təhlükəsiz Backfill-i
UPDATE public.products p
SET current_stock = public.get_product_current_stock(p.id),
    updated_at = timezone('utc'::text, now());

INSERT INTO public.depo_movements (
  id, movement_type, product_id, product_name, quantity_delta,
  total_amount, reference_id, movement_date, movement_time, source_label, note,
  created_by, idempotency_key, created_at
)
SELECT
  'dm-' || pur.id,
  'purchase_in',
  pur.product_id,
  pur.product_name,
  ABS(pur.quantity),
  COALESCE(pur.paid_amount, 0),
  pur.id,
  pur.date,
  COALESCE(NULLIF(to_char(pur.created_at AT TIME ZONE 'Asia/Baku', 'HH24:MI'), ''), '00:00'),
  'Mal qəbulu',
  pur.note,
  COALESCE(NULLIF(TRIM(pur.created_by), ''), 'admin'),
  COALESCE(NULLIF(TRIM(pur.idempotency_key), ''), 'pur-' || pur.id),
  COALESCE(pur.created_at, timezone('utc'::text, now()))
FROM public.purchases pur
WHERE ABS(pur.quantity) > 0
  AND NOT EXISTS (
    SELECT 1 FROM public.depo_movements dm
    WHERE dm.reference_id = pur.id AND dm.movement_type = 'purchase_in'
  )
ON CONFLICT DO NOTHING;

INSERT INTO public.depo_movements (
  id, movement_type, product_id, product_name, quantity_delta,
  unit_price, total_amount, customer_name, reference_id, movement_date, movement_time,
  source_label, note, created_by, idempotency_key, created_at
)
SELECT
  'dm-' || s.id || '-' || (elem->>'productId') || '-' || (idx - 1),
  CASE
    WHEN s.payment_type = 'balans' OR (s.payment_type = 'qarisik' AND COALESCE((s.payment_split->>'balans')::numeric, 0) >= COALESCE(s.total_amount, 0) AND COALESCE(s.total_amount, 0) > 0)
      THEN 'balance_product_out'
    ELSE 'normal_sale_out'
  END,
  elem->>'productId',
  COALESCE(elem->>'productName', 'Məhsul'),
  -ABS(COALESCE((elem->>'quantity')::integer, 0)),
  COALESCE((elem->>'unitPrice')::numeric, 0),
  COALESCE((elem->>'totalPrice')::numeric, 0),
  s.debtor_name,
  s.id,
  s.date,
  COALESCE(NULLIF(s.time, ''), '00:00'),
  CASE
    WHEN s.payment_type = 'balans' OR (s.payment_type = 'qarisik' AND COALESCE((s.payment_split->>'balans')::numeric, 0) >= COALESCE(s.total_amount, 0) AND COALESCE(s.total_amount, 0) > 0)
      THEN 'Müştəri balansından məhsul çıxarışı'
    ELSE 'Satış (' || upper(s.payment_type) || ')'
  END,
  CASE WHEN s.debtor_name IS NOT NULL THEN 'Müştəri: ' || s.debtor_name ELSE NULL END,
  COALESCE(NULLIF(TRIM(s.created_by), ''), 'isci'),
  'sale-' || s.id || '-' || (elem->>'productId') || '-' || (idx - 1),
  COALESCE(s.created_at, timezone('utc'::text, now()))
FROM public.sales s
CROSS JOIN LATERAL jsonb_array_elements(COALESCE(s.items, '[]'::jsonb)) WITH ORDINALITY AS t(elem, idx)
WHERE COALESCE(s.is_cancelled, false) = false
  AND (s.is_confirmed = true OR s.payment_type = 'borc' OR COALESCE((s.payment_split->>'borc')::numeric, 0) > 0)
  AND NULLIF(elem->>'productId', '') IS NOT NULL
  AND ABS(COALESCE((elem->>'quantity')::integer, 0)) > 0
  AND EXISTS (SELECT 1 FROM public.products p WHERE p.id = elem->>'productId')
  AND NOT EXISTS (
    SELECT 1 FROM public.depo_movements dm
    WHERE dm.reference_id = s.id AND dm.product_id = (elem->>'productId')
  )
ON CONFLICT DO NOTHING;
