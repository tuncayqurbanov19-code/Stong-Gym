-- =========================================================================
-- STRONGBAR — Borclar Bölməsi: Borc və Borclu Müştərinin Silinməsi
-- Tam İdempotent & Məlumat Qoruyucu SQL Miqrasiyası
-- =========================================================================
-- Qeyd: Mövcud məlumatları SİLMİR (DROP/TRUNCATE yoxdur).
-- Supabase Dashboard > SQL Editor bölməsində başdan sona icra edə bilərsiniz.
-- =========================================================================

-- 1. public.debts cədvəlinə yumşaq silmə (soft-delete) sütunlarının əlavə edilməsi
ALTER TABLE public.debts
  ADD COLUMN IF NOT EXISTS is_deleted BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS deleted_by TEXT;

CREATE INDEX IF NOT EXISTS idx_debts_deleted_status
  ON public.debts (is_deleted, is_cancelled, status);

CREATE INDEX IF NOT EXISTS idx_debts_debtor_name_lower
  ON public.debts (lower(trim(debtor_name)));

-- 2. Konkret borc qeydinin silinməsi (digər borclara, ödəniş tarixçəsinə, satışlara və balanslara toxunmur)
CREATE OR REPLACE FUNCTION public.delete_debt_record(
  p_debt_id TEXT,
  p_actor_username TEXT DEFAULT 'admin'
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_debt public.debts%ROWTYPE;
  v_now TIMESTAMPTZ := timezone('utc'::text, now());
  v_actor TEXT := COALESCE(NULLIF(TRIM(p_actor_username), ''), 'admin');
BEGIN
  SELECT * INTO v_debt
  FROM public.debts
  WHERE id = p_debt_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Borc qeydi tapılmadı: %', p_debt_id;
  END IF;

  IF COALESCE(v_debt.is_deleted, false) THEN
    RETURN jsonb_build_object(
      'status', 'already_deleted',
      'debt_id', p_debt_id,
      'debtor_name', v_debt.debtor_name
    );
  END IF;

  UPDATE public.debts
  SET
    is_deleted = true,
    deleted_at = v_now,
    deleted_by = v_actor,
    updated_at = v_now
  WHERE id = p_debt_id;

  RETURN jsonb_build_object(
    'status', 'deleted',
    'debt_id', p_debt_id,
    'debtor_name', v_debt.debtor_name,
    'deleted_by', v_actor,
    'deleted_at', v_now
  );
END;
$$;

-- 3. Borclu müştərinin Borclar bölməsindən silinməsi
-- (Yalnız Borclar bölməsindəki qeydləri silir; müştərinin depozit balansı və satış tarixçəsi saxlanılır)
CREATE OR REPLACE FUNCTION public.delete_debtor_debts(
  p_debtor_name TEXT,
  p_actor_username TEXT DEFAULT 'admin'
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_clean_name TEXT := lower(trim(COALESCE(p_debtor_name, '')));
  v_now TIMESTAMPTZ := timezone('utc'::text, now());
  v_actor TEXT := COALESCE(NULLIF(TRIM(p_actor_username), ''), 'admin');
  v_deleted_ids TEXT[];
  v_deleted_count INTEGER := 0;
BEGIN
  IF v_clean_name = '' THEN
    RAISE EXCEPTION 'Müştəri adı boş ola bilməz.';
  END IF;

  WITH updated_rows AS (
    UPDATE public.debts
    SET
      is_deleted = true,
      deleted_at = v_now,
      deleted_by = v_actor,
      updated_at = v_now
    WHERE lower(trim(debtor_name)) = v_clean_name
      AND COALESCE(is_deleted, false) = false
    RETURNING id
  )
  SELECT COALESCE(array_agg(id), ARRAY[]::TEXT[]), COUNT(*)::integer
  INTO v_deleted_ids, v_deleted_count
  FROM updated_rows;

  RETURN jsonb_build_object(
    'status', 'deleted',
    'debtor_name', trim(p_debtor_name),
    'deleted_count', v_deleted_count,
    'deleted_ids', to_jsonb(v_deleted_ids),
    'deleted_by', v_actor,
    'deleted_at', v_now
  );
END;
$$;

-- 4. Ödəniş qəbulu RPC-sinin silinmiş borcları qoruması
CREATE OR REPLACE FUNCTION public.accept_debt_payment(
  p_debt_id TEXT,
  p_amount NUMERIC,
  p_payment_method TEXT DEFAULT 'naqd',
  p_received_by TEXT DEFAULT 'admin',
  p_paid_at TEXT DEFAULT NULL,
  p_note TEXT DEFAULT NULL,
  p_payment_id TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
  v_debt public.debts%ROWTYPE;
  v_clean_amount NUMERIC(10, 2);
  v_method TEXT;
  v_paid_at TEXT;
  v_payment_id TEXT;
  v_new_paid NUMERIC(10, 2);
  v_new_remaining NUMERIC(10, 2);
  v_new_status TEXT;
  v_payments_json JSONB;
BEGIN
  SELECT * INTO v_debt FROM public.debts WHERE id = p_debt_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Borc qeydi tapılmadı: %', p_debt_id;
  END IF;

  IF COALESCE(v_debt.is_deleted, false) OR COALESCE(v_debt.is_cancelled, false) THEN
    RAISE EXCEPTION 'Silinmiş və ya ləğv edilmiş borc üzrə ödəniş qəbul edilə bilməz.';
  END IF;

  v_clean_amount := ROUND(COALESCE(p_amount, 0)::numeric, 2);
  IF v_clean_amount <= 0 THEN
    RAISE EXCEPTION 'Ödəniş məbləği 0-dan böyük olmalıdır.';
  END IF;

  IF v_clean_amount > (v_debt.remaining_amount + 0.01) THEN
    RAISE EXCEPTION 'Ödəniş məbləği (%) qalıq borcdan (%) böyük ola bilməz.', v_clean_amount, v_debt.remaining_amount;
  END IF;

  IF v_clean_amount > v_debt.remaining_amount THEN
    v_clean_amount := v_debt.remaining_amount;
  END IF;

  v_method := lower(COALESCE(p_payment_method, 'naqd'));
  IF v_method NOT IN ('naqd', 'kart', 'pos', 'kocurme') THEN
    RAISE EXCEPTION 'Etibarsız ödəniş növü: %', v_method;
  END IF;

  v_paid_at := COALESCE(NULLIF(TRIM(p_paid_at), ''), to_char(timezone('Asia/Baku', now()), 'YYYY-MM-DD'));
  v_payment_id := COALESCE(NULLIF(TRIM(p_payment_id), ''), 'pay-' || (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint::text);

  INSERT INTO public.debt_payments (id, debt_id, amount, payment_method, received_by, paid_at, note)
  VALUES (v_payment_id, p_debt_id, v_clean_amount, v_method, COALESCE(NULLIF(TRIM(p_received_by), ''), 'admin'), v_paid_at, NULLIF(TRIM(p_note), ''));

  SELECT COALESCE(SUM(amount), 0) INTO v_new_paid FROM public.debt_payments WHERE debt_id = p_debt_id;
  v_new_paid := LEAST(v_debt.total_amount, ROUND(v_new_paid, 2));
  v_new_remaining := GREATEST(0, ROUND(v_debt.total_amount - v_new_paid, 2));
  v_new_status := CASE
    WHEN v_new_remaining <= 0.009 THEN 'odanilib'
    WHEN v_new_paid > 0 THEN 'qismen'
    ELSE 'borcdadir'
  END;

  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'id', dp.id,
        'debtId', dp.debt_id,
        'date', dp.paid_at,
        'paidAt', dp.paid_at,
        'amount', dp.amount,
        'paymentMethod', dp.payment_method,
        'receivedBy', dp.received_by,
        'note', dp.note,
        'createdAt', dp.created_at
      )
      ORDER BY dp.created_at DESC
    ),
    '[]'::jsonb
  ) INTO v_payments_json
  FROM public.debt_payments dp
  WHERE dp.debt_id = p_debt_id;

  UPDATE public.debts
  SET
    paid_amount = v_new_paid,
    remaining_amount = CASE WHEN v_new_status = 'odanilib' THEN 0 ELSE v_new_remaining END,
    status = v_new_status,
    payments = v_payments_json,
    updated_at = timezone('utc'::text, now())
  WHERE id = p_debt_id;

  RETURN jsonb_build_object(
    'payment_id', v_payment_id,
    'debt_id', p_debt_id,
    'paid_amount', v_new_paid,
    'remaining_amount', CASE WHEN v_new_status = 'odanilib' THEN 0 ELSE v_new_remaining END,
    'status', v_new_status
  );
END;
$$;

-- 5. Maliyyə və işçi hesabat funksiyalarının silinmiş borcları istisna etməsi
CREATE OR REPLACE FUNCTION public.get_daily_sales_breakdown(
  p_start_date TEXT,
  p_end_date TEXT,
  p_staff TEXT DEFAULT NULL
)
RETURNS TABLE (
  staff_username TEXT,
  staff_name TEXT,
  cash_amount NUMERIC,
  card_amount NUMERIC,
  pos_amount NUMERIC,
  balance_amount NUMERIC,
  credit_amount NUMERIC,
  sales_count BIGINT,
  debt_payments_count BIGINT,
  sales_inflow NUMERIC,
  debt_inflow NUMERIC,
  total_inflow NUMERIC,
  avg_check NUMERIC
)
LANGUAGE sql
STABLE
AS $$
  WITH staff_sales AS (
    SELECT
      s.created_by AS staff_username,
      COUNT(*) AS sales_count,
      SUM(CASE WHEN s.payment_type = 'naqd' THEN s.total_amount ELSE 0 END) AS cash_sales,
      SUM(CASE WHEN s.payment_type = 'kart' THEN s.total_amount ELSE 0 END) AS card_sales,
      SUM(CASE WHEN s.payment_type = 'pos' THEN s.total_amount ELSE 0 END) AS pos_sales,
      SUM(CASE WHEN s.payment_type = 'balans' THEN s.total_amount ELSE 0 END) AS balance_sales,
      SUM(CASE WHEN s.payment_type = 'borc' THEN s.total_amount ELSE 0 END) AS credit_sales,
      SUM(CASE WHEN s.payment_type IN ('naqd', 'kart', 'pos') THEN s.total_amount ELSE 0 END) AS sales_inflow,
      SUM(s.total_amount) AS gross_sales_amount
    FROM public.sales s
    WHERE COALESCE(s.is_cancelled, false) = false
      AND s.is_confirmed = true
      AND s.date >= p_start_date
      AND s.date <= p_end_date
      AND (p_staff IS NULL OR lower(s.created_by) = lower(p_staff))
    GROUP BY s.created_by
  ),
  staff_debt_payments AS (
    SELECT
      dp.received_by AS staff_username,
      COUNT(*) AS debt_payments_count,
      SUM(CASE WHEN dp.payment_method = 'naqd' THEN dp.amount ELSE 0 END) AS debt_cash,
      SUM(CASE WHEN dp.payment_method = 'kart' THEN dp.amount ELSE 0 END) AS debt_card,
      SUM(CASE WHEN dp.payment_method IN ('pos', 'kocurme') THEN dp.amount ELSE 0 END) AS debt_pos,
      SUM(dp.amount) AS debt_inflow
    FROM public.debt_payments dp
    JOIN public.debts d ON d.id = dp.debt_id
    WHERE COALESCE(d.is_cancelled, false) = false
      AND COALESCE(d.is_deleted, false) = false
      AND COALESCE(dp.is_upfront, false) = false
      AND dp.paid_at >= p_start_date
      AND dp.paid_at <= p_end_date
      AND (p_staff IS NULL OR lower(dp.received_by) = lower(p_staff))
    GROUP BY dp.received_by
  ),
  all_staff AS (
    SELECT staff_username FROM staff_sales
    UNION
    SELECT staff_username FROM staff_debt_payments
  )
  SELECT
    a.staff_username,
    COALESCE(u.name, a.staff_username) AS staff_name,
    COALESCE(ss.cash_sales, 0) + COALESCE(sd.debt_cash, 0) AS cash_amount,
    COALESCE(ss.card_sales, 0) + COALESCE(sd.debt_card, 0) AS card_amount,
    COALESCE(ss.pos_sales, 0) + COALESCE(sd.debt_pos, 0) AS pos_amount,
    COALESCE(ss.balance_sales, 0) AS balance_amount,
    COALESCE(ss.credit_sales, 0) AS credit_amount,
    COALESCE(ss.sales_count, 0) AS sales_count,
    COALESCE(sd.debt_payments_count, 0) AS debt_payments_count,
    COALESCE(ss.sales_inflow, 0) AS sales_inflow,
    COALESCE(sd.debt_inflow, 0) AS debt_inflow,
    COALESCE(ss.sales_inflow, 0) + COALESCE(sd.debt_inflow, 0) AS total_inflow,
    CASE
      WHEN COALESCE(ss.sales_count, 0) > 0
        THEN ROUND(COALESCE(ss.gross_sales_amount, 0) / ss.sales_count, 2)
      ELSE 0
    END AS avg_check
  FROM all_staff a
  LEFT JOIN public.users u ON lower(u.username) = lower(a.staff_username)
  LEFT JOIN staff_sales ss ON lower(ss.staff_username) = lower(a.staff_username)
  LEFT JOIN staff_debt_payments sd ON lower(sd.staff_username) = lower(a.staff_username)
  ORDER BY total_inflow DESC, staff_name ASC;
$$;

DROP FUNCTION IF EXISTS public.get_financial_summary(TEXT, TEXT);

CREATE OR REPLACE FUNCTION public.get_financial_summary(
  p_start_date TEXT,
  p_end_date TEXT
)
RETURNS TABLE (
  gross_sales_total NUMERIC,
  normal_sales_total NUMERIC,
  sales_count BIGINT,
  total_items_sold BIGINT,
  total_discounts NUMERIC,
  cash_sales NUMERIC,
  card_sales NUMERIC,
  pos_sales NUMERIC,
  balance_sales NUMERIC,
  credit_sales NUMERIC,
  sales_real_inflow NUMERIC,
  debt_collected_total NUMERIC,
  debt_collected_cash NUMERIC,
  debt_collected_card NUMERIC,
  debt_collected_pos NUMERIC,
  debt_collected_count BIGINT,
  balance_deposits_total NUMERIC,
  balance_cash_withdrawals NUMERIC,
  balance_cash_withdrawals_cash NUMERIC,
  balance_cash_withdrawals_card NUMERIC,
  balance_cash_withdrawals_pos NUMERIC,
  actual_drawer_inflow NUMERIC,
  purchases_outflow NUMERIC,
  expenses_outflow NUMERIC,
  total_cash_outflow NUMERIC,
  net_cash_balance NUMERIC,
  total_unpaid_debts NUMERIC
)
LANGUAGE sql
STABLE
AS $$
  WITH filtered_sales AS (
    SELECT *
    FROM public.sales s
    WHERE COALESCE(s.is_cancelled, false) = false
      AND (s.is_confirmed = true OR s.payment_type = 'borc' OR COALESCE((s.payment_split->>'borc')::numeric, 0) > 0)
      AND s.date >= p_start_date
      AND s.date <= p_end_date
  ),
  s_agg AS (
    SELECT
      COALESCE(SUM(total_amount), 0) AS gross_sales_total,
      COALESCE(SUM(
        CASE
          WHEN payment_split IS NOT NULL THEN
            COALESCE((payment_split->>'naqd')::numeric, 0)
            + COALESCE((payment_split->>'kart')::numeric, 0)
            + COALESCE((payment_split->>'pos')::numeric, 0)
            + COALESCE((payment_split->>'borc')::numeric, 0)
          WHEN payment_type <> 'balans' THEN total_amount
          ELSE 0
        END
      ), 0) AS normal_sales_total,
      COUNT(*) AS sales_count,
      COALESCE(SUM(COALESCE(discount_amount, 0)), 0) AS total_discounts,
      COALESCE(SUM(
        CASE WHEN payment_split IS NOT NULL THEN COALESCE((payment_split->>'naqd')::numeric, 0)
             WHEN payment_type = 'naqd' THEN total_amount ELSE 0 END
      ), 0) AS cash_sales,
      COALESCE(SUM(
        CASE WHEN payment_split IS NOT NULL THEN COALESCE((payment_split->>'kart')::numeric, 0)
             WHEN payment_type = 'kart' THEN total_amount ELSE 0 END
      ), 0) AS card_sales,
      COALESCE(SUM(
        CASE WHEN payment_split IS NOT NULL THEN COALESCE((payment_split->>'pos')::numeric, 0)
             WHEN payment_type = 'pos' THEN total_amount ELSE 0 END
      ), 0) AS pos_sales,
      COALESCE(SUM(
        CASE WHEN payment_split IS NOT NULL THEN COALESCE((payment_split->>'balans')::numeric, 0)
             WHEN payment_type = 'balans' THEN total_amount ELSE 0 END
      ), 0) AS balance_sales,
      COALESCE(SUM(
        CASE WHEN payment_split IS NOT NULL THEN COALESCE((payment_split->>'borc')::numeric, 0)
             WHEN payment_type = 'borc' THEN total_amount ELSE 0 END
      ), 0) AS credit_sales
    FROM filtered_sales
  ),
  s_totals AS (
    SELECT *, (cash_sales + card_sales + pos_sales) AS sales_real_inflow
    FROM s_agg
  ),
  items_agg AS (
    SELECT COALESCE(SUM(COALESCE((elem->>'quantity')::bigint, 0)), 0) AS total_items_sold
    FROM filtered_sales fs
    CROSS JOIN LATERAL jsonb_array_elements(COALESCE(fs.items, '[]'::jsonb)) AS elem
  ),
  dp_agg AS (
    SELECT
      COALESCE(SUM(dp.amount), 0) AS debt_collected_total,
      COALESCE(SUM(CASE WHEN dp.payment_method = 'naqd' THEN dp.amount ELSE 0 END), 0) AS debt_collected_cash,
      COALESCE(SUM(CASE WHEN dp.payment_method = 'kart' THEN dp.amount ELSE 0 END), 0) AS debt_collected_card,
      COALESCE(SUM(CASE WHEN dp.payment_method IN ('pos', 'kocurme') THEN dp.amount ELSE 0 END), 0) AS debt_collected_pos,
      COUNT(*) AS debt_collected_count
    FROM public.debt_payments dp
    JOIN public.debts d ON d.id = dp.debt_id
    WHERE COALESCE(d.is_cancelled, false) = false
      AND COALESCE(d.is_deleted, false) = false
      AND COALESCE(dp.is_upfront, false) = false
      AND dp.paid_at >= p_start_date
      AND dp.paid_at <= p_end_date
  ),
  bal_agg AS (
    SELECT
      COALESCE(SUM(CASE WHEN tx_type IN ('open', 'deposit') THEN amount ELSE 0 END), 0) AS balance_deposits_total,
      COALESCE(SUM(CASE WHEN tx_type = 'withdraw' THEN amount ELSE 0 END), 0) AS balance_cash_withdrawals,
      COALESCE(SUM(CASE WHEN tx_type = 'withdraw' AND COALESCE(payment_method, 'naqd') = 'naqd' THEN amount ELSE 0 END), 0) AS balance_cash_withdrawals_cash,
      COALESCE(SUM(CASE WHEN tx_type = 'withdraw' AND payment_method = 'kart' THEN amount ELSE 0 END), 0) AS balance_cash_withdrawals_card,
      COALESCE(SUM(CASE WHEN tx_type = 'withdraw' AND payment_method IN ('pos', 'kocurme') THEN amount ELSE 0 END), 0) AS balance_cash_withdrawals_pos
    FROM public.customer_balance_transactions
    WHERE tx_date >= p_start_date
      AND tx_date <= p_end_date
  ),
  pur_agg AS (
    SELECT COALESCE(SUM(paid_amount), 0) AS purchases_outflow
    FROM public.purchases
    WHERE date >= p_start_date AND date <= p_end_date
  ),
  exp_agg AS (
    SELECT COALESCE(SUM(amount), 0) AS expenses_outflow
    FROM public.expenses
    WHERE date >= p_start_date AND date <= p_end_date
  ),
  unpaid_agg AS (
    SELECT COALESCE(SUM(remaining_amount), 0) AS total_unpaid_debts
    FROM public.debts
    WHERE COALESCE(is_cancelled, false) = false
      AND COALESCE(is_deleted, false) = false
      AND status IN ('borcdadir', 'qismen')
      AND remaining_amount > 0
  )
  SELECT
    s.gross_sales_total,
    s.normal_sales_total,
    s.sales_count,
    ia.total_items_sold,
    s.total_discounts,
    s.cash_sales,
    s.card_sales,
    s.pos_sales,
    s.balance_sales,
    s.credit_sales,
    s.sales_real_inflow,
    dp.debt_collected_total,
    dp.debt_collected_cash,
    dp.debt_collected_card,
    dp.debt_collected_pos,
    dp.debt_collected_count,
    b.balance_deposits_total,
    b.balance_cash_withdrawals,
    b.balance_cash_withdrawals_cash,
    b.balance_cash_withdrawals_card,
    b.balance_cash_withdrawals_pos,
    (s.sales_real_inflow + dp.debt_collected_total) AS actual_drawer_inflow,
    pur.purchases_outflow,
    exp.expenses_outflow,
    (pur.purchases_outflow + exp.expenses_outflow + b.balance_cash_withdrawals) AS total_cash_outflow,
    ((s.sales_real_inflow + dp.debt_collected_total) - (pur.purchases_outflow + exp.expenses_outflow + b.balance_cash_withdrawals)) AS net_cash_balance,
    u.total_unpaid_debts
  FROM s_totals s, items_agg ia, dp_agg dp, bal_agg b, pur_agg pur, exp_agg exp, unpaid_agg u;
$$;
