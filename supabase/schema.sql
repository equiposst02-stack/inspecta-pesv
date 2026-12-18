-- Inspecta PESV · esquema de base de datos (Supabase / Postgres)
-- Cada empresa queda aislada por reglas RLS. Los conductores no tienen usuario:
-- entran con el enlace secreto de su empresa (token) y solo pueden registrar inspecciones.

create extension if not exists pgcrypto;

-- ---------- tablas ----------
create table if not exists public.empresas(
  id text primary key,
  data jsonb not null,
  token text unique not null default encode(extensions.gen_random_bytes(12),'hex'),
  updated_at timestamptz not null default now()
);
create table if not exists public.inspecciones(
  id text primary key,
  emp text not null references public.empresas(id) on delete cascade,
  data jsonb not null,
  created_at timestamptz not null default now()
);
create index if not exists inspecciones_emp_idx on public.inspecciones(emp,(data->>'dia'));
create table if not exists public.comparendos(
  id text primary key,
  emp text not null references public.empresas(id) on delete cascade,
  data jsonb not null,
  updated_at timestamptz not null default now()
);
create index if not exists comparendos_emp_idx on public.comparendos(emp);
-- administradores centrales (ven todas las empresas)
create table if not exists public.admins(user_id uuid primary key references auth.users(id) on delete cascade);
-- usuarios de una empresa (ven solo su empresa)
create table if not exists public.miembros(
  user_id uuid references auth.users(id) on delete cascade,
  emp text references public.empresas(id) on delete cascade,
  primary key(user_id,emp)
);
-- cuenta de correo que envía por empresa; la clave vive en Vault, nunca en esta tabla
create table if not exists public.smtp(
  emp text primary key references public.empresas(id) on delete cascade,
  host text not null default 'smtp.gmail.com',
  port int not null default 465,
  usuario text not null,
  remitente text,
  secret_id uuid,
  updated_at timestamptz not null default now()
);
-- registro de correos enviados
create table if not exists public.envios(
  id bigserial primary key,
  emp text references public.empresas(id) on delete cascade,
  tipo text, destinatarios text[], asunto text, estado text, error text,
  created_at timestamptz not null default now()
);
-- control para no repetir el mismo aviso
create table if not exists public.avisos_enviados(
  emp text, clave text, dia date default current_date, primary key(emp,clave)
);

-- ---------- funciones de permiso ----------
create or replace function public.es_admin() returns boolean
language sql stable security definer set search_path=public as
$$ select exists(select 1 from admins where user_id=auth.uid()) $$;
create or replace function public.puede(p_emp text) returns boolean
language sql stable security definer set search_path=public as
$$ select es_admin() or exists(select 1 from miembros where user_id=auth.uid() and emp=p_emp) $$;
create or replace function public.token_valido(p_emp text,p_token text) returns boolean
language sql stable security definer set search_path=public as
$$ select exists(select 1 from empresas where id=p_emp and token=p_token) $$;

-- ---------- RLS ----------
alter table public.empresas enable row level security;
alter table public.inspecciones enable row level security;
alter table public.comparendos enable row level security;
alter table public.admins enable row level security;
alter table public.miembros enable row level security;
alter table public.smtp enable row level security;          -- sin políticas: nadie la lee desde la app
alter table public.envios enable row level security;
alter table public.avisos_enviados enable row level security; -- sin políticas

drop policy if exists emp_sel on public.empresas;   create policy emp_sel on public.empresas for select to authenticated using (puede(id));
drop policy if exists emp_ins on public.empresas;   create policy emp_ins on public.empresas for insert to authenticated with check (es_admin());
drop policy if exists emp_upd on public.empresas;   create policy emp_upd on public.empresas for update to authenticated using (puede(id)) with check (puede(id));
drop policy if exists emp_del on public.empresas;   create policy emp_del on public.empresas for delete to authenticated using (es_admin());
drop policy if exists ins_all on public.inspecciones; create policy ins_all on public.inspecciones for all to authenticated using (puede(emp)) with check (puede(emp));
drop policy if exists com_all on public.comparendos;  create policy com_all on public.comparendos for all to authenticated using (puede(emp)) with check (puede(emp));
drop policy if exists adm_sel on public.admins;     create policy adm_sel on public.admins for select to authenticated using (user_id=auth.uid() or es_admin());
drop policy if exists mie_sel on public.miembros;   create policy mie_sel on public.miembros for select to authenticated using (user_id=auth.uid() or es_admin());
drop policy if exists mie_adm on public.miembros;   create policy mie_adm on public.miembros for all to authenticated using (es_admin()) with check (es_admin());
drop policy if exists env_sel on public.envios;     create policy env_sel on public.envios for select to authenticated using (puede(emp));

-- ---------- conductores (sin usuario, con el enlace de la empresa) ----------
-- Datos mínimos para pintar el formulario: marca y vehículos activos.
create or replace function public.formulario(p_token text) returns jsonb
language sql stable security definer set search_path=public as $$
  select jsonb_build_object(
    'id',e.id,'nombre',e.data->>'nombre','nit',e.data->>'nit','ciudad',e.data->>'ciudad','direccion',e.data->>'direccion',
    'telefono',e.data->>'telefono','correo',e.data->>'correo','responsable',e.data->>'responsable','cargo',e.data->>'cargo',
    'color',e.data->>'color','logo',e.data->>'logo','logoW',e.data->'logoW','logoH',e.data->'logoH','modo',e.data->>'modo',
    'tipos',e.data->'tipos','listas',coalesce(e.data->'listas','{}'),'tiposExtra',coalesce(e.data->'tiposExtra','{}'),'alertas',jsonb_build_object('hora',e.data#>>'{alertas,hora}'),
    'vehiculos',coalesce((select jsonb_agg(jsonb_build_object('id',v->>'id','placa',v->>'placa','tipo',v->>'tipo','desc',v->>'desc','activo',true))
                          from jsonb_array_elements(coalesce(e.data->'vehiculos','[]')) v where coalesce((v->>'activo')::boolean,true)),'[]'))
  from empresas e where e.token=p_token $$;

create or replace function public.registrar_inspeccion(p_token text,p_data jsonb) returns text
language plpgsql security definer set search_path=public as $$
declare v_emp text; v_id text;
begin
  select id into v_emp from empresas where token=p_token;
  if v_emp is null then raise exception 'enlace no valido'; end if;
  if pg_column_size(p_data) > 400000 then raise exception 'inspeccion demasiado grande'; end if;
  v_id := coalesce(nullif(p_data->>'id',''), encode(extensions.gen_random_bytes(8),'hex'));
  insert into inspecciones(id,emp,data)
    values(v_id,v_emp,(p_data - 'emp' - 'id') || jsonb_build_object('id',v_id,'emp',v_emp,'origen','app','creado',now()))
    on conflict(id) do nothing;
  return v_id;
end $$;

revoke all on function public.formulario(text) from public;
revoke all on function public.registrar_inspeccion(text,jsonb) from public;
grant execute on function public.formulario(text) to anon, authenticated;
grant execute on function public.registrar_inspeccion(text,jsonb) to anon, authenticated;

-- Cambiar el enlace de una empresa (el anterior deja de funcionar)
create or replace function public.nuevo_token(p_emp text) returns text
language plpgsql security definer set search_path=public as $$
declare t text := encode(extensions.gen_random_bytes(12),'hex');
begin
  if not puede(p_emp) then raise exception 'sin permiso'; end if;
  update empresas set token=t where id=p_emp; return t;
end $$;
revoke all on function public.nuevo_token(text) from public;
grant execute on function public.nuevo_token(text) to authenticated;

-- ---------- cuenta de correo por empresa ----------
create or replace function public.guardar_smtp(p_emp text,p_host text,p_port int,p_usuario text,p_remitente text,p_clave text) returns void
language plpgsql security definer set search_path=public,vault as $$
declare s uuid;
begin
  if not puede(p_emp) then raise exception 'sin permiso'; end if;
  select secret_id into s from smtp where emp=p_emp;
  if coalesce(p_clave,'')<>'' then
    if s is null then s := vault.create_secret(p_clave,'smtp_'||p_emp,'Clave de aplicación del correo de '||p_emp);
    else perform vault.update_secret(s,p_clave); end if;
  end if;
  insert into smtp(emp,host,port,usuario,remitente,secret_id,updated_at)
    values(p_emp,coalesce(nullif(p_host,''),'smtp.gmail.com'),coalesce(p_port,465),p_usuario,p_remitente,s,now())
    on conflict(emp) do update set host=excluded.host,port=excluded.port,usuario=excluded.usuario,remitente=excluded.remitente,
      secret_id=coalesce(excluded.secret_id,smtp.secret_id),updated_at=now();
end $$;
create or replace function public.estado_smtp(p_emp text) returns jsonb
language sql stable security definer set search_path=public as $$
  select case when puede(p_emp) then (select jsonb_build_object('host',host,'port',port,'usuario',usuario,'remitente',remitente,'clave',secret_id is not null,'actualizado',updated_at) from smtp where emp=p_emp) end $$;
create or replace function public.borrar_smtp(p_emp text) returns void
language plpgsql security definer set search_path=public,vault as $$
declare s uuid;
begin
  if not puede(p_emp) then raise exception 'sin permiso'; end if;
  select secret_id into s from smtp where emp=p_emp;
  if s is not null then delete from vault.secrets where id=s; end if;
  delete from smtp where emp=p_emp;
end $$;
-- solo para el servidor (función de alertas con service_role)
create or replace function public.smtp_completo(p_emp text) returns jsonb
language sql stable security definer set search_path=public,vault as $$
  select jsonb_build_object('host',s.host,'port',s.port,'usuario',s.usuario,'remitente',s.remitente,'clave',d.decrypted_secret)
  from smtp s left join vault.decrypted_secrets d on d.id=s.secret_id where s.emp=p_emp $$;
revoke all on function public.guardar_smtp(text,text,int,text,text,text) from public;
revoke all on function public.estado_smtp(text) from public;
revoke all on function public.borrar_smtp(text) from public;
revoke all on function public.smtp_completo(text) from public, anon, authenticated;
grant execute on function public.guardar_smtp(text,text,int,text,text,text) to authenticated;
grant execute on function public.estado_smtp(text) to authenticated;
grant execute on function public.borrar_smtp(text) to authenticated;
grant execute on function public.smtp_completo(text) to service_role;

-- ---------- fotos ----------
insert into storage.buckets(id,name,public,file_size_limit,allowed_mime_types)
  values('fotos','fotos',false,1048576,array['image/jpeg','image/png','image/webp'])
  on conflict(id) do nothing;
-- ruta: <empresa>/<token>/<inspeccion>/<n>.jpg
drop policy if exists fotos_subir on storage.objects;
create policy fotos_subir on storage.objects for insert to anon, authenticated
  with check (bucket_id='fotos' and public.token_valido((storage.foldername(name))[1],(storage.foldername(name))[2]));
drop policy if exists fotos_ver on storage.objects;
create policy fotos_ver on storage.objects for select to authenticated
  using (bucket_id='fotos' and public.puede((storage.foldername(name))[1]));
drop policy if exists fotos_borrar on storage.objects;
create policy fotos_borrar on storage.objects for delete to authenticated
  using (bucket_id='fotos' and public.puede((storage.foldername(name))[1]));

-- ---------- tiempo real para el tablero ----------
do $$ begin
  begin alter publication supabase_realtime add table public.empresas; exception when others then null; end;
  begin alter publication supabase_realtime add table public.inspecciones; exception when others then null; end;
  begin alter publication supabase_realtime add table public.comparendos; exception when others then null; end;
end $$;

-- ---------- primera cuenta = administración central ----------
create or replace function public.hay_admin() returns boolean
language sql stable security definer set search_path=public as $$ select exists(select 1 from admins) $$;
revoke all on function public.hay_admin() from public;
grant execute on function public.hay_admin() to anon, authenticated;
grant execute on function public.puede(text) to authenticated;
create or replace function public.tg_primer_admin() returns trigger
language plpgsql security definer set search_path=public as $$
begin
  if not exists(select 1 from public.admins) then insert into public.admins(user_id) values(new.id); end if;
  return new;
end $$;
drop trigger if exists primer_admin on auth.users;
create trigger primer_admin after insert on auth.users for each row execute function public.tg_primer_admin();

-- ---------- permisos explícitos (los proyectos nuevos de Supabase no los dan solos) ----------
revoke truncate, trigger, references on all tables in schema public from anon, authenticated;
grant select, insert, update, delete on public.empresas, public.inspecciones, public.comparendos, public.miembros to authenticated;
grant select on public.admins, public.envios to authenticated;
grant all on all tables in schema public to service_role;
grant usage, select on all sequences in schema public to service_role;
revoke execute on function public.tg_primer_admin() from public, anon, authenticated;
revoke execute on function public.es_admin() from public, anon;
revoke execute on function public.puede(text) from public, anon;
grant execute on function public.es_admin() to authenticated;
grant execute on function public.puede(text) to authenticated;
revoke execute on function public.guardar_smtp(text,text,int,text,text,text) from anon;
revoke execute on function public.estado_smtp(text) from anon;
revoke execute on function public.borrar_smtp(text) from anon;
revoke execute on function public.nuevo_token(text) from anon;

-- ---------- banco de listas (plantillas de la administración central) ----------
create table if not exists public.plantillas(id text primary key, data jsonb not null, updated_at timestamptz not null default now());
alter table public.plantillas enable row level security;
drop policy if exists pla_sel on public.plantillas; create policy pla_sel on public.plantillas for select to authenticated using (es_admin());
drop policy if exists pla_ins on public.plantillas; create policy pla_ins on public.plantillas for insert to authenticated with check (es_admin());
drop policy if exists pla_upd on public.plantillas; create policy pla_upd on public.plantillas for update to authenticated using (es_admin()) with check (es_admin());
drop policy if exists pla_del on public.plantillas; create policy pla_del on public.plantillas for delete to authenticated using (es_admin());
revoke all on public.plantillas from anon;
grant select, insert, update, delete on public.plantillas to authenticated;
grant all on public.plantillas to service_role;
