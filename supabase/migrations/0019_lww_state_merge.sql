-- Kum 0.9.117: sessions ve timesheet_entries tablolarında durum (state_at) ve içerik
-- (updated_at) alanları sunucuda da ayrı birleştirilir. Böylece başka bilgisayarda süren
-- oturumu uzatan push, öteki bilgisayarda yapılan atamayı/silmeyi; eski kopyayı düzenleyen
-- push da aktarımı/silmeyi sunucuda ezmez. Birleşme olduysa writer temizlenir ki gönderen
-- cihaz birleşmiş hâli hemen geri çekebilsin.
create or replace function public.kum_lww_sessions() returns trigger
language plpgsql set search_path = '' as $$
declare
    old_s timestamptz;
    new_s timestamptz;
    state_from_new boolean;
    content_from_new boolean;
begin
    if tg_op = 'UPDATE' then
        old_s := coalesce(old.state_at, '-infinity'::timestamptz);
        new_s := coalesce(new.state_at, '-infinity'::timestamptz);
        state_from_new := (new_s, new.updated_at) >= (old_s, old.updated_at);
        content_from_new := new.updated_at >= old.updated_at;
        if not state_from_new and not content_from_new then
            return old;
        end if;
        if not state_from_new then
            new.started_at := old.started_at;
            new.category_id := old.category_id;
            new.project_id := old.project_id;
            new.block_from := old.block_from;
            new.deleted_at := old.deleted_at;
            new.state_at := old.state_at;
            new.writer := null;
        elsif not content_from_new then
            new.device_id := old.device_id;
            new.app_id := old.app_id;
            new.app_name := old.app_name;
            new.title := old.title;
            new.url := old.url;
            new.domain := old.domain;
            new.ended_at := old.ended_at;
            new.passive := old.passive;
            new.updated_at := old.updated_at;
            new.writer := null;
        end if;
        if new.ended_at < new.started_at then
            new.ended_at := new.started_at;
        end if;
        new.user_id := old.user_id;
    end if;
    new.server_updated_at := clock_timestamp();
    return new;
end;
$$;

drop trigger if exists kum_lww on public.sessions;
create trigger kum_lww before insert or update on public.sessions
    for each row execute function public.kum_lww_sessions();

create or replace function public.kum_lww_timesheet_entries() returns trigger
language plpgsql set search_path = '' as $$
declare
    old_s timestamptz;
    new_s timestamptz;
    state_from_new boolean;
    content_from_new boolean;
    old_frozen boolean;
    new_frozen boolean;
begin
    if tg_op = 'UPDATE' then
        old_s := coalesce(old.state_at, old.updated_at);
        new_s := coalesce(new.state_at, new.updated_at);
        state_from_new := (new_s, new.updated_at) >= (old_s, old.updated_at);
        old_frozen := old.exported_at is not null or old.deleted_at is not null;
        new_frozen := new.exported_at is not null or new.deleted_at is not null;
        if new_s > old_s and new_frozen then
            content_from_new := true;
        elsif new_s < old_s and old_frozen then
            content_from_new := false;
        else
            content_from_new := new.updated_at >= old.updated_at;
        end if;
        if not state_from_new and not content_from_new then
            return old;
        end if;
        if not state_from_new then
            new.timesheet_id := old.timesheet_id;
            new.exported_at := old.exported_at;
            new.dismissed_at := old.dismissed_at;
            new.deleted_at := old.deleted_at;
            new.consultant := old.consultant;
            new.state_at := old.state_at;
            new.writer := null;
        end if;
        if not content_from_new then
            new.date := old.date;
            new.start := old.start;
            new.hours := old.hours;
            new.kind := old.kind;
            new.details := old.details;
            new.party := old.party;
            new.project_id := old.project_id;
            new.division := old.division;
            new.actual_hours := old.actual_hours;
            new.coverage := old.coverage;
            new.created_at := old.created_at;
            new.updated_at := old.updated_at;
            new.writer := null;
        end if;
        new.user_id := old.user_id;
    end if;
    new.server_updated_at := clock_timestamp();
    return new;
end;
$$;

drop trigger if exists kum_lww on public.timesheet_entries;
create trigger kum_lww before insert or update on public.timesheet_entries
    for each row execute function public.kum_lww_timesheet_entries();
