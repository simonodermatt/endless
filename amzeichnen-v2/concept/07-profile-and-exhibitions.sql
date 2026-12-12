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
  'Ich arbeite an der Schnittstelle von entschleunigtem, analogem Handwerk und technischer Minimal-Ästhetik: mehrschichtige Farbstift-Originale auf Papier und Holzpanels, lebensgrosse Cyanotypie-Sonnendrucke, selbstgebaute Lochkameras und halbjährige Solargraphien.',
  'Working at the intersection of slow analog craft and technical minimalism: layered colored pencil originals, life-size cyanotypes, handmade pinhole cameras and 6-month solargraphy exposures.',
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
