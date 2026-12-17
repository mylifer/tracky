-- Kum'u başka bir uygulamanın Supabase projesinde, ayrı "kum" şemasında kurar (ücretsiz plandaki
-- proje sınırına takılmamak için). 0001–0018 göçlerinin "kum" şemasına uyarlanmış hâlidir;
-- SQL Editor'da bir kez çalıştırın, tekrar çalıştırmak zararsızdır. Ardından Project Settings →
-- Data API → Exposed schemas listesine "kum" ekleyin ve Kum'da Ayarlar → Senkronizasyon →
-- Şema alanına "kum" yazın. Diğer uygulamanın tablolarına ve ayarlarına dokunmaz.
create schema if not exists kum;
grant usage on schema kum to authenticated, service_role;

-- ===== 0001_kum_sync.sql =====
-- Kum senkronizasyon şeması.
--
-- Her satır bir kullanıcıya aittir (user_id = auth.uid(), RLS ile zorunlu).
-- Anahtar (user_id, id): varsayılan kategoriler her kullanıcıda aynı kimliğe
-- sahiptir, kullanıcılar arasında çakışmamalıdır.
-- Cihazlar satırları UUID ile upsert eder; çakışmada daha yeni updated_at
-- kazanır (lww tetikleyicisi). server_updated_at sunucuda atanır ve cihazların
-- "son çekimden beri değişenler" sorgusunun imlecidir.

create table if not exists kum.sessions (
    id                uuid not null,
    user_id           uuid not null default auth.uid() references auth.users (id) on delete cascade,
    device_id         uuid not null,
    app_id            text not null,
    app_name          text not null,
    title             text not null,
    url               text,
    domain            text,
    started_at        timestamptz not null,
    ended_at          timestamptz not null,
    updated_at        timestamptz not null,
    deleted_at        timestamptz,
    server_updated_at timestamptz not null default now(),
    primary key (user_id, id),
    check (ended_at >= started_at)
);

create table if not exists kum.tags (
    id                uuid not null,
    user_id           uuid not null default auth.uid() references auth.users (id) on delete cascade,
    kind              text not null check (kind in ('category', 'project')),
    name              text not null,
    color             smallint not null check (color between 1 and 8),
    position          integer not null default 0,
    updated_at        timestamptz not null,
    deleted_at        timestamptz,
    server_updated_at timestamptz not null default now(),
    primary key (user_id, id)
);

create table if not exists kum.rules (
    id                uuid not null,
    user_id           uuid not null default auth.uid() references auth.users (id) on delete cascade,
    tag_id            uuid not null,
    field             text not null check (field in ('app', 'title')),
    pattern           text not null,
    position          integer not null default 0,
    updated_at        timestamptz not null,
    deleted_at        timestamptz,
    server_updated_at timestamptz not null default now(),
    primary key (user_id, id)
);

create index if not exists sessions_user_cursor on kum.sessions (user_id, server_updated_at);
create index if not exists tags_user_cursor on kum.tags (user_id, server_updated_at);
create index if not exists rules_user_cursor on kum.rules (user_id, server_updated_at);

-- Son yazan kazanır: daha eski bir sürüm, yeni olanın üzerine yazamaz.
create or replace function kum.kum_lww() returns trigger
language plpgsql as $$
begin
    if tg_op = 'UPDATE' then
        if new.updated_at < old.updated_at then
            return old;
        end if;
        -- Satır başka bir kullanıcıya taşınamaz.
        new.user_id := old.user_id;
    end if;
    new.server_updated_at := clock_timestamp();
    return new;
end;
$$;

do $$
declare t text;
begin
    foreach t in array array['sessions', 'tags', 'rules'] loop
        execute format('drop trigger if exists kum_lww on kum.%I', t);
        execute format(
            'create trigger kum_lww before insert or update on kum.%I
             for each row execute function kum.kum_lww()', t);
        execute format('alter table kum.%I enable row level security', t);
        execute format('drop policy if exists "kendi satırları" on kum.%I', t);
        execute format(
            'create policy "kendi satırları" on kum.%I for all to authenticated
             using (user_id = (select auth.uid()))
             with check (user_id = (select auth.uid()))', t);
    end loop;
end;
$$;

-- ===== 0002_session_category.sql =====
-- Kum 0.2: oturuma elle verilen kategori (takvimde bloğu atama, manuel kayıt).
-- 0001'den sonra SQL Editor'da bir kez çalıştırın; tekrar çalıştırmak zararsızdır.
alter table kum.sessions add column if not exists category_id uuid;

-- ===== 0003_writer.sql =====
-- Kum 0.3.3: satırı sunucuda son yazan cihaz. Cihazlar kendi gönderdikleri
-- satırları geri çekmez. 0002'den sonra SQL Editor'da bir kez çalıştırın;
-- tekrar çalıştırmak zararsızdır. Çalıştırılmazsa eşitleme eskisi gibi sürer.
alter table kum.sessions add column if not exists writer uuid;
alter table kum.tags add column if not exists writer uuid;
alter table kum.rules add column if not exists writer uuid;

-- ===== 0004_session_project.sql =====
-- Kum 0.4: oturuma elle verilen proje (takvimde bloğu ya da aralığı projeye atama,
-- elle kayıt). 0003'ten sonra SQL Editor'da bir kez çalıştırın; tekrar çalıştırmak zararsızdır.
alter table kum.sessions add column if not exists project_id uuid;

-- ===== 0005_clients.sql =====
-- Kum 0.6: müşteriler; projeler bir müşteriye bağlanır (tags.client_id). 0004'ten sonra
-- SQL Editor'da bir kez çalıştırın; tekrar çalıştırmak zararsızdır. Kum 0.6'dan itibaren
-- gereklidir: çalıştırılmazsa eşitleme müşteriler tablosunu bulamadığını bildirir.
create table if not exists kum.clients (
    id                uuid not null,
    user_id           uuid not null default auth.uid() references auth.users (id) on delete cascade,
    name              text not null,
    position          integer not null default 0,
    updated_at        timestamptz not null,
    deleted_at        timestamptz,
    server_updated_at timestamptz not null default now(),
    writer            uuid,
    primary key (user_id, id)
);
create index if not exists clients_user_cursor on kum.clients (user_id, server_updated_at);

alter table kum.tags add column if not exists client_id uuid;

-- Son yazan kazanır ve her kullanıcı yalnız kendi satırlarını görür (0001'deki gibi).
drop trigger if exists kum_lww on kum.clients;
create trigger kum_lww before insert or update on kum.clients
    for each row execute function kum.kum_lww();
alter table kum.clients enable row level security;
drop policy if exists "kendi satırları" on kum.clients;
create policy "kendi satırları" on kum.clients for all to authenticated
    using (user_id = (select auth.uid()))
    with check (user_id = (select auth.uid()));

-- ===== 0006_domain_rules.sql =====
-- Kurallar tarayıcı adresine de bakabilir (rules.field = 'domain').
alter table kum.rules drop constraint if exists rules_field_check;
alter table kum.rules add constraint rules_field_check
    check (field in ('app', 'title', 'domain'));

-- ===== 0007_archive_budget.sql =====
-- Proje arşivi (tags.archived_at) ve sözleşme bütçesi (adam-gün; tags/clients.budget_days).
alter table kum.tags add column if not exists archived_at timestamptz;
alter table kum.tags add column if not exists budget_days double precision;
alter table kum.clients add column if not exists budget_days double precision;

alter table kum.tags drop constraint if exists tags_budget_days_check;
alter table kum.tags add constraint tags_budget_days_check
    check (budget_days is null or budget_days > 0);
alter table kum.clients drop constraint if exists clients_budget_days_check;
alter table kum.clients add constraint clients_budget_days_check
    check (budget_days is null or budget_days > 0);

-- ===== 0008_settings.sql =====
-- Cihazdan bağımsız ayarlar (id: ayarın anahtarı, value: JSON metni).
create table if not exists kum.settings (
    id                text not null,
    user_id           uuid not null default auth.uid() references auth.users (id) on delete cascade,
    value             text not null,
    updated_at        timestamptz not null,
    deleted_at        timestamptz,
    server_updated_at timestamptz not null default now(),
    writer            uuid,
    primary key (user_id, id)
);
create index if not exists settings_user_cursor on kum.settings (user_id, server_updated_at);

drop trigger if exists kum_lww on kum.settings;
create trigger kum_lww before insert or update on kum.settings
    for each row execute function kum.kum_lww();
alter table kum.settings enable row level security;
drop policy if exists "kendi satırları" on kum.settings;
create policy "kendi satırları" on kum.settings for all to authenticated
    using (user_id = (select auth.uid()))
    with check (user_id = (select auth.uid()));

-- ===== 0010_timesheet_entries.sql =====
-- Zaman çizelgesi satırları (tarih ve başlangıç cihazın yerel saatinde, metin).
create table if not exists kum.timesheet_entries (
    id                text not null,
    user_id           uuid not null default auth.uid() references auth.users (id) on delete cascade,
    date              text not null,
    start             text not null,
    hours             double precision not null check (hours > 0),
    kind              text not null check (kind in ('Working', 'Online', 'F2F')),
    details           text not null,
    party             text not null,
    project_id        text not null,
    division          text not null,
    actual_hours      double precision,
    coverage          text,
    timesheet_id      text,
    exported_at       timestamptz,
    dismissed_at      timestamptz,
    created_at        timestamptz not null,
    updated_at        timestamptz not null,
    deleted_at        timestamptz,
    -- 0011: durumun (aktarım, gizlenme, silinme) zamanı ve aktarımdaki danışman adı.
    state_at          timestamptz,
    consultant        text,
    server_updated_at timestamptz not null default now(),
    writer            uuid,
    primary key (user_id, id)
);
alter table kum.timesheet_entries add column if not exists state_at timestamptz;
alter table kum.timesheet_entries add column if not exists consultant text;
create index if not exists timesheet_entries_user_cursor
    on kum.timesheet_entries (user_id, server_updated_at);

drop trigger if exists kum_lww on kum.timesheet_entries;
create trigger kum_lww before insert or update on kum.timesheet_entries
    for each row execute function kum.kum_lww();
alter table kum.timesheet_entries enable row level security;
drop policy if exists "kendi satırları" on kum.timesheet_entries;
create policy "kendi satırları" on kum.timesheet_entries for all to authenticated
    using (user_id = (select auth.uid()))
    with check (user_id = (select auth.uid()));

-- (0012) Oturumun ataması ve silinmesi içerikten ayrı zamanla eşitlenir.
alter table kum.sessions add column if not exists state_at timestamptz;

-- (0013) Takvim bloğunun elle bölündüğü an.
alter table kum.sessions add column if not exists block_from timestamptz;

-- (0015) Girdisiz izleme: bilgisayarlar arası çakışmada girdiyle geçen süreye yenilir.
alter table kum.sessions add column if not exists passive boolean not null default false;

-- ===== 0014_calls.sql =====
-- Görüşmeler: görüşme uygulamasının mikrofonu kullandığı aralıklar (ses değil).
create table if not exists kum.calls (
    id                text not null,
    user_id           uuid not null default auth.uid() references auth.users (id) on delete cascade,
    device_id         text not null,
    app_id            text not null,
    started_at        timestamptz not null,
    ended_at          timestamptz not null,
    updated_at        timestamptz not null,
    deleted_at        timestamptz,
    server_updated_at timestamptz not null default now(),
    writer            uuid,
    primary key (user_id, id),
    check (ended_at >= started_at)
);
create index if not exists calls_user_cursor on kum.calls (user_id, server_updated_at);
drop trigger if exists kum_lww on kum.calls;
create trigger kum_lww before insert or update on kum.calls
    for each row execute function kum.kum_lww();
alter table kum.calls enable row level security;
drop policy if exists "kendi satırları" on kum.calls;
create policy "kendi satırları" on kum.calls for all to authenticated
    using (user_id = (select auth.uid()))
    with check (user_id = (select auth.uid()));

-- ===== 0016_timesheet_marks.sql =====
-- Zaman çizelgesine gönderilen takvim blokları; "since:" kimlikli boş aralık bir bilgisayarın
-- blokları seçerek göndermeye geçtiği an.
create table if not exists kum.timesheet_marks (
    id                text not null,
    user_id           uuid not null default auth.uid() references auth.users (id) on delete cascade,
    kind              text not null check (kind in ('sent', 'unsent', 'since')),
    started_at        timestamptz not null,
    ended_at          timestamptz not null,
    updated_at        timestamptz not null,
    deleted_at        timestamptz,
    server_updated_at timestamptz not null default now(),
    writer            uuid,
    primary key (user_id, id),
    check (ended_at >= started_at)
);
create index if not exists timesheet_marks_user_cursor on kum.timesheet_marks (user_id, server_updated_at);
drop trigger if exists kum_lww on kum.timesheet_marks;
create trigger kum_lww before insert or update on kum.timesheet_marks
    for each row execute function kum.kum_lww();
alter table kum.timesheet_marks enable row level security;
drop policy if exists "kendi satırları" on kum.timesheet_marks;
create policy "kendi satırları" on kum.timesheet_marks for all to authenticated
    using (user_id = (select auth.uid()))
    with check (user_id = (select auth.uid()));

-- ===== 0017_sync_nudges.sql =====
-- Anında eşitleme: düzenlemesini gönderen bilgisayar dürter, ötekiler Realtime ile duyar.
create table if not exists kum.sync_nudges (
    user_id uuid primary key default auth.uid() references auth.users (id) on delete cascade,
    writer  uuid not null,
    at      timestamptz not null default now()
);
-- Dürtmenin zamanı sunucunun saatidir.
create or replace function kum.sync_nudges_touch() returns trigger
    language plpgsql set search_path = '' as $$
begin
    new.at := now();
    return new;
end $$;
drop trigger if exists sync_nudges_touch on kum.sync_nudges;
create trigger sync_nudges_touch before insert or update on kum.sync_nudges
    for each row execute function kum.sync_nudges_touch();
alter table kum.sync_nudges enable row level security;
drop policy if exists "kendi satırı" on kum.sync_nudges;
create policy "kendi satırı" on kum.sync_nudges for all to authenticated
    using (user_id = (select auth.uid()))
    with check (user_id = (select auth.uid()));
do $$
begin
    alter publication supabase_realtime add table kum.sync_nudges;
exception when duplicate_object then null;
end $$;

-- ===== 0018_plan_blocks.sql =====
-- Gün planı blokları: kullanıcının onayladığı zaman blokları.
create table if not exists kum.plan_blocks (
    id                text not null,
    user_id           uuid not null default auth.uid() references auth.users (id) on delete cascade,
    started_at        timestamptz not null,
    ended_at          timestamptz not null,
    project_id        text,
    note              text not null default '',
    updated_at        timestamptz not null,
    deleted_at        timestamptz,
    server_updated_at timestamptz not null default now(),
    writer            uuid,
    primary key (user_id, id),
    check (ended_at > started_at)
);
create index if not exists plan_blocks_user_cursor on kum.plan_blocks (user_id, server_updated_at);
drop trigger if exists kum_lww on kum.plan_blocks;
create trigger kum_lww before insert or update on kum.plan_blocks
    for each row execute function kum.kum_lww();
alter table kum.plan_blocks enable row level security;
drop policy if exists "kendi satırları" on kum.plan_blocks;
create policy "kendi satırları" on kum.plan_blocks for all to authenticated
    using (user_id = (select auth.uid()))
    with check (user_id = (select auth.uid()));

-- Erişim: oturum açmış kullanıcılar (satır güvenliğiyle yalnız kendi satırları) ve sunucu rolü.
-- (0009) authenticated'a yalnızca okuma ve yazma: TRUNCATE satır güvenliğini atlar.
revoke all on all tables in schema kum from anon;
revoke truncate, references, trigger on all tables in schema kum from authenticated;
grant select, insert, update, delete on all tables in schema kum to authenticated;
revoke delete on kum.sync_nudges from authenticated;
grant all on all tables in schema kum to service_role;
alter default privileges in schema kum grant select, insert, update, delete on tables to authenticated;
alter default privileges in schema kum grant all on tables to service_role;
alter function kum.kum_lww() set search_path = '';

-- ===== 0019_lww_state_merge.sql =====
-- sessions ve timesheet_entries tablolarında durum (state_at) ve içerik (updated_at) sunucuda da
-- ayrı birleştirilir; birleşme olduysa writer temizlenir ki gönderen cihaz birleşmiş hâli çeksin.
create or replace function kum.kum_lww_sessions() returns trigger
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

drop trigger if exists kum_lww on kum.sessions;
create trigger kum_lww before insert or update on kum.sessions
    for each row execute function kum.kum_lww_sessions();

create or replace function kum.kum_lww_timesheet_entries() returns trigger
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

drop trigger if exists kum_lww on kum.timesheet_entries;
create trigger kum_lww before insert or update on kum.timesheet_entries
    for each row execute function kum.kum_lww_timesheet_entries();

notify pgrst, 'reload schema';
