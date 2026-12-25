-- ============================================================================
-- AMZEICHNEN.CH – DETAILBILDER & KURZE VIDEOS PRO WERK (MEDIA GALLERY)
-- Ausführung: Einmalig im Supabase SQL-Editor ausführen (Idempotent)
-- ============================================================================

-- 1. Neues JSONB-Feld media_gallery auf public.artworks anlegen
--    Format pro Eintrag: {"type": "image"|"video", "url": "https://...", "caption": "..."}
ALTER TABLE public.artworks
  ADD COLUMN IF NOT EXISTS media_gallery JSONB NOT NULL DEFAULT '[]'::JSONB;

-- 2. Storage-Bucket 'public-artworks' für MP4/WebM-Videos bis 25 MB freischalten
--    (SVG bleibt aus Sicherheitsgründen weiterhin blockiert)
UPDATE storage.buckets
SET
  allowed_mime_types = ARRAY['image/png', 'image/webp', 'image/jpeg', 'video/mp4', 'video/webm'],
  file_size_limit = 26214400
WHERE id = 'public-artworks';

-- 3. PostgREST Schema-Cache sofort neu laden
NOTIFY pgrst, 'reload schema';
