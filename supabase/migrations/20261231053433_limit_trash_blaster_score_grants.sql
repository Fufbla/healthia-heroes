-- Keep application-facing roles read-only and omit the internal run ID.
revoke select, insert, update, delete, truncate, references, trigger
  on public.trash_blaster_scores from public, anon, authenticated;
grant select (id, created_at, player_name, score, wave, hero)
  on public.trash_blaster_scores to anon, authenticated;
