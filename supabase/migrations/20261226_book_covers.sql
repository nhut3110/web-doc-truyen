-- Add optional cover artwork and author metadata to books.
alter table public.books add column if not exists author text;
alter table public.books add column if not exists cover_url text;

-- Populate cover art and author for Hồng Mông Bá Thể Quyết.
update public.books
set
  author = coalesce(nullif(author, ''), 'Ngư Sơ Kiến'),
  cover_url = coalesce(nullif(cover_url, ''), '/covers/hong-mong-ba-the-quyet.jpg')
where
  title ilike '%Hồng Mông Bá Thể Quyết%'
  or source_index_url like '%/1713265/%'
  or source_index_url like '%/15/15390/%';
