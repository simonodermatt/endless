-- ============================================================================
-- AMZEICHNEN.CH – MANUELLE BESTELLUNGEN (RESERVATION/BESTAND) & PRINT-LOG ABO
-- Ausführung: Einmalig im Supabase SQL-Editor ausführen (Idempotent)
-- ============================================================================

-- 1. TABELLE public.receipt_orders ERWEITERN & STATUS-WORKFLOW ANPASSEN
ALTER TABLE public.receipt_orders
  ADD COLUMN IF NOT EXISTS customer_phone TEXT,
  ADD COLUMN IF NOT EXISTS customer_note TEXT,
  ADD COLUMN IF NOT EXISTS admin_note TEXT,
  ADD COLUMN IF NOT EXISTS has_foil_items BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS dsg_accepted BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS stock_reserved BOOLEAN NOT NULL DEFAULT true;

ALTER TABLE public.receipt_orders
  DROP CONSTRAINT IF EXISTS receipt_orders_payment_status_check;

-- Bestehende Status-Werte ggf. auf den neuen deutschen Workflow abbilden
UPDATE public.receipt_orders
SET payment_status = CASE payment_status
  WHEN 'pending'   THEN 'eingegangen'
  WHEN 'paid'      THEN 'bezahlung_erhalten'
  WHEN 'shipped'   THEN 'versendet_uebergeben'
  WHEN 'completed' THEN 'abgeschlossen'
  WHEN 'cancelled' THEN 'storniert'
  ELSE payment_status
END
WHERE payment_status IN ('pending', 'paid', 'shipped', 'completed', 'cancelled');

ALTER TABLE public.receipt_orders
  ALTER COLUMN payment_status SET DEFAULT 'eingegangen',
  ADD CONSTRAINT receipt_orders_payment_status_check CHECK (payment_status IN (
    'eingegangen',
    'kontaktiert',
    'bezahlung_erhalten',
    'versendet_uebergeben',
    'abgeschlossen',
    'storniert'
  ));

CREATE INDEX IF NOT EXISTS idx_receipt_orders_status_created
  ON public.receipt_orders(payment_status, created_at DESC);

-- 2. SERVERSEITIGE BESTELL-FUNKTION (PREISPRÜFUNG, RESERVATION & BESTAND)
CREATE OR REPLACE FUNCTION public.submit_receipt_order(
  p_customer_name TEXT,
  p_customer_email TEXT,
  p_customer_phone TEXT,
  p_street TEXT,
  p_zip TEXT,
  p_city TEXT,
  p_payment_method TEXT,
  p_customer_note TEXT,
  p_dsg_accepted BOOLEAN,
  p_items JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_name TEXT := pg_catalog.btrim(COALESCE(p_customer_name, ''));
  v_email TEXT := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_customer_email, '')));
  v_phone TEXT := pg_catalog.btrim(COALESCE(p_customer_phone, ''));
  v_street TEXT := pg_catalog.btrim(COALESCE(p_street, ''));
  v_zip TEXT := pg_catalog.btrim(COALESCE(p_zip, ''));
  v_city TEXT := pg_catalog.btrim(COALESCE(p_city, ''));
  v_pay TEXT := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_payment_method, '')));
  v_note TEXT := pg_catalog.btrim(COALESCE(p_customer_note, ''));

  v_item JSONB;
  v_type TEXT;
  v_code TEXT;
  v_qty INTEGER;

  v_art RECORD;
  v_prod RECORD;
  v_ws RECORD;

  v_kallax_size TEXT;
  v_kallax_cells JSONB;
  v_extra_count INTEGER;
  v_pos_list TEXT;
  v_display_code TEXT;
  v_display_title TEXT;
  v_unit_price NUMERIC(10, 2);
  v_line_total NUMERIC(10, 2);

  v_subtotal NUMERIC(10, 2) := 0.00;
  v_shipping NUMERIC(10, 2) := 0.00;
  v_total NUMERIC(10, 2) := 0.00;
  v_has_foil BOOLEAN := false;

  v_verified_items JSONB := '[]'::JSONB;
  v_receipt_no TEXT;
  v_coa_hash TEXT;
  v_order_id UUID;
  v_created_at TIMESTAMPTZ;
  v_new_seats INTEGER;
  v_new_ed_rem INTEGER;
BEGIN
  -- Grundvalidierung
  IF NOT COALESCE(p_dsg_accepted, false) THEN
    RAISE EXCEPTION 'Bitte akzeptiere den Datenschutzhinweis (DSG).';
  END IF;

  IF v_name = '' OR v_email = '' OR v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' THEN
    RAISE EXCEPTION 'Bitte gib einen gültigen Namen und eine gültige E-Mail-Adresse an.';
  END IF;

  IF v_street = '' OR v_zip = '' OR v_city = '' THEN
    RAISE EXCEPTION 'Bitte gib eine vollständige Adresse (Strasse, PLZ, Ort) an.';
  END IF;

  IF v_pay NOT IN ('twint', 'iban', 'atelier_pickup') THEN
    RAISE EXCEPTION 'Ungültige Zahlungsart.';
  END IF;

  IF p_items IS NULL OR pg_catalog.jsonb_typeof(p_items) <> 'array'
     OR pg_catalog.jsonb_array_length(p_items) = 0
     OR pg_catalog.jsonb_array_length(p_items) > 50 THEN
    RAISE EXCEPTION 'Der Sammel-Bon enthält keine gültigen Positionen.';
  END IF;

  -- Jede Position gegen Live-DB prüfen, Preis berechnen & Bestand atomar sperren/reservieren
  FOR v_item IN SELECT * FROM pg_catalog.jsonb_array_elements(p_items)
  LOOP
    v_type := pg_catalog.lower(pg_catalog.btrim(COALESCE(v_item->>'type', '')));
    v_code := pg_catalog.upper(pg_catalog.btrim(COALESCE(v_item->>'code', '')));
    v_qty  := COALESCE((v_item->>'qty')::INTEGER, 1);

    IF v_qty < 1 OR v_qty > 50 THEN
      RAISE EXCEPTION 'Ungültige Menge für %.', v_code;
    END IF;

    IF v_type = 'artwork' THEN
      SELECT * INTO v_art
      FROM public.artworks
      WHERE artwork_code = v_code
      FOR UPDATE;

      IF NOT FOUND OR NOT v_art.is_published THEN
        RAISE EXCEPTION 'Kunstwerk % wurde nicht gefunden oder ist nicht verfügbar.', v_code;
      END IF;

      IF v_art.status <> 'available' OR v_art.edition_remaining < v_qty THEN
        RAISE EXCEPTION 'Kunstwerk % ist leider bereits reserviert oder vergriffen.', v_code;
      END IF;

      IF v_art.edition_type = 'original' AND v_qty > 1 THEN
        RAISE EXCEPTION 'Unikat % kann nur 1x bestellt werden.', v_code;
      END IF;

      v_new_ed_rem := v_art.edition_remaining - v_qty;

      UPDATE public.artworks
      SET
        edition_remaining = v_new_ed_rem,
        status = CASE WHEN v_new_ed_rem <= 0 THEN 'reserved' ELSE status END
      WHERE id = v_art.id;

      v_unit_price := v_art.price_chf;
      v_line_total := v_unit_price * v_qty;
      v_subtotal := v_subtotal + v_line_total;

      v_verified_items := v_verified_items || pg_catalog.jsonb_build_array(
        pg_catalog.jsonb_build_object(
          'type', 'artwork',
          'ref_code', v_art.artwork_code,
          'code', v_art.artwork_code,
          'title', v_art.title_de,
          'qty', v_qty,
          'unit_price_chf', v_unit_price,
          'line_total_chf', v_line_total
        )
      );

    ELSIF v_type = 'product' THEN
      SELECT * INTO v_prod
      FROM public.products
      WHERE sku = v_code
      FOR UPDATE;

      IF NOT FOUND OR NOT v_prod.is_published THEN
        RAISE EXCEPTION 'Produkt % wurde nicht gefunden.', v_code;
      END IF;

      IF v_prod.stock_quantity < v_qty THEN
        RAISE EXCEPTION 'Produkt % hat nicht genügend Lagerbestand (verfügbar: %).', v_code, v_prod.stock_quantity;
      END IF;

      UPDATE public.products
      SET stock_quantity = stock_quantity - v_qty
      WHERE id = v_prod.id;

      v_unit_price := v_prod.price_chf;
      v_display_code := v_prod.sku;
      v_display_title := v_prod.title_de;

      IF v_prod.product_type = 'kallax_foil_kit'
         OR v_prod.sku LIKE 'KALLAX-%'
         OR v_prod.sku LIKE 'FOLIE-%' THEN
        v_has_foil := true;
        v_kallax_size := COALESCE(NULLIF(pg_catalog.lower(pg_catalog.btrim(v_item->>'kallax_size')), ''), '4x4');
        IF v_kallax_size NOT IN ('2x2', '2x4', '4x2', '4x4', '1x4') THEN
          v_kallax_size := '4x4';
        END IF;

        v_kallax_cells := COALESCE(v_item->'kallax_cells', '{}'::JSONB);
        IF pg_catalog.jsonb_typeof(v_kallax_cells) <> 'object' THEN
          v_kallax_cells := '{}'::JSONB;
        END IF;

        SELECT
          COUNT(*)::INTEGER,
          pg_catalog.string_agg(
            CASE WHEN e.value = 'door' THEN 'TUER' ELSE 'BOX' END || '-R' ||
            ((pg_catalog.split_part(e.key, '-', 1))::INTEGER + 1)::TEXT || 'C' ||
            ((pg_catalog.split_part(e.key, '-', 2))::INTEGER + 1)::TEXT,
            ', ' ORDER BY e.key
          )
        INTO v_extra_count, v_pos_list
        FROM pg_catalog.jsonb_each_text(v_kallax_cells) AS e
        WHERE e.key ~ '^[0-3]-[0-3]$'
          AND e.value IN ('door', 'box');

        v_extra_count := COALESCE(v_extra_count, 0);
        v_unit_price := v_prod.price_chf + (v_extra_count * 15.00);
        v_display_code := v_prod.sku || '-' || pg_catalog.upper(v_kallax_size) || '-' || v_extra_count || 'E';
        v_display_title := v_prod.title_de || ' [KALLAX ' || pg_catalog.upper(v_kallax_size) || ' • ' || COALESCE(v_pos_list, 'Nur Stege') || ']';
      END IF;

      v_line_total := v_unit_price * v_qty;
      v_subtotal := v_subtotal + v_line_total;

      v_verified_items := v_verified_items || pg_catalog.jsonb_build_array(
        pg_catalog.jsonb_build_object(
          'type', 'product',
          'ref_code', v_prod.sku,
          'code', v_display_code,
          'title', v_display_title,
          'qty', v_qty,
          'unit_price_chf', v_unit_price,
          'line_total_chf', v_line_total
        )
      );

    ELSIF v_type = 'workshop' THEN
      SELECT * INTO v_ws
      FROM public.workshops
      WHERE workshop_code = v_code
      FOR UPDATE;

      IF NOT FOUND OR NOT v_ws.is_published THEN
        RAISE EXCEPTION 'Workshop % wurde nicht gefunden.', v_code;
      END IF;

      IF v_ws.status NOT IN ('open', 'almost_full') OR v_ws.seats_remaining < v_qty THEN
        RAISE EXCEPTION 'Workshop % hat nicht genügend freie Plätze (verfügbar: %).', v_code, v_ws.seats_remaining;
      END IF;

      v_new_seats := v_ws.seats_remaining - v_qty;

      UPDATE public.workshops
      SET
        seats_remaining = v_new_seats,
        status = CASE
          WHEN v_new_seats <= 0 THEN 'sold_out'
          WHEN v_new_seats <= 2 THEN 'almost_full'
          ELSE status
        END
      WHERE id = v_ws.id;

      v_unit_price := v_ws.price_chf;
      v_line_total := v_unit_price * v_qty;
      v_subtotal := v_subtotal + v_line_total;

      v_verified_items := v_verified_items || pg_catalog.jsonb_build_array(
        pg_catalog.jsonb_build_object(
          'type', 'workshop',
          'ref_code', v_ws.workshop_code,
          'code', v_ws.workshop_code,
          'title', v_ws.title_de,
          'qty', v_qty,
          'unit_price_chf', v_unit_price,
          'line_total_chf', v_line_total
        )
      );

    ELSE
      RAISE EXCEPTION 'Unbekannter Artikeltyp: %.', v_type;
    END IF;
  END LOOP;

  -- Versandkosten (ATELIER-Abholung oder ab 180 CHF gratis, sonst 4.90 CHF)
  v_shipping := CASE
    WHEN v_pay = 'atelier_pickup' OR v_subtotal >= 180.00 OR v_subtotal = 0 THEN 0.00
    ELSE 4.90
  END;
  v_total := v_subtotal + v_shipping;

  -- Belegnummer & Verifikations-Hash serverseitig generieren
  v_receipt_no := 'BON-' || pg_catalog.to_char(pg_catalog.now(), 'YYYY') || '-' || pg_catalog.lpad(pg_catalog.nextval('public.receipt_number_seq'::pg_catalog.regclass)::TEXT, 4, '0');
  v_coa_hash   := pg_catalog.substr(pg_catalog.replace(pg_catalog.gen_random_uuid()::TEXT, '-', ''), 1, 12);

  INSERT INTO public.receipt_orders (
    receipt_number,
    payment_method,
    payment_status,
    customer_name,
    customer_email,
    customer_phone,
    customer_note,
    shipping_address,
    items_json,
    subtotal_chf,
    shipping_chf,
    total_chf,
    coa_verification_hash,
    has_foil_items,
    dsg_accepted,
    stock_reserved
  )
  VALUES (
    v_receipt_no,
    v_pay,
    'eingegangen',
    v_name,
    v_email,
    NULLIF(v_phone, ''),
    NULLIF(v_note, ''),
    pg_catalog.jsonb_build_object(
      'street', v_street,
      'zip', v_zip,
      'city', v_city,
      'country', 'CH'
    ),
    v_verified_items,
    v_subtotal,
    v_shipping,
    v_total,
    v_coa_hash,
    v_has_foil,
    true,
    true
  )
  RETURNING id, created_at INTO v_order_id, v_created_at;

  RETURN pg_catalog.jsonb_build_object(
    'order_id', v_order_id,
    'receipt_number', v_receipt_no,
    'coa_verification_hash', v_coa_hash,
    'payment_status', 'eingegangen',
    'payment_method', v_pay,
    'has_foil_items', v_has_foil,
    'subtotal_chf', v_subtotal,
    'shipping_chf', v_shipping,
    'total_chf', v_total,
    'items', v_verified_items,
    'created_at', v_created_at
  );
END;
$$;

REVOKE ALL ON FUNCTION public.submit_receipt_order(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, BOOLEAN, JSONB) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.submit_receipt_order(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, BOOLEAN, JSONB) TO anon, authenticated;

-- 3. ADMIN-FUNKTION: BESTELLSTATUS ÄNDERN (INKL. SOLD-UMSCHALTUNG & STORNO-RÜCKBUCHUNG)
CREATE OR REPLACE FUNCTION public.admin_update_order_status(
  p_order_id UUID,
  p_new_status TEXT,
  p_tracking_number TEXT DEFAULT NULL,
  p_admin_note TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_order RECORD;
  v_item JSONB;
  v_type TEXT;
  v_ref TEXT;
  v_qty INTEGER;
  v_new_seats INTEGER;
  v_stock_reserved BOOLEAN;
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'Nur Administratoren dürfen den Bestellstatus ändern.';
  END IF;

  IF p_new_status NOT IN (
    'eingegangen',
    'kontaktiert',
    'bezahlung_erhalten',
    'versendet_uebergeben',
    'abgeschlossen',
    'storniert'
  ) THEN
    RAISE EXCEPTION 'Ungültiger Status: %', p_new_status;
  END IF;

  SELECT * INTO v_order
  FROM public.receipt_orders
  WHERE id = p_order_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Bestellung nicht gefunden.';
  END IF;

  IF v_order.payment_status = 'storniert' AND p_new_status <> 'storniert' THEN
    RAISE EXCEPTION 'Stornierte Bestellungen können nicht wieder aktiviert werden (Bestand wurde bereits freigegeben).';
  END IF;

  v_stock_reserved := v_order.stock_reserved;

  -- Bei bezahlten / versendeten / abgeschlossenen Bestellungen: reservierte Unikate auf 'sold' setzen
  IF p_new_status IN ('bezahlung_erhalten', 'versendet_uebergeben', 'abgeschlossen') THEN
    FOR v_item IN SELECT * FROM pg_catalog.jsonb_array_elements(v_order.items_json)
    LOOP
      v_type := v_item->>'type';
      v_ref := COALESCE(v_item->>'ref_code', v_item->>'code');
      IF v_type = 'artwork' THEN
        UPDATE public.artworks
        SET status = 'sold'
        WHERE artwork_code = v_ref
          AND status = 'reserved'
          AND edition_remaining <= 0;
      END IF;
    END LOOP;
  END IF;

  -- Bei Stornierung: reservierten / gekauften Bestand exakt 1x zurückbuchen
  IF p_new_status = 'storniert' AND v_stock_reserved THEN
    FOR v_item IN SELECT * FROM pg_catalog.jsonb_array_elements(v_order.items_json)
    LOOP
      v_type := v_item->>'type';
      v_ref := COALESCE(v_item->>'ref_code', v_item->>'code');
      v_qty := GREATEST(1, COALESCE((v_item->>'qty')::INTEGER, 1));

      IF v_type = 'artwork' THEN
        UPDATE public.artworks
        SET
          edition_remaining = LEAST(edition_size, edition_remaining + v_qty),
          status = CASE WHEN status IN ('reserved', 'sold') THEN 'available' ELSE status END
        WHERE artwork_code = v_ref;

      ELSIF v_type = 'product' THEN
        UPDATE public.products
        SET stock_quantity = stock_quantity + v_qty
        WHERE sku = v_ref;

      ELSIF v_type = 'workshop' THEN
        UPDATE public.workshops
        SET
          seats_remaining = LEAST(max_participants, seats_remaining + v_qty),
          status = CASE
            WHEN status IN ('sold_out', 'almost_full') THEN
              CASE
                WHEN LEAST(max_participants, seats_remaining + v_qty) <= 0 THEN 'sold_out'
                WHEN LEAST(max_participants, seats_remaining + v_qty) <= 2 THEN 'almost_full'
                ELSE 'open'
              END
            ELSE status
          END
        WHERE workshop_code = v_ref;
      END IF;
    END LOOP;
    v_stock_reserved := false;
  END IF;

  UPDATE public.receipt_orders
  SET
    payment_status = p_new_status,
    tracking_number = COALESCE(NULLIF(pg_catalog.btrim(p_tracking_number), ''), tracking_number),
    admin_note = COALESCE(p_admin_note, admin_note),
    stock_reserved = v_stock_reserved
  WHERE id = p_order_id;

  RETURN pg_catalog.jsonb_build_object(
    'order_id', p_order_id,
    'payment_status', p_new_status,
    'stock_reserved', v_stock_reserved
  );
END;
$$;

REVOKE ALL ON FUNCTION public.admin_update_order_status(UUID, TEXT, TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.admin_update_order_status(UUID, TEXT, TEXT, TEXT) TO authenticated;

-- 4. PRINT-LOG NEWSLETTER TABELLE & ANMELDUNG (STATT FAKE-FORMULAR)
CREATE TABLE IF NOT EXISTS public.newsletter_subscribers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email TEXT NOT NULL UNIQUE,
  dsg_accepted BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.newsletter_subscribers ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Admins have full access to newsletter_subscribers" ON public.newsletter_subscribers;
CREATE POLICY "Admins have full access to newsletter_subscribers"
  ON public.newsletter_subscribers FOR ALL
  TO authenticated
  USING (public.is_admin())
  WITH CHECK (public.is_admin());

CREATE OR REPLACE FUNCTION public.subscribe_print_log(
  p_email TEXT,
  p_dsg_accepted BOOLEAN DEFAULT true
)
RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_email TEXT := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_email, '')));
BEGIN
  IF NOT COALESCE(p_dsg_accepted, false) THEN
    RAISE EXCEPTION 'Bitte akzeptiere den Datenschutzhinweis (DSG).';
  END IF;

  IF v_email = '' OR v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' THEN
    RAISE EXCEPTION 'Bitte gib eine gültige E-Mail-Adresse ein.';
  END IF;

  INSERT INTO public.newsletter_subscribers (email, dsg_accepted)
  VALUES (v_email, true)
  ON CONFLICT (email) DO NOTHING;

  RETURN 'subscribed';
END;
$$;

REVOKE ALL ON FUNCTION public.subscribe_print_log(TEXT, BOOLEAN) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.subscribe_print_log(TEXT, BOOLEAN) TO anon, authenticated;

-- 5. PostgREST Schema-Cache sofort neu laden
NOTIFY pgrst, 'reload schema';
