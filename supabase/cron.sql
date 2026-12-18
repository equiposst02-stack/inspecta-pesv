-- Inspecta PESV · avisos automáticos (proyecto wduragzeorpwmlqldrxs).
create extension if not exists pg_cron;
create extension if not exists pg_net with schema extensions;

-- llave interna para que solo la base de datos dispare la función de alertas
do $$ begin
  if not exists(select 1 from vault.secrets where name='alertas_key') then
    perform vault.create_secret(encode(extensions.gen_random_bytes(24),'hex'),'alertas_key','Llave interna de la función de alertas');
  end if;
  if not exists(select 1 from vault.secrets where name='alertas_url') then
    perform vault.create_secret('https://wduragzeorpwmlqldrxs.supabase.co/functions/v1/alertas','alertas_url','URL de la función de alertas');
  end if;
end $$;

create or replace function public.llamar_alertas(p_body jsonb) returns void
language plpgsql security definer set search_path=public,vault,net as $$
declare u text; k text;
begin
  select decrypted_secret into u from vault.decrypted_secrets where name='alertas_url';
  select decrypted_secret into k from vault.decrypted_secrets where name='alertas_key';
  perform net.http_post(url:=u, body:=p_body, headers:=jsonb_build_object('Content-Type','application/json','x-alertas-key',k), timeout_milliseconds:=20000);
end $$;
revoke all on function public.llamar_alertas(jsonb) from public, anon, authenticated;

create or replace function public.alertas_key() returns text
language sql stable security definer set search_path=public,vault as
$$ select decrypted_secret from vault.decrypted_secrets where name='alertas_key' $$;
revoke all on function public.alertas_key() from public, anon, authenticated;
grant execute on function public.alertas_key() to service_role;

-- aviso inmediato cuando entra una inspección con novedad
create or replace function public.tg_inspeccion_alerta() returns trigger
language plpgsql security definer set search_path=public as $$
begin
  if coalesce(new.data->>'est','') in ('Desfavorable','Con novedad') then
    perform llamar_alertas(jsonb_build_object('tipo','inspeccion','id',new.id));
  end if;
  return new;
end $$;
drop trigger if exists inspeccion_alerta on public.inspecciones;
create trigger inspeccion_alerta after insert on public.inspecciones for each row execute function public.tg_inspeccion_alerta();

-- revisión periódica: cada 30 minutos (vehículos sin inspección después de la hora límite),
-- y la función decide cuándo mandar vencimientos (diario 6:00) y el resumen semanal (lunes 7:00), hora Colombia.
select cron.unschedule(jobid) from cron.job where jobname='inspecta-alertas';
select cron.schedule('inspecta-alertas','*/30 * * * *',$$ select public.llamar_alertas('{"tipo":"periodico"}'::jsonb) $$);
revoke execute on function public.tg_inspeccion_alerta() from public, anon, authenticated;
