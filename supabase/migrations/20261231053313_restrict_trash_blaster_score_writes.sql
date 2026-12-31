-- Public players can read rankings. The Edge Function writes validated scores.
alter policy "Allow players to submit scores" on public.trash_blaster_scores
  to service_role;
