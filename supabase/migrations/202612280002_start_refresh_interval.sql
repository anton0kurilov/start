-- Existing clients keep using the boolean autoRefreshFeeds switch.
begin;
alter function start_private.validate(text,text,jsonb) rename to validate_v2;
create function start_private.validate(k text, ident text, value jsonb)
returns void language plpgsql set search_path='' as $$
begin
    if k='preference' and ident='refreshInterval' then
        perform start_private.must(value in (
            '{"value":"adaptive"}'::jsonb, '{"value":"5"}'::jsonb,
            '{"value":"15"}'::jsonb, '{"value":"30"}'::jsonb
        ));
        return;
    end if;
    perform start_private.validate_v2(k,ident,value);
end $$;
revoke execute on function start_private.validate(text,text,jsonb) from public,anon,authenticated;
commit;
