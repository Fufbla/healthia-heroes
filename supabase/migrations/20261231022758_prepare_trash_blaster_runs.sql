-- Nullable for scores submitted before run verification was introduced.
alter table public.trash_blaster_scores
  add column run_id uuid,
  add constraint trash_blaster_scores_run_id_key unique (run_id);

create index trash_blaster_scores_rank_idx
  on public.trash_blaster_scores (score desc nulls last, wave desc nulls last, id)
  where score is not null;
