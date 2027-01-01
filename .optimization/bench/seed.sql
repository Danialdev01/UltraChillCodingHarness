-- A long chat (200 turns, each a question, a tool call and a Markdown answer) and a
-- short one, in the first seeded user's first project; plus chats in every other
-- project so the lists have rows. Marked used, or the server's sweep of sessions
-- nobody wrote in removes them within the hour. Re-runnable. Prints: workspace project long short.
do $$
declare
  owner uuid := (select id from users where email = 'load-000@load.test');
  proj projects; t uuid; n int; turn uuid; s int; turns_n int; title_ text;
begin
  if exists (select 1 from threads where title = 'Long chat') then return; end if;
  for proj in select p.* from projects p join workspaces w on w.id = p.workspace_id where w.name = 'Load shared' order by p.name loop
    foreach title_ in array array['Long chat', 'Short chat'] loop
      turns_n := case when title_ = 'Long chat' and not exists (select 1 from threads where title = 'Long chat') then 200 else 3 end;
      insert into threads (hash, project_id, title, created_by_user_id, used_at, last_activity_at)
        values (substr(md5(random()::text), 1, 12), proj.id, case when turns_n = 200 then 'Long chat' else 'Short chat' end, owner, now(), now()) returning id into t;
      s := 0;
      for n in 1..turns_n loop
        turn := gen_random_uuid();
        insert into events (project_id, thread_id, seq, type, payload)
        select proj.id, t, s + i, e->>'type', e || jsonb_build_object('threadId', t) from (values
          (0, jsonb_build_object('type','user.message','text','Question ' || n || ': how does the queue decide what runs next?')),
          (1, jsonb_build_object('type','turn.started','turnId',turn,'model','load/mock')),
          (2, jsonb_build_object('type','agent.tool_use','turnId',turn,'toolUseId','t'||n,'name','read_file','input',jsonb_build_object('path','src/queue.ts'))),
          (3, jsonb_build_object('type','agent.tool_result','turnId',turn,'toolUseId','t'||n,'content',repeat('const line = queue.shift(); // example output' || E'\n', 60),'isError',false,'durationMs',42)),
          (4, jsonb_build_object('type','agent.message','turnId',turn,'content',jsonb_build_array(jsonb_build_object('type','text','text',
              E'## Answer ' || n || E'\n\nThe queue is **ordered by priority**, then by age.\n\n- First point with `code`\n- Second point\n\n| Field | Use |\n| --- | --- |\n| priority | order |\n| age | tie-break |\n\n```ts\nexport function next(q: Job[]) {\n  return q.sort((a, b) => b.p - a.p)[0];\n}\n```\n\n' || repeat('It keeps going with ordinary prose so the paragraph wraps. ', 12))))),
          (5, jsonb_build_object('type','agent.turn_completed','turnId',turn,'stopReason','end_turn','usage',jsonb_build_object('inputTokens',1200,'outputTokens',800,'cacheReadInputTokens',4000,'cacheCreationInputTokens',0),'costUsd',0.012))
        ) v(i, e);
        s := s + 6;
      end loop;
    end loop;
  end loop;
end $$;
analyze;
select w.hash, p.hash, l.hash, (select hash from threads where project_id = p.id and title = 'Short chat' limit 1)
from threads l join projects p on p.id = l.project_id join workspaces w on w.id = p.workspace_id where l.title = 'Long chat';
