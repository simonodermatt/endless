-- ============================================================================
-- AMZEICHNEN.CH – SCHEMA UPDATE V3 (ÜBER MICH PROFIL & PROJEKTE/AUSSTELLUNGEN)
-- Ausführung: Einmalig im Supabase SQL-Editor ausführen (Idempotent)
-- ============================================================================

-- 1. TABELLE: public.artist_profile ("Über mich" mit Foto & Atelier-Infos)
CREATE TABLE IF NOT EXISTS public.artist_profile (
  id TEXT PRIMARY KEY DEFAULT 'main',
  name TEXT NOT NULL DEFAULT 'Simon Odermatt',
  tagline TEXT NOT NULL DEFAULT 'Physische Kunst, Edeldruck & Analog-Labor',
  location TEXT NOT NULL DEFAULT 'Luzern / Bern (Schweiz)',
  bio_de TEXT NOT NULL,
  bio_en TEXT,
  focus_text TEXT,
  email TEXT DEFAULT 'simon@amzeichnen.ch',
  instagram_handle TEXT DEFAULT '@simon.amZeichnen',
  website_url TEXT DEFAULT 'https://amzeichnen.ch',
  image_dither_url TEXT,
  image_color_url TEXT,
  is_published BOOLEAN NOT NULL DEFAULT true,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

DROP TRIGGER IF EXISTS trg_artist_profile_updated_at ON public.artist_profile;
CREATE TRIGGER trg_artist_profile_updated_at
  BEFORE UPDATE ON public.artist_profile
  FOR EACH ROW EXECUTE FUNCTION public.handle_updated_at();

ALTER TABLE public.artist_profile ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Public can view published artist_profile" ON public.artist_profile;
CREATE POLICY "Public can view published artist_profile"
  ON public.artist_profile FOR SELECT
  TO anon, authenticated
  USING (is_published = true);

DROP POLICY IF EXISTS "Admins have full access to artist_profile" ON public.artist_profile;
CREATE POLICY "Admins have full access to artist_profile"
  ON public.artist_profile FOR ALL
  TO authenticated
  USING (public.is_admin())
  WITH CHECK (public.is_admin());

INSERT INTO public.artist_profile (
  id, name, tagline, location, bio_de, bio_en, focus_text, email, instagram_handle, website_url, is_published
)
VALUES (
  'main',
  'Simon',
  'Atelier amZeichnen.ch // Analoges Labor & Endlos-Archiv',
  'Luzern / Bern (Schweiz)',
  'Meine Bilder sind ein Abbild meines Innersten – von dem, was sonst ungesagt bleibt. Geboren 1970 in Luzern, suche ich seit 2022 in analogen Techniken wie Farbstift, Cyanotypie und Solargraphie die Verbindung aus zeichnerischer Schärfe und malerischer Dichte. Die Farben auf Papier sind dabei so intensiv wie mein inneres Erleben. Meine Arbeiten sollen dich anregen, nicht bloss auf einen leuchtenden Screen zu schauen, sondern den Blick nach innen zu richten – als Auslöser, der es erlaubt, dich selbst wahrzunehmen und deine eigenen Farben zu sehen.',
  'My works are a reflection of my innermost self — of what otherwise remains unsaid. Born in 1970 in Lucerne, since 2022 I have been exploring analog techniques such as colored pencil, cyanotype, and solargraphy, seeking the balance between graphic precision and painterly density. The colors on paper are as intense as my inner experience. My art is meant to invite you not just to look at a glowing screen, but to turn your gaze inward — as a spark that allows you to sense yourself and see your own colors.',
  'Farbstift-Originale • Fine-Art-Prints • Cyanotypie • Pinhole & Solargraphie • DIY-Kits & Workshops',
  'simon@amzeichnen.ch',
  '@simon.amZeichnen',
  'https://amzeichnen.ch',
  true
)
ON CONFLICT (id) DO NOTHING;

-- 2. TABELLE: public.exhibitions erweitern (für freie Projekt- & Ausstellungs-Typen)
ALTER TABLE public.exhibitions
  DROP CONSTRAINT IF EXISTS exhibitions_entry_type_check;

-- 3. PostgREST Schema-Cache neu laden
NOTIFY pgrst, 'reload schema';
