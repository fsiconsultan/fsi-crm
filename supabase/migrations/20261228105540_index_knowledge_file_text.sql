-- Store verified extracted text beside the private source object. Only indexed
-- files with non-empty text are supplied to the assistant.
alter table public.ai_knowledge_sources drop constraint ai_knowledge_sources_shape_check;
alter table public.ai_knowledge_sources add constraint ai_knowledge_sources_shape_check check (
  (kind = 'file' and file_path is not null)
  or (kind = 'note' and file_path is null and length(trim(coalesce(body, ''))) > 0)
);
update public.ai_knowledge_sources set status = 'indexed' where kind = 'note' and status = 'pending_index';
